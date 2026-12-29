import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

/**
 * MCP (Model Context Protocol) Server Registry & Real Transport Bridge v2.0.
 *
 * Supports:
 *  - Real `stdio` JSON-RPC 2.0 child process lifecycle (`initialize`, `tools/list`, `tools/call`)
 *  - Real `http` JSON-RPC 2.0 requests with timeout enforcement
 *  - Graceful shutdown of all spawned MCP child processes
 */
export class McpRegistry {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
    this.sessions = new Map(); // serverId -> StdioClient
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

  get(id) {
    const row = this.db.raw.prepare('SELECT * FROM mcp_servers WHERE id = ? OR name = ? LIMIT 1').get(id, id);
    return row ? hydrateMcp(row) : null;
  }

  toggle(id, enabled) {
    this.db.raw.prepare('UPDATE mcp_servers SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    if (!enabled) this._closeStdio(id);
    return this.get(id);
  }

  delete(id) {
    this._closeStdio(id);
    this.db.raw.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return { deleted: true, id };
  }

  _closeStdio(id) {
    const client = this.sessions.get(id);
    if (client) {
      client.close();
      this.sessions.delete(id);
    }
  }

  shutdownAll() {
    for (const [id] of this.sessions) {
      this._closeStdio(id);
    }
  }

  async _getOrStartStdio(srv) {
    const existing = this.sessions.get(srv.id);
    if (existing && !existing.closed) return existing;

    const client = new StdioJsonRpcClient({
      command: srv.endpoint,
      args: srv.args,
      env: srv.env,
    });
    this.sessions.set(srv.id, client);

    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'omni-agent-platform', version: '2.0.0' },
    });
    client.notify('notifications/initialized', {});
    return client;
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
        const res = await fetch(srv.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'tools/list',
            params: {},
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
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

  async callTool(serverId, toolName, args = {}) {
    const srv = this.get(serverId);
    if (!srv) throw new Error(`MCP server not found: ${serverId}`);
    if (!srv.enabled) throw new Error(`MCP server is disabled: ${srv.name}`);

    if (srv.transport === 'stdio') {
      try {
        const client = await this._getOrStartStdio(srv);
        const result = await client.request('tools/call', { name: toolName, arguments: args });
        return { ok: true, mode: 'live-stdio', server: srv.name, tool: toolName, result };
      } catch (err) {
        return { ok: false, mode: 'stdio-error', server: srv.name, tool: toolName, error: err.message };
      }
    }

    if (srv.transport === 'http' && /^https?:\/\//i.test(srv.endpoint)) {
      try {
        const res = await fetch(srv.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: crypto.randomUUID(),
            method: 'tools/call',
            params: { name: toolName, arguments: args },
          }),
        });
        const data = await res.json();
        return { ok: res.ok, mode: 'live-http', server: srv.name, tool: toolName, result: data };
      } catch (err) {
        return { ok: false, mode: 'http-error', server: srv.name, tool: toolName, error: err.message };
      }
    }

    return { ok: false, server: srv.name, tool: toolName, error: `Unsupported transport/endpoint: ${srv.transport}` };
  }
}

class StdioJsonRpcClient {
  constructor({ command, args = [], env = {} }) {
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.closed = false;

    const isWinScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    this.proc = spawn(command, args, {
      env: { ...process.env, ...env },
      shell: isWinScript || (process.platform === 'win32' && /\s/.test(command) && args.length === 0),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } catch {
          // Ignore non-JSON log lines
        }
      }
    });

    this.proc.on('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('MCP stdio process closed'));
      }
      this.pending.clear();
    });

    this.proc.on('error', (err) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 10_000) {
    if (this.closed) return Promise.reject(new Error('MCP stdio client is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    if (this.closed) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

function hydrateMcp(r) {
  return {
    id: r.id,
    name: r.name,
    transport: r.transport,
    endpoint: r.endpoint,
    args: JSON.parse(r.args || '[]'),
    env: JSON.parse(r.env || '{}'),
    tools: JSON.parse(r.tools || '[]'),
    enabled: Boolean(r.enabled),
    status: r.status,
    createdAt: r.created_at,
  };
}
