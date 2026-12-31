import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SANDBOX_MODES = ['read-only', 'workspace-write', 'full-access'];
const VALID_SANDBOX_MODES = new Set(SANDBOX_MODES);
const VALID_APPROVAL_POLICIES = new Set(['strict', 'balanced', 'autopilot']);

const PATH_ARG_KEYS = ['path', 'filePath', 'targetPath', 'dir', 'cwd', 'source', 'destination'];
const WIN_RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const WIN_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/;

const HIGH_RISK_PATTERNS = [
  /\brm\s+(-rf|-fr|-rfv|-frv|--recursive|-r\s+-f|-f\s+-r)\b/i,
  /\brmdir\s+\/s\b/i,
  /\bdel\s+.*\/s\b/i,
  /\bRemove-Item\b.*-Recurse/i,
  /\bgit\s+push\s+.*--force\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bdrop\s+table\b/i,
  /\btruncate\s+table\b/i,
  /\bformat\s+[a-z]:/i,
  /\bcurl\b.*\|\s*(sh|bash|powershell|pwsh)/i,
  /\binvoke-webrequest\b/i,
  /\biwr\b/i,
  /\bnode\s+(-e|--eval)\b/i,
  /\bpython3?\s+-c\b/i,
  /\b(powershell|pwsh)(\.exe)?\s+.*(-enc|-encodedcommand)\b/i,
  /\breg\s+delete\b/i,
  /\bsudo\b/i,
];

const MEDIUM_RISK_PATTERNS = [
  /\bnpm\s+publish\b/i,
  /\bgit\s+push\b/i,
  /\bgit\s+commit\b/i,
  /\bpip\s+install\b/i,
  /\bnpm\s+install\b/i,
  /\bdocker\s+(rm|rmi|system\s+prune)\b/i,
];

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'apply_patch',
  'run_shell',
  'checkpoint_restore',
  'checkpoint_create',
  'memory_save',
]);

const SAFE_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse']);
const UNSAFE_GIT_FLAG_RE = /^(--ext-diff|--textconv|--output(=|$)|--exec(=|$)|--upload-pack(=|$)|--config-env(=|$)|--git-dir(=|$)|--work-tree(=|$)|-c(=|$)|-O)/i;
const SENSITIVE_FILE_RE = /(?:^|[/\\])(?:\.env(?:\.|$)|\.master\.key$|id_rsa(?:\.|$)|id_ed25519(?:\.|$))/i;
const TRAVERSAL_SEGMENT_RE = /(?:^|[/\\])\.\.(?:$|[/\\])/;
const ABSOLUTE_OR_HOME_RE = /^(?:[/\\~]|[a-zA-Z]:)/;

function stripMatchingQuotes(token) {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
      return token.slice(1, -1);
    }
  }
  return token;
}

function tokenizeSimpleCommand(cmd) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) {
        current += ch;
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null; // unbalanced quotes
  if (current) tokens.push(current);
  return tokens;
}

function isSafeRelativeArg(rawToken, { allowFlags = false } = {}) {
  const tok = stripMatchingQuotes(rawToken);
  if (!tok) return false;
  if (!allowFlags && tok.startsWith('-')) return false;
  if (TRAVERSAL_SEGMENT_RE.test(tok) || SENSITIVE_FILE_RE.test(tok)) return false;
  if (ABSOLUTE_OR_HOME_RE.test(tok)) return false;
  return true;
}

