import crypto from 'node:crypto';

/**
 * Valid long-term memory classifications for OmniAgent v7.0 Ω.
 */
export const MEMORY_KINDS = Object.freeze([
  'preference',
  'fact',
  'decision',
  'lesson',
  'snippet',
]);

const VALID_KIND_SET = new Set(MEMORY_KINDS);
const RECENCY_HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_SCOPE_CHARS = 120;
const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 8000;
const MAX_TAG_COUNT = 20;
const MAX_TAG_CHARS = 48;

const FTS_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'as', 'from', 'and',
  'or', 'not', 'but', 'if', 'then', 'that', 'this', 'it', 'its', 'into',
]);

const PREFERENCE_EN_RE = /\b(?:always|never|prefer(?:red|s)?|do\s+not|don't|must\s+not|make\s+sure|from\s+now\s+on|remember\s+to|constraint|requirement|convention|avoid\s+using|use\s+[^\n]{1,120}?\s+instead)\b/i;
const PREFERENCE_ZH_RE = /(总是|不要|禁止|偏好|必须|约定|记住|以后|统一使用|严禁|优先使用|默认使用|请勿|务必)/;
const SECURITY_RE = /\b(?:security|vulnerab\w*|xss|sqli|sql\s+injection|ssrf|csrf|cve|rce|path\s+traversal|auth\s+bypass|secret\s+leak|hardcoded\s+key|privilege\s+escalation|injection|sandbox\s+escape)\b|(安全漏洞|安全隐患|安全风险|安全发现|注入|越权|跨站|密钥泄露|路径遍历)/i;
const DECISION_RE = /\b(?:decision|verdict|architectur(?:e|al)|adr|approved|consensus|conclusion|chosen|adopted|strategy|migration\s+plan|trade[- ]?off)\b|(架构决策|决策|结论|定案|方案选择|批准|达成一致|迁移方案|权衡)/i;
const LESSON_RE = /\b(?:lesson|root\s+cause|postmortem|takeaway|pitfall|regression|gotcha|workaround|best\s+practice|fixed\s+by|cause\s+was)\b|(教训|根因|复盘|坑点|最佳实践|回归|规避|经验|修复方式)/i;

function isCjkCodePoint(code) {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
    (code >= 0xac00 && code <= 0xd7af)    // Hangul Syllables
  );
}

function clamp01(value, fallback = 0.6) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Number(Math.min(1, Math.max(0, num)).toFixed(3));
}

function normalizeScope(scope) {
  const s = String(scope ?? '').trim();
  return (s || 'global').slice(0, MAX_SCOPE_CHARS);
}

function normalizeTitle(title) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!t) throw new Error('Memory title is required');
  return t.slice(0, MAX_TITLE_CHARS);
}

