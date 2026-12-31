import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { validateOutboundUrl } from '../core/webhook.mjs';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const WIN_PKG_MANAGERS = new Set(['npx', 'npm', 'pnpm', 'yarn']);
const UNSAFE_CMD_ARGS_RE = /[\r\n\0&|^%!<>()"`']/;
const SAFE_ENV_KEYS_UPPER = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'WINDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'NODE_ENV',
]);
const BLOCKED_ENV_KEYS_UPPER = new Set(['OMNI_MASTER_KEY', 'OMNI_API_KEY']);

function buildSafeMcpEnv(extraEnv = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_ENV_KEYS_UPPER.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined || v === null) continue;
      if (BLOCKED_ENV_KEYS_UPPER.has(k.toUpperCase())) continue;
      out[k] = String(v);
    }
  }
  return out;
}

/**
 * MCP (Model Context Protocol) Server Registry & Real Transport Bridge v2.1.
 *
 * Supports:
 *  - Real `stdio` JSON-RPC 2.0 child process lifecycle (`initialize`, `tools/list`, `tools/call`)
 *    with single-flight initialization, dual LSP `Content-Length` / NDJSON Buffer framing,
 *    bounded stderr ring buffer draining, EPIPE safety, and process-tree cleanup
 *  - Real `http` JSON-RPC 2.0 requests with timeout enforcement and safe JSON-RPC error handling
 *  - Graceful shutdown of all spawned MCP child processes
 */
