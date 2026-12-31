import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'data',
  'dist',
  'build',
  'avatars',
  'coverage',
  '.next',
  '__pycache__',
]);

const SUPPORTED_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.py']);
const JS_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx']);
const TS_EXTS = new Set(['.ts', '.tsx']);
const RESOLVE_EXT_ORDER = ['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.py'];
const INDEX_FILES = ['index.mjs', 'index.js', 'index.cjs', 'index.ts', 'index.tsx', 'index.jsx', '__init__.py'];

const MAX_FILE_BYTES = 512 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_CYCLES = 50;
const MAX_CYCLE_DEPTH = 12;
const MAX_CYCLE_DFS_STEPS = 5000;
const MAX_HOTSPOTS = 25;
const MAX_CACHE_ENTRIES = 32;

const NODE_BUILTINS = new Set(builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : m)));
const NODE_BUILTIN_BASES = new Set([...NODE_BUILTINS].map((m) => m.split('/')[0]));

const PYTHON_STDLIB = new Set([
  'abc', 'argparse', 'array', 'asyncio', 'base64', 'bisect', 'bz2', 'calendar',
  'codecs', 'collections', 'concurrent', 'configparser', 'contextlib', 'copy',
  'csv', 'ctypes', 'dataclasses', 'datetime', 'decimal', 'difflib', 'email',
  'enum', 'errno', 'fnmatch', 'fractions', 'functools', 'gc', 'glob', 'gzip',
  'hashlib', 'heapq', 'hmac', 'html', 'http', 'importlib', 'inspect', 'io',
  'itertools', 'json', 'logging', 'lzma', 'math', 'mimetypes', 'multiprocessing',
  'numbers', 'operator', 'os', 'pathlib', 'pickle', 'platform', 'pprint',
  'queue', 'random', 're', 'secrets', 'select', 'shelve', 'shutil', 'signal',
  'socket', 'sqlite3', 'ssl', 'stat', 'statistics', 'string', 'struct',
  'subprocess', 'sys', 'tarfile', 'tempfile', 'textwrap', 'threading', 'time',
  'traceback', 'types', 'typing', 'unittest', 'urllib', 'uuid', 'warnings',
  'weakref', 'xml', 'zipfile', 'zlib', '__future__',
]);

const JS_CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'catch', 'finally',
  'try', 'return', 'throw', 'new', 'super', 'await', 'yield', 'typeof',
  'instanceof', 'delete', 'void', 'in', 'of', 'with', 'function', 'class',
  'default', 'export', 'import', 'extends', 'implements',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'yield', 'await', 'new', 'else', 'do',
]);

