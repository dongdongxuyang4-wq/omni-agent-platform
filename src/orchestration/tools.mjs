import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isPathInsideWorkspace, minSandboxMode } from '../core/sandbox.mjs';

const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_CHARS = 16_000;
const BINARY_PROBE_BYTES = 2048;
const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
const MAX_SHELL_TIMEOUT_MS = 60_000;
const MAX_GREP_FILES = 500;
const MAX_GREP_FILE_BYTES = 256 * 1024;
const DEFAULT_GREP_MATCHES = 40;
const MAX_GREP_MATCHES = 100;
const MAX_GREP_WALL_MS = 2000;
const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FANOUT_TASKS = 12;
const SHELL_FORCE_FINALIZE_MS = 1500;
const RECALLED_MEMORY_TAG_RE = /<\/?recalled_memory\b[^>]*>/gi;
const IGNORED_SEARCH_DIRS = new Set(['node_modules', '.git', 'data']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertInsideWorkspace(root, candidate, label = 'path') {
  if (!isPathInsideWorkspace(root, candidate)) {
    return {
      ok: false,
      blocked: true,
      error: `Path escapes workspace boundary (${label}): ${String(candidate)}`,
    };
  }
  return { ok: true };
}

function killProcessTree(child) {
  if (!child || !child.pid || child.killed) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch {}
      });
      killer.unref();
      return;
    } catch {
      try { child.kill('SIGKILL'); } catch {}
      return;
    }
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 500).unref();
}

function runShellAsync(command, { cwd, timeoutMs, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({
        ok: false,
        command,
        exitCode: null,
        stdout: '',
        stderr: 'Command aborted before execution',
        signal: 'ABORTED',
        aborted: true,
        timedOut: false,
        truncated: false,
      });
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finalize = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        command,
        stdout,
        stderr,
        timedOut,
        aborted,
        truncated: stdoutTruncated || stderrTruncated,
        ...result,
      });
    };

    let forceTimer = null;
    const scheduleForceFinalize = (reasonSignal) => {
      if (settled || forceTimer) return;
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finalize({ ok: false, exitCode: null, signal: reasonSignal });
      }, SHELL_FORCE_FINALIZE_MS);
      forceTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
      scheduleForceFinalize('ABORTED');
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      scheduleForceFinalize('TIMEOUT');
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes >= MAX_STDOUT_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const remaining = MAX_STDOUT_BYTES - stdoutBytes;
      if (buf.length > remaining) {
        stdoutChunks.push(buf.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      }
    });

    child.stderr?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes >= MAX_STDERR_BYTES) {
        stderrTruncated = true;
        return;
      }
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      if (buf.length > remaining) {
        stderrChunks.push(buf.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });

    child.on('error', (err) => {
      const msg = Buffer.from(err?.message || 'Failed to spawn command', 'utf8');
      if (stderrBytes < MAX_STDERR_BYTES) {
        stderrChunks.push(msg.subarray(0, MAX_STDERR_BYTES - stderrBytes));
      }
      finalize({ ok: false, exitCode: null, signal: null });
    });

    child.on('close', (exitCode, exitSignal) => {
      const effectiveSignal = exitSignal || (timedOut ? 'TIMEOUT' : aborted ? 'ABORTED' : null);
      finalize({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode: exitCode ?? null,
        signal: effectiveSignal,
      });
    });
  });
}

