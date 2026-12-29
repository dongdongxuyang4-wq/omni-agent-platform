import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'data', '.next', 'dist', 'build', '.cache', '__pycache__']);
const MAX_COPY_FILES = 250;
const MAX_COPY_FILE_BYTES = 512 * 1024;

/**
 * Real Workspace Isolation & Unified Diff Engine.
 * Supports:
 *  - `inherit`: operates directly in the session workspace
 *  - `branch`: creates an isolated sandbox copy, tracks exact file diffs, and allows
 *              one-click review & apply-back or discard (works even without `git`!)
 *  - `share`: lightweight shared sandbox metadata view pointing at the same root
 */
export class WorkspaceManager {
  constructor(baseSandboxDir = null) {
    this.baseSandboxDir = baseSandboxDir || path.join(os.tmpdir(), 'omni-agent-branches');
  }

  prepareWorkspace({ sessionId, runId, basePath, workspaceMode = 'inherit' }) {
    const resolvedBase = path.resolve(basePath || process.cwd());
    if (workspaceMode !== 'branch') {
      return {
        mode: workspaceMode,
        basePath: resolvedBase,
        activePath: resolvedBase,
        isolated: false,
        baseline: this.snapshotDirectory(resolvedBase),
      };
    }

    const branchDir = path.join(this.baseSandboxDir, sessionId, runId || crypto.randomUUID().slice(0, 8));
    fs.mkdirSync(branchDir, { recursive: true });
    const baseline = this.copyDirectory(resolvedBase, branchDir);

    return {
      mode: 'branch',
      basePath: resolvedBase,
      activePath: branchDir,
      isolated: true,
      baseline,
    };
  }

  copyDirectory(srcRoot, dstRoot) {
    const manifest = {};
    let count = 0;
    if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) return manifest;

    const walk = (srcDir, dstDir) => {
      if (count >= MAX_COPY_FILES) return;
      let entries = [];
      try {
        entries = fs.readdirSync(srcDir, { withFileTypes: true });
      } catch {
        return;
      }
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of entries) {
        if (count >= MAX_COPY_FILES) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const srcFull = path.join(srcDir, entry.name);
        const dstFull = path.join(dstDir, entry.name);
        if (entry.isDirectory()) {
          walk(srcFull, dstFull);
        } else if (entry.isFile()) {
          try {
            const stat = fs.statSync(srcFull);
            if (stat.size <= MAX_COPY_FILE_BYTES) {
              const rel = path.relative(srcRoot, srcFull).replace(/\\/g, '/');
              const buf = fs.readFileSync(srcFull);
              fs.writeFileSync(dstFull, buf);
              manifest[rel] = {
                hash: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
                content: buf.toString('utf8'),
              };
              count++;
            }
          } catch {
            // Skip unreadable files
          }
        }
      }
    };
    walk(srcRoot, dstRoot);
    return manifest;
  }

  snapshotDirectory(rootDir) {
    const manifest = {};
    let count = 0;
    if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) return manifest;

    const walk = (dir) => {
      if (count >= MAX_COPY_FILES) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (count >= MAX_COPY_FILES) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            const stat = fs.statSync(full);
            if (stat.size <= MAX_COPY_FILE_BYTES) {
              const rel = path.relative(rootDir, full).replace(/\\/g, '/');
              const content = fs.readFileSync(full, 'utf8');
              manifest[rel] = {
                hash: crypto.createHash('sha256').update(content).digest('hex').slice(0, 16),
                content,
              };
              count++;
            }
          } catch {
            // ignore
          }
        }
      }
    };
    walk(rootDir);
    return manifest;
  }

  computeDiff(baseline, currentDir) {
    const after = this.snapshotDirectory(currentDir);
    const allKeys = new Set([...Object.keys(baseline || {}), ...Object.keys(after)]);
    const files = [];
    let totalAdded = 0;
    let totalRemoved = 0;

    for (const rel of [...allKeys].sort()) {
      const b = baseline?.[rel];
      const a = after[rel];
      if (!b && a) {
        const lines = a.content.split(/\r?\n/);
        totalAdded += lines.length;
        files.push({
          path: rel,
          status: 'added',
          added: lines.length,
          removed: 0,
          unified: formatAddedUnified(rel, lines),
          newContent: a.content,
        });
      } else if (b && !a) {
        const lines = b.content.split(/\r?\n/);
        totalRemoved += lines.length;
        files.push({
          path: rel,
          status: 'deleted',
          added: 0,
          removed: lines.length,
          unified: formatDeletedUnified(rel, lines),
        });
      } else if (b.hash !== a.hash) {
        const d = computeLineDiff(rel, b.content, a.content);
        totalAdded += d.added;
        totalRemoved += d.removed;
        files.push({
          path: rel,
          status: 'modified',
          added: d.added,
          removed: d.removed,
          unified: d.unified,
          newContent: a.content,
        });
      }
    }

    return {
      changedCount: files.length,
      totalAdded,
      totalRemoved,
      files,
    };
  }

  applyDiffToBase(diff, basePath) {
    const resolvedBase = path.resolve(basePath);
    const applied = [];
    for (const f of diff?.files || []) {
      const target = path.resolve(resolvedBase, f.path);
      if (!target.startsWith(resolvedBase + path.sep) && target !== resolvedBase) continue;
      if (f.status === 'deleted') {
        if (fs.existsSync(target)) fs.unlinkSync(target);
        applied.push({ path: f.path, action: 'deleted' });
      } else if (f.newContent !== undefined) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.newContent, 'utf8');
        applied.push({ path: f.path, action: f.status });
      }
    }
    return { basePath: resolvedBase, appliedCount: applied.length, applied };
  }

  discardBranch(activePath) {
    if (!activePath) return { discarded: false };
    const resolved = path.resolve(activePath);
    const safeRoot = path.resolve(this.baseSandboxDir);
    if (!resolved.startsWith(safeRoot + path.sep)) {
      throw new Error('Refusing to delete directory outside branch sandbox root');
    }
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    return { discarded: true, path: resolved };
  }
}

