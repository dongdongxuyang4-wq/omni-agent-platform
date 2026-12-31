import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isPathInsideWorkspace } from './sandbox.mjs';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'data',
  'dist',
  'build',
  'avatars',
  '.next',
  'coverage',
]);

const DEFAULT_EXTENSIONS = [
  '.md',
  '.mjs',
  '.js',
  '.ts',
  '.py',
  '.json',
  '.yml',
  '.yaml',
  '.css',
  '.html',
];

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);
const CODE_EXTENSIONS = new Set([
  '.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx',
  '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp',
  '.cs', '.rb', '.php', '.swift', '.kt', '.scala', '.sql', '.sh', '.ps1',
  '.css', '.scss', '.html', '.xml', '.json', '.yml', '.yaml', '.toml',
]);

const BINARY_PROBE_BYTES = 4096;
const MAX_FTS_TOKENS = 16;
const MAX_SNIPPET_CHARS = 220;

const HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*$/;
const FENCE_RE = /^(`{3,}|~{3,})/;
const CODE_DECL_LINE_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:function\*?|class|def|fn|interface|type|struct|enum|impl|module\.exports|describe|it|test)\b|^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;

function isCjkCodePoint(code) {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
    (code >= 0xac00 && code <= 0xd7af)    // Hangul Syllables
  );
}

/**
 * Estimate LLM token count matching platform ContextManager conventions.
 */
function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (isCjkCodePoint(text.charCodeAt(i))) cjk++;
  }
  const ascii = text.length - cjk;
  return Math.ceil(ascii / 3.8 + cjk * 0.9);
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeSourcePath(sourcePath) {
  if (!sourcePath || typeof sourcePath !== 'string') return null;
  const trimmed = sourcePath.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\\/g, '/');
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function detectChunkKind(text, kind = 'auto') {
  const normalized = String(kind || 'auto').toLowerCase();
  if (normalized === 'markdown' || normalized === 'md') return 'markdown';
  if (normalized === 'code') return 'code';
  if (normalized === 'text' || normalized === 'plain') return 'text';

  const lines = text.split('\n');
  let headings = 0;
  let codeLines = 0;
  let inFence = false;
  const sampleLimit = Math.min(lines.length, 200);
  for (let i = 0; i < sampleLimit; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line.trimStart())) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && HEADING_RE.test(line)) headings++;
    if (CODE_DECL_LINE_RE.test(line.trim())) codeLines++;
  }
  if (headings >= 1 && headings >= codeLines) return 'markdown';
  if (codeLines >= 1) return 'code';
  return 'text';
}

function adjustSurrogateBoundary(text, index, minIndex) {
  if (index <= minIndex || index >= text.length) return index;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return index - 1 > minIndex ? index - 1 : index;
  }
  return index;
}

/**
 * Find the cleanest split boundary inside `text` within `(start, limit]`,
 * preferring blank lines, code declaration boundaries, single newlines,
 * sentence terminators, and whitespace before falling back to a hard cut.
 */
function findBestSplitIndex(text, start, limit, isCode) {
  const minSplit = start + Math.floor((limit - start) * 0.35);

  // 1. Blank line boundary (\n\n)
  let idx = text.lastIndexOf('\n\n', limit - 2);
  if (idx >= minSplit) {
    return idx + 2;
  }

  // 2. Code declaration boundary at start of a line
  if (isCode) {
    let cursor = text.lastIndexOf('\n', limit - 1);
    let inspected = 0;
    while (cursor >= minSplit && inspected < 120) {
      inspected++;
      const lineEnd = text.indexOf('\n', cursor + 1);
      const line = text.slice(cursor + 1, lineEnd === -1 ? text.length : lineEnd).trimStart();
      if (line && CODE_DECL_LINE_RE.test(line)) {
        return cursor + 1;
      }
      if (cursor === 0) break;
      cursor = text.lastIndexOf('\n', cursor - 1);
    }
  }

  // 3. Single newline boundary
  idx = text.lastIndexOf('\n', limit - 1);
  if (idx >= minSplit) {
    return idx + 1;
  }

  // 4. Sentence boundary (CJK & ASCII)
  for (let i = limit - 1; i >= minSplit; i--) {
    const ch = text[i];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
      return i + 1;
    }
    if ((ch === '.' || ch === '!' || ch === '?' || ch === ';') && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
      return i + 1;
    }
  }

  // 5. Whitespace boundary
  for (let i = limit - 1; i >= minSplit; i--) {
    if (/\s/.test(text[i])) {
      return i + 1;
    }
  }

  // 6. Hard cut (surrogate-pair safe)
  return adjustSurrogateBoundary(text, limit, start + 1);
}

/**
 * Snap an overlap rewind offset slightly forward to avoid starting mid-line or mid-word,
 * while strictly guaranteeing forward progress (`start < nextStart < end`).
 */
function snapOverlapStart(text, rawNextStart, prevStart, end) {
  let candidate = Math.max(prevStart + 1, rawNextStart);
  if (candidate >= end) return end;

  const snapWindow = Math.min(end - 1, candidate + 64);
  const nlIdx = text.indexOf('\n', candidate);
  if (nlIdx !== -1 && nlIdx < snapWindow) {
    candidate = nlIdx + 1;
  } else {
    // Only snap to whitespace if we're currently mid-ASCII word
    if (candidate > 0 && /\w/.test(text[candidate - 1]) && /\w/.test(text[candidate])) {
      for (let i = candidate; i < snapWindow; i++) {
        if (/\s/.test(text[i])) {
          candidate = i + 1;
          break;
        }
      }
    }
  }

  candidate = adjustSurrogateBoundary(text, candidate, prevStart + 1);
  if (candidate <= prevStart || candidate >= end) {
    return Math.max(prevStart + 1, Math.min(rawNextStart, end));
  }
  return candidate;
}

function splitSectionText(sectionText, maxChars, overlapChars, isCode) {
  const pieces = [];
  const text = sectionText.trim();
  if (!text) return pieces;
  if (text.length <= maxChars) {
    pieces.push(text);
    return pieces;
  }

  const len = text.length;
  const safeOverlap = Math.max(0, Math.min(overlapChars, maxChars - 1, Math.floor(maxChars * 0.5)));
  let start = 0;

  while (start < len) {
    const remaining = len - start;
    if (remaining <= maxChars) {
      const tail = text.slice(start).trim();
      if (tail) pieces.push(tail);
      break;
    }

    const limit = Math.min(start + maxChars, len);
    let end = findBestSplitIndex(text, start, limit, isCode);
    if (end <= start) {
      end = adjustSurrogateBoundary(text, limit, start + 1);
    }

    const chunkBody = text.slice(start, end).trim();
    if (chunkBody) {
      pieces.push(chunkBody);
    }

    if (end >= len) break;

    if (safeOverlap > 0) {
      const rawNext = end - safeOverlap;
      const nextStart = snapOverlapStart(text, rawNext, start, end);
      start = nextStart > start ? nextStart : end;
    } else {
      start = end;
    }

    while (start < len && /\s/.test(text[start]) && text[start] === '\n') {
      start++;
    }
  }

  return pieces;
}

/**
 * Split arbitrary text (Markdown, source code, or prose) into heading-aware,
 * boundary-respecting overlapping chunks ready for SQLite FTS5 indexing.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.maxChars=1400]
 * @param {number} [options.overlapChars=180]
 * @param {'auto'|'markdown'|'md'|'code'|'text'} [options.kind='auto']
 * @returns {Array<{chunkIndex: number, heading: string, content: string, charCount: number, tokenEst: number}>}
 */
export function chunkText(text, { maxChars = 1400, overlapChars = 180, kind = 'auto' } = {}) {
  if (typeof text !== 'string') return [];
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();
  if (!normalized) return [];

  const safeMax = Math.max(120, Math.floor(Number(maxChars) || 1400));
  const safeOverlap = Math.max(0, Math.min(Math.floor(Number(overlapChars) || 0), safeMax - 1));
  const resolvedKind = detectChunkKind(normalized, kind);
  const isCode = resolvedKind === 'code';

  // Split into heading-tagged sections when Markdown (ignoring headings inside fenced code blocks)
  const sections = [];
  if (resolvedKind === 'markdown') {
    const lines = normalized.split('\n');
    let currentHeading = '';
    let buffer = [];
    let inFence = false;

    const flush = () => {
      const body = buffer.join('\n').trim();
      buffer = [];
      if (body) {
        sections.push({ heading: currentHeading, text: body });
      }
    };

    for (const line of lines) {
      if (FENCE_RE.test(line.trimStart())) {
        inFence = !inFence;
        buffer.push(line);
        continue;
      }
      if (!inFence) {
        const match = HEADING_RE.exec(line);
        if (match) {
          flush();
          currentHeading = match[2].trim().slice(0, 180);
          buffer.push(line);
          continue;
        }
      }
      buffer.push(line);
    }
    flush();
  } else {
    sections.push({ heading: '', text: normalized });
  }

  const chunks = [];
  for (const section of sections) {
    const pieces = splitSectionText(section.text, safeMax, safeOverlap, isCode);
    for (const content of pieces) {
      if (!content) continue;
      chunks.push({
        chunkIndex: chunks.length,
        heading: section.heading,
        content,
        charCount: content.length,
        tokenEst: estimateTokens(content),
      });
    }
  }

  return chunks;
}

/**
 * Extract normalized ASCII/identifier tokens and CJK runs from arbitrary user input.
 */
function extractQueryTerms(query) {
  if (typeof query !== 'string') {
    return { raw: '', lower: '', asciiTokens: [], cjkRuns: [], cjkBigrams: [], hasCjk: false };
  }
  const cleaned = query.replace(/[\0\x01-\x1f\x7f]/g, ' ').trim();
  if (!cleaned) {
    return { raw: '', lower: '', asciiTokens: [], cjkRuns: [], cjkBigrams: [], hasCjk: false };
  }

  const asciiSeen = new Set();
  const asciiTokens = [];
  for (const match of cleaned.matchAll(ASCII_TOKEN_RE)) {
    const tok = match[0];
    const key = tok.toLowerCase();
    if (asciiSeen.has(key)) continue;
    asciiSeen.add(key);
    asciiTokens.push(key);
  }

  const cjkSeen = new Set();
  const cjkRuns = [];
  const bigramSeen = new Set();
  const cjkBigrams = [];
  for (const match of cleaned.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    if (!cjkSeen.has(run)) {
      cjkSeen.add(run);
      cjkRuns.push(run);
    }
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2);
        if (!bigramSeen.has(bg)) {
          bigramSeen.add(bg);
          cjkBigrams.push(bg);
        }
      }
    }
  }

  return {
    raw: cleaned,
    lower: cleaned.toLowerCase(),
    asciiTokens,
    cjkRuns,
    cjkBigrams,
    hasCjk: cjkRuns.length > 0,
  };
}

/**
 * Safely tokenize arbitrary user input (CJK + English identifiers + punctuation)
 * into a guaranteed syntax-error-proof SQLite FTS5 MATCH expression.
 * Every token is double-quoted so reserved keywords (AND, OR, NOT, NEAR) and
 * FTS5 operators (*, ^, :, -, +, parentheses, quotes) can never throw.
 *
 * @param {string} query
 * @returns {string}
 */
export function sanitizeFtsQuery(query) {
  const terms = extractQueryTerms(query);
  if (!terms.raw) return '';

  const tokens = [];
  const seen = new Set();

  // Prioritize longer/more informative ASCII terms and all CJK runs
  const hasLongAscii = terms.asciiTokens.some((t) => t.length >= 2);
  for (const tok of terms.asciiTokens) {
    if (hasLongAscii && tok.length === 1 && !/^\d$/.test(tok)) continue;
    const safe = tok.replace(/"/g, '').trim();
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    tokens.push(safe);
    if (tokens.length >= MAX_FTS_TOKENS) break;
  }

  if (tokens.length < MAX_FTS_TOKENS) {
    for (const run of terms.cjkRuns) {
      const safe = run.replace(/"/g, '').trim();
      if (!safe || seen.has(safe)) continue;
      seen.add(safe);
      tokens.push(safe);
      if (tokens.length >= MAX_FTS_TOKENS) break;
    }
  }

  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

function escapeLike(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function collectLikeTerms(terms, maxTerms = 16) {
  const out = [];
  const seen = new Set();
  const push = (t) => {
    if (!t || seen.has(t) || out.length >= maxTerms) return;
    seen.add(t);
    out.push(t);
  };
  const hasLongAscii = terms.asciiTokens.some((t) => t.length >= 2);
  for (const tok of terms.asciiTokens) {
    if (hasLongAscii && tok.length === 1 && !/^\d$/.test(tok)) continue;
    push(tok);
  }
  for (const run of terms.cjkRuns) {
    if (run.length === 1) push(run);
  }
  for (const bg of terms.cjkBigrams) {
    push(bg);
  }
  for (const run of terms.cjkRuns) {
    push(run);
  }
  return out;
}

function countOccurrences(haystackLower, needleLower, maxCount = 12) {
  if (!haystackLower || !needleLower) return 0;
  let count = 0;
  let pos = 0;
  while (count < maxCount) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needleLower.length;
  }
  return count;
}

/**
 * Compute lexical + exact-phrase + CJK substring relevance score for hybrid ranking.
 */
function scoreLexical({ content, heading, title, terms }) {
  if (!terms.raw) return 0;
  const contentLower = (content || '').toLowerCase();
  const headingLower = (heading || '').toLowerCase();
  const titleLower = (title || '').toLowerCase();

  let score = 0;
  let matchedTerms = 0;
  const totalTerms = terms.asciiTokens.length + terms.cjkRuns.length;

  // Exact full-query phrase boost (only meaningful if query has >= 2 chars)
  if (terms.lower.length >= 2) {
    if (contentLower.includes(terms.lower)) score += 3.0;
    if (headingLower.includes(terms.lower)) score += 2.5;
    if (titleLower.includes(terms.lower)) score += 1.5;
  }

  // ASCII/identifier token scoring (sublinear TF saturation)
  for (const tok of terms.asciiTokens) {
    const bodyTf = countOccurrences(contentLower, tok);
    const headTf = countOccurrences(headingLower, tok, 4);
    const titleTf = countOccurrences(titleLower, tok, 4);
    if (bodyTf || headTf || titleTf) {
      matchedTerms++;
      if (bodyTf) score += (1 + Math.log(bodyTf)) * 1.1;
      if (headTf) score += (1 + Math.log(headTf)) * 1.8;
      if (titleTf) score += (1 + Math.log(titleTf)) * 1.0;
    }
  }

  // CJK exact run + bigram fallback scoring (handles unicode61 CJK segmentation limits)
  for (const run of terms.cjkRuns) {
    const bodyTf = countOccurrences(contentLower, run);
    const headTf = countOccurrences(headingLower, run, 4);
    const titleTf = countOccurrences(titleLower, run, 4);
    if (bodyTf || headTf || titleTf) {
      matchedTerms++;
      const lenBoost = Math.min(2.2, 0.9 + run.length * 0.25);
      if (bodyTf) score += (1 + Math.log(bodyTf)) * 1.3 * lenBoost;
      if (headTf) score += (1 + Math.log(headTf)) * 2.0 * lenBoost;
      if (titleTf) score += (1 + Math.log(titleTf)) * 1.2 * lenBoost;
    }
  }

  // Partial CJK bigram credit when full run didn't hit everywhere
  if (terms.cjkBigrams.length > 0) {
    let bgHits = 0;
    for (const bg of terms.cjkBigrams) {
      const tf = countOccurrences(contentLower, bg, 6);
      const htf = countOccurrences(headingLower, bg, 2);
      if (tf || htf) {
        bgHits++;
        score += 0.35 * (1 + Math.log(1 + tf)) + (htf ? 0.5 : 0);
      }
    }
    if (bgHits > 0 && matchedTerms === 0) {
      score *= Math.min(1, bgHits / Math.max(1, terms.cjkBigrams.length) + 0.25);
    }
  }

  if (score === 0) return 0;

  // Coverage bonus rewards chunks matching multiple query terms
  if (totalTerms > 1 && matchedTerms > 0) {
    score *= 1 + 0.35 * (matchedTerms / totalTerms);
  }

  // Mild length normalization so concise relevant chunks aren't drowned out
  const lengthNorm = 1 / Math.sqrt(1 + contentLower.length / 1200);
  return score * (0.65 + 0.35 * lengthNorm);
}

function buildSnippet(content, terms, maxChars = MAX_SNIPPET_CHARS) {
  if (!content) return '';
  const compact = content.replace(/\r\n?/g, '\n').trim();
  if (compact.length <= maxChars) {
    return compact.replace(/\n{3,}/g, '\n\n');
  }

  const lower = compact.toLowerCase();
  let matchIdx = -1;

  if (terms.lower.length >= 2) {
    matchIdx = lower.indexOf(terms.lower);
  }
  if (matchIdx === -1) {
    for (const run of terms.cjkRuns) {
      const idx = lower.indexOf(run);
      if (idx !== -1) {
        matchIdx = idx;
        break;
      }
    }
  }
  if (matchIdx === -1) {
    for (const tok of terms.asciiTokens) {
      const idx = lower.indexOf(tok);
      if (idx !== -1) {
        matchIdx = idx;
        break;
      }
    }
  }
  if (matchIdx === -1) {
    for (const bg of terms.cjkBigrams) {
      const idx = lower.indexOf(bg);
      if (idx !== -1) {
        matchIdx = idx;
        break;
      }
    }
  }

  const start = matchIdx === -1 ? 0 : Math.max(0, matchIdx - Math.floor(maxChars * 0.32));
  const end = Math.min(compact.length, start + maxChars);
  let slice = compact.slice(start, end).replace(/\n{3,}/g, '\n\n').trim();
  if (start > 0) slice = '…' + slice;
  if (end < compact.length) slice = slice + '…';
  return slice;
}

function inferKindFromSourcePath(sourcePath) {
  if (!sourcePath) return 'auto';
  const ext = path.extname(sourcePath).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown';
  if (CODE_EXTENSIONS.has(ext)) return 'code';
  return 'auto';
}

function serializeDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    collection: row.collection,
    title: row.title,
    sourcePath: row.source_path ?? null,
    contentHash: row.content_hash,
    chunkCount: Number(row.chunk_count) || 0,
    charCount: Number(row.char_count) || 0,
    tags: safeJsonParse(row.tags_json, []),
    metadata: safeJsonParse(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function matchesTagFilter(docTags, filterTagSet) {
  if (!filterTagSet || filterTagSet.size === 0) return true;
  if (!Array.isArray(docTags) || docTags.length === 0) return false;
  for (const t of docTags) {
    if (typeof t === 'string' && filterTagSet.has(t.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Native SQLite FTS5 Hybrid RAG Knowledge Base Engine.
 * Supports BM25 full-text ranking when `db.hasFts5 === true`, combined with
 * exact-phrase & CJK substring hybrid boosting, plus graceful lexical fallback
 * when FTS5 is unavailable or returns no hits.
 */
export class KnowledgeBase {
  constructor({ db, kernel = null, logger = null } = {}) {
    if (!db || !db.raw) {
      throw new Error('KnowledgeBase requires a valid database handle ({ db })');
    }
    this.db = db;
    this.kernel = kernel;
    this.logger = logger;
    this.hasFts5 = Boolean(db.hasFts5);
  }

  _log(level, message, meta) {
    try {
      this.logger?.[level]?.('knowledge', message, meta);
    } catch {
      // Never let logging failures break RAG operations
    }
  }

  _emit(event, payload) {
    try {
      this.kernel?.emit?.(event, payload);
    } catch {
      // Never let event listeners break RAG operations
    }
  }

  /**
   * Ingest or update a document in the knowledge base with SHA-256 deduplication.
   * Identical content for a matching `id` or `(collection, sourcePath)` skips re-chunking.
   */
  ingestDocument({
    id = null,
    collection = 'default',
    title,
    content,
    sourcePath = null,
    tags = [],
    metadata = {},
    maxChars = 1400,
    overlapChars = 180,
  } = {}) {
    const rawDb = this.db.raw;
    const col = String(collection || 'default').trim() || 'default';
    const text = typeof content === 'string' ? content : String(content ?? '');
    const normSource = normalizeSourcePath(sourcePath);
    const resolvedTitle = String(
      title || (normSource ? path.posix.basename(normSource) : '') || id || 'Untitled'
    ).trim() || 'Untitled';
    const normTags = normalizeTags(tags);
    const safeMeta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const contentHash = sha256Hex(text);
    const tagsJson = JSON.stringify(normTags);
    const metadataJson = JSON.stringify(safeMeta);
    const kind = inferKindFromSourcePath(normSource || resolvedTitle);

    const runTx = (fn) => (typeof this.db.transaction === 'function' ? this.db.transaction(fn) : fn());
    const outcome = runTx(() => {
      // Deduplication lookup inside transaction: explicit id takes precedence, then (collection, source_path)
      let existing = null;
      if (id) {
        existing = rawDb.prepare('SELECT * FROM kb_documents WHERE id = ?').get(String(id));
      }
      if (!existing && normSource) {
        existing = rawDb
          .prepare('SELECT * FROM kb_documents WHERE collection = ? AND source_path = ?')
          .get(col, normSource);
      }

      const now = new Date().toISOString();
      if (existing && existing.content_hash === contentHash) {
        const colChanged = existing.collection !== col;
        const titleChanged = existing.title !== resolvedTitle;
        const tagsChanged = existing.tags_json !== tagsJson;
        const metaChanged = existing.metadata_json !== metadataJson;
        if (colChanged || titleChanged || tagsChanged || metaChanged) {
          rawDb.prepare(`
            UPDATE kb_documents
            SET collection = ?, title = ?, tags_json = ?, metadata_json = ?, updated_at = ?
            WHERE id = ?
          `).run(col, resolvedTitle, tagsJson, metadataJson, now, existing.id);
          if (colChanged) {
            rawDb.prepare('UPDATE kb_chunks SET collection = ? WHERE doc_id = ?').run(col, existing.id);
          }
          const updatedRow = rawDb.prepare('SELECT * FROM kb_documents WHERE id = ?').get(existing.id);
          return { doc: serializeDocument(updatedRow), skipped: false, updated: true, emit: true };
        }
        return { doc: serializeDocument(existing), skipped: true, updated: false, emit: false };
      }

      const docId = existing ? existing.id : (id ? String(id) : `kb_${crypto.randomUUID().slice(0, 12)}`);
      const chunks = chunkText(text, { maxChars, overlapChars, kind });
      const charCount = text.length;

      if (existing) {
        // Explicitly delete chunks first so AFTER DELETE trigger cleans kb_chunks_fts
        rawDb.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(docId);
        rawDb.prepare(`
          UPDATE kb_documents
          SET collection = ?, title = ?, source_path = ?, content_hash = ?,
              chunk_count = ?, char_count = ?, tags_json = ?, metadata_json = ?,
              updated_at = ?
          WHERE id = ?
        `).run(col, resolvedTitle, normSource, contentHash, chunks.length, charCount, tagsJson, metadataJson, now, docId);
      } else {
        rawDb.prepare(`
          INSERT INTO kb_documents (
            id, collection, title, source_path, content_hash,
            chunk_count, char_count, tags_json, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(docId, col, resolvedTitle, normSource, contentHash, chunks.length, charCount, tagsJson, metadataJson, now, now);
      }

      const insertChunk = rawDb.prepare(`
        INSERT INTO kb_chunks (doc_id, collection, chunk_index, heading, content, char_count, token_est)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ch of chunks) {
        insertChunk.run(docId, col, ch.chunkIndex, ch.heading, ch.content, ch.charCount, ch.tokenEst);
      }

      const saved = rawDb.prepare('SELECT * FROM kb_documents WHERE id = ?').get(docId);
      return { doc: serializeDocument(saved), skipped: false, updated: Boolean(existing), emit: true };
    });

    if (outcome.emit) {
      this._emit('kb:document_ingested', { doc: outcome.doc, updated: outcome.updated });
    }
    return { doc: outcome.doc, skipped: outcome.skipped };
  }

  /**
   * Safely walk and index a workspace directory into a knowledge base collection.
   * Guards against symlink escapes, symlink loops, ignored directories, and binary files.
   */
  indexWorkspace({
    workspacePath,
    collection = 'workspace',
    maxFiles = 200,
    maxFileBytes = 256 * 1024,
    extensions = DEFAULT_EXTENSIONS,
    pruneMissing = true,
  } = {}) {
    if (!workspacePath || typeof workspacePath !== 'string') {
      throw new Error('indexWorkspace requires a valid workspacePath');
    }
    const resolvedInput = path.resolve(workspacePath);
    if (!fs.existsSync(resolvedInput) || !fs.statSync(resolvedInput).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${resolvedInput}`);
    }

    const realRoot = fs.realpathSync(resolvedInput);
    const col = String(collection || 'workspace').trim() || 'workspace';
    const fileLimit = Math.max(1, Math.floor(Number(maxFiles) || 200));
    const byteLimit = Math.max(1, Math.floor(Number(maxFileBytes) || 256 * 1024));
    const allowedExts = new Set(
      (Array.isArray(extensions) ? extensions : DEFAULT_EXTENSIONS)
        .map((e) => {
          const lower = String(e || '').trim().toLowerCase();
          return lower.startsWith('.') ? lower : `.${lower}`;
        })
        .filter((e) => e.length > 1)
    );

    const visitedDirs = new Set([normalizePathForCompare(realRoot)]);
    const visitedFiles = new Set();
    const seenSourcePaths = new Set();
    const dirQueue = [realRoot];

    let indexed = 0;
    let skipped = 0;
    let removed = 0;
    const errors = [];
    let processedFiles = 0;
    let hitMaxFiles = false;

    while (dirQueue.length > 0 && !hitMaxFiles) {
      const currentDir = dirQueue.shift();
      let entries;
      try {
        entries = fs.readdirSync(currentDir);
      } catch (err) {
        errors.push({ path: currentDir, error: err.message });
        continue;
      }

      // Deterministic ordering
      entries.sort();

      for (const name of entries) {
        const fullPath = path.join(currentDir, name);

        let lstat;
        try {
          lstat = fs.lstatSync(fullPath);
        } catch (err) {
          errors.push({ path: fullPath, error: err.message });
          continue;
        }

        // Containment & symlink safety
        if (!isPathInsideWorkspace(realRoot, fullPath)) {
          continue;
        }
        if (lstat.isSymbolicLink()) {
          continue;
        }

        let realEntry;
        try {
          realEntry = fs.realpathSync(fullPath);
        } catch {
          // Broken symlink or vanished entry
          continue;
        }
        if (!isPathInsideWorkspace(realRoot, realEntry)) {
          continue;
        }

        const effectiveStat = lstat;

        if (effectiveStat.isDirectory()) {
          if (IGNORED_DIRS.has(name)) continue;
          const realKey = normalizePathForCompare(realEntry);
          if (visitedDirs.has(realKey)) continue; // Symlink loop protection
          visitedDirs.add(realKey);
          dirQueue.push(fullPath);
          continue;
        }

        if (!effectiveStat.isFile()) continue;

        const ext = path.extname(name).toLowerCase();
        if (!allowedExts.has(ext)) continue;

        if (effectiveStat.size > byteLimit) {
          skipped++;
          continue;
        }

        const realFileKey = normalizePathForCompare(realEntry);
        if (visitedFiles.has(realFileKey)) continue;
        visitedFiles.add(realFileKey);

        if (processedFiles >= fileLimit) {
          hitMaxFiles = true;
          break;
        }
        processedFiles++;

        const relPath = path.relative(realRoot, fullPath).replace(/\\/g, '/');
        if (!relPath || relPath.startsWith('..')) continue;

        try {
          const buf = fs.readFileSync(realEntry);
          if (buf.length > byteLimit) {
            skipped++;
            continue;
          }
          // Skip binary files (null byte in first 4KB)
          if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
            skipped++;
            continue;
          }
          const content = buf.toString('utf8');
          const res = this.ingestDocument({
            collection: col,
            title: relPath,
            content,
            sourcePath: relPath,
            metadata: { size: buf.length, ext, indexedFrom: 'workspace' },
          });
          seenSourcePaths.add(relPath);
          if (res.skipped) {
            skipped++;
          } else {
            indexed++;
          }
        } catch (err) {
          errors.push({ path: relPath, error: err.message });
        }
      }
    }

    if (pruneMissing) {
      const existingDocs = this.db.raw
        .prepare('SELECT id, source_path, metadata_json FROM kb_documents WHERE collection = ? AND source_path IS NOT NULL')
        .all(col);

      for (const row of existingDocs) {
        const meta = safeJsonParse(row.metadata_json, {});
        if (meta?.indexedFrom !== 'workspace') continue;
        const sp = normalizeSourcePath(row.source_path);
        if (!sp || seenSourcePaths.has(sp)) continue;
        if (hitMaxFiles) {
          const absCandidate = path.resolve(realRoot, sp);
          if (isPathInsideWorkspace(realRoot, absCandidate) && fs.existsSync(absCandidate)) {
            continue;
          }
        }
        if (this.deleteDocument(row.id)) {
          removed++;
        }
      }
    }

    const totalChunksRow = this.db.raw
      .prepare('SELECT COUNT(*) AS cnt FROM kb_chunks WHERE collection = ?')
      .get(col);
    const totalChunks = Number(totalChunksRow?.cnt) || 0;

    const summary = {
      collection: col,
      indexed,
      skipped,
      removed,
      errors,
      totalChunks,
    };

    this._log('info', `Indexed workspace "${col}"`, {
      indexed,
      skipped,
      removed,
      errors: errors.length,
      totalChunks,
    });
    this._emit('kb:workspace_indexed', summary);
    return summary;
  }

  /**
   * Hybrid search combining SQLite FTS5 BM25 ranking with lexical/exact-phrase/CJK
   * scoring and graceful fallback when FTS5 is disabled or returns no hits.
   */
  search(query, { collection = null, tags = null, topK = 6, minScore = 0 } = {}) {
    const terms = extractQueryTerms(query);
    if (!terms.raw) return [];

    const rawDb = this.db.raw;
    const limit = Math.max(1, Math.min(200, Math.floor(Number(topK) || 6)));
    const minScoreNum = Number(minScore) || 0;
    const colFilter = collection !== null && collection !== undefined && String(collection).trim() !== ''
      ? String(collection).trim()
      : null;
    const filterTagSet = Array.isArray(tags) && tags.length > 0
      ? new Set(tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))
      : null;

    const candidates = new Map();
    let ftsHits = 0;

    // Stage 1: SQLite FTS5 BM25 search when enabled (scoped to content & heading only)
    if (this.hasFts5) {
      const ftsQuery = sanitizeFtsQuery(query);
      if (ftsQuery) {
        const scopedFtsQuery = `{content heading} : (${ftsQuery})`;
        try {
          const poolLimit = Math.max(limit * 10, 80);
          const sql = colFilter
            ? `
              SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                     c.content, c.char_count, c.token_est,
                     d.title, d.source_path, d.tags_json,
                     bm25(kb_chunks_fts, 1.0, 2.5, 0.2) AS raw_bm25
              FROM kb_chunks_fts
              JOIN kb_chunks c ON c.id = kb_chunks_fts.rowid
              JOIN kb_documents d ON d.id = c.doc_id
              WHERE kb_chunks_fts MATCH ? AND c.collection = ?
              ORDER BY raw_bm25 ASC
              LIMIT ?
            `
            : `
              SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                     c.content, c.char_count, c.token_est,
                     d.title, d.source_path, d.tags_json,
                     bm25(kb_chunks_fts, 1.0, 2.5, 0.2) AS raw_bm25
              FROM kb_chunks_fts
              JOIN kb_chunks c ON c.id = kb_chunks_fts.rowid
              JOIN kb_documents d ON d.id = c.doc_id
              WHERE kb_chunks_fts MATCH ?
              ORDER BY raw_bm25 ASC
              LIMIT ?
            `;

          const rows = colFilter
            ? rawDb.prepare(sql).all(scopedFtsQuery, colFilter, poolLimit)
            : rawDb.prepare(sql).all(scopedFtsQuery, poolLimit);

          for (const row of rows) {
            const docTags = safeJsonParse(row.tags_json, []);
            if (!matchesTagFilter(docTags, filterTagSet)) continue;
            const bm25Pos = Math.max(0, -(Number(row.raw_bm25) || 0));
            const lexical = scoreLexical({
              content: row.content,
              heading: row.heading,
              title: row.title,
              terms,
            });
            const score = bm25Pos + lexical;
            candidates.set(row.chunk_id, { row, docTags, score });
            ftsHits++;
          }
        } catch (err) {
          this._log('warn', 'FTS5 search failed; falling back to lexical scan', { error: err.message });
        }
      }
    }

    // Augment Stage 1 with chunks whose document title matches query terms (bounded LIMIT 40)
    const titleTerms = collectLikeTerms(terms, 12);
    if (titleTerms.length > 0) {
      const titleLikeClauses = titleTerms.map(() => "d.title LIKE ? ESCAPE '\\'").join(' OR ');
      const titleParams = titleTerms.map((t) => `%${escapeLike(t)}%`);
      const titleSql = colFilter
        ? `
          SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                 c.content, c.char_count, c.token_est,
                 d.title, d.source_path, d.tags_json
          FROM kb_chunks c
          JOIN kb_documents d ON d.id = c.doc_id
          WHERE c.collection = ? AND (${titleLikeClauses})
          ORDER BY d.updated_at DESC, c.chunk_index ASC
          LIMIT 40
        `
        : `
          SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                 c.content, c.char_count, c.token_est,
                 d.title, d.source_path, d.tags_json
          FROM kb_chunks c
          JOIN kb_documents d ON d.id = c.doc_id
          WHERE (${titleLikeClauses})
          ORDER BY d.updated_at DESC, c.chunk_index ASC
          LIMIT 40
        `;
      const titleRows = colFilter
        ? rawDb.prepare(titleSql).all(colFilter, ...titleParams)
        : rawDb.prepare(titleSql).all(...titleParams);
      for (const row of titleRows) {
        if (candidates.has(row.chunk_id)) continue;
        const docTags = safeJsonParse(row.tags_json, []);
        if (!matchesTagFilter(docTags, filterTagSet)) continue;
        const lexical = scoreLexical({
          content: row.content,
          heading: row.heading,
          title: row.title,
          terms,
        });
        if (lexical > 0) {
          candidates.set(row.chunk_id, { row, docTags, score: lexical });
        }
      }
    }

    // Stage 2: Bounded lexical/CJK fallback or hybrid augmentation
    const shouldScanLexical =
      !this.hasFts5 ||
      ftsHits === 0 ||
      terms.hasCjk ||
      (filterTagSet && candidates.size < limit);

    if (shouldScanLexical) {
      const likeTerms = collectLikeTerms(terms, 16);
      let rows = [];
      if (likeTerms.length > 0) {
        const likeClauses = likeTerms
          .map(() => "(c.content LIKE ? ESCAPE '\\' OR c.heading LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\')")
          .join(' OR ');
        const likeParams = [];
        for (const term of likeTerms) {
          const pat = `%${escapeLike(term)}%`;
          likeParams.push(pat, pat, pat);
        }
        const scanSql = colFilter
          ? `
            SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                   c.content, c.char_count, c.token_est,
                   d.title, d.source_path, d.tags_json
            FROM kb_chunks c
            JOIN kb_documents d ON d.id = c.doc_id
            WHERE c.collection = ? AND (${likeClauses})
            ORDER BY d.updated_at DESC, c.chunk_index ASC
            LIMIT 1000
          `
          : `
            SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                   c.content, c.char_count, c.token_est,
                   d.title, d.source_path, d.tags_json
            FROM kb_chunks c
            JOIN kb_documents d ON d.id = c.doc_id
            WHERE (${likeClauses})
            ORDER BY d.updated_at DESC, c.chunk_index ASC
            LIMIT 1000
          `;
        rows = colFilter
          ? rawDb.prepare(scanSql).all(colFilter, ...likeParams)
          : rawDb.prepare(scanSql).all(...likeParams);
      }

      if (rows.length === 0) {
        const fallbackSql = colFilter
          ? `
            SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                   c.content, c.char_count, c.token_est,
                   d.title, d.source_path, d.tags_json
            FROM kb_chunks c
            JOIN kb_documents d ON d.id = c.doc_id
            WHERE c.collection = ?
            ORDER BY d.updated_at DESC, c.chunk_index ASC
            LIMIT 1000
          `
          : `
            SELECT c.id AS chunk_id, c.doc_id, c.collection, c.chunk_index, c.heading,
                   c.content, c.char_count, c.token_est,
                   d.title, d.source_path, d.tags_json
            FROM kb_chunks c
            JOIN kb_documents d ON d.id = c.doc_id
            ORDER BY d.updated_at DESC, c.chunk_index ASC
            LIMIT 1000
          `;
        rows = colFilter
          ? rawDb.prepare(fallbackSql).all(colFilter)
          : rawDb.prepare(fallbackSql).all();
      }

      for (const row of rows) {
        if (candidates.has(row.chunk_id)) continue;
        const docTags = safeJsonParse(row.tags_json, []);
        if (!matchesTagFilter(docTags, filterTagSet)) continue;
        const lexical = scoreLexical({
          content: row.content,
          heading: row.heading,
          title: row.title,
          terms,
        });
        if (lexical > 0) {
          candidates.set(row.chunk_id, { row, docTags, score: lexical });
        }
      }
    }

    const ranked = Array.from(candidates.values())
      .filter((entry) => entry.score >= minScoreNum && entry.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.row.doc_id !== b.row.doc_id) return a.row.doc_id.localeCompare(b.row.doc_id);
        return (Number(a.row.chunk_index) || 0) - (Number(b.row.chunk_index) || 0);
      })
      .slice(0, limit);

    return ranked.map(({ row, docTags, score }) => ({
      chunkId: row.chunk_id,
      docId: row.doc_id,
      collection: row.collection,
      title: row.title,
      sourcePath: row.source_path ?? null,
      heading: row.heading || '',
      content: row.content,
      snippet: buildSnippet(row.content, terms),
      score: Number(score.toFixed(4)),
      tokenEst: Number(row.token_est) || estimateTokens(row.content),
      tags: docTags,
    }));
  }

  /**
   * Retrieve top matching chunks and format them into a clean Markdown block
   * ready for direct LLM prompt injection, respecting `maxChars`.
   */
  retrieveContext(query, { collection = null, topK = 5, maxChars = 6000 } = {}) {
    const rawBudget = maxChars === null ? NaN : Number(maxChars);
    const budget = Number.isFinite(rawBudget) ? Math.max(0, Math.floor(rawBudget)) : 6000;
    if (budget === 0) {
      return { text: '', sources: [], totalTokensEst: 0 };
    }

    const hits = this.search(query, { collection, topK });
    const blocks = [];
    const sources = [];
    let usedChars = 0;

    for (const hit of hits) {
      const headerLabel = hit.heading ? `${hit.title} · ${hit.heading}` : hit.title;
      const header = `### [${headerLabel}]\n`;
      const fullBlock = `${header}${hit.content}`;
      const sepLen = blocks.length > 0 ? 2 : 0;

      if (usedChars + sepLen + fullBlock.length <= budget) {
        blocks.push(fullBlock);
        usedChars += sepLen + fullBlock.length;
        sources.push({
          docId: hit.docId,
          chunkId: hit.chunkId,
          collection: hit.collection,
          title: hit.title,
          sourcePath: hit.sourcePath,
          heading: hit.heading,
          score: hit.score,
          tokenEst: hit.tokenEst,
        });
      } else {
        const remaining = budget - usedChars - sepLen - header.length;
        if (remaining >= 200) {
          const truncated = hit.content.slice(0, remaining - 1).trimEnd() + '…';
          const block = `${header}${truncated}`;
          blocks.push(block);
          usedChars += sepLen + block.length;
          sources.push({
            docId: hit.docId,
            chunkId: hit.chunkId,
            collection: hit.collection,
            title: hit.title,
            sourcePath: hit.sourcePath,
            heading: hit.heading,
            score: hit.score,
            tokenEst: estimateTokens(truncated),
          });
        }
        break;
      }
    }

    const text = blocks.join('\n\n');
    return {
      text,
      sources,
      totalTokensEst: estimateTokens(text),
    };
  }

  /**
   * List indexed documents, optionally filtered by collection.
   */
  listDocuments({ collection = null, limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 100)));
    const colFilter = collection !== null && collection !== undefined && String(collection).trim() !== ''
      ? String(collection).trim()
      : null;

    const rows = colFilter
      ? this.db.raw
          .prepare('SELECT * FROM kb_documents WHERE collection = ? ORDER BY updated_at DESC LIMIT ?')
          .all(colFilter, safeLimit)
      : this.db.raw
          .prepare('SELECT * FROM kb_documents ORDER BY updated_at DESC LIMIT ?')
          .all(safeLimit);

    return rows.map(serializeDocument);
  }

  /**
   * Retrieve a single document along with all its ordered chunks.
   */
  getDocument(docId) {
    if (!docId) return null;
    const row = this.db.raw.prepare('SELECT * FROM kb_documents WHERE id = ?').get(String(docId));
    if (!row) return null;

    const chunkRows = this.db.raw
      .prepare('SELECT id, chunk_index, heading, content, char_count, token_est FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC')
      .all(row.id);

    const doc = serializeDocument(row);
    doc.chunks = chunkRows.map((c) => ({
      id: c.id,
      chunkIndex: Number(c.chunk_index) || 0,
      heading: c.heading || '',
      content: c.content,
      charCount: Number(c.char_count) || 0,
      tokenEst: Number(c.token_est) || 0,
    }));
    return doc;
  }

  /**
   * Delete a document and its chunks atomically. Explicitly removes chunks first
   * so SQLite's AFTER DELETE trigger always removes corresponding FTS5 rows.
   */
  deleteDocument(docId) {
    if (!docId) return false;
    const id = String(docId);

    const remove = () => {
      this.db.raw.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(id);
      const res = this.db.raw.prepare('DELETE FROM kb_documents WHERE id = ?').run(id);
      return (res?.changes ?? 0) > 0;
    };

    const deleted = typeof this.db.transaction === 'function'
      ? this.db.transaction(remove)
      : remove();

    if (deleted) {
      this._emit('kb:document_deleted', { id });
    }
    return deleted;
  }

  /**
   * Return aggregate knowledge base statistics grouped by collection.
   */
  getStats() {
    const rawDb = this.db.raw;
    const docTotals = rawDb
      .prepare('SELECT COUNT(*) AS docs, COALESCE(SUM(char_count), 0) AS chars FROM kb_documents')
      .get();
    const chunkTotals = rawDb
      .prepare('SELECT COUNT(*) AS chunks, COALESCE(SUM(token_est), 0) AS tokens FROM kb_chunks')
      .get();

    const perColDocs = rawDb
      .prepare(`
        SELECT collection, COUNT(*) AS docs, COALESCE(SUM(char_count), 0) AS chars
        FROM kb_documents
        GROUP BY collection
        ORDER BY collection ASC
      `)
      .all();

    const perColChunks = rawDb
      .prepare(`
        SELECT collection, COUNT(*) AS chunks
        FROM kb_chunks
        GROUP BY collection
      `)
      .all();
    const chunkMap = new Map(perColChunks.map((r) => [r.collection, Number(r.chunks) || 0]));

    return {
      totalDocs: Number(docTotals?.docs) || 0,
      totalChunks: Number(chunkTotals?.chunks) || 0,
      totalChars: Number(docTotals?.chars) || 0,
      totalTokensEst: Number(chunkTotals?.tokens) || 0,
      collections: perColDocs.map((r) => ({
        collection: r.collection,
        docs: Number(r.docs) || 0,
        chunks: chunkMap.get(r.collection) || 0,
        chars: Number(r.chars) || 0,
      })),
      fts5Enabled: Boolean(this.hasFts5),
    };
  }
}