function normalizeTitleKey(title) {
  return String(title ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeContent(content) {
  const c = String(content ?? '').replace(/\r\n/g, '\n').trim();
  if (!c) throw new Error('Memory content is required');
  return c.slice(0, MAX_CONTENT_CHARS);
}

function normalizeKind(kind) {
  const k = String(kind ?? 'fact').trim().toLowerCase();
  if (!VALID_KIND_SET.has(k)) {
    throw new Error(`Invalid memory kind "${kind}". Expected one of: ${MEMORY_KINDS.join(', ')}`);
  }
  return k;
}

function normalizeTags(tags) {
  if (!tags) return [];
  const raw = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(/[,，]/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const t = String(item ?? '').trim().toLowerCase().slice(0, MAX_TAG_CHARS);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_TAG_COUNT) break;
  }
  return out;
}

function mergeTags(existingTags, newTags) {
  return normalizeTags([...(existingTags || []), ...(newTags || [])]);
}

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function escapeLike(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function compactSingleLine(text, maxLen = 240) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function deriveShortTitle(text, fallback = 'Session finding', maxLen = 72) {
  const firstLine = String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/^[\s#>*\-•\d.)]+/, '').trim())
    .find((l) => l.length >= 6);
  const base = firstLine || compactSingleLine(text, maxLen) || fallback;
  const cleaned = base.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim() || fallback;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function hasCjk(text) {
  for (let i = 0; i < text.length; i++) {
    if (isCjkCodePoint(text.charCodeAt(i))) return true;
  }
  return false;
}

/**
 * Extract normalized word tokens and CJK unigrams/bigrams for hybrid relevance scoring.
 */
function tokenizeForOverlap(text) {
  const lower = String(text ?? '').toLowerCase();
  const wordTokens = new Set();
  const cjkBigrams = new Set();
  const cjkChars = new Set();

  const matches = lower.match(/[\p{L}\p{N}_.-]+/gu) || [];
  for (const m of matches) {
    if (hasCjk(m)) {
      let run = '';
      for (let i = 0; i < m.length; i++) {
        const ch = m[i];
        if (isCjkCodePoint(m.charCodeAt(i))) {
          cjkChars.add(ch);
          run += ch;
        } else {
          if (run.length >= 2) {
            for (let j = 0; j < run.length - 1; j++) {
              cjkBigrams.add(run.slice(j, j + 2));
            }
          }
          run = '';
        }
      }
      if (run.length >= 2) {
        for (let j = 0; j < run.length - 1; j++) {
          cjkBigrams.add(run.slice(j, j + 2));
        }
      }
      // Also capture embedded ASCII segments inside mixed tokens (e.g. "使用fts5检索")
      const asciiParts = m.match(/[a-z0-9_.-]+/g) || [];
      for (const p of asciiParts) {
        if (p.length >= 2 && !FTS_STOP_WORDS.has(p)) wordTokens.add(p);
      }
    } else {
      const cleaned = m.replace(/^[._-]+|[._-]+$/g, '');
      if (cleaned.length >= 1) {
        wordTokens.add(cleaned);
      }
    }
  }

  // Filter stop words only if meaningful non-stop word tokens remain
  const filteredWords = new Set();
  for (const tok of wordTokens) {
    if (!FTS_STOP_WORDS.has(tok) && tok.length >= 2) filteredWords.add(tok);
  }
  const finalWords = filteredWords.size > 0 ? filteredWords : wordTokens;

  return {
    words: finalWords,
    cjkBigrams,
    cjkChars,
  };
}

/**
 * Build a syntax-safe FTS5 MATCH expression with quoted tokens joined by OR.
 */
function buildFtsMatchQuery(query) {
  const raw = String(query ?? '').trim();
  if (!raw) return null;
  const parts = raw.match(/[\p{L}\p{N}_]+/gu) || [];
  if (parts.length === 0) return null;

  const seen = new Set();
  const terms = [];
  for (const p of parts) {
    const lower = p.toLowerCase();
    if (seen.has(lower)) continue;
    if (parts.length > 1 && FTS_STOP_WORDS.has(lower)) continue;
    // Skip very long contiguous CJK chunks because unicode61 does not segment them
    if (hasCjk(p) && p.length > 12) continue;
    seen.add(lower);
    const escaped = p.replace(/"/g, '""');
    terms.push(`"${escaped}"`);
    if (terms.length >= 16) break;
  }

  return terms.length > 0 ? terms.join(' OR ') : null;
}

/**
 * Compute lexical overlap score in [0, 1] across title, tags, content, and kind.
 */
function computeLexicalScore(query, queryTokens, memory) {
  const qLower = query.toLowerCase().trim();
  if (!qLower) return 0;

  const titleLower = memory.title.toLowerCase();
  const contentLower = memory.content.toLowerCase();
  const kindLower = memory.kind.toLowerCase();
  const tagsLower = memory.tags.join(' ').toLowerCase();

  let weightedHits = 0;
  let totalWeight = 0;

  // Word token matching
  for (const tok of queryTokens.words) {
    totalWeight += 1.0;
    if (titleLower.includes(tok)) {
      weightedHits += 1.0;
    } else if (tagsLower.includes(tok)) {
      weightedHits += 0.85;
    } else if (contentLower.includes(tok)) {
      weightedHits += 0.65;
    } else if (kindLower.includes(tok)) {
      weightedHits += 0.45;
    }
  }

  // CJK bigram matching (critical for Chinese/Japanese recall on unicode61 FTS5)
  if (queryTokens.cjkBigrams.size > 0) {
    for (const bg of queryTokens.cjkBigrams) {
      totalWeight += 1.1;
      if (titleLower.includes(bg)) {
        weightedHits += 1.1;
      } else if (tagsLower.includes(bg)) {
        weightedHits += 0.9;
      } else if (contentLower.includes(bg)) {
        weightedHits += 0.72;
      }
    }
  } else if (queryTokens.cjkChars.size > 0) {
    for (const ch of queryTokens.cjkChars) {
      totalWeight += 0.8;
      if (titleLower.includes(ch)) {
        weightedHits += 0.8;
      } else if (tagsLower.includes(ch)) {
        weightedHits += 0.65;
      } else if (contentLower.includes(ch)) {
        weightedHits += 0.45;
      }
    }
  }

  let score = totalWeight > 0 ? weightedHits / totalWeight : 0;

  // Exact phrase bonus
  if (qLower.length >= 2) {
    if (titleLower.includes(qLower)) {
      score = Math.min(1, score + 0.28);
    } else if (tagsLower.includes(qLower)) {
      score = Math.min(1, score + 0.18);
    } else if (contentLower.includes(qLower)) {
      score = Math.min(1, score + 0.15);
    }
  }

  return Math.min(1, Math.max(0, score));
}

function computeRecencyScore(isoTimestamp, nowMs = Date.now()) {
  if (!isoTimestamp) return 0.5;
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, (nowMs - ts) / DAY_MS);
  return Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
}

/**
 * Persistent Cross-Session Long-Term Memory Engine for OmniAgent v7.0 Ω.
 *
 * Uses SQLite `memories` + external-content FTS5 `memories_fts` (with manual
 * transactional sync and automatic JS/LIKE fallback when FTS5 is unavailable).
 * Hybrid recall combines FTS5 BM25 + CJK/token overlap + 30-day recency decay
 * + importance weighting + pinned boost.
 */
export class MemoryService {
  constructor({ db, kernel = null, logger = null } = {}) {
    if (!db || !db.raw) {
      throw new Error('MemoryService requires a database instance with a .raw SQLite connection');
    }
    this.db = db;
    this.kernel = kernel;
    this.logger = logger;
    this._schemaCache = null;
  }

  _runInTx(fn) {
    return typeof this.db.transaction === 'function' ? this.db.transaction(fn) : fn();
  }

  _emitChanged(action, payload = {}) {
    if (this.kernel && typeof this.kernel.emit === 'function') {
      try {
        this.kernel.emit('memory:changed', { action, ...payload });
      } catch {
        // Never let listener failures break memory persistence
      }
    }
  }

  _warn(message, meta = {}) {
    if (this.logger && typeof this.logger.warn === 'function') {
      this.logger.warn('memory', message, meta);
    }
  }

  _getSchema() {
    if (this._schemaCache) return this._schemaCache;

    let tagsCol = 'tags_json';
    try {
      const cols = this.db.raw.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
      if (cols.includes('tags_json')) tagsCol = 'tags_json';
      else if (cols.includes('tags')) tagsCol = 'tags';
    } catch {
      // Keep default
    }

    let hasFtsTable = false;
    let isExternalContentFts = true;
    let hasFtsTriggers = false;
    try {
      const row = this.db.raw
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'")
        .get();
      if (row && row.sql) {
        hasFtsTable = true;
        isExternalContentFts = /\bcontent\s*=/i.test(row.sql);
        const trig = this.db.raw
          .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'trigger' AND name = 'memories_ai'")
          .get();
        hasFtsTriggers = Boolean(trig);
      }
    } catch {
      hasFtsTable = false;
      hasFtsTriggers = false;
    }

    const schema = { tagsCol, hasFtsTable, isExternalContentFts, hasFtsTriggers };
    if (hasFtsTable || this._tableExists('memories')) {
      this._schemaCache = schema;
    }
    return schema;
  }

  _tableExists(name) {
    try {
      const row = this.db.raw
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
        .get(name);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  _isFtsEnabled() {
    if (!this.db.hasFts5) return false;
    return this._getSchema().hasFtsTable;
  }

  _ftsInsert(rowid, title, content, kind) {
    if (!this._isFtsEnabled()) return;
    if (this._getSchema().hasFtsTriggers) return;
    this.db.raw
      .prepare('INSERT INTO memories_fts(rowid, title, content, kind) VALUES (?, ?, ?, ?)')
      .run(rowid, title, content, kind);
  }

  _ftsDelete(rowid, oldTitle, oldContent, oldKind) {
    if (!this._isFtsEnabled()) return;
    if (this._getSchema().hasFtsTriggers) return;
    const { isExternalContentFts } = this._getSchema();
    if (isExternalContentFts) {
      this.db.raw
        .prepare("INSERT INTO memories_fts(memories_fts, rowid, title, content, kind) VALUES ('delete', ?, ?, ?, ?)")
        .run(rowid, oldTitle, oldContent, oldKind);
    } else {
      this.db.raw.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(rowid);
    }
  }

  _hydrate(row) {
    if (!row) return null;
    const rawTags = row.tags_json !== undefined ? row.tags_json : row.tags;
    const parsedTags = safeParseJson(rawTags, []);
    return {
      id: row.id,
      scope: row.scope,
      kind: row.kind,
      title: row.title,
      content: row.content,
      tags: Array.isArray(parsedTags) ? parsedTags : normalizeTags(parsedTags),
      importance: Number(row.importance ?? 0.6),
      pinned: Boolean(row.pinned),
      sourceSessionId: row.source_session_id ?? null,
      accessCount: Number(row.access_count ?? 0),
      lastAccessedAt: row.last_accessed_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _findDuplicate(scope, kind, normalizedTitleKey) {
    const rows = this.db.raw
      .prepare('SELECT rowid, * FROM memories WHERE LOWER(scope) = LOWER(?) AND kind = ?')
      .all(scope, kind);
    for (const row of rows) {
      if (normalizeTitleKey(row.title) === normalizedTitleKey) {
        return row;
      }
    }
    return null;
  }

  /**
   * Persist a new memory, deduplicating by normalized (scope, kind, title).
   * Duplicates update existing content, merge tags, keep pinned=true if already pinned,
   * and bump importance slightly (+0.05 capped at 1.0).
   */
  remember({
    scope = 'global',
    kind = 'fact',
    title,
    content,
    tags = [],
    importance = 0.6,
    pinned = false,
    sourceSessionId = null,
  } = {}) {
    const normScope = normalizeScope(scope);
    const normKind = normalizeKind(kind);
    const normTitle = normalizeTitle(title);
    const normContent = normalizeContent(content);
    const normTags = normalizeTags(tags);
    const normImportance = clamp01(importance, 0.6);
    const normPinned = Boolean(pinned);
    const normSource = sourceSessionId ? String(sourceSessionId).trim() : null;
    const { tagsCol } = this._getSchema();

    const outcome = this._runInTx(() => {
      const now = new Date().toISOString();
      const titleKey = normalizeTitleKey(normTitle);
      const existing = this._findDuplicate(normScope, normKind, titleKey);

      if (existing) {
        const existingTags = safeParseJson(existing[tagsCol], []);
        const mergedTags = mergeTags(existingTags, normTags);
        const bumpedImportance = clamp01(Math.max(Number(existing.importance ?? 0.6), normImportance) + 0.05, 0.6);
        const nextPinned = Boolean(existing.pinned) || normPinned;
        const nextSource = normSource || existing.source_session_id || null;
        const ftsChanged =
          existing.title !== normTitle ||
          existing.content !== normContent ||
          existing.kind !== normKind;

        if (ftsChanged) {
          this._ftsDelete(existing.rowid, existing.title, existing.content, existing.kind);
        }

        this.db.raw
          .prepare(`
            UPDATE memories
            SET scope = ?, title = ?, content = ?, ${tagsCol} = ?,
                importance = ?, pinned = ?, source_session_id = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(
            existing.scope,
            normTitle,
            normContent,
            JSON.stringify(mergedTags),
            bumpedImportance,
            nextPinned ? 1 : 0,
            nextSource,
            now,
            existing.id
          );

        if (ftsChanged) {
          this._ftsInsert(existing.rowid, normTitle, normContent, normKind);
        }

        const updatedRow = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(existing.id);
        return { action: 'updated', deduplicated: true, memory: this._hydrate(updatedRow) };
      }

      const id = `mem_${crypto.randomBytes(6).toString('hex')}`;
      const info = this.db.raw
        .prepare(`
          INSERT INTO memories (
            id, scope, kind, title, content, ${tagsCol},
            importance, pinned, source_session_id, access_count,
            last_accessed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
        `)
        .run(
          id,
          normScope,
          normKind,
          normTitle,
          normContent,
          JSON.stringify(normTags),
          normImportance,
          normPinned ? 1 : 0,
          normSource,
          now,
          now
        );

      const rowid = Number(info.lastInsertRowid);
      this._ftsInsert(rowid, normTitle, normContent, normKind);

      const insertedRow = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return { action: 'created', deduplicated: false, memory: this._hydrate(insertedRow) };
    });

    this._emitChanged(outcome.action, {
      id: outcome.memory.id,
      deduplicated: outcome.deduplicated,
      memory: outcome.memory,
    });

    return { ...outcome.memory, deduplicated: outcome.deduplicated };
  }

  /**
   * Update an existing memory by ID.
   * Supports patching: title, content, kind, tags, importance, pinned, scope.
   */
  update(id, patch = {}) {
    if (!id) return null;
    const { tagsCol } = this._getSchema();

    const updated = this._runInTx(() => {
      const existing = this.db.raw.prepare('SELECT rowid, * FROM memories WHERE id = ?').get(id);
      if (!existing) return null;

      const nextScope = patch.scope !== undefined ? normalizeScope(patch.scope) : existing.scope;
      const nextKind = patch.kind !== undefined ? normalizeKind(patch.kind) : existing.kind;
      const nextTitle = patch.title !== undefined ? normalizeTitle(patch.title) : existing.title;
      const nextContent = patch.content !== undefined ? normalizeContent(patch.content) : existing.content;
      const existingTags = safeParseJson(existing[tagsCol], []);
      const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : normalizeTags(existingTags);
      const nextImportance =
        patch.importance !== undefined ? clamp01(patch.importance, Number(existing.importance ?? 0.6)) : Number(existing.importance ?? 0.6);
      const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : Boolean(existing.pinned);
      const now = new Date().toISOString();

      const ftsChanged =
        existing.title !== nextTitle ||
        existing.content !== nextContent ||
        existing.kind !== nextKind;

      if (ftsChanged) {
        this._ftsDelete(existing.rowid, existing.title, existing.content, existing.kind);
      }

      this.db.raw
        .prepare(`
          UPDATE memories
          SET scope = ?, kind = ?, title = ?, content = ?, ${tagsCol} = ?,
              importance = ?, pinned = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          nextScope,
          nextKind,
          nextTitle,
          nextContent,
          JSON.stringify(nextTags),
          nextImportance,
          nextPinned ? 1 : 0,
          now,
          id
        );

      if (ftsChanged) {
        this._ftsInsert(existing.rowid, nextTitle, nextContent, nextKind);
      }

      const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return this._hydrate(row);
    });

    if (updated) {
      this._emitChanged('updated', { id: updated.id, memory: updated });
    }
    return updated;
  }

  /**
   * Pin/unpin a memory. If `pinned` is omitted, flips the current pin state.
   */
  togglePin(id, pinned = undefined) {
    if (!id) return null;
    const existing = this.get(id);
    if (!existing) return null;
    const nextPinned = pinned === undefined ? !existing.pinned : Boolean(pinned);
    return this.update(id, { pinned: nextPinned });
  }

  /**
   * Remove a memory by ID, keeping `memories_fts` synchronized.
   */
  remove(id) {
    if (!id) return { removed: false, id };

    const outcome = this._runInTx(() => {
      const existing = this.db.raw.prepare('SELECT rowid, * FROM memories WHERE id = ?').get(id);
      if (!existing) return { removed: false, id, memory: null };

      this._ftsDelete(existing.rowid, existing.title, existing.content, existing.kind);
      this.db.raw.prepare('DELETE FROM memories WHERE id = ?').run(id);
      return { removed: true, id, memory: this._hydrate(existing) };
    });

    if (outcome.removed) {
      this._emitChanged('removed', { id, memory: outcome.memory });
    }
    return { removed: outcome.removed, id };
  }

  get(id) {
    if (!id) return null;
    const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return this._hydrate(row);
  }

  list({ scope = null, kind = null, pinnedOnly = false, limit = 100 } = {}) {
    const clauses = [];
    const params = [];

    if (scope !== null && scope !== undefined && String(scope).trim() !== '' && String(scope).toLowerCase() !== 'all') {
      clauses.push('LOWER(scope) = LOWER(?)');
      params.push(String(scope).trim());
    }
    if (kind !== null && kind !== undefined && String(kind).trim() !== '' && String(kind).toLowerCase() !== 'all') {
      clauses.push('kind = ?');
      params.push(normalizeKind(kind));
    }
    if (pinnedOnly) {
      clauses.push('pinned = 1');
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 1000);
    params.push(safeLimit);

    const rows = this.db.raw
      .prepare(`
        SELECT * FROM memories
        ${where}
        ORDER BY pinned DESC, importance DESC, updated_at DESC
        LIMIT ?
      `)
      .all(...params);

    return rows.map((r) => this._hydrate(r));
  }

  _buildScopeAndKindFilter(scope, kinds) {
    const clauses = [];
    const params = [];

    if (scope !== null && scope !== undefined && String(scope).trim() !== '' && String(scope).toLowerCase() !== 'all') {
      const s = String(scope).trim();
      if (s.toLowerCase() === 'global') {
        clauses.push("LOWER(m.scope) = 'global'");
      } else {
        clauses.push("(LOWER(m.scope) = LOWER(?) OR LOWER(m.scope) = 'global')");
        params.push(s);
      }
    }

    const kindList = Array.isArray(kinds)
      ? kinds.map((k) => normalizeKind(k))
      : kinds
        ? [normalizeKind(kinds)]
        : [];
    if (kindList.length > 0) {
      clauses.push(`m.kind IN (${kindList.map(() => '?').join(', ')})`);
      params.push(...kindList);
    }

    return {
      whereSql: clauses.length > 0 ? clauses.join(' AND ') : '',
      params,
    };
  }

  _searchFts(query, scope, kinds) {
    const ftsScores = new Map();
    if (!this._isFtsEnabled()) return ftsScores;

    const matchExpr = buildFtsMatchQuery(query);
    if (!matchExpr) return ftsScores;

    const { whereSql, params } = this._buildScopeAndKindFilter(scope, kinds);
    const extraWhere = whereSql ? `AND ${whereSql}` : '';

    try {
      const rows = this.db.raw
        .prepare(`
          SELECT m.id, bm25(memories_fts, 3.0, 1.5, 0.5) AS rank
          FROM memories_fts
          JOIN memories m ON m.rowid = memories_fts.rowid
          WHERE memories_fts MATCH ?
          ${extraWhere}
          ORDER BY rank ASC
          LIMIT 80
        `)
        .all(matchExpr, ...params);

      for (const row of rows) {
        // SQLite bm25() returns negative scores (more negative = stronger match)
        const absRank = Math.max(0, Math.abs(Number(row.rank) || 0));
        const normalized = absRank > 0 ? absRank / (absRank + 1.5) : 0.45;
        ftsScores.set(row.id, Math.min(1, Math.max(0.15, normalized)));
      }
    } catch (err) {
      this._warn('FTS5 recall failed; falling back to lexical/LIKE search', { error: err.message });
    }

    return ftsScores;
  }

  _fetchCandidates(query, scope, kinds, includePinned) {
    const { whereSql, params } = this._buildScopeAndKindFilter(scope, kinds);
    const whereClause = whereSql ? `WHERE ${whereSql}` : '';

    // Fast path for modest memory stores (or when FTS5 is off / CJK queries need bigram matching)
    const countRow = this.db.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM memories m ${whereClause}`)
      .get(...params);
    const total = Number(countRow?.cnt || 0);

    if (total <= 500) {
      return this.db.raw
        .prepare(`
          SELECT m.* FROM memories m
          ${whereClause}
          ORDER BY m.pinned DESC, m.importance DESC, m.updated_at DESC
        `)
        .all(...params);
    }

    // Large-store bounded candidate gather: LIKE terms + pinned + recent high-importance
    const { tagsCol } = this._getSchema();
    const byId = new Map();
    const qTokens = tokenizeForOverlap(query);
    const cjkTerms = qTokens.cjkBigrams.size > 0
      ? Array.from(qTokens.cjkBigrams).slice(0, 8)
      : Array.from(qTokens.cjkChars).slice(0, 8);
    const likeTerms = [
      ...Array.from(qTokens.words).slice(0, 8),
      ...cjkTerms,
    ];

    if (likeTerms.length > 0) {
      const orClauses = likeTerms
        .map(() => `(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.${tagsCol} LIKE ? ESCAPE '\\')`)
        .join(' OR ');
      const likeParams = [];
      for (const term of likeTerms) {
        const pat = `%${escapeLike(term)}%`;
        likeParams.push(pat, pat, pat);
      }
      const combinedWhere = whereSql ? `WHERE ${whereSql} AND (${orClauses})` : `WHERE (${orClauses})`;
      const matchedRows = this.db.raw
        .prepare(`SELECT m.* FROM memories m ${combinedWhere} LIMIT 200`)
        .all(...params, ...likeParams);
      for (const r of matchedRows) byId.set(r.id, r);
    }

    if (includePinned) {
      const pinWhere = whereSql ? `WHERE ${whereSql} AND m.pinned = 1` : 'WHERE m.pinned = 1';
      const pinnedRows = this.db.raw
        .prepare(`SELECT m.* FROM memories m ${pinWhere} ORDER BY m.importance DESC, m.updated_at DESC LIMIT 50`)
        .all(...params);
      for (const r of pinnedRows) byId.set(r.id, r);
    }

    if (!String(query ?? '').trim()) {
      const importantRows = this.db.raw
        .prepare(`SELECT m.* FROM memories m ${whereClause} ORDER BY m.importance DESC, m.updated_at DESC LIMIT 120`)
        .all(...params);
      for (const r of importantRows) byId.set(r.id, r);
    }

    const recentRows = this.db.raw
      .prepare(`SELECT m.* FROM memories m ${whereClause} ORDER BY m.updated_at DESC LIMIT 120`)
      .all(...params);
    for (const r of recentRows) byId.set(r.id, r);

    return Array.from(byId.values());
  }

  /**
   * Hybrid recall combining FTS5 BM25 + CJK/token overlap + 30-day recency decay
   * + importance weight + pinned boost. Increments access_count & last_accessed_at
   * on the returned memories.
   */
  recall(query = '', { scope = null, kinds = null, topK = 6, includePinned = true } = {}) {
    const safeTopK = Math.min(Math.max(Math.floor(Number(topK) || 6), 1), 100);
    const q = String(query ?? '').trim();
    const nowMs = Date.now();
    const scopeLower = scope && String(scope).toLowerCase() !== 'all' ? String(scope).trim().toLowerCase() : null;

    const candidateRows = this._fetchCandidates(q, scope, kinds, includePinned);
    if (candidateRows.length === 0) return [];

    const ftsScores = q ? this._searchFts(q, scope, kinds) : new Map();
    // Ensure any FTS hits missing from bounded candidate pool are loaded
    if (ftsScores.size > 0) {
      const present = new Set(candidateRows.map((r) => r.id));
      const missingIds = Array.from(ftsScores.keys()).filter((id) => !present.has(id));
      if (missingIds.length > 0) {
        const extraRows = this.db.raw
          .prepare(`SELECT * FROM memories WHERE id IN (${missingIds.map(() => '?').join(', ')})`)
          .all(...missingIds);
        candidateRows.push(...extraRows);
      }
    }

    const queryTokens = q ? tokenizeForOverlap(q) : null;
    const scored = [];

    for (const row of candidateRows) {
      const mem = this._hydrate(row);
      if (!includePinned && mem.pinned) continue;

      const recency = computeRecencyScore(mem.updatedAt || mem.createdAt, nowMs);
      const importance = mem.importance;
      const scopeBonus = scopeLower && mem.scope.toLowerCase() === scopeLower && scopeLower !== 'global' ? 0.05 : 0;
      const pinBoost = includePinned && mem.pinned ? 0.35 : 0;

      let recallScore = 0;
      if (q) {
        const fts = ftsScores.get(mem.id) || 0;
        const lexical = computeLexicalScore(q, queryTokens, mem);
        const relevance = Math.min(1, Math.max(fts, lexical * 0.95) + Math.min(fts, lexical) * 0.25);

        // Keep relevant matches and (when enabled) pinned memories
        if (relevance <= 0.04 && !(includePinned && mem.pinned)) continue;

        recallScore = 0.58 * relevance + 0.14 * recency + 0.18 * importance + pinBoost + scopeBonus;
      } else {
        recallScore = 0.35 * recency + 0.35 * importance + (includePinned && mem.pinned ? 0.45 : 0) + scopeBonus;
      }

      scored.push({
        ...mem,
        recallScore: Number(recallScore.toFixed(4)),
      });
    }

    scored.sort((a, b) => {
      if (b.recallScore !== a.recallScore) return b.recallScore - a.recallScore;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (b.importance !== a.importance) return b.importance - a.importance;
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });

    const top = scored.slice(0, safeTopK);

    // Track access stats for recalled memories
    if (top.length > 0) {
      const nowIso = new Date(nowMs).toISOString();
      this._runInTx(() => {
        const stmt = this.db.raw.prepare(`
          UPDATE memories
          SET access_count = access_count + 1,
              last_accessed_at = ?
          WHERE id = ?
        `);
        for (const mem of top) {
          stmt.run(nowIso, mem.id);
          mem.accessCount += 1;
          mem.lastAccessedAt = nowIso;
        }
      });
    }

    return top;
  }

  /**
   * Build a compact, system-prefix-friendly Markdown block combining pinned
   * memories and top recalled memories within `maxChars`.
   */
  formatMemoryBlock(query = '', { scope = 'global', maxChars = 2800, topK = 6 } = {}) {
    const budget = Math.max(120, Math.floor(Number(maxChars) || 2800));
    const header = '## Long-Term Memory';

    // 1. Gather pinned memories matching scope (and global if scope is project-specific)
    const pinnedRows = this.db.raw
      .prepare(
        scope && String(scope).toLowerCase() !== 'all' && String(scope).toLowerCase() !== 'global'
          ? "SELECT * FROM memories WHERE pinned = 1 AND (LOWER(scope) = LOWER(?) OR LOWER(scope) = 'global') ORDER BY importance DESC, updated_at DESC LIMIT 20"
          : scope && String(scope).toLowerCase() === 'global'
            ? "SELECT * FROM memories WHERE pinned = 1 AND LOWER(scope) = 'global' ORDER BY importance DESC, updated_at DESC LIMIT 20"
            : 'SELECT * FROM memories WHERE pinned = 1 ORDER BY importance DESC, updated_at DESC LIMIT 20'
      )
      .all(
        ...(scope && String(scope).toLowerCase() !== 'all' && String(scope).toLowerCase() !== 'global'
          ? [String(scope).trim()]
          : [])
      );
    const pinnedMemories = pinnedRows.map((r) => this._hydrate(r));
    const pinnedIds = new Set(pinnedMemories.map((m) => m.id));

    // 2. Gather top non-pinned recalled memories
    const safeTopK = Math.max(1, Number(topK) || 6);
    const recalled = this.recall(query, { scope, topK: safeTopK, includePinned: false })
      .filter((m) => !pinnedIds.has(m.id))
      .slice(0, safeTopK);

    if (pinnedMemories.length === 0 && recalled.length === 0) {
      return '';
    }

    const formatLine = (m, isPinned) => {
      const marker = isPinned ? '[pinned]' : `[${m.kind}]`;
      const tagText = m.tags.length > 0 ? ` (${m.tags.slice(0, 4).join(', ')})` : '';
      const body = compactSingleLine(m.content, 240);
      return `- ${marker} **${m.title}**: ${body}${tagText}`;
    };

    const lines = [header];
    let currentLen = header.length;
    const emittedPinnedIds = [];

    const tryPushSection = (title, items, isPinned) => {
      if (items.length === 0) return;
      const sectionHeader = title ? `\n${title}` : '';
      let addedHeader = false;
      for (const item of items) {
        const line = formatLine(item, isPinned);
        const prefixCost = !addedHeader && sectionHeader ? sectionHeader.length + 1 : 1;
        if (currentLen + prefixCost + line.length <= budget) {
          if (!addedHeader && sectionHeader) {
            lines.push(sectionHeader);
            currentLen += sectionHeader.length + 1;
            addedHeader = true;
          }
          lines.push(line);
          currentLen += line.length + 1;
          if (isPinned) emittedPinnedIds.push(item.id);
        } else {
          // Try fitting a truncated entry if reasonable space remains
          const remaining = budget - currentLen - prefixCost;
          if (remaining >= 48) {
            if (!addedHeader && sectionHeader) {
              lines.push(sectionHeader);
              currentLen += sectionHeader.length + 1;
              addedHeader = true;
            }
            const clipped = `${line.slice(0, remaining - 1).trimEnd()}…`;
            lines.push(clipped);
            currentLen += clipped.length + 1;
            if (isPinned) emittedPinnedIds.push(item.id);
          }
          return false;
        }
      }
      return true;
    };

    const keepGoing = tryPushSection(
      recalled.length > 0 ? '### Pinned' : '',
      pinnedMemories,
      true
    );
    if (keepGoing !== false) {
      tryPushSection(
        pinnedMemories.length > 0 ? '### Relevant' : '',
        recalled,
        false
      );
    }

    if (emittedPinnedIds.length > 0) {
      const nowIso = new Date().toISOString();
      this._runInTx(() => {
        const stmt = this.db.raw.prepare(`
          UPDATE memories
          SET access_count = access_count + 1,
              last_accessed_at = ?
          WHERE id = ?
        `);
        for (const id of emittedPinnedIds) {
          stmt.run(nowIso, id);
        }
      });
    }

    const result = lines.join('\n').trim();
    return result.length > budget ? `${result.slice(0, budget - 1).trimEnd()}…` : result;
  }

  /**
   * Deterministically extract high-signal decisions, lessons, security findings,
   * and user preferences from a session without requiring any LLM API key.
   */
  extractFromSession(sessionId, { maxMemories = 5, scope = 'global' } = {}) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) {
      throw new Error('sessionId is required');
    }
    const maxCount = Math.min(Math.max(Math.floor(Number(maxMemories) || 5), 1), 25);
    const normScope = normalizeScope(scope);

    const session = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
    if (!session) {
      return {
        sessionId: sid,
        scope: normScope,
        scanned: { sessionFound: false, events: 0, artifacts: 0, messages: 0 },
        candidatesFound: 0,
        extracted: [],
        createdCount: 0,
        updatedCount: 0,
      };
    }

    const events = this.db.raw
      .prepare('SELECT * FROM trajectory_events WHERE session_id = ? ORDER BY id DESC LIMIT 200')
      .all(sid);
    const artifacts = this.db.raw
      .prepare('SELECT * FROM artifacts WHERE session_id = ? ORDER BY created_at DESC LIMIT 50')
      .all(sid);
    const messages = this.db.raw
      .prepare('SELECT * FROM run_messages WHERE session_id = ? ORDER BY id DESC LIMIT 120')
      .all(sid);

    const candidates = [];
    const pushCandidate = (cand) => {
      if (!cand || !cand.content || String(cand.content).trim().length < 12) return;
      candidates.push({
        kind: normalizeKind(cand.kind),
        title: normalizeTitle(cand.title),
        content: normalizeContent(cand.content),
        tags: normalizeTags([...(cand.tags || []), 'auto-extracted']),
        importance: clamp01(cand.importance ?? 0.7, 0.7),
        score: Number(cand.score ?? cand.importance ?? 0.7),
      });
    };

    // 1. Session-level approved plan or durable system constraints
    if (session.plan_status === 'approved' && session.plan_json) {
      const plan = safeParseJson(session.plan_json, null);
      if (plan && typeof plan === 'object') {
        const planTitle = String(plan.title ?? '').trim() || `Approved plan: ${session.title || sid}`;
        const steps = Array.isArray(plan.steps)
          ? plan.steps.map((s) => (typeof s === 'string' ? s : s?.title || s?.description || '')).filter(Boolean)
          : [];
        const body = [
          plan.summary || plan.goal || '',
          steps.length > 0 ? `Steps: ${steps.slice(0, 6).join('; ')}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        if (body.length >= 12) {
          pushCandidate({
            kind: 'decision',
            title: planTitle,
            content: body,
            tags: ['plan', 'approved'],
            importance: 0.84,
            score: 0.92,
          });
        }
      }
    }

    if (session.system_prompt && String(session.system_prompt).trim().length >= 30) {
      const sp = String(session.system_prompt).trim().slice(0, MAX_CONTENT_CHARS);
      if (PREFERENCE_EN_RE.test(sp) || PREFERENCE_ZH_RE.test(sp) || SECURITY_RE.test(sp)) {
        pushCandidate({
          kind: 'preference',
          title: `Session constraint: ${session.title || sid}`,
          content: compactSingleLine(sp, 600),
          tags: ['constraint', 'system-prompt'],
          importance: 0.74,
          score: 0.74,
        });
      }
    }

    // 2. High-signal trajectory events
    for (const ev of events) {
      const evType = String(ev.event_type || '').toLowerCase();
      const summary = String(ev.summary || '').trim();
      const payload = safeParseJson(ev.payload, {});
      const detail =
        (typeof payload === 'object' && payload
          ? payload.reason || payload.note || payload.message || payload.error || payload.summary || ''
          : '') || '';
      const combined = [summary, detail].filter(Boolean).join(' — ');
      if (combined.length < 12) continue;

      if (evType === 'plan_approved') {
        pushCandidate({
          kind: 'decision',
          title: deriveShortTitle(summary, `Approved plan (${session.title || sid})`),
          content: combined,
          tags: ['plan', 'approved'],
          importance: 0.82,
          score: 0.88,
        });
      } else if (evType === 'plan_rejected') {
        pushCandidate({
          kind: 'lesson',
          title: deriveShortTitle(summary, 'Rejected plan feedback'),
          content: combined,
          tags: ['plan', 'rejected'],
          importance: 0.78,
          score: 0.82,
        });
      } else if (SECURITY_RE.test(combined) || evType === 'model_call_blocked') {
        pushCandidate({
          kind: 'lesson',
          title: deriveShortTitle(summary, 'Security finding'),
          content: combined,
          tags: ['security'],
          importance: 0.88,
          score: 0.95,
        });
      } else if (evType === 'react_cycle_detected' || evType === 'react_cycle_break') {
        pushCandidate({
          kind: 'lesson',
          title: deriveShortTitle(summary, 'Agent loop guard triggered'),
          content: combined,
          tags: ['loop-guard', 'lesson'],
          importance: 0.72,
          score: 0.73,
        });
      } else if (evType === 'orchestration_synthesized') {
        pushCandidate({
          kind: 'decision',
          title: deriveShortTitle(summary, 'Orchestration verdict'),
          content: combined,
          tags: ['architecture', 'synthesis'],
          importance: 0.74,
          score: 0.76,
        });
      } else if (evType === 'diff_applied' && DECISION_RE.test(combined)) {
        pushCandidate({
          kind: 'decision',
          title: deriveShortTitle(summary, 'Applied change decision'),
          content: combined,
          tags: ['diff'],
          importance: 0.68,
          score: 0.68,
        });
      } else if ((evType === 'run_failed' || evType === 'workflow_failed') && detail) {
        pushCandidate({
          kind: 'lesson',
          title: deriveShortTitle(combined, 'Failure lesson'),
          content: combined,
          tags: ['failure'],
          importance: 0.68,
          score: 0.67,
        });
      }
    }

    // 3. Artifacts (architectural verdicts, security reviews, ADRs, summaries)
    for (const art of artifacts) {
      const title = String(art.title || '').trim();
      const content = String(art.content || '').trim();
      const probe = `${title}\n${content.slice(0, 1200)}`;
      if (content.length < 20) continue;

      const isSec = SECURITY_RE.test(probe);
      const isDec = DECISION_RE.test(probe);
      const isLes = LESSON_RE.test(probe);
      if (!isSec && !isDec && !isLes) continue;

      const kind = isSec || (isLes && !isDec) ? 'lesson' : 'decision';
      const tags = ['artifact'];
      if (isSec) tags.push('security');
      if (isDec) tags.push('architecture');
      if (isLes) tags.push('lesson');

      const excerpt = compactSingleLine(content.replace(/^#+\s*/gm, ''), 600);
      pushCandidate({
        kind,
        title: title || deriveShortTitle(content, 'Session artifact finding'),
        content: excerpt,
        tags,
        importance: isSec ? 0.88 : 0.8,
        score: isSec ? 0.94 : isDec ? 0.86 : 0.8,
      });
    }

    // 4. Run messages (user preferences & assistant verdicts/security findings)
    for (const msg of messages) {
      const role = String(msg.role || '').toLowerCase();
      const content = String(msg.content || '').trim().slice(0, MAX_CONTENT_CHARS);
      if (content.length < 16 || content.startsWith('{')) continue;

      if (role === 'user') {
        if (PREFERENCE_EN_RE.test(content) || PREFERENCE_ZH_RE.test(content)) {
          pushCandidate({
            kind: 'preference',
            title: deriveShortTitle(content, 'User preference'),
            content: compactSingleLine(content, 500),
            tags: ['preference', 'user'],
            importance: 0.78,
            score: 0.84,
          });
        }
      } else if (role === 'assistant') {
        const isSec = SECURITY_RE.test(content);
        const isDec = DECISION_RE.test(content);
        const isLes = LESSON_RE.test(content);
        if (isSec || isDec || isLes) {
          // Prefer extracting the most signal-dense lines
          const lines = content
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length >= 12);
          const matchedLine =
            lines.find((l) => SECURITY_RE.test(l) || DECISION_RE.test(l) || LESSON_RE.test(l)) || lines[0] || content;
          const kind = isSec ? 'lesson' : isDec ? 'decision' : 'lesson';
          const tags = [];
          if (isSec) tags.push('security');
          if (isDec) tags.push('decision');
          if (isLes) tags.push('lesson');

          pushCandidate({
            kind,
            title: deriveShortTitle(matchedLine, isSec ? 'Security finding' : 'Key verdict'),
            content: compactSingleLine(matchedLine, 500),
            tags,
            importance: isSec ? 0.86 : 0.74,
            score: isSec ? 0.9 : isDec ? 0.78 : 0.75,
          });
        }
      }
    }

    // Deduplicate internally by (kind, normalized title), keeping highest-scoring candidate
    const dedupedMap = new Map();
    for (const c of candidates) {
      const key = `${c.kind}::${normalizeTitleKey(c.title)}`;
      const prev = dedupedMap.get(key);
      if (!prev || c.score > prev.score) {
        dedupedMap.set(key, c);
      }
    }

    const selected = Array.from(dedupedMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, maxCount);

    const extracted = [];
    let createdCount = 0;
    let updatedCount = 0;

    for (const item of selected) {
      const saved = this.remember({
        scope: normScope,
        kind: item.kind,
        title: item.title,
        content: item.content,
        tags: item.tags,
        importance: item.importance,
        sourceSessionId: sid,
      });
      if (saved.deduplicated) updatedCount += 1;
      else createdCount += 1;
      extracted.push(saved);
    }

    return {
      sessionId: sid,
      scope: normScope,
      scanned: {
        sessionFound: true,
        events: events.length,
        artifacts: artifacts.length,
        messages: messages.length,
      },
      candidatesFound: dedupedMap.size,
      extracted,
      createdCount,
      updatedCount,
    };
  }

  /**
   * Return summary statistics for the memory store.
   */
  getStats() {
    const agg = this.db.raw
      .prepare(`
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END), 0) AS pinned,
          COALESCE(SUM(access_count), 0) AS total_accesses
        FROM memories
      `)
      .get();

    const byKind = {};
    for (const k of MEMORY_KINDS) byKind[k] = 0;

    const kindRows = this.db.raw
      .prepare('SELECT kind, COUNT(*) AS cnt FROM memories GROUP BY kind')
      .all();
    for (const r of kindRows) {
      if (r.kind in byKind) byKind[r.kind] = Number(r.cnt || 0);
      else byKind[r.kind] = Number(r.cnt || 0);
    }

    return {
      total: Number(agg?.total || 0),
      pinned: Number(agg?.pinned || 0),
      byKind,
      totalAccesses: Number(agg?.total_accesses || 0),
      fts5Enabled: this._isFtsEnabled(),
    };
  }
}
