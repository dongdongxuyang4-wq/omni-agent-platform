import path from 'node:path';
import crypto from 'node:crypto';

const HIGH_RISK_PATTERNS = [
  /\brm\s+(-rf|-fr|--recursive)\b/i,
  /\brmdir\s+\/s\b/i,
  /\bRemove-Item\b.*-Recurse/i,
  /\bgit\s+push\s+.*--force\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bdrop\s+table\b/i,
  /\btruncate\s+table\b/i,
  /\bformat\s+[a-z]:/i,
  /\bcurl\b.*\|\s*(sh|bash|powershell)/i,
  /\bInvoke-WebRequest\b.*\|\s*iex/i,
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
]);

/**
 * Codex-inspired 3-tier Sandbox Policy Engine + Balanced Approval Manager.
 * Fixes DeepSeek Harness's weak default boundary AND Antigravity's over-cautious prompt fatigue:
 *  - read-only: only inspection tools, zero filesystem mutation or shell side-effects.
 *  - workspace-write: safe edits strictly confined to workspace root; dangerous shell cmds require approval.
 *  - full-access: full capabilities with explicit audit logging; still flags catastrophic patterns unless auto-all.
 * Approval policies:
 *  - strict: asks approval on all writes/commands
 *  - balanced (default): auto-approves safe workspace edits & read/test commands; gates high-risk actions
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
    // 1. Check path traversal containment for file tools
    if (args && (args.path || args.filePath || args.targetPath)) {
      const candidate = args.path || args.filePath || args.targetPath;
      const root = path.resolve(workspacePath || process.cwd());
      const resolved = path.resolve(root, candidate);
      const inside = resolved === root || resolved.startsWith(root + path.sep);
      if (!inside && sandboxMode !== 'full-access') {
        return {
          allowed: false,
          needsApproval: false,
          riskLevel: 'high',
          reason: `Path traversal blocked by ${sandboxMode} sandbox: "${candidate}" resolves outside workspace root.`,
        };
      }
    }

    // 2. Enforce Codex-style read-only tier
    if (sandboxMode === 'read-only' && WRITE_TOOLS.has(toolName)) {
      return {
        allowed: false,
        needsApproval: false,
        riskLevel: 'high',
        reason: `Tool "${toolName}" is blocked in read-only sandbox mode.`,
      };
    }

    // 3. Classify shell command risk
    let riskLevel = 'low';
    let riskReason = '';
    if (toolName === 'run_shell') {
      const cmd = String(args.command || '');
      if (HIGH_RISK_PATTERNS.some((re) => re.test(cmd))) {
        riskLevel = 'high';
        riskReason = `Potentially destructive shell command detected: ${cmd.slice(0, 120)}`;
      } else if (MEDIUM_RISK_PATTERNS.some((re) => re.test(cmd))) {
        riskLevel = 'medium';
        riskReason = `External/state-mutating command detected: ${cmd.slice(0, 120)}`;
      }
    } else if (toolName === 'delete_file') {
      riskLevel = 'medium';
      riskReason = `Deleting file: ${args.path || args.filePath}`;
    } else if (WRITE_TOOLS.has(toolName)) {
      riskLevel = 'low';
      riskReason = `Workspace mutation via ${toolName}`;
    }

    // 4. Evaluate approval policy (eliminates prompt fatigue in balanced mode)
    if (approvalPolicy === 'strict' && WRITE_TOOLS.has(toolName)) {
      return {
        allowed: true,
        needsApproval: true,
        riskLevel: riskLevel === 'low' ? 'medium' : riskLevel,
        reason: riskReason || `Strict approval policy requires confirmation for ${toolName}.`,
      };
    }

    if (approvalPolicy === 'balanced') {
      if (riskLevel === 'high' || (riskLevel === 'medium' && toolName === 'delete_file')) {
        return {
          allowed: true,
          needsApproval: true,
          riskLevel,
          reason: riskReason,
        };
      }
      return { allowed: true, needsApproval: false, riskLevel, reason: 'Auto-approved by balanced policy' };
    }

    // autopilot: still blocks high-risk outside full-access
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

    const now = new Date().toISOString();
    this.db.raw.prepare(`
      UPDATE approvals SET status = ?, decision_note = ?, resolved_at = ? WHERE id = ?
    `).run(status, note, now, id);

    const updated = {
      id: existing.id,
      sessionId: existing.session_id,
      runId: existing.run_id,
      kind: existing.kind,
      riskLevel: existing.risk_level,
      title: existing.title,
      details: JSON.parse(existing.details || '{}'),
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
        details: JSON.parse(r.details || '{}'),
        status: r.status,
        decisionNote: r.decision_note,
        createdAt: r.created_at,
        resolvedAt: r.resolved_at,
      }));
  }
}