function readBoundedFileBytes(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function isBinaryPrefix(filePath) {
  try {
    const sample = readBoundedFileBytes(filePath, BINARY_PROBE_BYTES);
    return sample.includes(0);
  } catch {
    return true;
  }
}

/**
 * Unified Tool Registry exposing:
 *  - Workspace file & search tools (sandboxed by Codex-style policy)
 *  - Shell execution tool (approval-gated, async spawn, bounded output, process-tree kill)
 *  - Checkpoint capture/restore tools (Grok-Build style, session-scoped)
 *  - Cross-model multi-agent collaboration tools (invoke_subagent, call_model, parallel_fanout, debate_synthesize, handoff_agent)
 *  - MCP bridge tool & CLI AgentBridge tool
 *  - Hybrid RAG Knowledge Base & Persistent Long-Term Memory tools
 */
export function createToolRegistry({ sandbox, checkpoints, mcp, coordinator, agentBridge = null, knowledge = null, memory = null }) {
  const tools = new Map();
  const registry = {
    knowledge: knowledge || null,
    memory: memory || null,
  };

  const resolveKnowledge = (ctx) => ctx?.knowledge || registry.knowledge || ctx?.kernel?.get?.('knowledge') || null;
  const resolveMemory = (ctx) => ctx?.memory || registry.memory || ctx?.kernel?.get?.('memory') || null;

  const register = (def) => tools.set(def.name, def);

  register({
    name: 'list_files',
    description: 'List files inside the workspace directory.',
    category: 'workspace',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Relative directory inside the workspace (defaults to ".").' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const root = path.resolve(ctx.workspacePath);
      const requestedDir = typeof args.dir === 'string' && args.dir.trim() ? args.dir.trim() : '.';
      const target = path.resolve(root, requestedDir);
      const guard = assertInsideWorkspace(root, target, 'dir');
      if (!guard.ok) return guard;
      if (!fs.existsSync(target)) return { error: `Directory not found: ${requestedDir}` };
      let stat;
      try {
        stat = fs.statSync(target);
      } catch (err) {
        return { error: `Unable to access directory: ${err.message}` };
      }
      if (!stat.isDirectory()) return { error: `Not a directory: ${requestedDir}` };
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 100).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'symlink' : 'file',
      }));
      return { dir: path.relative(root, target) || '.', entries };
    },
  });

  register({
    name: 'read_file',
    description: 'Read UTF-8 contents of a file within the workspace (bounded to 64KB / 16000 chars).',
    category: 'workspace',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file inside the workspace.' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { ok: false, error: 'Missing or invalid "path" string argument' };
      }
      const root = path.resolve(ctx.workspacePath);
      const target = path.resolve(root, args.path);
      const guard = assertInsideWorkspace(root, target, 'path');
      if (!guard.ok) return guard;
      if (!fs.existsSync(target)) return { error: `File not found: ${args.path}` };
      let stat;
      try {
        stat = fs.statSync(target);
      } catch (err) {
        return { error: `Unable to stat file: ${err.message}` };
      }
      if (!stat.isFile()) return { error: `Path is not a regular file: ${args.path}` };

      const buf = readBoundedFileBytes(target, MAX_READ_BYTES);
      if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        return { error: `Binary file cannot be read as UTF-8: ${args.path}`, path: args.path, size: stat.size };
      }
      const rawText = buf.toString('utf8');
      const content = rawText.slice(0, MAX_READ_CHARS);
      return {
        path: args.path,
        size: stat.size,
        bytesRead: buf.length,
        truncated: stat.size > buf.length || rawText.length > MAX_READ_CHARS,
        content,
      };
    },
  });

  register({
    name: 'write_file',
    description: 'Create or overwrite a file inside the workspace (requires workspace-write or full-access).',
    category: 'workspace',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to write inside the workspace.' },
        content: { type: 'string', description: 'UTF-8 content to write to the file.' },
      },
      required: ['path', 'content'],
    },
    async execute(args, ctx) {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { ok: false, error: 'Missing or invalid "path" string argument' };
      }
      const root = path.resolve(ctx.workspacePath);
      const target = path.resolve(root, args.path);
      const guardDir = assertInsideWorkspace(root, path.dirname(target), 'path');
      if (!guardDir.ok) return guardDir;
      const guardFile = assertInsideWorkspace(root, target, 'path');
      if (!guardFile.ok) return guardFile;

      fs.mkdirSync(path.dirname(target), { recursive: true });
      const guardAfterMkdir = assertInsideWorkspace(root, target, 'path');
      if (!guardAfterMkdir.ok) return guardAfterMkdir;

      const text = String(args.content ?? '');
      fs.writeFileSync(target, text, 'utf8');
      return { written: true, path: args.path, bytes: Buffer.byteLength(text, 'utf8') };
    },
  });

  register({
    name: 'edit_file',
    description: 'Replace an exact snippet in a workspace file.',
    category: 'workspace',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file inside the workspace.' },
        target: { type: 'string', description: 'Exact non-empty text snippet to replace.' },
        replacement: { type: 'string', description: 'Replacement text string.' },
      },
      required: ['path', 'target', 'replacement'],
    },
    async execute(args, ctx) {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { ok: false, error: 'Missing or invalid "path" string argument' };
      }
      if (typeof args.target !== 'string' || args.target.length === 0) {
        return { ok: false, error: '"target" must be a non-empty string' };
      }
      if (typeof args.replacement !== 'string') {
        return { ok: false, error: '"replacement" must be a string' };
      }
      const root = path.resolve(ctx.workspacePath);
      const target = path.resolve(root, args.path);
      const guard = assertInsideWorkspace(root, target, 'path');
      if (!guard.ok) return guard;
      if (!fs.existsSync(target)) return { error: `File not found: ${args.path}` };
      const stat = fs.statSync(target);
      if (!stat.isFile()) return { error: `Path is not a regular file: ${args.path}` };
      if (stat.size > MAX_EDIT_FILE_BYTES) {
        return { ok: false, error: `File exceeds maximum editable size (2MB): ${args.path}` };
      }
      const current = fs.readFileSync(target, 'utf8');
      if (!current.includes(args.target)) return { error: 'Target snippet not found in file' };
      const next = current.replace(args.target, () => args.replacement);
      const guardBeforeWrite = assertInsideWorkspace(root, target, 'path');
      if (!guardBeforeWrite.ok) return guardBeforeWrite;
      fs.writeFileSync(target, next, 'utf8');
      return { edited: true, path: args.path };
    },
  });

  register({
    name: 'grep_search',
    description: 'Search text across workspace files (skips binaries, guards symlink loops).',
    category: 'workspace',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive text query to search for.' },
        dir: { type: 'string', description: 'Optional relative subdirectory to search within.' },
        maxMatches: { type: 'number', description: 'Maximum matches to return (1-100, default 40).' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const root = path.resolve(ctx.workspacePath);
      const startRel = typeof args.dir === 'string' && args.dir.trim() ? args.dir.trim() : '.';
      const startDir = path.resolve(root, startRel);
      const guardStart = assertInsideWorkspace(root, startDir, 'dir');
      if (!guardStart.ok) return guardStart;
      if (!fs.existsSync(startDir)) return { error: `Directory not found: ${startRel}` };

      const needle = String(args.query || '').toLowerCase();
      if (!needle) return { query: args.query, matches: [], scannedFiles: 0, truncated: false };

      const maxMatches = Math.min(Math.max(Number(args.maxMatches) || DEFAULT_GREP_MATCHES, 1), MAX_GREP_MATCHES);
      const matches = [];
      const visitedRealDirs = new Set();
      const deadline = Date.now() + MAX_GREP_WALL_MS;
      let scannedFiles = 0;
      let truncated = false;

      const walk = (dir) => {
        if (ctx.signal?.aborted || Date.now() >= deadline) {
          truncated = true;
          return;
        }
        if (matches.length >= maxMatches || scannedFiles >= MAX_GREP_FILES) {
          truncated = true;
          return;
        }
        if (!isPathInsideWorkspace(root, dir)) return;

        let realDir;
        try {
          realDir = fs.realpathSync(dir);
        } catch {
          return;
        }
        const dirKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
        if (visitedRealDirs.has(dirKey)) return;
        visitedRealDirs.add(dirKey);

        let items = [];
        try {
          items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const item of items) {
          if (ctx.signal?.aborted || Date.now() >= deadline) {
            truncated = true;
            return;
          }
          if (matches.length >= maxMatches || scannedFiles >= MAX_GREP_FILES) {
            truncated = true;
            return;
          }
          if (IGNORED_SEARCH_DIRS.has(item.name)) continue;

          const full = path.join(dir, item.name);
          let lstat;
          try {
            lstat = fs.lstatSync(full);
          } catch {
            continue;
          }

          // Skip symlinks that leave workspace or create cycles
          if (lstat.isSymbolicLink()) {
            if (!isPathInsideWorkspace(root, full)) continue;
            let targetStat;
            try {
              targetStat = fs.statSync(full);
            } catch {
              continue;
            }
            if (targetStat.isDirectory()) {
              walk(full);
              continue;
            }
            if (!targetStat.isFile()) continue;
          } else if (lstat.isDirectory()) {
            walk(full);
            continue;
          } else if (!lstat.isFile()) {
            continue;
          }

          if (!isPathInsideWorkspace(root, full)) continue;
          try {
            const stat = fs.statSync(full);
            if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) continue;
            if (isBinaryPrefix(full)) continue;
            scannedFiles++;
            const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
            for (let idx = 0; idx < lines.length; idx++) {
              const line = lines[idx];
              if (line.toLowerCase().includes(needle)) {
                matches.push({
                  file: path.relative(root, full).replace(/\\/g, '/'),
                  line: idx + 1,
                  preview: line.trim().slice(0, 140),
                });
                if (matches.length >= maxMatches) {
                  truncated = true;
                  return;
                }
              }
            }
          } catch {
            // Skip unreadable files
          }
        }
      };

      walk(startDir);
      return { query: args.query, matches, scannedFiles, truncated };
    },
  });

  register({
    name: 'run_shell',
    description: 'Execute a shell command inside the workspace (sandbox & approval gated, async with bounded output).',
    category: 'workspace',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional relative working directory inside the workspace.' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default 15000, max 60000).' },
      },
      required: ['command'],
    },
    async execute(args, ctx) {
      if (typeof args.command !== 'string' || !args.command.trim()) {
        return { ok: false, error: '"command" must be a non-empty string', exitCode: null, stdout: '', stderr: '', signal: null };
      }
      const root = path.resolve(ctx.workspacePath);
      const cwd = typeof args.cwd === 'string' && args.cwd.trim()
        ? path.resolve(root, args.cwd.trim())
        : root;
      const guard = assertInsideWorkspace(root, cwd, 'cwd');
      if (!guard.ok) {
        return { ...guard, exitCode: null, stdout: '', stderr: guard.error, signal: null };
      }
      const rawTimeout = Number(args.timeoutMs);
      const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(Math.max(Math.round(rawTimeout), 1000), MAX_SHELL_TIMEOUT_MS)
        : DEFAULT_SHELL_TIMEOUT_MS;

      return runShellAsync(args.command, { cwd, timeoutMs, signal: ctx.signal || null });
    },
  });

  register({
    name: 'checkpoint_create',
    description: 'Capture a lightweight workspace snapshot for instant rewind.',
    category: 'safety',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Short label for the checkpoint.' },
        description: { type: 'string', description: 'Optional description of what is being saved.' },
      },
      required: [],
    },
    async execute(args, ctx) {
      return checkpoints.capture({
        sessionId: ctx.sessionId,
        label: args.label || `ckpt-${Date.now().toString().slice(-4)}`,
        description: args.description || '',
        workspacePath: ctx.workspacePath,
      });
    },
  });

  register({
    name: 'checkpoint_restore',
    description: 'Rewind workspace files back to a previous checkpoint belonging to the current session.',
    category: 'safety',
    parameters: {
      type: 'object',
      properties: {
        checkpointId: { type: 'string', description: 'ID of the checkpoint to restore.' },
        dryRun: { type: 'boolean', description: 'If true, preview changes without mutating files.' },
      },
      required: ['checkpointId'],
    },
    async execute(args, ctx) {
      if (typeof args.checkpointId !== 'string' || !args.checkpointId.trim()) {
        return { ok: false, error: '"checkpointId" must be a non-empty string' };
      }
      if (!ctx.sessionId) {
        return { ok: false, blocked: true, error: 'Missing sessionId in execution context for checkpoint_restore' };
      }

      if (checkpoints.db?.raw) {
        const row = checkpoints.db.raw
          .prepare('SELECT id, session_id FROM checkpoints WHERE id = ?')
          .get(args.checkpointId);
        if (!row) {
          return { ok: false, error: `Checkpoint not found: ${args.checkpointId}` };
        }
        if (row.session_id !== ctx.sessionId) {
          return {
            ok: false,
            blocked: true,
            error: `Cross-session checkpoint restore blocked: "${args.checkpointId}" does not belong to session "${ctx.sessionId}"`,
          };
        }
      } else if (typeof checkpoints.list === 'function') {
        const sessionCkpts = checkpoints.list(ctx.sessionId);
        if (!sessionCkpts.some((c) => c.id === args.checkpointId)) {
          return {
            ok: false,
            blocked: true,
            error: `Checkpoint "${args.checkpointId}" not found in session "${ctx.sessionId}"`,
          };
        }
      }

      return checkpoints.restore(args.checkpointId, { dryRun: Boolean(args.dryRun) });
    },
  });

  register({
    name: 'invoke_subagent',
    description: 'Spawn a sub-agent pinned to a specific model, role, workspace mode, and sandbox tier.',
    category: 'orchestration',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Sub-agent role (e.g. explorer, coder, reviewer, debugger).' },
        model: { type: 'string', description: 'Explicit model ID alias.' },
        modelId: { type: 'string', description: 'Explicit model ID.' },
        prompt: { type: 'string', description: 'Task instructions for the sub-agent.' },
        workspaceMode: { type: 'string', enum: ['inherit', 'branch', 'share'] },
        sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'] },
      },
      required: ['prompt'],
    },
    async execute(args, ctx) {
      const parentSandbox = ctx.sandboxMode || 'workspace-write';
      const requestedSandbox = args.sandboxMode || parentSandbox;
      const effectiveSandboxMode = minSandboxMode(parentSandbox, requestedSandbox);

      return coordinator.invokeSubagent({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        role: args.role || 'coder',
        modelId: args.model || args.modelId,
        prompt: args.prompt,
        workspaceMode: args.workspaceMode || 'inherit',
        sandboxMode: effectiveSandboxMode,
        workspacePath: ctx.workspacePath,
        signal: ctx.signal || null,
      });
    },
  });

  register({
    name: 'call_model',
    description: 'Directly invoke another peer model for consultation, critique, or specialized analysis.',
    category: 'orchestration',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Target model ID alias.' },
        modelId: { type: 'string', description: 'Target model ID.' },
        prompt: { type: 'string', description: 'Prompt sent to the peer model.' },
        systemPrompt: { type: 'string', description: 'Optional system prompt override.' },
        role: { type: 'string', description: 'Consultation role label.' },
      },
      required: ['prompt'],
    },
    async execute(args, ctx) {
      return coordinator.callModel({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        callerModelId: ctx.modelId,
        targetModelId: args.model || args.modelId,
        prompt: args.prompt,
        systemPrompt: args.systemPrompt || '',
        role: args.role || 'consultant',
        signal: ctx.signal || null,
        workspacePath: ctx.workspacePath,
        sandboxMode: ctx.sandboxMode || 'read-only',
      });
    },
  });

  register({
    name: 'parallel_fanout',
    description: 'Run multiple sub-agents concurrently across different models and collect results.',
    category: 'orchestration',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'List of sub-agent tasks to execute concurrently.',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string' },
              model: { type: 'string' },
              modelId: { type: 'string' },
              prompt: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['inherit', 'branch', 'share'] },
              sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'] },
              strategy: { type: 'string' },
            },
            required: ['prompt'],
          },
        },
        maxConcurrency: { type: 'number', description: 'Maximum concurrent sub-agent runs (default 4).' },
      },
      required: ['tasks'],
    },
    async execute(args, ctx) {
      const parentSandbox = ctx.sandboxMode || 'workspace-write';
      const safeTasks = (Array.isArray(args.tasks) ? args.tasks : [])
        .slice(0, MAX_FANOUT_TASKS)
        .filter((t) => isPlainObject(t))
        .map((t) => ({
          ...(t.role !== undefined ? { role: t.role } : {}),
          ...(t.modelId !== undefined || t.model !== undefined ? { modelId: t.modelId || t.model } : {}),
          prompt: t.prompt,
          ...(t.workspaceMode !== undefined ? { workspaceMode: t.workspaceMode } : {}),
          sandboxMode: minSandboxMode(parentSandbox, t.sandboxMode || parentSandbox),
          ...(t.strategy !== undefined ? { strategy: t.strategy } : {}),
          workspacePath: ctx.workspacePath,
        }));
      return coordinator.parallelFanout({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        tasks: safeTasks,
        maxConcurrency: args.maxConcurrency,
        signal: ctx.signal || null,
        workspacePath: ctx.workspacePath,
      });
    },
  });

  register({
    name: 'debate_synthesize',
    description: 'Ask multiple models to independently answer/critique, then synthesize via a judge model.',
    category: 'orchestration',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Engineering question or topic to debate.' },
        models: {
          type: 'array',
          description: 'List of participating model IDs (minimum 2).',
          items: { type: 'string' },
        },
        judgeModel: { type: 'string', description: 'Judge model ID alias.' },
        judgeModelId: { type: 'string', description: 'Judge model ID.' },
      },
      required: ['question'],
    },
    async execute(args, ctx) {
      return coordinator.debateSynthesize({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        question: args.question,
        models: args.models,
        judgeModelId: args.judgeModel || args.judgeModelId,
        signal: ctx.signal || null,
        workspacePath: ctx.workspacePath,
      });
    },
  });

  register({
    name: 'handoff_agent',
    description: 'Hand off an active run to another model while preserving compacted context.',
    category: 'orchestration',
    parameters: {
      type: 'object',
      properties: {
        toModel: { type: 'string', description: 'Target model ID alias.' },
        modelId: { type: 'string', description: 'Target model ID.' },
        reason: { type: 'string', description: 'Reason for the handoff.' },
        summary: { type: 'string', description: 'Compacted context summary to transfer.' },
      },
      required: [],
    },
    async execute(args, ctx) {
      return coordinator.handoff({
        sessionId: ctx.sessionId,
        fromRunId: ctx.runId,
        fromModelId: ctx.modelId,
        toModelId: args.toModel || args.modelId,
        reason: args.reason || 'Specialized capability handoff',
        summary: args.summary || '',
      });
    },
  });

  register({
    name: 'mcp_call',
    description: 'Invoke a tool on a registered MCP server.',
    category: 'mcp',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'Registered MCP server ID.' },
        toolName: { type: 'string', description: 'Name of the remote MCP tool.' },
        arguments: { type: 'object', description: 'Tool input arguments object.' },
      },
      required: ['serverId', 'toolName'],
    },
    async execute(args, ctx) {
      return mcp.callTool(
        args.serverId,
        args.toolName,
        isPlainObject(args.arguments) ? args.arguments : {},
        { signal: ctx.signal }
      );
    },
  });

  register({
    name: 'call_bridge',
    description: 'Invoke a subscription CLI / local agent (antigravity, codex, claude, deepseek-harness, grok-build, gemini-cli, ollama) with anti-loop call-chain safety.',
    category: 'bridge',
    parameters: {
      type: 'object',
      properties: {
        bridgeId: { type: 'string', description: 'e.g. codex, claude, deepseek-harness, antigravity, grok-build, ollama' },
        prompt: { type: 'string', description: 'Task prompt to forward to the CLI bridge.' },
        targetSubModel: { type: 'string', description: 'Optional nested model name (e.g. inside DeepSeek Harness or Ollama)' },
        sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'] },
        callChain: {
          type: 'array',
          description: 'Optional upstream bridge call chain for loop prevention.',
          items: { type: 'string' },
        },
      },
      required: ['bridgeId', 'prompt'],
    },
    async execute(args, ctx) {
      if (!agentBridge) throw new Error('AgentBridgeService is not configured');
      const parentSandbox = ctx.sandboxMode || 'read-only';
      const requestedSandbox = args.sandboxMode || parentSandbox;
      const effectiveSandboxMode = minSandboxMode(parentSandbox, requestedSandbox);
      const ctxChain = Array.isArray(ctx.callChain) ? ctx.callChain.filter((x) => typeof x === 'string' && x) : [];
      const argChain = Array.isArray(args.callChain) ? args.callChain.filter((x) => typeof x === 'string' && x) : [];
      const mergedCallChain = [...new Set([...ctxChain, ...argChain])];

      return agentBridge.invokeBridge({
        bridgeId: args.bridgeId,
        prompt: args.prompt,
        workspacePath: ctx.workspacePath,
        sandboxMode: effectiveSandboxMode,
        targetSubModel: args.targetSubModel || null,
        caller: ctx.modelId || 'omniagent',
        callChain: mergedCallChain,
        signal: ctx.signal || null,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
      });
    },
  });

  register({
    name: 'knowledge_search',
    description: 'Search the SQLite FTS5 Hybrid RAG Knowledge Base and return ranked chunks plus prompt-ready context.',
    category: 'knowledge',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (supports English identifiers and CJK text).' },
        collection: { type: 'string', description: 'Optional knowledge base collection filter.' },
        topK: { type: 'number', description: 'Maximum number of ranked chunks to return (1-50, default 5).' },
        maxChars: { type: 'number', description: 'Maximum character budget for contextText (200-24000, default 4000).' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const kb = resolveKnowledge(ctx);
      if (!kb) {
        return { ok: false, error: 'KnowledgeBase not available' };
      }
      if (typeof args.query !== 'string' || !args.query.trim()) {
        return { ok: false, error: 'Missing or invalid "query" string argument' };
      }
      const query = args.query.trim();
      const collection = typeof args.collection === 'string' && args.collection.trim() ? args.collection.trim() : null;
      const topK = args.topK !== undefined && Number.isFinite(Number(args.topK))
        ? Math.min(Math.max(Math.floor(Number(args.topK)), 1), 50)
        : 5;
      const maxChars = args.maxChars !== undefined && Number.isFinite(Number(args.maxChars))
        ? Math.min(Math.max(Math.floor(Number(args.maxChars)), 200), 24_000)
        : 4000;

      const results = kb.search(query, { collection, topK });
      const blocks = [];
      const sources = [];
      let usedChars = 0;
      for (const r of results) {
        const headerLabel = r.heading ? `${r.title} · ${r.heading}` : r.title;
        const header = `### [${headerLabel}]\n`;
        const content = String(r.content ?? '');
        const fullBlock = `${header}${content}`;
        const sepLen = blocks.length > 0 ? 2 : 0;

        if (usedChars + sepLen + fullBlock.length <= maxChars) {
          blocks.push(fullBlock);
          usedChars += sepLen + fullBlock.length;
          sources.push({
            docId: r.docId,
            chunkId: r.chunkId,
            collection: r.collection,
            title: r.title,
            sourcePath: r.sourcePath,
            heading: r.heading,
            score: r.score,
            tokenEst: r.tokenEst,
          });
        } else {
          const remaining = maxChars - usedChars - sepLen - header.length;
          if (remaining >= 200) {
            const truncated = content.slice(0, remaining - 1).trimEnd() + '…';
            blocks.push(`${header}${truncated}`);
            usedChars += sepLen + header.length + truncated.length;
            sources.push({
              docId: r.docId,
              chunkId: r.chunkId,
              collection: r.collection,
              title: r.title,
              sourcePath: r.sourcePath,
              heading: r.heading,
              score: r.score,
              tokenEst: r.tokenEst,
            });
          }
          break;
        }
      }
      const contextText = blocks.join('\n\n');

      return { ok: true, results, contextText, sources };
    },
  });

  register({
    name: 'memory_recall',
    description: 'Recall persistent cross-session long-term memories (facts, decisions, lessons, preferences, snippets).',
    category: 'memory',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Query to match against long-term memories (empty returns top pinned/important items).' },
        scope: { type: 'string', description: 'Optional scope filter (e.g. "global" or a project scope; omit to search all).' },
        kinds: {
          type: 'array',
          description: 'Optional list of memory kinds to filter by.',
          items: { type: 'string', enum: ['preference', 'fact', 'decision', 'lesson', 'snippet'] },
        },
        topK: { type: 'number', description: 'Maximum number of memories to return (1-50, default 6).' },
        includePinned: { type: 'boolean', description: 'Whether to include pinned memories (default true).' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const mem = resolveMemory(ctx);
      if (!mem) {
        return { ok: false, error: 'MemoryService not available' };
      }
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : null;
      const kinds = Array.isArray(args.kinds) && args.kinds.length > 0 ? args.kinds : null;
      const topK = args.topK !== undefined && Number.isFinite(Number(args.topK))
        ? Math.min(Math.max(Math.floor(Number(args.topK)), 1), 50)
        : 6;
      const includePinned = args.includePinned !== undefined ? Boolean(args.includePinned) : true;

      const memories = mem.recall(query, { scope, kinds, topK, includePinned });
      const block = memories.length > 0
        ? [
            '## Long-Term Memory',
            ...memories.map((m) => {
              const marker = m.pinned ? '[pinned]' : `[${m.kind || 'fact'}]`;
              const tagText = Array.isArray(m.tags) && m.tags.length > 0 ? ` (${m.tags.slice(0, 4).join(', ')})` : '';
              const body = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 240);
              return `- ${marker} **${m.title}**: ${body}${tagText}`;
            }),
          ].join('\n')
        : '';

      return { ok: true, memories, block };
    },
  });

  register({
    name: 'memory_save',
    description: 'Save a durable fact, decision, lesson, preference, or snippet to persistent cross-session long-term memory.',
    category: 'memory',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short concise title for the memory.' },
        content: { type: 'string', description: 'Durable content to remember across sessions.' },
        kind: {
          type: 'string',
          enum: ['preference', 'fact', 'decision', 'lesson', 'snippet'],
          description: 'Memory classification (default "fact").',
        },
        scope: { type: 'string', description: 'Memory scope (default "global").' },
        tags: {
          type: 'array',
          description: 'Optional tags for categorization and recall.',
          items: { type: 'string' },
        },
        importance: { type: 'number', description: 'Importance weight from 0.0 to 1.0 (default 0.6).' },
        pinned: { type: 'boolean', description: 'Whether to pin this memory so it is always injected into agent context (default false).' },
      },
      required: ['title', 'content'],
    },
    async execute(args, ctx) {
      const mem = resolveMemory(ctx);
      if (!mem) {
        return { ok: false, error: 'MemoryService not available' };
      }
      if (typeof args.title !== 'string' || !args.title.trim()) {
        return { ok: false, error: 'Missing or invalid "title" string argument' };
      }
      if (typeof args.content !== 'string' || !args.content.trim()) {
        return { ok: false, error: 'Missing or invalid "content" string argument' };
      }

      const cleanTitle = args.title.replace(RECALLED_MEMORY_TAG_RE, '').trim();
      const cleanContent = args.content.replace(RECALLED_MEMORY_TAG_RE, '').trim();
      if (!cleanTitle) {
        return { ok: false, error: 'Missing or invalid "title" string argument' };
      }
      if (!cleanContent) {
        return { ok: false, error: 'Missing or invalid "content" string argument' };
      }

      const saved = mem.remember({
        title: cleanTitle,
        content: cleanContent,
        kind: typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : 'fact',
        scope: typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : 'global',
        tags: Array.isArray(args.tags) ? args.tags : [],
        importance: args.importance !== undefined ? args.importance : 0.6,
        pinned: ctx.approvalGranted ? Boolean(args.pinned) : false,
        sourceSessionId: ctx.sessionId || null,
      });

      return {
        ok: true,
        memory: saved,
        deduplicated: Boolean(saved?.deduplicated),
      };
    },
  });

  Object.assign(registry, {
    list() {
      return Array.from(tools.values()).map((t) => ({
        name: t.name,
        description: t.description,
        category: t.category,
        parameters: t.parameters || { type: 'object', properties: {}, required: [] },
      }));
    },
    get(name) {
      return tools.get(name) || null;
    },
    async execute(toolName, args, ctx) {
      const tool = tools.get(toolName);
      if (!tool) throw new Error(`Unknown tool: ${toolName}`);

      if (args !== null && args !== undefined && !isPlainObject(args)) {
        return { ok: false, error: `Invalid arguments for tool "${toolName}": expected a plain object` };
      }
      const safeArgs = args ?? {};

      if (!isPlainObject(ctx) || typeof ctx.workspacePath !== 'string' || !ctx.workspacePath.trim()) {
        return { ok: false, error: 'Tool execution context must include a valid workspacePath string' };
      }

      const policy = sandbox.evaluate({
        sandboxMode: ctx.sandboxMode,
        approvalPolicy: ctx.approvalPolicy,
        toolName,
        args: safeArgs,
        workspacePath: ctx.workspacePath,
      });

      if (!policy.allowed) {
        return { blocked: true, reason: policy.reason, riskLevel: policy.riskLevel };
      }

      if (policy.needsApproval && !ctx.approvalGranted) {
        if (!ctx.sessionId) {
          return {
            blocked: true,
            reason: `Approval required for "${toolName}" (${policy.riskLevel} risk), but no sessionId is available to create an approval request.`,
            riskLevel: policy.riskLevel,
          };
        }
        const approval = sandbox.createApproval({
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          kind: `tool:${toolName}`,
          riskLevel: policy.riskLevel,
          title: `Approve ${toolName} (${policy.riskLevel} risk)`,
          details: { toolName, args: safeArgs, reason: policy.reason },
        });
        return { awaitingApproval: true, approval };
      }

      if (ctx.kernel?.runHook) {
        const preHook = await ctx.kernel.runHook('pre_tool', {
          ...ctx,
          toolName,
          args: safeArgs,
          riskLevel: policy.riskLevel,
        });
        if (preHook?.blocked) {
          return { blocked: true, reason: preHook.reason, by: preHook.by };
        }
      }

      let result;
      let caughtError = null;
      try {
        result = await tool.execute(safeArgs, ctx);
      } catch (err) {
        caughtError = err;
        result = { ok: false, error: err?.message || String(err) };
        if (ctx.kernel?.runHook) {
          try {
            await ctx.kernel.runHook('on_error', {
              ...ctx,
              toolName,
              args: safeArgs,
              error: err,
            });
          } catch {
            // Never mask original tool error
          }
        }
      }

      let postHook = { results: [] };
      if (ctx.kernel?.runHook) {
        try {
          postHook = await ctx.kernel.runHook('post_tool', {
            ...ctx,
            toolName,
            args: safeArgs,
            result,
            error: caughtError,
          });
        } catch {
          postHook = { results: [] };
        }
      }

      const hookResults = Array.isArray(postHook?.results) && postHook.results.length ? postHook.results : undefined;
      if (isPlainObject(result)) {
        return hookResults ? { ...result, _hooks: hookResults } : result;
      }
      return {
        ok: !caughtError,
        value: result,
        ...(hookResults ? { _hooks: hookResults } : {}),
      };
    },
  });

  return registry;
}