export class McpRegistry {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
    this.sessions = new Map(); // serverId -> StdioJsonRpcClient
    this.starting = new Map(); // serverId -> Promise<StdioJsonRpcClient>
    this._startingClients = new Map(); // serverId -> StdioJsonRpcClient
    this._epochs = new Map(); // serverId -> number
  }

  list() {
    return this.db.raw
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC')
      .all()
      .map(hydrateMcp);
  }

  register({ name, transport = 'http', endpoint, args = [], env = {}, tools = [] }) {
    const id = `mcp_${name.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}_${crypto.randomUUID().slice(0, 4)}`;
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO mcp_servers (id, name, transport, endpoint, args, env, tools, enabled, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'configured', ?)
    `).run(id, name, transport, endpoint, JSON.stringify(args), JSON.stringify(env), JSON.stringify(tools), now);
    return this.get(id);
  }

  get(idOrName) {
    const row = this.db.raw.prepare('SELECT * FROM mcp_servers WHERE id = ? OR name = ? LIMIT 1').get(idOrName, idOrName);
    return row ? hydrateMcp(row) : null;
  }

  toggle(idOrName, enabled) {
    const srv = this.get(idOrName);
    if (!srv) return null;
    this.db.raw.prepare('UPDATE mcp_servers SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, srv.id);
    if (!enabled) this._closeStdio(srv.id);
    return this.get(srv.id);
  }

  delete(idOrName) {
    const srv = this.get(idOrName);
    if (!srv) return { deleted: false, id: idOrName };
    this._closeStdio(srv.id);
    this.db.raw.prepare('DELETE FROM mcp_servers WHERE id = ?').run(srv.id);
    return { deleted: true, id: srv.id };
  }

  _closeStdio(id) {
    this._epochs.set(id, (this._epochs.get(id) || 0) + 1);
    const startingClient = this._startingClients.get(id);
    if (startingClient) {
      this._startingClients.delete(id);
      startingClient.close();
    }
    const client = this.sessions.get(id);
    if (client) {
      this.sessions.delete(id);
      client.close();
    }
  }

  shutdownAll() {
    for (const id of new Set([...this.sessions.keys(), ...this.starting.keys(), ...this._startingClients.keys()])) {
      this._closeStdio(id);
    }
  }

  async _getOrStartStdio(srv) {
    const existing = this.sessions.get(srv.id);
    if (existing && !existing.closed) return existing;

    const inFlight = this.starting.get(srv.id);
    if (inFlight) return inFlight;

    const epoch = this._epochs.get(srv.id) || 0;
    const initPromise = (async () => {
      let client;
      try {
        client = new StdioJsonRpcClient({
          command: srv.endpoint,
          args: Array.isArray(srv.args) ? srv.args : [],
          env: srv.env && typeof srv.env === 'object' ? srv.env : {},
          onClose: () => {
            if (this._startingClients.get(srv.id) === client) {
              this._startingClients.delete(srv.id);
            }
            if (this.sessions.get(srv.id) === client) {
              this.sessions.delete(srv.id);
            }
          },
        });
        this._startingClients.set(srv.id, client);

        await client.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'omni-agent-platform', version: '2.0.0' },
        });
        client.notify('notifications/initialized', {});

        if ((this._epochs.get(srv.id) || 0) !== epoch) {
          client.close();
          throw new Error(`MCP server "${srv.name}" was closed during initialization`);
        }

        if (client.closed) {
          throw new Error(`MCP stdio client closed during initialization${formatStderrSuffix(client.getStderrTail())}`);
        }

        this.sessions.set(srv.id, client);
        return client;
      } catch (err) {
        if (client) {
          if (this._startingClients.get(srv.id) === client) {
            this._startingClients.delete(srv.id);
          }
          if (this.sessions.get(srv.id) === client) {
            this.sessions.delete(srv.id);
          }
          client.close();
        }
        throw err;
      } finally {
        if (client && this._startingClients.get(srv.id) === client) {
          this._startingClients.delete(srv.id);
        }
        this.starting.delete(srv.id);
      }
    })();

    this.starting.set(srv.id, initPromise);
    return initPromise;
  }

  /**
   * Probe an MCP server for live connectivity and refresh its discovered `tools/list`.
   */
  async probe(serverId) {
    const srv = this.get(serverId);
    if (!srv) throw new Error(`MCP server not found: ${serverId}`);

    const startedAt = Date.now();
    try {
      let tools = [];
      if (srv.transport === 'stdio') {
        const client = await this._getOrStartStdio(srv);
        const listRes = await client.request('tools/list', {});
        tools = Array.isArray(listRes?.tools) ? listRes.tools : [];
      } else {
        if (!/^https?:\/\//i.test(srv.endpoint)) {
          throw new Error(`Invalid HTTP MCP endpoint: ${srv.endpoint}`);
        }
        const safeUrl = await validateOutboundUrl(srv.endpoint, { allowLocalhost: true });
        const res = await fetch(safeUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'tools/list',
            params: {},
          }),
        });
        const { data, rawText } = await readJsonSafe(res);
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}${rawText ? `: ${rawText.slice(0, 200)}` : ''}`);
        }
        if (!data || typeof data !== 'object') {
          throw new Error(`Invalid JSON response from MCP server${rawText ? `: ${rawText.slice(0, 200)}` : ''}`);
        }
        if (data.error) {
          throw new Error(data.error.message || JSON.stringify(data.error));
        }
        tools = Array.isArray(data?.result?.tools) ? data.result.tools : [];
      }

      this.db.raw.prepare('UPDATE mcp_servers SET tools = ?, status = ? WHERE id = ?')
        .run(JSON.stringify(tools), 'connected', srv.id);

      return {
        ok: true,
        serverId: srv.id,
        status: 'connected',
        latencyMs: Date.now() - startedAt,
        toolCount: tools.length,
        tools,
      };
    } catch (err) {
      this.db.raw.prepare('UPDATE mcp_servers SET status = ? WHERE id = ?').run('error', srv.id);
      return {
        ok: false,
        serverId: srv.id,
        status: 'error',
        latencyMs: Date.now() - startedAt,
        error: err.message,
      };
    }
  }

  async callTool(serverId, toolName, args = {}, { signal = null } = {}) {
    const srv = this.get(serverId);
    if (!srv) throw new Error(`MCP server not found: ${serverId}`);
    if (!srv.enabled) throw new Error(`MCP server is disabled: ${srv.name}`);

    if (srv.transport === 'stdio') {
      try {
        if (signal?.aborted) {
          const err = new Error(`MCP tool call "${toolName}" aborted`);
          err.name = 'AbortError';
          throw err;
        }
        const client = await this._getOrStartStdio(srv);
        const result = await client.request('tools/call', { name: toolName, arguments: args }, 10_000, { signal });
        return { ok: true, mode: 'live-stdio', server: srv.name, tool: toolName, result };
      } catch (err) {
        return { ok: false, mode: 'stdio-error', server: srv.name, tool: toolName, error: err.message };
      }
    }

    if (srv.transport === 'http' && /^https?:\/\//i.test(srv.endpoint)) {
      try {
        const safeUrl = await validateOutboundUrl(srv.endpoint, { allowLocalhost: true });
        const reqSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
          : AbortSignal.timeout(15000);
        const res = await fetch(safeUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          redirect: 'error',
          signal: reqSignal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        });
        const { data, rawText } = await readJsonSafe(res);
        if (!res.ok) {
          return {
            ok: false,
            mode: 'http-error',
            server: srv.name,
            tool: toolName,
            error: data?.error?.message || `HTTP ${res.status}${rawText ? `: ${rawText.slice(0, 200)}` : ''}`,
          };
        }
        if (!data || typeof data !== 'object') {
          return {
            ok: false,
            mode: 'http-error',
            server: srv.name,
            tool: toolName,
            error: `Invalid JSON response from MCP server${rawText ? `: ${rawText.slice(0, 200)}` : ''}`,
          };
        }
        if (data.error) {
          return {
            ok: false,
            mode: 'http-error',
            server: srv.name,
            tool: toolName,
            error: data.error.message || JSON.stringify(data.error),
            result: data,
          };
        }
        return { ok: true, mode: 'live-http', server: srv.name, tool: toolName, result: data };
      } catch (err) {
        return { ok: false, mode: 'http-error', server: srv.name, tool: toolName, error: err.message };
      }
    }

    return { ok: false, server: srv.name, tool: toolName, error: `Unsupported transport/endpoint: ${srv.transport}` };
  }
}

