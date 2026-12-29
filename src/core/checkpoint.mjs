import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'data', '.next', 'dist', 'build', '.cache']);
const MAX_SNAPSHOT_FILE_BYTES = 200 * 1024;
const MAX_SNAPSHOT_FILES = 120;

/**
 * Grok-Build-inspired Workspace Checkpointing & Instant Rewind Manager.
 * Captures lightweight content-addressed workspace file snapshots before risky steps
 * and allows one-click rollback / rewind to any checkpoint.
 */
export class CheckpointManager {
  constructor(db, kernel, trajectory) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
  }

  capture({ sessionId, label, description = '', workspacePath, trajectoryEventId = null }) {
    const resolvedRoot = path.resolve(workspacePath);
    const files = {};
    let fileCount = 0;

    if (fs.existsSync(resolvedRoot) && fs.statSync(resolvedRoot).isDirectory()) {
      const walk = (dir) => {
        if (fileCount >= MAX_SNAPSHOT_FILES) return;
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (fileCount >= MAX_SNAPSHOT_FILES) break;
          if (IGNORED_DIRS.has(entry.name)) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile()) {
            try {
              const stat = fs.statSync(full);
              if (stat.size <= MAX_SNAPSHOT_FILE_BYTES) {
                const rel = path.relative(resolvedRoot, full).replace(/\\/g, '/');
                const content = fs.readFileSync(full, 'utf8');
                const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
                files[rel] = { hash, size: stat.size, content };
                fileCount++;
              }
            } catch {
              // Skip unreadable/binary files safely
            }
          }
        }
      };
      walk(resolvedRoot);
    }

    const id = `ckpt_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const snapshot = {
      root: resolvedRoot,
      fileCount,
      files,
    };

    this.db.raw.prepare(`
      INSERT INTO checkpoints (id, session_id, label, description, workspace_path, snapshot_json, trajectory_event_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, sessionId, label, description, resolvedRoot, JSON.stringify(snapshot), trajectoryEventId, now);

    const record = { id, sessionId, label, description, workspacePath: resolvedRoot, fileCount, trajectoryEventId, createdAt: now };
    this.trajectory.append({
      sessionId,
      eventType: 'checkpoint_created',
      actor: 'checkpoint-manager',
      summary: `Checkpoint "${label}" created (${fileCount} files snapshotted)`,
      payload: { checkpointId: id, fileCount, label },
    });
    this.kernel.runHook('on_checkpoint', { action: 'capture', checkpoint: record });
    return record;
  }

  list(sessionId) {
    return this.db.raw
      .prepare('SELECT id, session_id, label, description, workspace_path, snapshot_json, trajectory_event_id, created_at FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC')
      .all(sessionId)
      .map((r) => {
        let fileCount = 0;
        try {
          fileCount = JSON.parse(r.snapshot_json).fileCount || 0;
        } catch {
          fileCount = 0;
        }
        return {
          id: r.id,
          sessionId: r.session_id,
          label: r.label,
          description: r.description,
          workspacePath: r.workspace_path,
          fileCount,
          trajectoryEventId: r.trajectory_event_id,
          createdAt: r.created_at,
        };
      });
  }

  restore(checkpointId, { dryRun = false } = {}) {
    const row = this.db.raw.prepare('SELECT * FROM checkpoints WHERE id = ?').get(checkpointId);
    if (!row) throw new Error(`Checkpoint not found: ${checkpointId}`);

    const snapshot = JSON.parse(row.snapshot_json);
    const root = path.resolve(snapshot.root);
    const restored = [];

    for (const [rel, meta] of Object.entries(snapshot.files || {})) {
      const target = path.resolve(root, rel);
      if (!target.startsWith(root + path.sep) && target !== root) continue;
      if (!dryRun) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, meta.content, 'utf8');
      }
      restored.push(rel);
    }

    if (!dryRun) {
      this.trajectory.append({
        sessionId: row.session_id,
        eventType: 'checkpoint_restored',
        actor: 'checkpoint-manager',
        summary: `Rewound workspace to checkpoint "${row.label}" (${restored.length} files restored)`,
        payload: { checkpointId, label: row.label, restoredCount: restored.length },
      });
    }

    return {
      checkpointId,
      label: row.label,
      workspacePath: root,
      dryRun,
      restoredFiles: restored,
      restoredCount: restored.length,
    };
  }
}