function formatAddedUnified(rel, lines) {
  const capped = lines.slice(0, 120);
  return [`--- /dev/null`, `+++ b/${rel}`, `@@ -0,0 +1,${capped.length} @@`, ...capped.map((l) => `+${l}`)].join('\n');
}

function formatDeletedUnified(rel, lines) {
  const capped = lines.slice(0, 120);
  return [`--- a/${rel}`, `+++ /dev/null`, `@@ -1,${capped.length} +0,0 @@`, ...capped.map((l) => `-${l}`)].join('\n');
}

function computeLineDiff(rel, oldText, newText) {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  const maxLines = 220;
  const aSlice = a.slice(0, maxLines);
  const bSlice = b.slice(0, maxLines);

  // Trim common prefix & suffix for fast readable unified diff
  let start = 0;
  while (start < aSlice.length && start < bSlice.length && aSlice[start] === bSlice[start]) start++;
  let endA = aSlice.length - 1;
  let endB = bSlice.length - 1;
  while (endA >= start && endB >= start && aSlice[endA] === bSlice[endB]) {
    endA--;
    endB--;
  }

  const out = [`--- a/${rel}`, `+++ b/${rel}`];
  const ctxStart = Math.max(0, start - 2);
  const ctxEndA = Math.min(aSlice.length - 1, endA + 2);
  const ctxEndB = Math.min(bSlice.length - 1, endB + 2);
  out.push(`@@ -${ctxStart + 1},${Math.max(0, ctxEndA - ctxStart + 1)} +${ctxStart + 1},${Math.max(0, ctxEndB - ctxStart + 1)} @@`);

  for (let i = ctxStart; i < start; i++) out.push(` ${aSlice[i]}`);
  let removed = 0;
  for (let i = start; i <= endA; i++) {
    out.push(`-${aSlice[i]}`);
    removed++;
  }
  let added = 0;
  for (let i = start; i <= endB; i++) {
    out.push(`+${bSlice[i]}`);
    added++;
  }
  for (let i = endA + 1; i <= ctxEndA; i++) out.push(` ${aSlice[i]}`);

  return { added, removed, unified: out.join('\n') };
}
