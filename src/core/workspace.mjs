import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'data', '.next', 'dist', 'build', '.cache', '__pycache__']);
const MAX_COPY_FILES = 250;
const MAX_COPY_FILE_BYTES = 512 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_DIFF_LINES = 5000;
const MAX_MYERS_EDITS = 800;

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
        // Walk up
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

function hashBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

/**
 * Real Workspace Isolation & Multi-Hunk Unified Diff Engine.
 * Supports:
 *  - `inherit`: operates directly in the session workspace
 *  - `branch`: creates an isolated sandbox copy, tracks exact binary-safe file diffs,
 *              and allows one-click review & apply-back or discard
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
    const resolvedSrc = path.resolve(srcRoot);
    if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isDirectory()) return manifest;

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
        if (entry.isSymbolicLink()) continue;
        const srcFull = path.join(srcDir, entry.name);
        if (!isContainedPath(resolvedSrc, srcFull)) continue;
        const dstFull = path.join(dstDir, entry.name);

        if (entry.isDirectory()) {
          walk(srcFull, dstFull);
        } else if (entry.isFile()) {
          try {
            const stat = fs.statSync(srcFull);
            if (stat.size <= MAX_COPY_FILE_BYTES) {
              const rel = path.relative(resolvedSrc, srcFull).replace(/\\/g, '/');
              const buf = fs.readFileSync(srcFull);
              fs.writeFileSync(dstFull, buf);
              const binary = isBinaryBuffer(buf);
              manifest[rel] = {
                hash: hashBuffer(buf),
                binary,
                size: buf.length,
                content: binary ? buf.toString('base64') : buf.toString('utf8'),
              };
              count++;
            }
          } catch {
            // Skip unreadable files
          }
        }
      }
    };
    walk(resolvedSrc, dstRoot);
    return manifest;
  }

  snapshotDirectory(rootDir) {
    const manifest = {};
    let count = 0;
    const resolvedRoot = path.resolve(rootDir);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) return manifest;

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
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (!isContainedPath(resolvedRoot, full)) continue;

        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            const stat = fs.statSync(full);
            if (stat.size <= MAX_COPY_FILE_BYTES) {
              const rel = path.relative(resolvedRoot, full).replace(/\\/g, '/');
              const buf = fs.readFileSync(full);
              const binary = isBinaryBuffer(buf);
              manifest[rel] = {
                hash: hashBuffer(buf),
                binary,
                size: buf.length,
                content: binary ? buf.toString('base64') : buf.toString('utf8'),
              };
              count++;
            }
          } catch {
            // ignore unreadable
          }
        }
      }
    };
    walk(resolvedRoot);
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
        if (a.binary) {
          files.push({
            path: rel,
            status: 'added',
            binary: true,
            size: a.size,
            baseHash: null,
            afterHash: a.hash,
            added: 0,
            removed: 0,
            unified: `--- /dev/null\n+++ b/${rel}\nBinary file added (${a.size} bytes)`,
            newContentBase64: a.content,
          });
        } else {
          const lines = a.content.split(/\r?\n/);
          totalAdded += lines.length;
          files.push({
            path: rel,
            status: 'added',
            binary: false,
            baseHash: null,
            afterHash: a.hash,
            added: lines.length,
            removed: 0,
            unified: formatAddedUnified(rel, lines),
            newContent: a.content,
          });
        }
      } else if (b && !a) {
        if (b.binary) {
          files.push({
            path: rel,
            status: 'deleted',
            binary: true,
            size: b.size,
            baseHash: b.hash,
            afterHash: null,
            added: 0,
            removed: 0,
            unified: `--- a/${rel}\n+++ /dev/null\nBinary file deleted (${b.size} bytes)`,
          });
        } else {
          const lines = b.content.split(/\r?\n/);
          totalRemoved += lines.length;
          files.push({
            path: rel,
            status: 'deleted',
            binary: false,
            baseHash: b.hash,
            afterHash: null,
            added: 0,
            removed: lines.length,
            unified: formatDeletedUnified(rel, lines),
          });
        }
      } else if (b.hash !== a.hash) {
        if (b.binary || a.binary) {
          files.push({
            path: rel,
            status: 'modified',
            binary: true,
            size: a.size,
            baseHash: b.hash,
            afterHash: a.hash,
            added: 0,
            removed: 0,
            unified: `--- a/${rel}\n+++ b/${rel}\nBinary files differ (${b.size ?? '?'} -> ${a.size ?? '?'} bytes)`,
            ...(a.binary ? { newContentBase64: a.content } : { newContent: a.content }),
          });
        } else {
          const d = computeLineDiff(rel, b.content, a.content);
          totalAdded += d.added;
          totalRemoved += d.removed;
          files.push({
            path: rel,
            status: 'modified',
            binary: false,
            baseHash: b.hash,
            afterHash: a.hash,
            added: d.added,
            removed: d.removed,
            unified: d.unified,
            truncated: Boolean(d.truncated),
            newContent: a.content,
          });
        }
      }
    }

    return {
      changedCount: files.length,
      totalAdded,
      totalRemoved,
      files,
    };
  }

  applyDiffToBase(diff, basePath, { checkConflicts = true, strictConflicts = false } = {}) {
    const resolvedBase = path.resolve(basePath);
    const applied = [];
    const conflicts = [];

    for (const f of diff?.files || []) {
      const target = path.resolve(resolvedBase, f.path);
      if (!isContainedPath(resolvedBase, target)) continue;

      if (checkConflicts && f.baseHash && fs.existsSync(target) && fs.statSync(target).isFile()) {
        try {
          const currentBuf = fs.readFileSync(target);
          const currentHash = hashBuffer(currentBuf);
          if (currentHash !== f.baseHash && currentHash !== f.afterHash) {
            conflicts.push({
              path: f.path,
              expectedHash: f.baseHash,
              actualHash: currentHash,
              skipped: strictConflicts,
            });
            if (strictConflicts) continue;
          }
        } catch {
          // Proceed cautiously if unreadable
        }
      }

      if (f.status === 'deleted') {
        if (fs.existsSync(target)) fs.unlinkSync(target);
        applied.push({ path: f.path, action: 'deleted', binary: Boolean(f.binary) });
      } else if (f.binary && f.newContentBase64 !== undefined) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(f.newContentBase64, 'base64'));
        applied.push({ path: f.path, action: f.status, binary: true });
      } else if (f.newContent !== undefined) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.newContent, 'utf8');
        applied.push({ path: f.path, action: f.status, binary: false });
      }
    }

    return { basePath: resolvedBase, appliedCount: applied.length, applied, conflicts };
  }

  discardBranch(activePath) {
    if (!activePath) return { discarded: false };
    const resolved = path.resolve(activePath);
    const safeRoot = path.resolve(this.baseSandboxDir);
    const normResolved = normalizeForCompare(resolved);
    const normSafeRoot = normalizeForCompare(safeRoot);
    if (!normResolved.startsWith(normSafeRoot + path.sep)) {
      throw new Error('Refusing to delete directory outside branch sandbox root');
    }
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    return { discarded: true, path: resolved };
  }

  /**
   * Remove stale temporary branch directories older than `maxAgeMs`.
   */
  cleanupStaleBranches(maxAgeMs = 24 * 3600 * 1000) {
    const safeRoot = path.resolve(this.baseSandboxDir);
    const removed = [];
    if (!fs.existsSync(safeRoot)) return { removedCount: 0, removed };

    const cutoff = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
    let sessionDirs = [];
    try {
      sessionDirs = fs.readdirSync(safeRoot, { withFileTypes: true });
    } catch {
      return { removedCount: 0, removed };
    }

    for (const sEntry of sessionDirs) {
      if (!sEntry.isDirectory()) continue;
      const sPath = path.join(safeRoot, sEntry.name);
      let branches = [];
      try {
        branches = fs.readdirSync(sPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const bEntry of branches) {
        const bPath = path.join(sPath, bEntry.name);
        try {
          const stat = fs.statSync(bPath);
          if (stat.mtimeMs < cutoff) {
            fs.rmSync(bPath, { recursive: true, force: true });
            removed.push(bPath);
          }
        } catch {
          // ignore
        }
      }

      try {
        const remaining = fs.readdirSync(sPath);
        if (remaining.length === 0) {
          fs.rmSync(sPath, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }

    return { removedCount: removed.length, removed };
  }
}

function formatAddedUnified(rel, lines) {
  const capped = lines.slice(0, 200);
  const suffix = lines.length > 200 ? [`... (${lines.length - 200} more lines truncated)`] : [];
  return [`--- /dev/null`, `+++ b/${rel}`, `@@ -0,0 +1,${capped.length} @@`, ...capped.map((l) => `+${l}`), ...suffix].join('\n');
}

function formatDeletedUnified(rel, lines) {
  const capped = lines.slice(0, 200);
  const suffix = lines.length > 200 ? [`... (${lines.length - 200} more lines truncated)`] : [];
  return [`--- a/${rel}`, `+++ /dev/null`, `@@ -1,${capped.length} +0,0 @@`, ...capped.map((l) => `-${l}`), ...suffix].join('\n');
}

/**
 * Multi-hunk Myers / LCS unified line diff.
 * Works cleanly on files up to 5000 lines; falls back to bounded block diff for huge files.
 */
function computeLineDiff(rel, oldText, newText) {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const header = [`--- a/${rel}`, `+++ b/${rel}`];
  if (start > endA && start > endB) {
    return { added: 0, removed: 0, unified: header.join('\n'), truncated: false };
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return buildBlockDiff(header, a, b, start, endA, endB, true);
  }

  const myersOps = computeMyersOps(midA, midB, start);
  if (!myersOps) {
    return buildBlockDiff(header, a, b, start, endA, endB, true);
  }

  // Build full op stream with surrounding unchanged lines (only keeping context needed)
  const fullOps = [];
  const ctxLines = 3;
  const prefixStart = Math.max(0, start - ctxLines);
  for (let i = prefixStart; i < start; i++) {
    fullOps.push({ type: 'eq', line: a[i], oldLine: i + 1, newLine: i + 1 });
  }
  for (const op of myersOps) {
    fullOps.push(op);
  }
  const suffixEnd = Math.min(a.length - 1, endA + ctxLines);
  for (let i = endA + 1, j = endB + 1; i <= suffixEnd; i++, j++) {
    fullOps.push({ type: 'eq', line: a[i], oldLine: i + 1, newLine: j + 1 });
  }

  // Partition into multi-hunk unified diff clusters with 3 lines of context
  const changedIndices = [];
  let added = 0;
  let removed = 0;
  for (let idx = 0; idx < fullOps.length; idx++) {
    if (fullOps[idx].type !== 'eq') {
      changedIndices.push(idx);
      if (fullOps[idx].type === 'add') added++;
      else removed++;
    }
  }

  const hunks = [];
  let hunkStart = Math.max(0, changedIndices[0] - ctxLines);
  let hunkEnd = Math.min(fullOps.length - 1, changedIndices[0] + ctxLines);

  for (let i = 1; i < changedIndices.length; i++) {
    const idx = changedIndices[i];
    const nextStart = Math.max(0, idx - ctxLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.min(fullOps.length - 1, idx + ctxLines);
    } else {
      hunks.push([hunkStart, hunkEnd]);
      hunkStart = nextStart;
      hunkEnd = Math.min(fullOps.length - 1, idx + ctxLines);
    }
  }
  hunks.push([hunkStart, hunkEnd]);

  const out = [...header];
  for (const [hs, he] of hunks) {
    const slice = fullOps.slice(hs, he + 1);
    let oldCount = 0;
    let newCount = 0;
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    const body = [];
    for (const op of slice) {
      if (op.type === 'eq') {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.type === 'del') {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return { added, removed, unified: out.join('\n'), truncated: false };
}

function computeMyersOps(midA, midB, offsetLine) {
  const n = midA.length;
  const m = midB.length;
  const maxD = Math.min(n + m, MAX_MYERS_EDITS);
  const offset = maxD + 1;
  const size = 2 * maxD + 3;
  const v = new Int32Array(size);
  v.fill(-1);
  v[1 + offset] = 0;
  const trace = [];
  let found = false;

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    if (found) break;
  }

  if (!found) return null;

  const ops = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    if (d === 0) {
      while (x > 0 && y > 0) {
        ops.push({ type: 'eq', line: midA[x - 1], oldLine: offsetLine + x, newLine: offsetLine + y });
        x--;
        y--;
      }
      break;
    }
    const prevV = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prevV[k - 1 + offset] < prevV[k + 1 + offset])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push({ type: 'eq', line: midA[x - 1], oldLine: offsetLine + x, newLine: offsetLine + y });
      x--;
      y--;
    }

    if (x === prevX) {
      ops.push({ type: 'add', line: midB[y - 1], oldLine: offsetLine + x + 1, newLine: offsetLine + y });
      y--;
    } else {
      ops.push({ type: 'del', line: midA[x - 1], oldLine: offsetLine + x, newLine: offsetLine + y + 1 });
      x--;
    }
  }

  ops.reverse();
  return ops;
}

function buildBlockDiff(header, a, b, start, endA, endB, truncated) {
  const maxBlockLines = 200;
  const ctxStart = Math.max(0, start - 3);
  const ctxEndA = Math.min(a.length - 1, endA + 3);
  const out = [...header];
  if (truncated) {
    out.push(`@@ [diff fallback: bounded block view, file has ${a.length}/${b.length} lines] @@`);
  }
  out.push(`@@ -${ctxStart + 1},${Math.max(0, endA - ctxStart + 1)} +${ctxStart + 1},${Math.max(0, endB - ctxStart + 1)} @@`);

  for (let i = ctxStart; i < start; i++) out.push(` ${a[i]}`);
  const removed = Math.max(0, endA - start + 1);
  const added = Math.max(0, endB - start + 1);
  const delLimit = Math.min(endA, start + maxBlockLines - 1);
  for (let i = start; i <= delLimit; i++) out.push(`-${a[i]}`);
  if (removed > maxBlockLines) out.push(`-... (${removed - maxBlockLines} more removed lines truncated)`);
  const addLimit = Math.min(endB, start + maxBlockLines - 1);
  for (let i = start; i <= addLimit; i++) out.push(`+${b[i]}`);
  if (added > maxBlockLines) out.push(`+... (${added - maxBlockLines} more added lines truncated)`);
  for (let i = endA + 1; i <= ctxEndA; i++) out.push(` ${a[i]}`);

  return { added, removed, unified: out.join('\n'), truncated };
}
