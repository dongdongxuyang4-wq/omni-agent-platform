import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'data', '.next', 'dist', 'build', '.cache']);
const MAX_SNAPSHOT_FILE_BYTES = 200 * 1024;
const MAX_SNAPSHOT_FILES = 120;
const BINARY_PROBE_BYTES = 8192;

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realpathDeepestAncestor(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cursor = abs;

  while (true) {
    if (fs.existsSync(cursor)) {
      try {
        const real = fs.realpathSync(cursor);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch {
        // Continue walking up if lstat/realpath fails
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    tail.push(path.basename(cursor));
    cursor = parent;
  }
}

function isContainedPath(rootDir, targetPath) {
  const realRoot = normalizeForCompare(realpathDeepestAncestor(rootDir));
  const realTarget = normalizeForCompare(realpathDeepestAncestor(targetPath));
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

function isBinaryBuffer(buf) {
  if (!buf || buf.length === 0) return false;
  return buf.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

/**
 * Grok-Build-inspired Workspace Checkpointing & Instant Rewind Manager.
 * Captures lightweight binary-safe content-addressed workspace file snapshots
 * and allows one-click rollback / rewind (including removing post-checkpoint files).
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
    let truncated = false;

    if (fs.existsSync(resolvedRoot) && fs.statSync(resolvedRoot).isDirectory()) {
      const walk = (dir) => {
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (!isContainedPath(resolvedRoot, full)) continue;

          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile()) {
            if (fileCount >= MAX_SNAPSHOT_FILES) {
              truncated = true;
              return;
            }
            try {
              const stat = fs.statSync(full);
              if (stat.size <= MAX_SNAPSHOT_FILE_BYTES) {
                const rel = path.relative(resolvedRoot, full).replace(/\\/g, '/');
                const buf = fs.readFileSync(full);
                const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
                if (isBinaryBuffer(buf)) {
                  files[rel] = {
                    hash,
                    size: stat.size,
                    encoding: 'base64',
                    data: buf.toString('base64'),
                  };
                } else {
                  files[rel] = {
                    hash,
                    size: stat.size,
                    encoding: 'utf8',
                    content: buf.toString('utf8'),
                  };
                }
                fileCount++;
              }
            } catch {
              // Skip unreadable files safely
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
      truncated,
      files,
    };

    this.db.raw.prepare(`
      INSERT INTO checkpoints (id, session_id, label, description, workspace_path, snapshot_json, file_count, trajectory_event_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, sessionId, label, description, resolvedRoot, JSON.stringify(snapshot), fileCount, trajectoryEventId, now);

    let effectiveEventId = trajectoryEventId;
    const ev = this.trajectory.append({
      sessionId,
      eventType: 'checkpoint_created',
      actor: 'checkpoint-manager',
      summary: `Checkpoint "${label}" created (${fileCount} files snapshotted${truncated ? ', truncated' : ''})`,
      payload: { checkpointId: id, fileCount, truncated, label },
    });

    if (!effectiveEventId && ev?.id) {
      effectiveEventId = ev.id;
      this.db.raw.prepare('UPDATE checkpoints SET trajectory_event_id = ? WHERE id = ?').run(ev.id, id);
    }

    const record = {
      id,
      sessionId,
      label,
      description,
      workspacePath: resolvedRoot,
      fileCount,
      truncated,
      trajectoryEventId: effectiveEventId,
      createdAt: now,
    };

    if (this.kernel && typeof this.kernel.runHook === 'function') {
      Promise.resolve(this.kernel.runHook('on_checkpoint', { action: 'capture', checkpoint: record })).catch(() => {});
    }
    return record;
  }

  list(sessionId) {
    const rows = this.db.raw
      .prepare(
        'SELECT id, session_id, label, description, workspace_path, file_count, trajectory_event_id, created_at FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC'
      )
      .all(sessionId);

    return rows.map((r) => {
      let fileCount = Number(r.file_count || 0);
      // Graceful fallback only for legacy rows migrated before file_count was stored
      if (fileCount === 0) {
        const legacy = this.db.raw
          .prepare('SELECT snapshot_json FROM checkpoints WHERE id = ?')
          .get(r.id);
        if (legacy?.snapshot_json) {
          try {
            const parsed = JSON.parse(legacy.snapshot_json);
            fileCount = Number(parsed.fileCount ?? Object.keys(parsed.files || {}).length) || 0;
            if (fileCount > 0) {
              this.db.raw.prepare('UPDATE checkpoints SET file_count = ? WHERE id = ?').run(fileCount, r.id);
            }
          } catch {
            fileCount = 0;
          }
        }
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
    const snapshotFiles = snapshot.files || {};
    const snapshotKeySet = new Set(Object.keys(snapshotFiles).map((k) => k.replace(/\\/g, '/')));
    const restored = [];
    const deleted = [];

    // 1. Delete files created after the checkpoint (respecting ignore list & symlink containment)
    if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
      const scanForRemoval = (dir) => {
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const full = path.join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (!isContainedPath(root, full)) continue;

          if (entry.isDirectory()) {
            scanForRemoval(full);
          } else if (entry.isFile()) {
            const rel = path.relative(root, full).replace(/\\/g, '/');
            if (!snapshotKeySet.has(rel)) {
              if (!dryRun) {
                try {
                  fs.unlinkSync(full);
                } catch {
                  continue;
                }
              }
              deleted.push(rel);
            }
          }
        }
      };
      scanForRemoval(root);
    }

    // 2. Restore snapshot files (binary-safe + legacy UTF-8/string entries)
    for (const [rawRel, meta] of Object.entries(snapshotFiles)) {
      const rel = rawRel.replace(/\\/g, '/');
      const target = path.resolve(root, rel);
      if (!isContainedPath(root, target)) continue;
      if (!dryRun) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (typeof meta === 'string') {
          fs.writeFileSync(target, meta, 'utf8');
        } else if (meta && meta.encoding === 'base64') {
          fs.writeFileSync(target, Buffer.from(meta.data ?? meta.content ?? '', 'base64'));
        } else {
          fs.writeFileSync(target, meta?.content ?? meta?.data ?? '', 'utf8');
        }
      }
      restored.push(rel);
    }

    if (!dryRun) {
      this.trajectory.append({
        sessionId: row.session_id,
        eventType: 'checkpoint_restored',
        actor: 'checkpoint-manager',
        summary: `Rewound workspace to checkpoint "${row.label}" (${restored.length} restored, ${deleted.length} removed)`,
        payload: { checkpointId, label: row.label, restoredCount: restored.length, deletedCount: deleted.length },
      });
    }

    return {
      checkpointId,
      label: row.label,
      workspacePath: root,
      dryRun,
      restoredFiles: restored,
      restoredCount: restored.length,
      deletedFiles: deleted,
      deletedCount: deleted.length,
    };
  }
}