class StdioJsonRpcClient {
  constructor({ command, args = [], env = {}, onClose = null }) {
    this.nextId = 1;
    this.pending = new Map(); // string(id) -> { resolve, reject, timer }
    this.rawBuffer = Buffer.alloc(0);
    this.stderrChunks = [];
    this.stderrBytes = 0;
    this.closed = false;
    this._onClose = onClose;

    const launch = resolveStdioCommand(command, args);
    if (launch.error) {
      throw new Error(launch.error);
    }

    this.proc = spawn(launch.exe, launch.args, {
      env: buildSafeMcpEnv(env),
      shell: launch.shell,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this._onProcessExit = () => {
      this._killTreeImmediate();
    };
    process.once('exit', this._onProcessExit);

    // Prevent unhandled EPIPE / stream errors from crashing the server process
    this.proc.stdin?.on('error', (err) => {
      if (!this.closed) {
        this._failAndClose(new Error(`MCP stdio stdin error: ${err.message}${formatStderrSuffix(this.getStderrTail())}`));
      }
    });

    // Continuously drain stderr into a bounded 4KB ring buffer to avoid OS pipe deadlocks
    this.proc.stderr?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this._appendStderr(buf);
    });

    this.proc.stdout?.on('data', (chunk) => {
      if (this.closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (this.rawBuffer.length + buf.length > MAX_BUFFER_BYTES) {
        this.rawBuffer = Buffer.alloc(0);
        this._failAndClose(new Error(`MCP stdio buffer exceeded ${MAX_BUFFER_BYTES} bytes limit`));
        return;
      }
      this.rawBuffer = this.rawBuffer.length === 0 ? buf : Buffer.concat([this.rawBuffer, buf]);
      this._drainBuffer();
    });

    this.proc.on('close', (code, signal) => {
      const tail = this.getStderrTail();
      const reason = `MCP stdio process closed (code=${code === null ? 'null' : code}${signal ? `, signal=${signal}` : ''})${formatStderrSuffix(tail)}`;
      this._handleClosed(new Error(reason));
    });

    this.proc.on('error', (err) => {
      const tail = this.getStderrTail();
      this._handleClosed(new Error(`${err.message}${formatStderrSuffix(tail)}`));
    });
  }

  _appendStderr(buf) {
    if (buf.length === 0) return;
    if (buf.length >= MAX_STDERR_BYTES) {
      this.stderrChunks = [buf.subarray(buf.length - MAX_STDERR_BYTES)];
      this.stderrBytes = MAX_STDERR_BYTES;
      return;
    }
    this.stderrChunks.push(buf);
    this.stderrBytes += buf.length;
    while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 0) {
      const overflow = this.stderrBytes - MAX_STDERR_BYTES;
      const head = this.stderrChunks[0];
      if (head.length <= overflow) {
        this.stderrChunks.shift();
        this.stderrBytes -= head.length;
      } else {
        this.stderrChunks[0] = head.subarray(overflow);
        this.stderrBytes -= overflow;
      }
    }
  }