const TODO_PATTERN = /\b(TODO|FIXME|HACK|XXX)\b\s*[:\-]?\s*(.*)/i;
const HTTP_ROUTE_METHODS = 'get|post|put|patch|delete|options|head|all';
const FW_ROUTE_RE = new RegExp(`\\b(?:app|router|server|fastify|api)\\.(${HTTP_ROUTE_METHODS})\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]`, 'i');
const STATIC_IMPORT_RE = /(?:^|[;\n])[ \t]*import[ \t]+(?:(?:type[ \t]+)?(?:(?:[A-Za-z_$][\w$]*[ \t]*,[ \t]*)?\{[^};]{0,2000}\}|[^;{'"\r\n]{0,400})[ \t]+from[ \t]+)?(['"])([^'"\r\n]{0,500})\1/g;
const RE_EXPORT_RE = /(?:^|[;\n])[ \t]*export[ \t]+(?:type[ \t]+)?(?:\*(?:[ \t]+as[ \t]+[A-Za-z_$][\w$]*)?|\{[^};]{0,2000}\})[ \t]+from[ \t]+(['"])([^'"\r\n]{0,500})\1/g;
const REQUIRE_RE = /\brequire\s*\(\s*(['"])([^'"\r\n]{0,500})\1\s*\)/g;
const DYN_IMPORT_RE = /\bimport\s*\(\s*(['"])([^'"\r\n]{0,500})\1\s*\)/g;

function mdCell(val) {
  return String(val ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function cloneScanResult(res) {
  return {
    ...res,
    stats: {
      ...res.stats,
      byLanguage: { ...(res.stats?.byLanguage || {}) },
    },
    graph: {
      nodes: (res.graph?.nodes || []).map((n) => ({ ...n })),
      edges: (res.graph?.edges || []).map((e) => ({ ...e })),
    },
    hotspots: (res.hotspots || []).map((h) => ({ ...h })),
    cycles: (res.cycles || []).map((c) => [...c]),
    todos: (res.todos || []).map((t) => ({ ...t })),
    files: (res.files || []).map((f) => ({
      ...f,
      metrics: f.metrics ? { ...f.metrics } : f.metrics,
      imports: (f.imports || []).map((imp) => ({
        ...imp,
        ...(Array.isArray(imp.importedNames) ? { importedNames: [...imp.importedNames] } : {}),
      })),
      importedBy: [...(f.importedBy || [])],
      exports: [...(f.exports || [])],
      symbols: (f.symbols || []).map((s) => ({ ...s })),
      todos: (f.todos || []).map((t) => ({ ...t })),
    })),
  };
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function getLanguageForExt(ext) {
  if (ext === '.py') return 'python';
  if (TS_EXTS.has(ext)) return 'typescript';
  return 'javascript';
}

function isBinaryBuffer(buf) {
  if (!buf || buf.length === 0) return false;
  return buf.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function extractTodosFromComment(commentText, lineNumber, filePath, outTodos) {
  if (!commentText) return;
  const subLines = commentText.split(/\r?\n/);
  for (let i = 0; i < subLines.length; i++) {
    const raw = subLines[i];
    const match = raw.match(TODO_PATTERN);
    if (!match) continue;
    const tag = match[1].toUpperCase();
    const cleaned = raw.trim().replace(/^[/*#\s]+/, '').replace(/\*\/$/, '').trim();
    const snippet = cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
    outTodos.push({
      tag,
      line: lineNumber + i,
      snippet,
      file: filePath,
    });
  }
}

/**
 * Determine whether a `/` at position `idx` can start a JS regex literal
 * based on the preceding non-whitespace token.
 */
function canStartRegex(prevChar, prevWord) {
  if (!prevChar) return true;
  if ('([,{;:!=&|?~+-%^<>'.includes(prevChar)) return true;
  if (prevChar === '*' || prevChar === '/') return true;
  if (prevWord && REGEX_PREV_KEYWORDS.has(prevWord)) return true;
  return false;
}

/**
 * Lightweight, comment- & string-aware JS/TS lexical scanner.
 * Produces parallel same-length strings (with newlines preserved):
 *  - `noComments`: comments blanked with spaces, strings preserved (for imports/routes)
 *  - `codeOnly`: comments AND string/template/regex contents blanked (for symbols/branches)
 * Also computes accurate line counts and extracts TODOs exclusively from comments.
 */
function blankKeepNewlines(text) {
  return text.replace(/[^\r\n]/g, ' ');
}

function lexJavaScript(source, relPath) {
  const len = source.length;
  const ncParts = [];
  const coParts = [];
  const todos = [];

  let i = 0;
  let flushStart = 0;
  let line = 1;
  let prevChar = '';
  let prevWord = '';
  let lineHasCode = false;
  let lineHasComment = false;
  let codeLines = 0;
  let commentLines = 0;
  let blankLines = 0;

  const templateBraceStack = [];
  let braceDepth = 0;

  const flushRaw = (end) => {
    if (end > flushStart) {
      const slice = source.slice(flushStart, end);
      ncParts.push(slice);
      coParts.push(slice);
    }
    flushStart = end;
  };

  const finishLine = () => {
    if (lineHasCode) codeLines++;
    else if (lineHasComment) commentLines++;
    else blankLines++;
    lineHasCode = false;
    lineHasComment = false;
  };

  const isIdentCode = (code) =>
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36;

  const updatePrev = (ch, code) => {
    if (code === 32 || code === 9 || code === 13 || code === 10) return;
    if (isIdentCode(code)) {
      if (prevChar && isIdentCode(prevChar.charCodeAt(0))) prevWord += ch;
      else prevWord = ch;
    } else {
      prevWord = '';
    }
    prevChar = ch;
  };

  const scanTemplateSegment = () => {
    const segStart = i;
    while (i < len) {
      const code = source.charCodeAt(i);
      if (code === 92 && i + 1 < len) { // backslash
        const nextCode = source.charCodeAt(i + 1);
        if (nextCode === 10) {
          finishLine();
          line++;
        }
        lineHasCode = true;
        i += 2;
        continue;
      }
      if (code === 96) { // backtick
        const body = source.slice(segStart, i);
        if (body) {
          ncParts.push(body);
          coParts.push(blankKeepNewlines(body));
        }
        ncParts.push('`');
        coParts.push('`');
        lineHasCode = true;
        prevChar = '`';
        prevWord = '';
        i++;
        flushStart = i;
        return;
      }
      if (code === 36 && source.charCodeAt(i + 1) === 123) { // ${
        const body = source.slice(segStart, i);
        if (body) {
          ncParts.push(body);
          coParts.push(blankKeepNewlines(body));
        }
        ncParts.push('${');
        coParts.push(' {');
        lineHasCode = true;
        templateBraceStack.push(braceDepth);
        braceDepth++;
        prevChar = '{';
        prevWord = '';
        i += 2;
        flushStart = i;
        return;
      }
      if (code === 10) {
        finishLine();
        line++;
      } else if (code !== 32 && code !== 9 && code !== 13) {
        lineHasCode = true;
      }
      i++;
    }
    const tail = source.slice(segStart, i);
    if (tail) {
      ncParts.push(tail);
      coParts.push(blankKeepNewlines(tail));
    }
    flushStart = i;
  };

  while (i < len) {
    const code = source.charCodeAt(i);

    // Newline
    if (code === 10) {
      finishLine();
      line++;
      i++;
      continue;
    }

    // Comment start // or /*
    if (code === 47) {
      const nextCode = source.charCodeAt(i + 1);
      if (nextCode === 47) { // //
        flushRaw(i);
        const startLine = line;
        let end = i + 2;
        while (end < len && source.charCodeAt(end) !== 10) end++;
        const comment = source.slice(i, end);
        const blank = comment.replace(/[^\r]/g, ' ');
        ncParts.push(blank);
        coParts.push(blank);
        if (comment.length > 0) lineHasComment = true;
        extractTodosFromComment(comment, startLine, relPath, todos);
        i = end;
        flushStart = i;
        continue;
      }
      if (nextCode === 42) { // /*
        flushRaw(i);
        const startLine = line;
        lineHasComment = true;
        let end = i + 2;
        while (end < len) {
          const c = source.charCodeAt(end);
          if (c === 42 && source.charCodeAt(end + 1) === 47) {
            end += 2;
            break;
          }
          if (c === 10) {
            finishLine();
            line++;
            lineHasComment = false;
          } else if (c !== 32 && c !== 9 && c !== 13) {
            lineHasComment = true;
          }
          end++;
        }
        const comment = source.slice(i, end);
        const blank = blankKeepNewlines(comment);
        ncParts.push(blank);
        coParts.push(blank);
        extractTodosFromComment(comment, startLine, relPath, todos);
        i = end;
        flushStart = i;
        continue;
      }

      // Regex literal heuristic
      if (canStartRegex(prevChar, prevWord)) {
        let j = i + 1;
        let inClass = false;
        let valid = false;
        while (j < len) {
          const rc = source.charCodeAt(j);
          if (rc === 10) break;
          if (rc === 92) { if (j + 1 >= len || source.charCodeAt(j + 1) === 10) break; j += 2; continue; }
          if (rc === 91) { inClass = true; j++; continue; }
          if (rc === 93) { inClass = false; j++; continue; }
          if (rc === 47 && !inClass) { valid = true; break; }
          j++;
        }
        if (valid) {
          flushRaw(i);
          let flagEnd = j + 1;
          while (flagEnd < len) {
            const fc = source.charCodeAt(flagEnd);
            if ((fc >= 65 && fc <= 90) || (fc >= 97 && fc <= 122)) flagEnd++;
            else break;
          }
          const rawRegex = source.slice(i, flagEnd);
          ncParts.push(rawRegex);
          coParts.push('/' + ' '.repeat(Math.max(0, j - i - 1)) + '/' + ' '.repeat(flagEnd - j - 1));
          lineHasCode = true;
          prevChar = '/';
          prevWord = '';
          i = flagEnd;
          flushStart = i;
          continue;
        }
      }
    }

    // Hashbang on first line
    if (i === 0 && code === 35 && source.charCodeAt(1) === 33) {
      let end = 2;
      while (end < len && source.charCodeAt(end) !== 10) end++;
      const blank = ' '.repeat(end);
      ncParts.push(blank);
      coParts.push(blank);
      lineHasComment = true;
      i = end;
      flushStart = i;
      continue;
    }

    // Single or double quoted string
    if (code === 34 || code === 39) {
      flushRaw(i);
      const quoteChar = source[i];
      let end = i + 1;
      let closed = false;
      while (end < len) {
        const sc = source.charCodeAt(end);
        if (sc === 92 && end + 1 < len) {
          if (source.charCodeAt(end + 1) === 10) {
            finishLine();
            line++;
          }
          end += 2;
          continue;
        }
        if (sc === code) {
          closed = true;
          end++;
          break;
        }
        if (sc === 10) {
          break;
        }
        end++;
      }
      const rawStr = source.slice(i, end);
      ncParts.push(rawStr);
      const innerLen = closed ? Math.max(0, end - i - 2) : Math.max(0, end - i - 1);
      coParts.push(quoteChar + blankKeepNewlines(source.slice(i + 1, i + 1 + innerLen)) + (closed ? quoteChar : ''));
      lineHasCode = true;
      prevChar = quoteChar;
      prevWord = '';
      i = end;
      flushStart = i;
      continue;
    }

    // Template literal
    if (code === 96) {
      flushRaw(i);
      ncParts.push('`');
      coParts.push('`');
      lineHasCode = true;
      i++;
      flushStart = i;
      scanTemplateSegment();
      continue;
    }

    // Track braces for template literal interpolations
    if (code === 123) { // {
      braceDepth++;
      lineHasCode = true;
      prevChar = '{';
      prevWord = '';
      i++;
      continue;
    }
    if (code === 125) { // }
      if (braceDepth > 0) braceDepth--;
      lineHasCode = true;
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        i++;
        flushRaw(i);
        scanTemplateSegment();
        continue;
      }
      prevChar = '}';
      prevWord = '';
      i++;
      continue;
    }

    if (code !== 32 && code !== 9 && code !== 13) {
      lineHasCode = true;
      updatePrev(source[i], code);
    }
    i++;
  }

  flushRaw(len);
  finishLine();

  return {
    noComments: ncParts.join(''),
    codeOnly: coParts.join(''),
    todos,
    lineStats: {
      lines: codeLines + commentLines + blankLines,
      codeLines,
      commentLines,
      blankLines,
    },
  };
}

/**
 * Compute lightweight Python lexing: comment/docstring stripping, line counts, TODOs.
 */
function lexPython(source, relPath) {
  const lines = source.split(/\r?\n/);
  const codeLinesArr = [];
  const noCommentLinesArr = [];
  const todos = [];

  let inTriple = null;
  let tripleStartLine = 0;
  let tripleBuffer = '';
  let tripleIsStandalone = false;
  let codeLines = 0;
  let commentLines = 0;
  let blankLines = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    const lineNo = idx + 1;

    if (inTriple) {
      const endPos = raw.indexOf(inTriple);
      if (endPos === -1) {
        tripleBuffer += raw + '\n';
        noCommentLinesArr.push(raw);
        codeLinesArr.push(' '.repeat(raw.length));
        if (tripleIsStandalone) commentLines++;
        else codeLines++;
        continue;
      }
      tripleBuffer += raw.slice(0, endPos);
      extractTodosFromComment(tripleBuffer, tripleStartLine, relPath, todos);
      const after = raw.slice(endPos + 3);
      inTriple = null;
      tripleBuffer = '';
      // Process remainder of line normally
      const prefixPad = ' '.repeat(endPos + 3);
      const tailRes = scanPythonLine(after, lineNo, relPath, todos);
      noCommentLinesArr.push(raw.slice(0, endPos + 3) + tailRes.noComment);
      codeLinesArr.push(prefixPad + tailRes.codeOnly);
      if (tailRes.hasCode) codeLines++;
      else commentLines++;
      continue;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
      noCommentLinesArr.push(raw);
      codeLinesArr.push(raw);
      blankLines++;
      continue;
    }

    if (trimmed.startsWith('#')) {
      extractTodosFromComment(trimmed, lineNo, relPath, todos);
      noCommentLinesArr.push(' '.repeat(raw.length));
      codeLinesArr.push(' '.repeat(raw.length));
      commentLines++;
      continue;
    }

    const res = scanPythonLine(raw, lineNo, relPath, todos);
    if (res.openTriple) {
      inTriple = res.openTriple;
      tripleStartLine = lineNo;
      tripleBuffer = res.tripleText;
      tripleIsStandalone = !res.hasCodeBeforeTriple;
      noCommentLinesArr.push(res.noComment);
      codeLinesArr.push(res.codeOnly);
      if (res.hasCode) codeLines++;
      else commentLines++;
      continue;
    }

    noCommentLinesArr.push(res.noComment);
    codeLinesArr.push(res.codeOnly);
    if (res.hasCode) codeLines++;
    else if (res.hasComment) commentLines++;
    else blankLines++;
  }

  return {
    noComments: noCommentLinesArr.join('\n'),
    codeOnly: codeLinesArr.join('\n'),
    todos,
    lineStats: {
      lines: lines.length,
      codeLines,
      commentLines,
      blankLines,
    },
  };
}

function scanPythonLine(raw, lineNo, relPath, todos) {
  let i = 0;
  const n = raw.length;
  let nc = '';
  let co = '';
  let hasCode = false;
  let hasComment = false;

  while (i < n) {
    const ch = raw[i];
    if (ch === '#') {
      const comment = raw.slice(i);
      extractTodosFromComment(comment, lineNo, relPath, todos);
      nc += ' '.repeat(n - i);
      co += ' '.repeat(n - i);
      hasComment = true;
      break;
    }
    if (ch === '"' || ch === "'") {
      const triple = raw.slice(i, i + 3);
      if (triple === '"""' || triple === "'''") {
        const closePos = raw.indexOf(triple, i + 3);
        if (closePos === -1) {
          const rest = raw.slice(i);
          return {
            noComment: nc + rest,
            codeOnly: co + ' '.repeat(rest.length),
            hasCode,
            hasComment,
            hasCodeBeforeTriple: hasCode,
            openTriple: triple,
            tripleText: raw.slice(i + 3) + '\n',
          };
        }
        const seg = raw.slice(i, closePos + 3);
        const inner = raw.slice(i + 3, closePos);
        if (!hasCode) {
          hasComment = true;
          extractTodosFromComment(inner, lineNo, relPath, todos);
        } else {
          hasCode = true;
        }
        nc += seg;
        co += ' '.repeat(seg.length);
        i = closePos + 3;
        continue;
      }
      hasCode = true;
      nc += ch;
      co += ch;
      i++;
      while (i < n) {
        const sc = raw[i];
        if (sc === '\\' && i + 1 < n) {
          nc += sc + raw[i + 1];
          co += '  ';
          i += 2;
          continue;
        }
        if (sc === ch) {
          nc += sc;
          co += sc;
          i++;
          break;
        }
        nc += sc;
        co += ' ';
        i++;
      }
      continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') hasCode = true;
    nc += ch;
    co += ch;
    i++;
  }

  return {
    noComment: nc,
    codeOnly: co,
    hasCode,
    hasComment,
    openTriple: null,
  };
}

function countBranchesJs(codeOnly) {
  const re = /\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?|\?(?![.?])/g;
  const matches = codeOnly.match(re);
  return matches ? matches.length : 0;
}

function countBranchesPy(codeOnly) {
  const re = /\b(?:if|elif|for|while|except|with|and|or)\b/g;
  const matches = codeOnly.match(re);
  return matches ? matches.length : 0;
}

function parseJavaScriptFile(source, relPath, bytes, language) {
  const lexed = lexJavaScript(source, relPath);
  const { noComments, codeOnly, todos, lineStats } = lexed;
  const lineStarts = buildLineStarts(source);

  const imports = [];
  const importSeen = new Set();
  const addImport = (specifier, line) => {
    const clean = specifier.trim();
    if (!clean) return;
    const key = `${clean}\0${line}`;
    if (importSeen.has(key)) return;
    importSeen.add(key);
    imports.push({ specifier: clean, kind: 'external', resolved: null, line });
  };

  const readSpecFromMatch = (m) => {
    const specEnd = m.index + m[0].length - 1;
    const specStart = specEnd - m[2].length;
    return noComments.slice(specStart, specEnd);
  };

  // Static imports: import ... from 'spec' and side-effect import 'spec'
  // Matched on `codeOnly` (strings blanked) to prevent ReDoS & false matches inside literals.
  for (const m of codeOnly.matchAll(STATIC_IMPORT_RE)) {
    const leadOffset = m[0][0] === ';' || m[0][0] === '\n' ? 1 : 0;
    addImport(readSpecFromMatch(m), offsetToLine(lineStarts, m.index + leadOffset));
  }

  // Re-exports: export ... from 'spec'
  for (const m of codeOnly.matchAll(RE_EXPORT_RE)) {
    const leadOffset = m[0][0] === ';' || m[0][0] === '\n' ? 1 : 0;
    addImport(readSpecFromMatch(m), offsetToLine(lineStarts, m.index + leadOffset));
  }

  // CommonJS require('spec')
  for (const m of codeOnly.matchAll(REQUIRE_RE)) {
    const ncSlice = noComments.slice(m.index, m.index + m[0].length);
    const quoteIdx = ncSlice.indexOf(m[1]);
    const specStart = m.index + quoteIdx + 1;
    addImport(noComments.slice(specStart, specStart + m[2].length), offsetToLine(lineStarts, m.index));
  }

  // Dynamic import('spec')
  for (const m of codeOnly.matchAll(DYN_IMPORT_RE)) {
    const ncSlice = noComments.slice(m.index, m.index + m[0].length);
    const quoteIdx = ncSlice.indexOf(m[1]);
    const specStart = m.index + quoteIdx + 1;
    addImport(noComments.slice(specStart, specStart + m[2].length), offsetToLine(lineStarts, m.index));
  }

  const exportsSet = new Set();
  const symbols = [];
  const symbolSeen = new Set();
  const addSymbol = (name, kind, line, exported = false) => {
    if (!name || JS_CONTROL_KEYWORDS.has(name)) return;
    const key = `${kind}:${name}:${line}`;
    if (symbolSeen.has(key)) return;
    symbolSeen.add(key);
    symbols.push({ name, kind, line, exported: Boolean(exported) });
  };

  const addExport = (name) => {
    if (!name) return;
    exportsSet.add(name);
  };

  // Scan declarations using codeOnly line-by-line with lightweight brace/class tracking
  const codeLines = codeOnly.split('\n');
  const ncLines = noComments.split('\n');
  const classBraceStack = [];
  let braceDepth = 0;
  let pendingClass = false;
  let pendingClassAngleDepth = 0;
  let pendingClassDepth = 0;

  for (let idx = 0; idx < codeLines.length; idx++) {
    const lineNo = idx + 1;
    const line = codeLines[idx];
    const ncLine = ncLines[idx] || '';
    const trimmed = line.trim();
    const inClass = classBraceStack.length > 0 && braceDepth === classBraceStack[classBraceStack.length - 1] + 1;

    if (trimmed) {
      // Export default
      const expDefNamed = trimmed.match(/^export\s+default\s+(?:async\s+)?(function\*?|class)\s+([A-Za-z_$][\w$]*)/);
      if (expDefNamed) {
        const kind = expDefNamed[1].startsWith('class') ? 'class' : 'function';
        addExport(expDefNamed[2]);
        addSymbol(expDefNamed[2], kind, lineNo, true);
        if (kind === 'class') {
          pendingClass = true;
          pendingClassAngleDepth = 0;
          pendingClassDepth = braceDepth;
        }
      } else if (/^export\s+default\b/.test(trimmed)) {
        addExport('default');
      } else {
        // Export function / class / const / let / var / type / interface
        const expFn = trimmed.match(/^export\s+(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/);
        const expCls = trimmed.match(/^export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
        const expConst = trimmed.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
        const expType = trimmed.match(/^export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/);

        if (expFn) {
          addExport(expFn[1]);
          addSymbol(expFn[1], 'function', lineNo, true);
        } else if (expCls) {
          addExport(expCls[1]);
          addSymbol(expCls[1], 'class', lineNo, true);
          pendingClass = true;
          pendingClassAngleDepth = 0;
          pendingClassDepth = braceDepth;
        } else if (expConst) {
          addExport(expConst[1]);
          addSymbol(expConst[1], 'const', lineNo, true);
        } else if (expType) {
          addExport(expType[1]);
          addSymbol(expType[1], 'const', lineNo, true);
        } else {
          // Non-exported declarations
          const fnDecl = trimmed.match(/^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/);
          const clsDecl = trimmed.match(/^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/);
          const constDecl = braceDepth === 0 ? trimmed.match(/^(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=/) : null;
          if (fnDecl) {
            addSymbol(fnDecl[1], 'function', lineNo, false);
          } else if (clsDecl) {
            addSymbol(clsDecl[1], 'class', lineNo, false);
            pendingClass = true;
            pendingClassAngleDepth = 0;
            pendingClassDepth = braceDepth;
          } else if (constDecl) {
            addSymbol(constDecl[1], 'const', lineNo, false);
          } else if (inClass) {
            const methodMatch = trimmed.match(/^(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::\s*[^{]+)?\{/);
            if (methodMatch && !JS_CONTROL_KEYWORDS.has(methodMatch[1])) {
              addSymbol(methodMatch[1], 'method', lineNo, false);
            }
          }
        }
      }

      // CommonJS exports
      const cjsNamed = trimmed.match(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/);
      if (cjsNamed) addExport(cjsNamed[1]);
      if (/^module\.exports\s*=/.test(trimmed) && exportsSet.size === 0) addExport('default');

      // HTTP Routes: Express/Fastify/Hono style
      const fwRoute = ncLine.match(FW_ROUTE_RE);
      if (fwRoute) {
        addSymbol(`${fwRoute[1].toUpperCase()} ${fwRoute[2]}`, 'route', lineNo, true);
      }

      // HTTP Routes: native Node http pathname/method checks (OmniAgent style)
      const nativeRouteA = ncLine.match(/pathname\s*===?\s*['"]([^'"]+)['"]\s*&&\s*method\s*===?\s*['"]([A-Z]+)['"]/i);
      const nativeRouteB = ncLine.match(/method\s*===?\s*['"]([A-Z]+)['"]\s*&&\s*pathname\s*===?\s*['"]([^'"]+)['"]/i);
      if (nativeRouteA) {
        addSymbol(`${nativeRouteA[2].toUpperCase()} ${nativeRouteA[1]}`, 'route', lineNo, true);
      } else if (nativeRouteB) {
        addSymbol(`${nativeRouteB[1].toUpperCase()} ${nativeRouteB[2]}`, 'route', lineNo, true);
      }
    }

    // Update brace depth for the line (defer classBraceStack push until body `{` outside TS generics)
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (pendingClass) {
        if (ch === '<') {
          pendingClassAngleDepth++;
        } else if (ch === '>' && line[c - 1] !== '=' && pendingClassAngleDepth > 0) {
          pendingClassAngleDepth--;
        } else if (ch === ';' && pendingClassAngleDepth === 0 && braceDepth === pendingClassDepth) {
          pendingClass = false;
        }
      }
      if (ch === '{') {
        if (pendingClass && pendingClassAngleDepth === 0 && braceDepth === pendingClassDepth) {
          classBraceStack.push(braceDepth);
          pendingClass = false;
        }
        braceDepth++;
      } else if (ch === '}') {
        if (braceDepth > 0) braceDepth--;
        while (classBraceStack.length > 0 && braceDepth <= classBraceStack[classBraceStack.length - 1]) {
          classBraceStack.pop();
        }
      }
    }
  }

  // Named export blocks: export { a, b as c } (without `from` or with `from`)
  const namedExportBlockRe = /\bexport\s+\{([^}]+)\}/g;
  for (const m of noComments.matchAll(namedExportBlockRe)) {
    const items = m[1].split(',');
    for (const rawItem of items) {
      const cleaned = rawItem.replace(/\btype\s+/, '').trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const expName = (parts[1] || parts[0]).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(expName)) addExport(expName);
    }
  }

  // Mark existing symbols as exported if they appear in exportsSet (e.g. export { foo })
  for (const sym of symbols) {
    if (exportsSet.has(sym.name)) sym.exported = true;
  }

  const branchCount = countBranchesJs(codeOnly);
  const complexityScore = 1 + branchCount;

  return {
    imports,
    exports: [...exportsSet],
    symbols,
    todos,
    metrics: {
      lines: lineStats.lines,
      codeLines: lineStats.codeLines,
      commentLines: lineStats.commentLines,
      blankLines: lineStats.blankLines,
      branchCount,
      complexityScore,
      bytes,
      language,
    },
  };
}

function parsePythonFile(source, relPath, bytes) {
  const lexed = lexPython(source, relPath);
  const { noComments, codeOnly, todos, lineStats } = lexed;
  const ncLines = noComments.split('\n');
  const coLines = codeOnly.split('\n');

  const imports = [];
  const exportsList = [];
  const explicitAll = [];
  const symbols = [];
  const classIndentStack = [];
  let pendingRoute = null;

  // Handle multiline `from x import (\n  a,\n  b,\n)` and single-line imports
  let inFromImportParens = false;
  let activeFromModule = null;
  let activeFromLine = 0;
  let activeFromNames = [];

  for (let idx = 0; idx < ncLines.length; idx++) {
    const lineNo = idx + 1;
    const rawNc = ncLines[idx];
    const rawCo = coLines[idx] || '';
    const trimmed = rawNc.trim();
    const coTrimmed = rawCo.trim();
    if (!coTrimmed) continue;

    if (inFromImportParens) {
      const closeIdx = coTrimmed.indexOf(')');
      const chunk = closeIdx === -1 ? trimmed : trimmed.slice(0, trimmed.indexOf(')'));
      for (const part of chunk.split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (name && name !== '*') activeFromNames.push(name);
      }
      if (closeIdx !== -1) {
        imports.push({
          specifier: activeFromModule,
          importedNames: activeFromNames,
          kind: 'external',
          resolved: null,
          line: activeFromLine,
        });
        inFromImportParens = false;
        activeFromModule = null;
        activeFromNames = [];
      }
      continue;
    }

    const indent = rawNc.length - rawNc.trimStart().length;
    while (classIndentStack.length > 0 && indent <= classIndentStack[classIndentStack.length - 1]) {
      classIndentStack.pop();
    }

    // Route decorators
    const routeDec = trimmed.match(/^@(?:app|router|bp|blueprint)\.(get|post|put|patch|delete|options|head|route)\s*\(\s*['"]([^'"]+)['"]/i);
    if (routeDec) {
      pendingRoute = `${routeDec[1].toUpperCase()} ${routeDec[2]}`;
      symbols.push({ name: pendingRoute, kind: 'route', line: lineNo, exported: true });
      continue;
    }

    // `from module import a, b`
    const fromMatch = trimmed.match(/^from\s+(\.+[\w.]*|[\w.]+)\s+import\s+(.+)$/);
    if (fromMatch) {
      const mod = fromMatch[1];
      const rest = fromMatch[2];
      if (rest.includes('(') && !rest.includes(')')) {
        inFromImportParens = true;
        activeFromModule = mod;
        activeFromLine = lineNo;
        const inner = rest.slice(rest.indexOf('(') + 1);
        activeFromNames = inner
          .split(',')
          .map((p) => p.trim().split(/\s+as\s+/)[0]?.trim())
          .filter((p) => p && p !== '*');
      } else {
        const names = rest
          .replace(/[()]/g, '')
          .split(',')
          .map((p) => p.trim().split(/\s+as\s+/)[0]?.trim())
          .filter((p) => p && p !== '*');
        imports.push({
          specifier: mod,
          importedNames: names,
          kind: 'external',
          resolved: null,
          line: lineNo,
        });
      }
      continue;
    }

    // `import a, b as c`
    const impMatch = trimmed.match(/^import\s+(.+)$/);
    if (impMatch) {
      for (const part of impMatch[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (mod) {
          imports.push({ specifier: mod, importedNames: [], kind: 'external', resolved: null, line: lineNo });
        }
      }
      continue;
    }

    // `__all__ = [...]`
    if (indent === 0) {
      const allMatch = trimmed.match(/^__all__\s*=\s*[\[(]([^\])]+)[\])]/);
      if (allMatch) {
        for (const q of allMatch[1].matchAll(/['"]([A-Za-z_][\w]*)['"]/g)) {
          explicitAll.push(q[1]);
        }
      }
    }

    // Class declaration
    const clsMatch = coTrimmed.match(/^class\s+([A-Za-z_][\w]*)\b/);
    if (clsMatch) {
      const name = clsMatch[1];
      const exported = indent === 0 && !name.startsWith('_');
      symbols.push({ name, kind: 'class', line: lineNo, exported });
      if (exported) exportsList.push(name);
      classIndentStack.push(indent);
      pendingRoute = null;
      continue;
    }

    // Function / method declaration
    const defMatch = coTrimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
    if (defMatch) {
      const name = defMatch[1];
      const isMethod = classIndentStack.length > 0 && indent > classIndentStack[classIndentStack.length - 1];
      const exported = !isMethod && indent === 0 && !name.startsWith('_');
      symbols.push({ name, kind: isMethod ? 'method' : 'function', line: lineNo, exported });
      if (exported) exportsList.push(name);
      pendingRoute = null;
      continue;
    }

    // Module-level UPPER_SNAKE constant
    if (indent === 0) {
      const constMatch = coTrimmed.match(/^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/);
      if (constMatch) {
        const name = constMatch[1];
        const exported = !name.startsWith('_');
        symbols.push({ name, kind: 'const', line: lineNo, exported });
        if (exported) exportsList.push(name);
      }
    }
  }

  const finalExports = explicitAll.length > 0 ? [...new Set(explicitAll)] : [...new Set(exportsList)];
  if (explicitAll.length > 0) {
    const allSet = new Set(explicitAll);
    for (const sym of symbols) {
      if (sym.kind !== 'method' && sym.kind !== 'route') sym.exported = allSet.has(sym.name);
    }
  }

  const branchCount = countBranchesPy(codeOnly);
  const complexityScore = 1 + branchCount;

  return {
    imports,
    exports: finalExports,
    symbols,
    todos,
    metrics: {
      lines: lineStats.lines,
      codeLines: lineStats.codeLines,
      commentLines: lineStats.commentLines,
      blankLines: lineStats.blankLines,
      branchCount,
      complexityScore,
      bytes,
      language: 'python',
    },
  };
}

function resolveJsImport(fromFile, specifier, fileSet, lowerMap) {
  const cleanSpec = specifier.split(/[?#]/)[0];
  if (!cleanSpec) return { kind: 'external', resolved: null };

  if (cleanSpec.startsWith('node:')) {
    return { kind: 'builtin', resolved: null };
  }
  if (!cleanSpec.startsWith('.') && !cleanSpec.startsWith('/')) {
    const base = cleanSpec.startsWith('@') ? cleanSpec : cleanSpec.split('/')[0];
    if (NODE_BUILTINS.has(cleanSpec) || NODE_BUILTIN_BASES.has(base)) {
      return { kind: 'builtin', resolved: null };
    }
    return { kind: 'external', resolved: null };
  }

  const fromDir = path.posix.dirname(fromFile);
  const candidateBase = cleanSpec.startsWith('/')
    ? path.posix.normalize(cleanSpec.slice(1))
    : path.posix.normalize(path.posix.join(fromDir, cleanSpec));

  const tryMatch = (p) => {
    const norm = path.posix.normalize(p).replace(/^\.\//, '');
    if (fileSet.has(norm)) return norm;
    const lower = norm.toLowerCase();
    return lowerMap.get(lower) || null;
  };

  let hit = tryMatch(candidateBase);
  if (hit) return { kind: 'local', resolved: hit };

  // ESM TypeScript extension swaps (.js -> .ts/.tsx/.mjs, .jsx -> .tsx)
  const ext = path.posix.extname(candidateBase);
  if (ext === '.js') {
    const stem = candidateBase.slice(0, -3);
    for (const alt of ['.ts', '.tsx', '.mjs', '.cjs']) {
      hit = tryMatch(stem + alt);
      if (hit) return { kind: 'local', resolved: hit };
    }
  } else if (ext === '.jsx') {
    hit = tryMatch(candidateBase.slice(0, -4) + '.tsx');
    if (hit) return { kind: 'local', resolved: hit };
  }

  // Append extension
  for (const rExt of RESOLVE_EXT_ORDER) {
    hit = tryMatch(candidateBase + rExt);
    if (hit) return { kind: 'local', resolved: hit };
  }

  // Directory index
  for (const idxFile of INDEX_FILES) {
    hit = tryMatch(path.posix.join(candidateBase, idxFile));
    if (hit) return { kind: 'local', resolved: hit };
  }

  return { kind: 'local', resolved: null };
}

function resolvePythonImport(fromFile, imp, fileSet, lowerMap) {
  const spec = imp.specifier;
  const importedNames = imp.importedNames || [];
  const tryMatch = (p) => {
    const norm = path.posix.normalize(p).replace(/^\.\//, '').replace(/^\/+/, '');
    if (fileSet.has(norm)) return norm;
    return lowerMap.get(norm.toLowerCase()) || null;
  };

  const resolvedPaths = [];
  const seen = new Set();
  const addHit = (hit) => {
    if (hit && !seen.has(hit)) {
      seen.add(hit);
      resolvedPaths.push(hit);
    }
  };

  if (spec.startsWith('.')) {
    const dotMatch = spec.match(/^(\.+)(.*)$/);
    const level = dotMatch ? dotMatch[1].length : 1;
    const modRest = dotMatch ? dotMatch[2] : '';
    let baseDir = path.posix.dirname(fromFile);
    for (let i = 1; i < level; i++) {
      baseDir = path.posix.dirname(baseDir);
    }
    const relMod = modRest ? modRest.replace(/\./g, '/') : '';
    const targetBase = relMod ? path.posix.join(baseDir, relMod) : baseDir;

    if (relMod) {
      addHit(tryMatch(`${targetBase}.py`) || tryMatch(`${targetBase}/__init__.py`));
    }
    for (const name of importedNames) {
      addHit(tryMatch(`${targetBase}/${name}.py`) || tryMatch(`${targetBase}/${name}/__init__.py`));
    }
    if (resolvedPaths.length === 0) {
      addHit(tryMatch(`${targetBase}/__init__.py`));
    }
    return { kind: 'local', resolved: resolvedPaths[0] || null, resolvedPaths };
  }

  const modPath = spec.replace(/\./g, '/');
  addHit(tryMatch(`${modPath}.py`) || tryMatch(`${modPath}/__init__.py`));
  for (const name of importedNames) {
    addHit(tryMatch(`${modPath}/${name}.py`) || tryMatch(`${modPath}/${name}/__init__.py`));
  }
  if (resolvedPaths.length > 0) {
    return { kind: 'local', resolved: resolvedPaths[0], resolvedPaths };
  }

  const rootPkg = spec.split('.')[0];
  if (PYTHON_STDLIB.has(rootPkg)) return { kind: 'builtin', resolved: null, resolvedPaths: [] };
  return { kind: 'external', resolved: null, resolvedPaths: [] };
}

/**
 * Iterative Tarjan strongly connected components algorithm.
 * Returns array of SCC arrays containing node ids.
 */
function findStronglyConnectedComponents(nodeIds, adjMap) {
  let index = 0;
  const indices = new Map();
  const lowlinks = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  for (const startId of nodeIds) {
    if (indices.has(startId)) continue;

    // Explicit call frame: { v, neighbors, nextIdx }
    const callStack = [{ v: startId, neighbors: adjMap.get(startId) || [], nextIdx: 0 }];
    indices.set(startId, index);
    lowlinks.set(startId, index);
    index++;
    stack.push(startId);
    onStack.add(startId);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const { v, neighbors } = frame;

      if (frame.nextIdx < neighbors.length) {
        const w = neighbors[frame.nextIdx++];
        if (!indices.has(w)) {
          indices.set(w, index);
          lowlinks.set(w, index);
          index++;
          stack.push(w);
          onStack.add(w);
          callStack.push({ v: w, neighbors: adjMap.get(w) || [], nextIdx: 0 });
        } else if (onStack.has(w)) {
          if (indices.get(w) < lowlinks.get(v)) lowlinks.set(v, indices.get(w));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          if (lowlinks.get(v) < lowlinks.get(parent)) lowlinks.set(parent, lowlinks.get(v));
        }
        if (lowlinks.get(v) === indices.get(v)) {
          const scc = [];
          while (true) {
            const w = stack.pop();
            onStack.delete(w);
            scc.push(w);
            if (w === v) break;
          }
          sccs.push(scc);
        }
      }
    }
  }

  return sccs;
}

/**
 * Detect unique normalized circular dependency paths from the directed graph.
 * Returns `{ cycles: string[][], cycleNodes: Set<string> }`.
 */
function detectCycles(nodeIds, adjMap) {
  const sccs = findStronglyConnectedComponents(nodeIds, adjMap);
  const cycleNodes = new Set();
  const cycles = [];
  const seenKeys = new Set();

  const recordCycle = (pathNodes) => {
    const key = pathNodes.join(' -> ');
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    cycles.push(pathNodes);
  };

  for (const scc of sccs) {
    if (scc.length === 1) {
      const only = scc[0];
      const neighbors = adjMap.get(only) || [];
      if (neighbors.includes(only)) {
        cycleNodes.add(only);
        recordCycle([only, only]);
      }
      continue;
    }

    const sortedScc = [...scc].sort();
    const sccSet = new Set(sortedScc);
    for (const id of sortedScc) cycleNodes.add(id);

    // Canonical Johnson-style bounded DFS: start at minimum node id in each cycle
    let dfsSteps = 0;
    for (let sIdx = 0; sIdx < sortedScc.length && cycles.length < MAX_CYCLES && dfsSteps < MAX_CYCLE_DFS_STEPS; sIdx++) {
      const start = sortedScc[sIdx];
      const allowed = new Set(sortedScc.slice(sIdx));
      const pathStack = [start];
      const inPath = new Set([start]);

      const dfs = (current) => {
        if (cycles.length >= MAX_CYCLES || dfsSteps >= MAX_CYCLE_DFS_STEPS) return;
        const neighbors = adjMap.get(current) || [];
        for (const next of neighbors) {
          if (cycles.length >= MAX_CYCLES || dfsSteps >= MAX_CYCLE_DFS_STEPS) return;
          dfsSteps++;
          if (!sccSet.has(next) || !allowed.has(next)) continue;
          if (next === start) {
            recordCycle([...pathStack, start]);
          } else if (!inPath.has(next) && pathStack.length < MAX_CYCLE_DEPTH) {
            inPath.add(next);
            pathStack.push(next);
            dfs(next);
            pathStack.pop();
            inPath.delete(next);
          }
        }
      };

      dfs(start);
    }
  }

  return { cycles, cycleNodes };
}

function fuzzyScore(queryLower, name) {
  if (!queryLower) return 1;
  const target = name.toLowerCase();
  if (target === queryLower) return 1000;
  if (target.startsWith(queryLower)) return 800 - Math.min(100, target.length - queryLower.length);

  const subIdx = target.indexOf(queryLower);
  if (subIdx !== -1) {
    const prev = target[subIdx - 1];
    const boundaryBonus = prev === '_' || prev === '-' || prev === '/' || prev === ' ' || prev === '.' ? 120 : 0;
    const camelBonus = /[A-Z]/.test(name[subIdx] || '') ? 80 : 0;
    return 500 + boundaryBonus + camelBonus - Math.min(100, subIdx * 2);
  }

  // Ordered subsequence fuzzy match
  let qi = 0;
  let gaps = 0;
  let lastMatch = -1;
  for (let ti = 0; ti < target.length && qi < queryLower.length; ti++) {
    if (target[ti] === queryLower[qi]) {
      if (lastMatch !== -1) gaps += ti - lastMatch - 1;
      lastMatch = ti;
      qi++;
    }
  }
  if (qi < queryLower.length) return 0;
  return Math.max(10, 300 - gaps * 8 - Math.min(80, target.length));
}

/**
 * Pure-JS Workspace Code Intelligence & Dependency Graph Engine.
 * Zero external dependencies — safe against symlink loops, oversized files, and binary blobs.
 */
export class CodeIntelService {
  constructor({ workspacePath = process.cwd(), cacheTtlMs = 30_000 } = {}) {
    this.workspacePath = path.resolve(workspacePath);
    this.cacheTtlMs = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : 30_000;
    this._cache = new Map();
  }

  clearCache(workspacePath = null) {
    if (workspacePath === null) {
      this._cache.clear();
      return;
    }
    this._cache.delete(path.resolve(workspacePath));
  }

  _setCache(key, entry) {
    if (this.cacheTtlMs <= 0) return;
    const now = Date.now();
    for (const [k, v] of this._cache) {
      if (now >= v.expiresAt) this._cache.delete(k);
    }
    if (this._cache.has(key)) {
      this._cache.delete(key);
    }
    while (this._cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey === undefined) break;
      this._cache.delete(oldestKey);
    }
    this._cache.set(key, entry);
  }

  scan({ workspacePath = this.workspacePath, maxFiles = 300, force = false } = {}) {
    const resolvedRoot = path.resolve(workspacePath || this.workspacePath);
    const limit = Math.max(1, Number(maxFiles) || 300);

    if (!force && this.cacheTtlMs > 0) {
      const cached = this._cache.get(resolvedRoot);
      if (cached && cached.maxFiles === limit && Date.now() < cached.expiresAt) {
        return cloneScanResult(cached.result);
      }
    }

    const collectedPaths = [];
    const visitedRealDirs = new Set();

    let rootReal;
    try {
      const rootStat = fs.statSync(resolvedRoot);
      if (!rootStat.isDirectory()) {
        throw new Error(`Workspace path is not a directory: ${resolvedRoot}`);
      }
      rootReal = fs.realpathSync(resolvedRoot);
      visitedRealDirs.add(process.platform === 'win32' ? rootReal.toLowerCase() : rootReal);
    } catch {
      const empty = this._buildEmptyResult(resolvedRoot);
      if (this.cacheTtlMs > 0) {
        this._setCache(resolvedRoot, { maxFiles: limit, expiresAt: Date.now() + this.cacheTtlMs, result: empty });
      }
      return cloneScanResult(empty);
    }

    const walk = (dir) => {
      if (collectedPaths.length >= limit) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (collectedPaths.length >= limit) break;
        if (IGNORED_DIRS.has(entry.name)) continue;

        const fullPath = path.join(dir, entry.name);
        let lstat;
        try {
          lstat = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        // Guard against symlink loops and external escapes
        if (lstat.isSymbolicLink()) continue;

        if (lstat.isDirectory()) {
          let realDir;
          try {
            realDir = fs.realpathSync(fullPath);
          } catch {
            continue;
          }
          const key = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
          if (visitedRealDirs.has(key)) continue;
          visitedRealDirs.add(key);
          walk(fullPath);
        } else if (lstat.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!SUPPORTED_EXTS.has(ext)) continue;
          if (lstat.size > MAX_FILE_BYTES) continue;
          collectedPaths.push({ fullPath, relPath: toPosix(path.relative(resolvedRoot, fullPath)), ext, size: lstat.size });
        }
      }
    };

    walk(resolvedRoot);

    const fileSet = new Set();
    const lowerMap = new Map();
    const parsedFiles = [];

    for (const item of collectedPaths) {
      let buf;
      try {
        buf = fs.readFileSync(item.fullPath);
      } catch {
        continue;
      }
      if (buf.length > MAX_FILE_BYTES || isBinaryBuffer(buf)) continue;

      const source = buf.toString('utf8');
      const language = getLanguageForExt(item.ext);
      const parsed = item.ext === '.py'
        ? parsePythonFile(source, item.relPath, buf.length)
        : parseJavaScriptFile(source, item.relPath, buf.length, language);

      fileSet.add(item.relPath);
      lowerMap.set(item.relPath.toLowerCase(), item.relPath);
      parsedFiles.push({
        path: item.relPath,
        dir: path.posix.dirname(item.relPath) === '.' ? '.' : path.posix.dirname(item.relPath),
        language,
        ext: item.ext,
        ...parsed,
      });
    }

    // Resolve imports and build directed dependency graph
    const adjMap = new Map();
    const reverseMap = new Map();
    const edgeSet = new Set();
    const edges = [];

    for (const f of parsedFiles) {
      adjMap.set(f.path, []);
      reverseMap.set(f.path, []);
    }

    for (const f of parsedFiles) {
      for (const imp of f.imports) {
        const res = f.ext === '.py'
          ? resolvePythonImport(f.path, imp, fileSet, lowerMap)
          : resolveJsImport(f.path, imp.specifier, fileSet, lowerMap);
        imp.kind = res.kind;
        imp.resolved = res.resolved;

        const targets = Array.isArray(res.resolvedPaths)
          ? res.resolvedPaths
          : (res.resolved ? [res.resolved] : []);
        for (const target of targets) {
          const edgeKey = `${f.path}\0${target}`;
          if (!edgeSet.has(edgeKey)) {
            edgeSet.add(edgeKey);
            edges.push({ from: f.path, to: target });
            adjMap.get(f.path).push(target);
            reverseMap.get(target).push(f.path);
          }
        }
      }
    }

    const nodeIds = parsedFiles.map((f) => f.path).sort();
    const { cycles, cycleNodes } = detectCycles(nodeIds, adjMap);

    let totalLines = 0;
    let totalCodeLines = 0;
    let totalSymbols = 0;
    let totalExports = 0;
    const allTodos = [];
    const byLanguage = {};

    const nodes = [];
    const hotspotCandidates = [];

    for (const f of parsedFiles) {
      const inDegree = reverseMap.get(f.path)?.length || 0;
      const outDegree = adjMap.get(f.path)?.length || 0;
      const complexity = f.metrics.complexityScore;
      const lines = f.metrics.lines;
      const todoCount = f.todos.length;
      const isCycle = cycleNodes.has(f.path);

      const hotspotScore = Number(
        (complexity * 1.5 + Math.log2(Math.max(1, lines)) * 4 + inDegree * 6 + todoCount * 3).toFixed(2)
      );

      f.inDegree = inDegree;
      f.outDegree = outDegree;
      f.importedBy = [...(reverseMap.get(f.path) || [])].sort();
      f.hotspotScore = hotspotScore;
      f.isCycle = isCycle;

      totalLines += lines;
      totalCodeLines += f.metrics.codeLines;
      totalSymbols += f.symbols.length;
      totalExports += f.exports.length;
      byLanguage[f.language] = (byLanguage[f.language] || 0) + 1;
      for (const t of f.todos) allTodos.push(t);

      nodes.push({
        id: f.path,
        path: f.path,
        dir: f.dir,
        language: f.language,
        lines,
        complexity,
        exportCount: f.exports.length,
        inDegree,
        outDegree,
        hotspotScore,
        isCycle,
      });

      hotspotCandidates.push({
        path: f.path,
        dir: f.dir,
        language: f.language,
        lines,
        codeLines: f.metrics.codeLines,
        complexity,
        branchCount: f.metrics.branchCount,
        inDegree,
        outDegree,
        todoCount,
        exportCount: f.exports.length,
        symbolCount: f.symbols.length,
        isCycle,
        hotspotScore,
      });
    }

    nodes.sort((a, b) => a.path.localeCompare(b.path));
    hotspotCandidates.sort(
      (a, b) =>
        b.hotspotScore - a.hotspotScore ||
        b.complexity - a.complexity ||
        b.lines - a.lines ||
        a.path.localeCompare(b.path)
    );
    const hotspots = hotspotCandidates.slice(0, MAX_HOTSPOTS);

    const result = {
      workspacePath: resolvedRoot,
      scannedAt: new Date().toISOString(),
      stats: {
        totalFiles: parsedFiles.length,
        totalLines,
        totalCodeLines,
        totalSymbols,
        totalExports,
        totalTodos: allTodos.length,
        totalEdges: edges.length,
        cycleCount: cycles.length,
        byLanguage,
      },
      graph: { nodes, edges },
      hotspots,
      cycles,
      todos: allTodos,
      files: parsedFiles,
    };

    if (this.cacheTtlMs > 0) {
      this._setCache(resolvedRoot, {
        maxFiles: limit,
        expiresAt: Date.now() + this.cacheTtlMs,
        result,
      });
    }
    return cloneScanResult(result);
  }

  searchSymbols(query, { workspacePath = this.workspacePath, kind = null, limit = 40 } = {}) {
    const scanResult = this.scan({ workspacePath });
    const q = String(query || '').trim().toLowerCase();
    const kindFilter = kind ? String(kind).trim().toLowerCase() : null;
    const cap = Math.max(1, Number(limit) || 40);

    const matches = [];
    for (const file of scanResult.files) {
      for (const sym of file.symbols) {
        if (kindFilter && sym.kind !== kindFilter) continue;
        const score = fuzzyScore(q, sym.name);
        if (score <= 0) continue;
        matches.push({
          name: sym.name,
          file: file.path,
          line: sym.line,
          kind: sym.kind,
          exported: Boolean(sym.exported),
          score,
        });
      }
    }

    matches.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.exported) - Number(a.exported) ||
        a.name.length - b.name.length ||
        a.name.localeCompare(b.name)
    );

    return matches.slice(0, cap).map(({ name, file, line, kind: symKind, exported }) => ({
      name,
      file,
      line,
      kind: symKind,
      exported,
    }));
  }

  getFileSummary(relPath, { workspacePath = this.workspacePath } = {}) {
    if (!relPath) return null;
    const scanResult = this.scan({ workspacePath });
    const resolvedRoot = scanResult.workspacePath;

    let normalized = toPosix(String(relPath)).replace(/^\.\//, '');
    if (path.isAbsolute(relPath)) {
      normalized = toPosix(path.relative(resolvedRoot, path.resolve(relPath)));
    }
    const lowerTarget = normalized.toLowerCase();
    const found = scanResult.files.find(
      (f) => f.path === normalized || f.path.toLowerCase() === lowerTarget
    );
    if (!found) return null;

    return {
      path: found.path,
      dir: found.dir,
      language: found.language,
      metrics: { ...found.metrics },
      imports: found.imports.map((imp) => ({ ...imp })),
      importedBy: [...(found.importedBy || [])],
      exports: [...found.exports],
      symbols: found.symbols.map((s) => ({ ...s })),
      todos: found.todos.map((t) => ({ ...t })),
      inDegree: found.inDegree || 0,
      outDegree: found.outDegree || 0,
      hotspotScore: found.hotspotScore || 0,
      isCycle: Boolean(found.isCycle),
    };
  }

  toMarkdownReport(scanResult) {
    const res = scanResult || this.scan();
    const { workspacePath, scannedAt, stats, hotspots = [], cycles = [], todos = [] } = res;
    const langSummary = Object.entries(stats.byLanguage || {})
      .sort((a, b) => b[1] - a[1])
      .map(([lang, count]) => `${lang}: ${count}`)
      .join(', ') || 'none';

    const lines = [
      '# Code Intelligence Report',
      '',
      `- **Workspace**: \`${workspacePath}\``,
      `- **Scanned At**: ${scannedAt}`,
      `- **Languages**: ${langSummary}`,
      '',
      '## Repository Summary',
      '',
      '| Metric | Value |',
      '| :--- | ---: |',
      `| Files | ${stats.totalFiles} |`,
      `| Total Lines | ${stats.totalLines} |`,
      `| Code Lines | ${stats.totalCodeLines} |`,
      `| Symbols | ${stats.totalSymbols} |`,
      `| Exports | ${stats.totalExports} |`,
      `| Dependency Edges | ${stats.totalEdges} |`,
      `| Circular Dependencies | ${stats.cycleCount} |`,
      `| TODO / FIXME / HACK / XXX | ${stats.totalTodos} |`,
      '',
      '## Top Hotspots',
      '',
    ];

    if (hotspots.length === 0) {
      lines.push('_No source files analyzed._', '');
    } else {
      lines.push(
        '| File | Lang | Lines | Complexity | Fan-In | TODOs | Score | Cycle |',
        '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: |'
      );
      for (const h of hotspots.slice(0, 12)) {
        lines.push(
          `| \`${mdCell(h.path)}\` | ${mdCell(h.language)} | ${h.lines} | ${h.complexity} | ${h.inDegree} | ${h.todoCount} | ${h.hotspotScore} | ${h.isCycle ? 'YES' : '-'} |`
        );
      }
      lines.push('');
    }

    lines.push('## Circular Dependencies', '');
    if (cycles.length === 0) {
      lines.push('No circular dependencies detected.', '');
    } else {
      for (const cycle of cycles.slice(0, 20)) {
        lines.push(`- ${cycle.map((p) => `\`${p}\``).join(' -> ')}`);
      }
      if (cycles.length > 20) {
        lines.push(`- _...and ${cycles.length - 20} more cycles_`);
      }
      lines.push('');
    }

    lines.push('## Technical Debt (TODO / FIXME / HACK / XXX)', '');
    if (todos.length === 0) {
      lines.push('No TODO/FIXME/HACK/XXX comments detected.', '');
    } else {
      const byTag = {};
      for (const t of todos) byTag[t.tag] = (byTag[t.tag] || 0) + 1;
      const tagLine = Object.entries(byTag)
        .sort((a, b) => b[1] - a[1])
        .map(([tag, count]) => `**${tag}**: ${count}`)
        .join(' | ');
      lines.push(`Total: **${todos.length}** (${tagLine})`, '');
      for (const t of todos.slice(0, 15)) {
        lines.push(`- \`${t.file}:${t.line}\` [${t.tag}] ${t.snippet}`);
      }
      if (todos.length > 15) {
        lines.push(`- _...and ${todos.length - 15} more items_`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  _buildEmptyResult(resolvedRoot) {
    return {
      workspacePath: resolvedRoot,
      scannedAt: new Date().toISOString(),
      stats: {
        totalFiles: 0,
        totalLines: 0,
        totalCodeLines: 0,
        totalSymbols: 0,
        totalExports: 0,
        totalTodos: 0,
        totalEdges: 0,
        cycleCount: 0,
        byLanguage: {},
      },
      graph: { nodes: [], edges: [] },
      hotspots: [],
      cycles: [],
      todos: [],
      files: [],
    };
  }
}