function isSafeReadOnlyShellCommand(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) return false;
  // Block newlines, NUL, chaining, piping, redirection, and command substitution
  if (/[\r\n\0;&|`<>]/.test(cmd) || /\$\(/.test(cmd) || /\$\{/.test(cmd)) {
    return false;
  }

  const tokens = tokenizeSimpleCommand(cmd);
  if (!tokens || tokens.length === 0) return false;
  const bin = stripMatchingQuotes(tokens[0]).toLowerCase();
  const args = tokens.slice(1);

  if (bin === 'pwd') {
    return args.length === 0;
  }

  if (bin === 'git') {
    if (args.length === 0) return false;
    const sub = stripMatchingQuotes(args[0]).toLowerCase();
    if (!SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
    for (let i = 1; i < args.length; i++) {
      const a = stripMatchingQuotes(args[i]);
      if (UNSAFE_GIT_FLAG_RE.test(a)) return false;
    }
    return true;
  }

  if (bin === 'npm') {
    if (args.length === 1 && stripMatchingQuotes(args[0]).toLowerCase() === 'test') {
      return true;
    }
    if (
      args.length >= 2 &&
      stripMatchingQuotes(args[0]).toLowerCase() === 'test' &&
      stripMatchingQuotes(args[1]) === '--'
    ) {
      return args.slice(2).every((a) => isSafeRelativeArg(a));
    }
    return false;
  }

  if (bin === 'node') {
    if (args.length === 0) return false;
    const flag = stripMatchingQuotes(args[0]);
    if ((flag === '-v' || flag === '--version') && args.length === 1) return true;
    if (flag === '--test') {
      return args.slice(1).every((a) => isSafeRelativeArg(a));
    }
    if (flag === '--check') {
      return args.length >= 2 && args.slice(1).every((a) => isSafeRelativeArg(a));
    }
    return false;
  }

  if (bin === 'ls' || bin === 'dir') {
    return args.every((a) => {
      const tok = stripMatchingQuotes(a);
      if (!tok) return false;
      if (TRAVERSAL_SEGMENT_RE.test(tok) || SENSITIVE_FILE_RE.test(tok)) return false;
      if (tok.startsWith('~')) return false;
      return true;
    });
  }

  if (bin === 'echo') {
    // Block environment variable expansion that could leak secrets
    if (/\$[A-Za-z_]/.test(cmd) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(cmd)) {
      return false;
    }
    return true;
  }

  if (bin === 'cat' || bin === 'type') {
    if (args.length === 0) return false;
    return args.every((a) => isSafeRelativeArg(a));
  }

  return false;
}

const EXTERNAL_BRIDGE_TOOLS = new Set([
  'call_bridge',
  'mcp_call',
]);

/**
 * Resolve the deepest existing ancestor of `targetPath` via `fs.realpathSync`,
 * then re-append any trailing non-existent segments to neutralize symlinks/junctions
 * even for files that do not exist yet.
 */
function realpathWithTail(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  for (;;) {
    try {
      const resolved = fs.realpathSync(current);
      return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const parent = path.dirname(current);
        if (parent === current) {
          throw err;
        }
        tail.push(path.basename(current));
        current = parent;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Check whether a candidate path stays strictly inside `workspacePath`.
 * Rejects NUL bytes, Windows UNC paths, drive-relative paths, reserved device names,
 * traversal segments, and symlink/junction escapes (even for yet-to-be-created files).
 */
export function isPathInsideWorkspace(workspacePath, candidate) {
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0')) {
    return false;
  }
  if (workspacePath !== undefined && workspacePath !== null && (typeof workspacePath !== 'string' || workspacePath.includes('\0'))) {
    return false;
  }

  const trimmed = candidate.trim();
  const isWin = process.platform === 'win32';
  if (isWin) {
    // Block UNC paths (\\server\share or //server/share) and drive-relative paths (C:foo)
    if (trimmed.startsWith('\\\\') || trimmed.startsWith('//') || WIN_DRIVE_RELATIVE_RE.test(trimmed)) {
      return false;
    }
    // Block reserved Windows device names in any path component
    const segments = trimmed.split(/[\\/]+/).filter(Boolean);
    for (const seg of segments) {
      if (WIN_RESERVED_DEVICE_RE.test(seg)) {
        return false;
      }
    }
  }

  try {
    const rootBase = path.resolve(workspacePath || process.cwd());
    let realRoot;
    try {
      realRoot = fs.realpathSync(rootBase);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        realRoot = realpathWithTail(rootBase);
      } else {
        return false;
      }
    }

    const lexicalTarget = path.resolve(rootBase, trimmed);
    const realTarget = realpathWithTail(lexicalTarget);

    const cmpRoot = isWin ? realRoot.toLowerCase() : realRoot;
    const cmpTarget = isWin ? realTarget.toLowerCase() : realTarget;
    const rel = path.relative(cmpRoot, cmpTarget);

    if (rel === '') return true;
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Return the more restrictive of two sandbox modes:
 * `read-only` < `workspace-write` < `full-access`.
 * Unknown/invalid modes fail closed to `read-only`.
 */
export function minSandboxMode(parentMode, childMode) {
  const pIdx = SANDBOX_MODES.indexOf(parentMode);
  const cIdx = SANDBOX_MODES.indexOf(childMode);
  if (pIdx === -1 || cIdx === -1) return 'read-only';
  return SANDBOX_MODES[Math.min(pIdx, cIdx)];
}

function safeParseJson(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Codex-inspired 3-tier Sandbox Policy Engine + Balanced Approval Manager.
 * Fixes DeepSeek Harness's weak default boundary AND Antigravity's over-cautious prompt fatigue:
 *  - read-only: only inspection tools, zero filesystem mutation or shell side-effects.
 *  - workspace-write: safe edits strictly confined to workspace root; dangerous shell cmds require approval.
 *  - full-access: full capabilities with explicit audit logging; still flags catastrophic patterns unless auto-all.
 * Approval policies:
 *  - strict: asks approval on all writes/commands
 *  - balanced (default): auto-approves safe workspace edits & read/test commands; gates medium & high-risk actions
 *  - autopilot: auto-approves within sandbox tier (logs everything to trajectory)
 */
export class SandboxPolicyEngine {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
  }

  evaluate({
    sandboxMode = 'workspace-write',
    approvalPolicy = 'balanced',
    toolName,
    args = {},
    workspacePath,
  }) {
    // 0. Fail closed on invalid sandboxMode or approvalPolicy
    if (!VALID_SANDBOX_MODES.has(sandboxMode)) {
      return {
        allowed: false,
        needsApproval: false,
        riskLevel: 'high',
        reason: `Invalid sandboxMode "${String(sandboxMode)}" — denied (fail-closed).`,
      };
    }
    if (!VALID_APPROVAL_POLICIES.has(approvalPolicy)) {
      return {
        allowed: false,
        needsApproval: false,
        riskLevel: 'high',
        reason: `Invalid approvalPolicy "${String(approvalPolicy)}" — denied (fail-closed).`,
      };
    }

    // 1. Check ALL path-like arguments for workspace containment (no shadowing)
    if (args && typeof args === 'object' && sandboxMode !== 'full-access') {
      for (const key of PATH_ARG_KEYS) {
        if (args[key] !== undefined && args[key] !== null && args[key] !== '') {
          const candidate = args[key];
          if (!isPathInsideWorkspace(workspacePath, candidate)) {
            return {
              allowed: false,
              needsApproval: false,
              riskLevel: 'high',
              reason: `Path traversal blocked by ${sandboxMode} sandbox (${key}): "${String(candidate)}" resolves outside workspace root.`,
            };
          }
        }
      }
    }

    // 2. Enforce Codex-style read-only tier
    if (sandboxMode === 'read-only') {
      if (WRITE_TOOLS.has(toolName)) {
        return {
          allowed: false,
          needsApproval: false,
          riskLevel: 'high',
          reason: `Tool "${toolName}" is blocked in read-only sandbox mode.`,
        };
      }
      if (EXTERNAL_BRIDGE_TOOLS.has(toolName)) {
        const requestedMode = args?.sandboxMode;
        if (requestedMode === 'workspace-write' || requestedMode === 'full-access') {
          return {
            allowed: false,
            needsApproval: false,
            riskLevel: 'high',
            reason: `Tool "${toolName}" cannot escalate sandboxMode to "${requestedMode}" from read-only mode.`,
          };
        }
        return {
          allowed: true,
          needsApproval: true,
          riskLevel: 'medium',
          reason: `External tool "${toolName}" requires approval in read-only sandbox mode.`,
        };
      }
    }

    // 3. Classify tool & shell command risk
    let riskLevel = 'low';
    let riskReason = '';
    if (toolName === 'run_shell') {
      const cmd = String(args?.command || '');
      if (HIGH_RISK_PATTERNS.some((re) => re.test(cmd))) {
        riskLevel = 'high';
        riskReason = `Potentially destructive shell command detected: ${cmd.slice(0, 120)}`;
      } else if (MEDIUM_RISK_PATTERNS.some((re) => re.test(cmd))) {
        riskLevel = 'medium';
        riskReason = `External/state-mutating command detected: ${cmd.slice(0, 120)}`;
      } else if (isSafeReadOnlyShellCommand(cmd)) {
        riskLevel = 'low';
        riskReason = `Read-only/test shell command: ${cmd.slice(0, 120)}`;
      } else {
        riskLevel = 'medium';
        riskReason = `Unclassified shell command requires approval: ${cmd.slice(0, 120)}`;
      }
    } else if (toolName === 'delete_file') {
      riskLevel = 'medium';
      riskReason = `Deleting file: ${args?.path || args?.filePath}`;
    } else if (toolName === 'memory_save') {
      if (args?.pinned === true || args?.scope === 'global') {
        riskLevel = 'medium';
        riskReason = `Persistent/global memory mutation via memory_save (pinned=${Boolean(args?.pinned)}, scope=${args?.scope || 'session'})`;
      } else {
        riskLevel = 'low';
        riskReason = 'Session memory mutation via memory_save';
      }
    } else if (EXTERNAL_BRIDGE_TOOLS.has(toolName)) {
      riskLevel = 'medium';
      riskReason = `External bridge/MCP invocation via ${toolName}`;
    } else if (WRITE_TOOLS.has(toolName)) {
      riskLevel = 'low';
      riskReason = `Workspace mutation via ${toolName}`;
    }

    // 4. Evaluate approval policy (eliminates prompt fatigue in balanced mode)
    if (approvalPolicy === 'strict' && (WRITE_TOOLS.has(toolName) || EXTERNAL_BRIDGE_TOOLS.has(toolName))) {
      return {
        allowed: true,
        needsApproval: true,
        riskLevel: riskLevel === 'low' ? 'medium' : riskLevel,
        reason: riskReason || `Strict approval policy requires confirmation for ${toolName}.`,
      };
    }

    if (approvalPolicy === 'balanced') {
      if (riskLevel === 'high' || riskLevel === 'medium') {
        return {
          allowed: true,
          needsApproval: true,
          riskLevel,
          reason: riskReason || `Balanced policy requires approval for ${riskLevel}-risk action ${toolName}.`,
        };
      }
      return { allowed: true, needsApproval: false, riskLevel, reason: 'Auto-approved by balanced policy' };
    }

    // autopilot: still pauses for high-risk outside full-access
    if (approvalPolicy === 'autopilot' && riskLevel === 'high' && sandboxMode !== 'full-access') {
      return {
        allowed: true,
        needsApproval: true,
        riskLevel,
        reason: `Autopilot paused for high-risk command inside ${sandboxMode}: ${riskReason}`,
      };
    }

    return { allowed: true, needsApproval: false, riskLevel, reason: 'Allowed by sandbox policy' };
  }

  createApproval({ sessionId, runId = null, kind, riskLevel = 'medium', title, details = {} }) {
    const id = `appr_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO approvals (id, session_id, run_id, kind, risk_level, title, details, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, sessionId, runId, kind, riskLevel, title, JSON.stringify(details), now);

    const record = { id, sessionId, runId, kind, riskLevel, title, details, status: 'pending', createdAt: now };
    this.kernel.emit('approval:created', record);
    return record;
  }

  resolveApproval(id, { status, note = '' }) {
    if (!['approved', 'rejected'].includes(status)) {
      throw new Error(`Invalid approval status: ${status}`);
    }
    const existing = this.db.raw.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
    if (!existing) throw new Error(`Approval not found: ${id}`);
    if (existing.status !== 'pending') {
      throw new Error(`Approval "${id}" is already ${existing.status} and cannot be resolved again`);
    }

    const now = new Date().toISOString();
    const res = this.db.raw.prepare(`
      UPDATE approvals SET status = ?, decision_note = ?, resolved_at = ? WHERE id = ? AND status = 'pending'
    `).run(status, note, now, id);
    if (res.changes !== 1) {
      throw new Error(`Approval "${id}" could not be resolved (concurrent state change)`);
    }

    const updated = {
      id: existing.id,
      sessionId: existing.session_id,
      runId: existing.run_id,
      kind: existing.kind,
      riskLevel: existing.risk_level,
      title: existing.title,
      details: safeParseJson(existing.details, {}),
      status,
      decisionNote: note,
      resolvedAt: now,
    };
    this.kernel.emit('approval:resolved', updated);
    return updated;
  }

  listApprovals({ sessionId = null, status = null } = {}) {
    const clauses = [];
    const params = [];
    if (sessionId) {
      clauses.push('session_id = ?');
      params.push(sessionId);
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.raw
      .prepare(`SELECT * FROM approvals ${where} ORDER BY created_at DESC LIMIT 200`)
      .all(...params)
      .map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        runId: r.run_id,
        kind: r.kind,
        riskLevel: r.risk_level,
        title: r.title,
        details: safeParseJson(r.details, {}),
        status: r.status,
        decisionNote: r.decision_note,
        createdAt: r.created_at,
        resolvedAt: r.resolved_at,
      }));
  }
}