  getStderrTail() {
    if (this.stderrChunks.length === 0) return '';
    return Buffer.concat(this.stderrChunks).toString('utf8').trim();
  }

  _drainBuffer() {
    while (this.rawBuffer.length > 0 && !this.closed) {
      // Skip leading CRLF/LF bytes between frames
      let startOffset = 0;
      while (
        startOffset < this.rawBuffer.length &&
        (this.rawBuffer[startOffset] === 0x0d || this.rawBuffer[startOffset] === 0x0a)
      ) {
        startOffset++;
      }
      if (startOffset > 0) {
        this.rawBuffer = this.rawBuffer.subarray(startOffset);
      }
      if (this.rawBuffer.length === 0) break;

      // Auto-detect LSP-style Content-Length framing
      const headPreview = this.rawBuffer.subarray(0, Math.min(32, this.rawBuffer.length)).toString('ascii');
      if (/^Content-Length\s*:/i.test(headPreview)) {
        let sepIdx = this.rawBuffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = this.rawBuffer.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) {
          // Wait for complete header block
          if (this.rawBuffer.length > 8192) {
            this._failAndClose(new Error('MCP Content-Length header exceeded 8KB without terminator'));
          }
          break;
        }
        const headerBlock = this.rawBuffer.subarray(0, sepIdx).toString('ascii');
        const match = /Content-Length\s*:\s*(\d+)/i.exec(headerBlock);
        if (!match) {
          this._failAndClose(new Error('Malformed MCP Content-Length header'));
          break;
        }
        const contentLength = Number.parseInt(match[1], 10);
        if (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > MAX_BUFFER_BYTES) {
          this._failAndClose(new Error(`Invalid MCP Content-Length value: ${match[1]}`));
          break;
        }
        const bodyStart = sepIdx + sepLen;
        if (this.rawBuffer.length < bodyStart + contentLength) {
          // Wait for full body payload
          break;
        }
        const bodyBuf = this.rawBuffer.subarray(bodyStart, bodyStart + contentLength);
        this.rawBuffer = this.rawBuffer.subarray(bodyStart + contentLength);
        const bodyText = bodyBuf.toString('utf8').trim();
        if (bodyText) {
          try {
            const msg = JSON.parse(bodyText);
            this._handleMessage(msg);
          } catch {
            // Ignore malformed JSON body
          }
        }
        continue;
      }

      // NDJSON framing (newline-delimited JSON)
      const nlIdx = this.rawBuffer.indexOf(0x0a);
      if (nlIdx === -1) {
        // Wait for newline terminator
        break;
      }
      const lineBuf = this.rawBuffer.subarray(0, nlIdx);
      this.rawBuffer = this.rawBuffer.subarray(nlIdx + 1);
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        this._handleMessage(msg);
      } catch {
        // Ignore non-JSON log lines
      }
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null) {
      const key = String(msg.id);
      if (this.pending.has(key)) {
        const p = this.pending.get(key);
        this.pending.delete(key);
        if (p.cleanup) p.cleanup();
        else clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          p.resolve(msg.result);
        }
      }
    }
  }

  request(method, params = {}, timeoutMs = 10_000, { signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error(`MCP request "${method}" aborted`);
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    if (this.closed) {
      return Promise.reject(new Error(`MCP stdio client is closed${formatStderrSuffix(this.getStderrTail())}`));
    }
    if (!this.proc?.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
      return Promise.reject(new Error(`MCP stdio stdin is not writable${formatStderrSuffix(this.getStderrTail())}`));
    }
    const id = this.nextId++;
    const key = String(id);
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = setTimeout(() => {
        if (this.pending.has(key)) {
          this.pending.delete(key);
          cleanup();
          reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms${formatStderrSuffix(this.getStderrTail())}`));
        }
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => {
          if (this.pending.has(key)) {
            this.pending.delete(key);
            cleanup();
            const err = new Error(`MCP request "${method}" aborted`);
            err.name = 'AbortError';
            reject(err);
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(key, { resolve, reject, timer, cleanup });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      try {
        this.proc.stdin.write(payload, (err) => {
          if (err && this.pending.has(key)) {
            const p = this.pending.get(key);
            this.pending.delete(key);
            p.cleanup();
            p.reject(new Error(`MCP write failed: ${err.message}${formatStderrSuffix(this.getStderrTail())}`));
          }
        });
      } catch (err) {
        if (this.pending.has(key)) {
          this.pending.delete(key);
          cleanup();
        }
        reject(new Error(`MCP write failed: ${err.message}${formatStderrSuffix(this.getStderrTail())}`));
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) return;
    if (!this.proc?.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      // Ignore write errors on notification
    }
  }

  _rejectAllPending(err) {
    for (const [, p] of this.pending) {
      if (p.cleanup) p.cleanup();
      else clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  _handleClosed(err) {
    const wasClosed = this.closed;
    this.closed = true;
    process.removeListener('exit', this._onProcessExit);
    this._rejectAllPending(err);
    if (!wasClosed && typeof this._onClose === 'function') {
      this._onClose();
    }
  }

  _failAndClose(err) {
    if (this.closed) return;
    this.closed = true;
    process.removeListener('exit', this._onProcessExit);
    this._rejectAllPending(err);
    this._endStdinAndKillTree();
    if (typeof this._onClose === 'function') {
      this._onClose();
    }
  }

  _killTreeImmediate() {
    if (!this.proc || !this.proc.pid) return;
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/PID', String(this.proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {
          try { this.proc.kill(); } catch { /* ignore */ }
        });
        killer.unref();
      } catch {
        try { this.proc.kill(); } catch { /* ignore */ }
      }
      return;
    }
    try {
      process.kill(-this.proc.pid, 'SIGKILL');
    } catch {
      try { this.proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  _endStdinAndKillTree() {
    try {
      if (this.proc?.stdin && !this.proc.stdin.destroyed && this.proc.stdin.writable) {
        this.proc.stdin.end();
      }
    } catch {
      // ignore
    }
    if (!this.proc || !this.proc.pid) return;
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/PID', String(this.proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {
          try { this.proc.kill(); } catch { /* ignore */ }
        });
        killer.unref();
      } catch {
        try { this.proc.kill(); } catch { /* ignore */ }
      }
      return;
    }
    try {
      process.kill(-this.proc.pid, 'SIGTERM');
    } catch {
      try { this.proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const escalate = setTimeout(() => {
      if (this.proc.exitCode === null && this.proc.signalCode === null) {
        try {
          process.kill(-this.proc.pid, 'SIGKILL');
        } catch {
          try { this.proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    }, 2000);
    escalate.unref?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    process.removeListener('exit', this._onProcessExit);
    this._rejectAllPending(new Error('MCP stdio client closed'));
    this._endStdinAndKillTree();
    if (typeof this._onClose === 'function') {
      this._onClose();
    }
  }
}

function resolveStdioCommand(command, args) {
  if (typeof command !== 'string' || !command.trim()) {
    return { error: 'MCP stdio command must be a non-empty string' };
  }
  const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];

  if (process.platform !== 'win32') {
    return { exe: command, args: safeArgs, shell: false };
  }

  let resolvedCmd = command;
  const hasSep = /[\\/]/.test(command);
  const hasExt = /\.[a-z0-9]+$/i.test(command);

  // Resolve bare package manager commands (`npx`, `npm`, `pnpm`, `yarn`) safely from PATH
  if (!hasSep && !hasExt && WIN_PKG_MANAGERS.has(command.toLowerCase())) {
    const found = locateWinCommand(command);
    if (found) {
      resolvedCmd = found;
    }
  }

  if (/\.(cmd|bat)$/i.test(resolvedCmd)) {
    const jsEntry = resolveNpmCmdShim(resolvedCmd);
    if (jsEntry) {
      return { exe: process.execPath, args: [jsEntry, ...safeArgs], shell: false };
    }
    for (const arg of safeArgs) {
      if (UNSAFE_CMD_ARGS_RE.test(arg)) {
        return { error: `Refusing to pass unsafe shell metacharacters through Windows .cmd/.bat command "${command}"` };
      }
    }
    return { exe: resolvedCmd, args: safeArgs, shell: true };
  }

  // Fallback for bare npm/npx/pnpm/yarn when not found directly on PATH
  if (!hasSep && !hasExt && WIN_PKG_MANAGERS.has(command.toLowerCase())) {
    for (const arg of safeArgs) {
      if (UNSAFE_CMD_ARGS_RE.test(arg)) {
        return { error: `Refusing to pass unsafe shell metacharacters to "${command}"` };
      }
    }
    return { exe: `${command}.cmd`, args: safeArgs, shell: true };
  }

  return { exe: resolvedCmd, args: safeArgs, shell: false };
}

function locateWinCommand(binName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter);
  const candidates = [`${binName}.cmd`, `${binName}.exe`, `${binName}.bat`];
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || dir === '.' || dir === './' || dir === '.\\' || !path.isAbsolute(dir)) {
      continue;
    }
    for (const name of candidates) {
      const fullPath = path.join(dir, name);
      try {
        if (fs.statSync(fullPath).isFile()) return fullPath;
      } catch {
        // Ignore missing/unreadable entries
      }
    }
  }
  return null;
}

function resolveNpmCmdShim(cmdPath) {
  let content;
  try {
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(cmdPath);
  const patterns = [
    /"(?:%~dp0|%dp0%)[\\/]([^"]+\.(?:js|mjs|cjs))"/gi,
    /"\$basedir[\\/]([^"]+\.(?:js|mjs|cjs))"/gi,
    /(?:%~dp0|%dp0%)[\\/]([^\s"']+\.(?:js|mjs|cjs))/gi,
    /\$basedir[\\/]([^\s"']+\.(?:js|mjs|cjs))/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(content)) !== null) {
      const rel = match[1].replace(/[\\/]+/g, path.sep);
      const resolved = path.resolve(dir, rel);
      try {
        if (fs.statSync(resolved).isFile()) return resolved;
      } catch {
        // Continue checking
      }
    }
  }
  return null;
}

async function readJsonSafe(res) {
  const rawText = await res.text();
  if (!rawText) return { data: null, rawText: '' };
  try {
    return { data: JSON.parse(rawText), rawText };
  } catch {
    return { data: null, rawText };
  }
}

function formatStderrSuffix(tail) {
  if (!tail) return '';
  return ` | stderr: ${tail.slice(-500)}`;
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function hydrateMcp(r) {
  return {
    id: r.id,
    name: r.name,
    transport: r.transport,
    endpoint: r.endpoint,
    args: safeJsonParse(r.args, []),
    env: safeJsonParse(r.env, {}),
    tools: safeJsonParse(r.tools, []),
    enabled: Boolean(r.enabled),
    status: r.status,
    createdAt: r.created_at,
  };
}
