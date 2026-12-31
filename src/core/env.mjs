import fs from 'node:fs';
import path from 'node:path';

const VALID_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DANGEROUS_KEYS_UPPER = new Set([
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PATH',
  'COMSPEC',
  'PATHEXT',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  '__PROTO__',
  'CONSTRUCTOR',
  'PROTOTYPE',
]);

function parseEnvValue(rawVal) {
  const val = rawVal.trim();
  if (!val || val.startsWith('#')) return '';

  // Double-quoted value: support basic escapes and trailing `#` comment after closing quote
  if (val.startsWith('"') && val.length >= 2) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < val.length) {
      const ch = val[i];
      if (ch === '\\' && i + 1 < val.length) {
        const next = val[i + 1];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const trailing = val.slice(i + 1).trim();
      if (!trailing || trailing.startsWith('#')) {
        return out;
      }
    }
    return val;
  }

  // Single-quoted value: literal contents up to closing quote, ignore trailing `#` comment
  if (val.startsWith("'") && val.length >= 2) {
    const closeIdx = val.indexOf("'", 1);
    if (closeIdx !== -1) {
      const trailing = val.slice(closeIdx + 1).trim();
      if (!trailing || trailing.startsWith('#')) {
        return val.slice(1, closeIdx);
      }
    }
    return val;
  }

  // Unquoted value: strip inline `#` comments preceded by whitespace
  const commentIdx = val.search(/\s+#/);
  if (commentIdx !== -1) {
    return val.slice(0, commentIdx).trim();
  }
  return val;
}

/**
 * Zero-dependency .env loader with safety hardening.
 * Loads KEY=VALUE pairs into process.env without overwriting existing variables.
 */
export function loadDotEnv(filePath = path.resolve(process.cwd(), '.env'), { allowDangerous = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { loaded: false, count: 0 };
  }
  if (!stat.isFile()) {
    return { loaded: false, count: 0 };
  }

  let raw = fs.readFileSync(filePath, 'utf8');
  if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1);
  }

  let count = 0;
  for (const line of raw.split(/\r?\n/)) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^export\s+/.test(trimmed)) {
      trimmed = trimmed.replace(/^export\s+/, '').trim();
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!VALID_KEY_RE.test(key)) continue;
    if (!allowDangerous && DANGEROUS_KEYS_UPPER.has(key.toUpperCase())) continue;

    const val = parseEnvValue(trimmed.slice(eq + 1));
    if (process.env[key] === undefined) {
      process.env[key] = val;
      count++;
    }
  }
  return { loaded: true, filePath, count };
}
