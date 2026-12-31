import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'data',
  'dist',
  'build',
  'avatars',
  'coverage',
  '.next',
]);

const BINARY_PROBE_BYTES = 4096;
const MAX_LINE_PREVIEW = 220;
const MAX_FINDINGS_CAP = 500;
const PEM_HEADER_LABEL_RE = /^(?:(?:RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED) )?PRIVATE KEY$/;
const PEM_BEGIN_MARKER = '-----BEGIN ';
const PEM_DASHES = '-----';

const POSTURE_PENALTIES = {
  critical: 20,
  high: 10,
  warn: 4,
  info: 0,
  pass: 0,
};

const SECRET_PENALTIES = {
  critical: 25,
  high: 12,
  warn: 4,
  info: 0,
  pass: 0,
};

const SEVERITY_ORDER = {
  critical: 0,
  high: 1,
  warn: 2,
  info: 3,
  pass: 4,
};

const PLACEHOLDER_VALUE_RE = /example|xxxx+|•{3,}|\*{4,}|your[-_]|placeholder|replace[-_]?me|changeme|insert[-_]|sample[-_]?key|todo[-_]?key/i;
const PLACEHOLDER_PREFIX_RE = /^(?:sk-test|sk-your-|sk-example|ghp_test|ghp_your|xox[baprs]-test|xox[baprs]-your|aizasy-?test)/i;
const TEMPLATE_VALUE_RE = /^(?:\$\{.*\}|\{\{.*\}\}|<[^>]+>|\[REDACTED:[^\]]+\])$/;

const SHELL_BINARIES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
]);

const SUSPICIOUS_FLAG_RE = /^(?:-[ce]|--eval|-enc|-encodedcommand|-command|\/c|\/k)$/i;
const SHELL_META_RE = /[;&|`$<>]|\r|\n|\0/;
const DOWNLOAD_EXEC_RE = /\b(?:curl|wget|invoke-webrequest|iwr|certutil|bitsadmin)\b/i;
const DESTRUCTIVE_ARG_RE = /\b(?:rm\s+-rf|del\s+\/s|remove-item|sudo|chmod\s+777)\b/i;
const SECRET_ENV_NAME_RE = /(?:key|token|secret|password|passwd|credential|auth)/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Strictly linear, ReDoS-safe secret detection patterns.
 * Ordered from highest specificity to generic formats so overlapping secrets
 * are masked and reported under their most precise rule id.
 */
export const SECRET_PATTERNS = [
  {
    id: 'pem_private_key',
    label: 'PEM Private Key',
    severity: 'critical',
    regex: /-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED) )?PRIVATE KEY-----/g,
  },
  {
    id: 'anthropic_api_key',
    label: 'Anthropic API Key',
    severity: 'critical',
    regex: /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'openai_api_key',
    label: 'OpenAI API Key',
    severity: 'critical',
    regex: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'github_pat',
    label: 'GitHub Fine-Grained PAT',
    severity: 'critical',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    id: 'github_token',
    label: 'GitHub Personal Access Token',
    severity: 'critical',
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  },
  {
    id: 'google_api_key',
    label: 'Google API Key',
    severity: 'high',
    regex: /\bAIza[0-9A-Za-z_-]{30,60}\b/g,
  },
  {
    id: 'aws_access_key',
    label: 'AWS Access Key ID',
    severity: 'critical',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    id: 'slack_token',
    label: 'Slack Token',
    severity: 'high',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    id: 'jwt_token',
    label: 'JSON Web Token (JWT)',
    severity: 'high',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.ey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    id: 'url_secret_param',
    label: 'URL Secret Query Parameter',
    severity: 'high',
    regex: /([?&](?:api_?key|access_token|auth_token|client_secret|token|password|passwd|pwd|secret)=)([^&#\s"'`;,<>]{4,})/gi,
  },
  {
    id: 'bearer_token',
    label: 'Bearer Authorization Token',
    severity: 'high',
    regex: /(\bBearer[ \t]+)([A-Za-z0-9._~+/=-]{16,})/gi,
  },
];

/**
 * Pure O(n) redactor for PEM private key blocks and standalone private key headers.
 * Avoids regex backtracking on adversarial inputs with repeated BEGIN markers.
 */
function redactPemBlocks(input) {
  let out = '';
  let cursor = 0;

  while (cursor < input.length) {
    const beginIdx = input.indexOf(PEM_BEGIN_MARKER, cursor);
    if (beginIdx === -1) {
      out += input.slice(cursor);
      break;
    }

    const labelStart = beginIdx + PEM_BEGIN_MARKER.length;
    const labelEnd = input.indexOf(PEM_DASHES, labelStart);
    if (labelEnd === -1 || labelEnd - labelStart > 32) {
      out += input.slice(cursor, labelStart);
      cursor = labelStart;
      continue;
    }

    const label = input.slice(labelStart, labelEnd);
    if (!PEM_HEADER_LABEL_RE.test(label)) {
      out += input.slice(cursor, labelEnd + PEM_DASHES.length);
      cursor = labelEnd + PEM_DASHES.length;
      continue;
    }

    const headerEnd = labelEnd + PEM_DASHES.length;
    const endMarker = `-----END ${label}-----`;
    const endIdx = input.indexOf(endMarker, headerEnd);
    const nextBeginIdx = input.indexOf(PEM_BEGIN_MARKER, headerEnd);

    out += input.slice(cursor, beginIdx);
    out += '[REDACTED:pem_private_key]';

    if (endIdx !== -1 && (nextBeginIdx === -1 || endIdx < nextBeginIdx)) {
      cursor = endIdx + endMarker.length;
    } else {
      cursor = headerEnd;
    }
  }

  return out;
}

function classifyUrlSecretParam(prefix) {
  const lowered = String(prefix || '').toLowerCase();
  if (lowered.includes('pass') || lowered.includes('pwd=')) return 'url_password';
  if (lowered.includes('api_key') || lowered.includes('apikey')) return 'url_api_key';
  if (lowered.includes('token')) return 'url_token';
  return 'url_secret';
}

function isTemplateOrRedacted(value) {
  return TEMPLATE_VALUE_RE.test(value) || value.includes('[REDACTED:');
}

function isPlaceholderValue(ruleId, fullMatch, value) {
  const candidate = String(value || fullMatch || '').trim();
  if (!candidate) return true;
  if (isTemplateOrRedacted(candidate)) return true;
  if (ruleId === 'pem_private_key') return false;
  if (PLACEHOLDER_PREFIX_RE.test(candidate)) return true;
  if (PLACEHOLDER_VALUE_RE.test(candidate)) return true;
  return false;
}

/**
 * Replace matched API keys, tokens, PEM private keys, bearer headers, and URL
 * secret query parameters with `[REDACTED:<type>]`. Pure and idempotent.
 */
export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let result = String(text);
  if (!result) return '';

  // 1. Redact PEM private key blocks and lone headers in guaranteed O(n) time
  result = redactPemBlocks(result);

  // 2. Apply all non-PEM patterns from fresh RegExp instances (never mutates exported lastIndex)
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.id === 'pem_private_key') continue;
    const re = new RegExp(pattern.regex.source, pattern.regex.flags);

    if (pattern.id === 'url_secret_param') {
      result = result.replace(re, (full, prefix, value) => {
        if (isTemplateOrRedacted(value)) return full;
        return `${prefix}[REDACTED:${classifyUrlSecretParam(prefix)}]`;
      });
    } else if (pattern.id === 'bearer_token') {
      result = result.replace(re, (full, prefix, value) => {
        if (isTemplateOrRedacted(value)) return full;
        return `${prefix}[REDACTED:bearer_token]`;
      });
    } else {
      result = result.replace(re, `[REDACTED:${pattern.id}]`);
    }
  }

  return result;
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function isPathInsideRoot(rootReal, targetReal) {
  const isWin = process.platform === 'win32';
  const cmpRoot = isWin ? rootReal.toLowerCase() : rootReal;
  const cmpTarget = isWin ? targetReal.toLowerCase() : targetReal;
  const rel = path.relative(cmpRoot, cmpTarget);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function hasNullBytePrefix(filePath, probeBytes = BINARY_PROBE_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(probeBytes);
    const bytesRead = fs.readSync(fd, buf, 0, probeBytes, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures
      }
    }
  }
}

function overlapsRange(covered, start, end) {
  for (const [s, e] of covered) {
    if (start < e && end > s) return true;
  }
  return false;
}

function buildRedactedPreview(line, matchStart) {
  // Always redact the FULL line first so truncation can never expose a secret prefix
  const redactedLine = redactSecrets(line).trim();
  if (redactedLine.length <= MAX_LINE_PREVIEW) return redactedLine;
  const anchor = Math.max(0, Math.min(matchStart, redactedLine.length));
  const half = Math.floor(MAX_LINE_PREVIEW / 2);
  let sliceStart = Math.max(0, anchor - half);
  let sliceEnd = sliceStart + MAX_LINE_PREVIEW;
  if (sliceEnd > redactedLine.length) {
    sliceEnd = redactedLine.length;
    sliceStart = Math.max(0, sliceEnd - MAX_LINE_PREVIEW);
  }
  const prefix = sliceStart > 0 ? '...' : '';
  const suffix = sliceEnd < redactedLine.length ? '...' : '';
  return `${prefix}${redactedLine.slice(sliceStart, sliceEnd)}${suffix}`;
}

function scanLineForSecrets(line) {
  const hits = [];
  const covered = [];

  for (const pattern of SECRET_PATTERNS) {
    const re = new RegExp(pattern.regex.source, pattern.regex.flags);
    let match;
    while ((match = re.exec(line)) !== null) {
      const fullMatch = match[0];
      if (!fullMatch) {
        re.lastIndex++;
        continue;
      }

      let valueStart = match.index;
      let valueEnd = match.index + fullMatch.length;
      let candidateValue = fullMatch;

      if (pattern.id === 'url_secret_param' || pattern.id === 'bearer_token') {
        const prefix = match[1] || '';
        candidateValue = match[2] || '';
        valueStart = match.index + prefix.length;
        valueEnd = valueStart + candidateValue.length;
      }

      if (overlapsRange(covered, valueStart, valueEnd)) continue;
      if (isPlaceholderValue(pattern.id, fullMatch, candidateValue)) continue;

      covered.push([valueStart, valueEnd]);
      hits.push({
        ruleId: pattern.id,
        label: pattern.label,
        severity: pattern.severity,
        matchStart: match.index,
      });
    }
  }

  return hits;
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

function parseUrlSafe(rawUrl) {
  try {
    return new URL(String(rawUrl || '').trim());
  } catch {
    return null;
  }
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function hasAnySecretMatch(text) {
  if (typeof text !== 'string' || !text) return false;
  for (const pattern of SECRET_PATTERNS) {
    const re = new RegExp(pattern.regex.source, pattern.regex.flags);
    if (re.test(text)) return true;
  }
  return false;
}

function computeGrade(score) {
  if (score >= 97) return 'A+';
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

function escapeMdCell(val) {
  return redactSecrets(String(val ?? ''))
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

/**
 * Live Security Posture & Secret-Leak Scanner Engine for OmniAgent Platform.
 * Never logs or returns raw secret values — every finding preview and report
 * field is strictly masked/redacted.
 */
export class SecurityAuditService {
  constructor({
    workspacePath = process.cwd(),
    db = null,
    registry = null,
    auth = null,
    mcp = null,
    webhooks = null,
    vault = null,
    agentBridge = null,
  } = {}) {
    this.workspacePath = workspacePath || process.cwd();
    this.db = db;
    this.registry = registry;
    this.auth = auth;
    this.mcp = mcp;
    this.webhooks = webhooks;
    this.vault = vault;
    this.agentBridge = agentBridge;
  }

  /**
   * Walk workspace safely (ignoring build/data/vcs dirs, symlink-loop & escape safe,
   * skipping binary files) and scan line-by-line for leaked secrets.
   */
  scanWorkspaceSecrets({
    workspacePath = this.workspacePath,
    maxFiles = 300,
    maxFileBytes = 256 * 1024,
    includeTests = false,
  } = {}) {
    const safeMaxFiles = Math.max(0, Math.floor(Number(maxFiles) || 0));
    const safeMaxBytes = Math.max(1, Math.floor(Number(maxFileBytes) || 256 * 1024));

    if (!workspacePath || typeof workspacePath !== 'string' || safeMaxFiles === 0) {
      return { scannedFiles: 0, findings: [], truncated: false };
    }

    let realRoot;
    try {
      realRoot = fs.realpathSync(path.resolve(workspacePath));
      if (!fs.statSync(realRoot).isDirectory()) {
        return { scannedFiles: 0, findings: [], truncated: false };
      }
    } catch {
      return { scannedFiles: 0, findings: [], truncated: false };
    }

    const ignoredDirs = new Set(DEFAULT_IGNORED_DIRS);
    if (!includeTests) ignoredDirs.add('tests');

    const normalizeKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const visitedDirs = new Set([normalizeKey(realRoot)]);
    const visitedFiles = new Set();
    const findings = [];
    let scannedFiles = 0;
    let truncated = false;

    const stack = [realRoot];
    while (stack.length > 0 && !truncated) {
      const currentDir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(currentDir);
      } catch {
        continue;
      }
      entries.sort((a, b) => a.localeCompare(b));

      for (const name of entries) {
        const fullPath = path.join(currentDir, name);
        let lst;
        try {
          lst = fs.lstatSync(fullPath);
        } catch {
          continue;
        }

        let targetReal = fullPath;
        let isDir = lst.isDirectory();
        let isFile = lst.isFile();
        let fileSize = lst.size;

        if (lst.isSymbolicLink()) {
          try {
            targetReal = fs.realpathSync(fullPath);
            if (!isPathInsideRoot(realRoot, targetReal)) continue;
            const st = fs.statSync(targetReal);
            isDir = st.isDirectory();
            isFile = st.isFile();
            fileSize = st.size;
          } catch {
            continue;
          }
        }

        if (isDir) {
          if (ignoredDirs.has(name)) continue;
          const dirKey = normalizeKey(targetReal);
          if (visitedDirs.has(dirKey)) continue;
          visitedDirs.add(dirKey);
          stack.push(targetReal);
          continue;
        }

        if (!isFile) continue;

        const fileKey = normalizeKey(targetReal);
        if (visitedFiles.has(fileKey)) continue;
        visitedFiles.add(fileKey);

        if (fileSize === 0 || fileSize > safeMaxBytes) continue;

        let isBinary = false;
        try {
          isBinary = hasNullBytePrefix(targetReal);
        } catch {
          continue;
        }
        if (isBinary) continue;

        if (scannedFiles >= safeMaxFiles) {
          truncated = true;
          break;
        }

        let content;
        try {
          content = fs.readFileSync(targetReal, 'utf8');
        } catch {
          continue;
        }

        scannedFiles++;
        const relFile = toPosix(path.relative(realRoot, fullPath));
        const lines = content.split(/\r?\n/);

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line || line.length < 10) continue;

          const lineHits = scanLineForSecrets(line);
          if (lineHits.length === 0) continue;

          for (const hit of lineHits) {
            if (findings.length >= MAX_FINDINGS_CAP) {
              truncated = true;
              break;
            }
            findings.push({
              ruleId: hit.ruleId,
              label: hit.label,
              severity: hit.severity,
              file: relFile,
              line: i + 1,
              previewRedacted: buildRedactedPreview(line, hit.matchStart),
            });
          }
          if (truncated) break;
        }

        if (truncated) break;
      }
    }

    return { scannedFiles, findings, truncated };
  }

  /**
   * Evaluate live platform security posture across 6 categories:
   * `auth`, `cors`, `vault`, `webhooks`, `mcp`, and `sandbox`.
   */
  auditPlatformPosture() {
    const checks = [];
    this._auditAuth(checks);
    this._auditCors(checks);
    this._auditVault(checks);
    this._auditWebhooks(checks);
    this._auditMcp(checks);
    this._auditSandbox(checks);
    return { checks };
  }

  _auditAuth(checks) {
    const envKey = (process.env.OMNI_API_KEY || '').trim();
    const settingEnforced = Boolean(this._safeGetSetting('enforce_api_auth', false));
    let authEnforced = Boolean(envKey) || settingEnforced;
    if (typeof this.auth?.isEnforced === 'function') {
      try {
        authEnforced = Boolean(this.auth.isEnforced());
      } catch {
        // Fallback to direct env + DB setting check
      }
    }

    if (!envKey) {
      checks.push({
        id: 'auth.env_api_key',
        category: 'auth',
        severity: 'info',
        title: 'Master OMNI_API_KEY not set',
        detail: 'No OMNI_API_KEY environment variable is configured. Relying on database-scoped API tokens if authentication is enforced.',
        remediation: 'Set a strong random OMNI_API_KEY (>= 24 chars) or issue scoped, expiring database API tokens.',
      });
    } else if (envKey.length < 16) {
      checks.push({
        id: 'auth.env_api_key',
        category: 'auth',
        severity: 'warn',
        title: 'OMNI_API_KEY is shorter than recommended',
        detail: `OMNI_API_KEY is configured with length ${envKey.length} characters (< 16 recommended minimum).`,
        remediation: 'Rotate OMNI_API_KEY to at least 24 cryptographically random characters.',
      });
    } else {
      checks.push({
        id: 'auth.env_api_key',
        category: 'auth',
        severity: 'pass',
        title: 'OMNI_API_KEY configured',
        detail: 'A master OMNI_API_KEY environment credential of sufficient length is configured.',
        remediation: 'Rotate OMNI_API_KEY periodically and avoid committing it to source control.',
      });
    }

    if (authEnforced) {
      checks.push({
        id: 'auth.enforce_api_auth',
        category: 'auth',
        severity: 'pass',
        title: 'API authentication enforced',
        detail: 'Incoming API requests require a valid master key or scoped API token.',
        remediation: 'Continue enforcing API authentication on all non-loopback deployments.',
      });
    } else {
      checks.push({
        id: 'auth.enforce_api_auth',
        category: 'auth',
        severity: 'high',
        title: 'API authentication is not enforced',
        detail: 'Both OMNI_API_KEY and the enforce_api_auth setting are disabled; API endpoints allow unauthenticated access.',
        remediation: 'Enable enforce_api_auth in settings or configure OMNI_API_KEY before exposing the server beyond trusted loopback.',
      });
    }

    const tokens = this._readApiTokens();
    const nowMs = Date.now();
    const activeTokens = tokens.filter((t) => {
      if (!t.enabled) return false;
      if (t.expiresAt) {
        const exp = Date.parse(t.expiresAt);
        if (Number.isFinite(exp) && exp <= nowMs) return false;
      }
      return true;
    });

    const adminTokens = activeTokens.filter((t) => t.scopes.includes('admin'));
    if (adminTokens.length > 0) {
      checks.push({
        id: 'auth.admin_tokens',
        category: 'auth',
        severity: 'warn',
        title: `${adminTokens.length} active admin-scoped API token(s)`,
        detail: `Active admin tokens detected: ${adminTokens.map((t) => t.name).slice(0, 5).join(', ')}.`,
        remediation: 'Limit admin-scoped tokens strictly to operators and prefer least-privilege chat/orchestrate/bridge scopes.',
      });
    } else {
      checks.push({
        id: 'auth.admin_tokens',
        category: 'auth',
        severity: 'pass',
        title: 'No active admin-scoped database tokens',
        detail: activeTokens.length
          ? `${activeTokens.length} active scoped token(s) present, none with admin scope.`
          : 'No active database API tokens configured.',
        remediation: 'Keep admin scope disabled on automation tokens.',
      });
    }

    const neverExpiring = activeTokens.filter((t) => !t.expiresAt);
    const neverExpiringAdmin = neverExpiring.filter((t) => t.scopes.includes('admin'));
    if (neverExpiringAdmin.length > 0) {
      checks.push({
        id: 'auth.non_expiring_tokens',
        category: 'auth',
        severity: 'high',
        title: `${neverExpiringAdmin.length} never-expiring admin token(s)`,
        detail: `Active admin token(s) have no expiration date: ${neverExpiringAdmin.map((t) => t.name).slice(0, 5).join(', ')}.`,
        remediation: 'Revoke permanent admin tokens and re-issue replacements with expiresInDays set (e.g., 30-90 days).',
      });
    } else if (neverExpiring.length > 0) {
      checks.push({
        id: 'auth.non_expiring_tokens',
        category: 'auth',
        severity: 'warn',
        title: `${neverExpiring.length} never-expiring API token(s)`,
        detail: `Active non-expiring token(s): ${neverExpiring.map((t) => t.name).slice(0, 5).join(', ')}.`,
        remediation: 'Set explicit expiration windows on all API tokens and rotate periodically.',
      });
    } else {
      checks.push({
        id: 'auth.non_expiring_tokens',
        category: 'auth',
        severity: 'pass',
        title: 'No never-expiring active tokens',
        detail: activeTokens.length
          ? 'All active API tokens have explicit expiration timestamps.'
          : 'No active tokens without expiration found.',
        remediation: 'Continue setting expiresInDays when creating new tokens.',
      });
    }
  }

  _auditCors(checks) {
    const rawCors = (process.env.OMNI_CORS_ORIGINS || '').trim();
    if (!rawCors) {
      checks.push({
        id: 'cors.origins',
        category: 'cors',
        severity: 'pass',
        title: 'CORS restricted to loopback default',
        detail: 'OMNI_CORS_ORIGINS is unset; cross-origin access is limited to local loopback origins.',
        remediation: 'If adding external origins later, enumerate explicit HTTPS origins rather than "*".',
      });
      return;
    }

    const entries = rawCors
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (entries.includes('*')) {
      checks.push({
        id: 'cors.origins',
        category: 'cors',
        severity: 'warn',
        title: 'Wildcard CORS origin (*) enabled',
        detail: 'OMNI_CORS_ORIGINS includes "*", allowing any website to send cross-origin requests to /v1/* endpoints.',
        remediation: 'Replace "*" in OMNI_CORS_ORIGINS with an explicit comma-separated allowlist of trusted HTTPS origins.',
      });
      return;
    }

    const insecureOrigins = entries.filter((origin) => {
      const parsed = parseUrlSafe(origin);
      return parsed && parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname);
    });

    if (insecureOrigins.length > 0) {
      checks.push({
        id: 'cors.origins',
        category: 'cors',
        severity: 'warn',
        title: 'Non-HTTPS remote CORS origin configured',
        detail: `Plain HTTP remote origin(s) found in OMNI_CORS_ORIGINS: ${insecureOrigins.slice(0, 5).join(', ')}.`,
        remediation: 'Use HTTPS origins for all non-loopback entries in OMNI_CORS_ORIGINS.',
      });
      return;
    }

    checks.push({
      id: 'cors.origins',
      category: 'cors',
      severity: 'pass',
      title: 'Explicit CORS origin allowlist configured',
      detail: `${entries.length} explicit trusted origin(s) configured in OMNI_CORS_ORIGINS.`,
      remediation: 'Periodically review allowed CORS origins and remove unused entries.',
    });
  }

  _auditVault(checks) {
    const envMasterKey = (process.env.OMNI_MASTER_KEY || '').trim();
    const dataDir = this.db?.dataDir
      || (process.env.OMNI_DATA_DIR ? path.resolve(process.env.OMNI_DATA_DIR) : null);
    const keyFile = dataDir ? path.join(dataDir, '.master.key') : null;
    const keyFileExists = Boolean(keyFile && fs.existsSync(keyFile));

    if (envMasterKey) {
      if (envMasterKey.length < 32) {
        checks.push({
          id: 'vault.master_key',
          category: 'vault',
          severity: 'warn',
          title: 'OMNI_MASTER_KEY is shorter than recommended',
          detail: `OMNI_MASTER_KEY is set via environment with length ${envMasterKey.length} characters (< 32 recommended).`,
          remediation: 'Use a 64-character hex key (32 random bytes) or a strong high-entropy passphrase for OMNI_MASTER_KEY.',
        });
      } else {
        checks.push({
          id: 'vault.master_key',
          category: 'vault',
          severity: 'pass',
          title: 'Vault master key supplied via OMNI_MASTER_KEY',
          detail: 'AES-256-GCM secret vault uses an environment-supplied master key.',
          remediation: 'Back up OMNI_MASTER_KEY securely outside the repository.',
        });
      }
    } else if (keyFileExists) {
      let loosePerms = false;
      if (process.platform !== 'win32') {
        try {
          const st = fs.statSync(keyFile);
          loosePerms = (st.mode & 0o077) !== 0;
        } catch {
          loosePerms = false;
        }
      }
      if (loosePerms) {
        checks.push({
          id: 'vault.master_key',
          category: 'vault',
          severity: 'warn',
          title: '.master.key file permissions are overly broad',
          detail: 'The installation .master.key file is readable or writable by group/others.',
          remediation: 'Restrict permissions to owner-only (chmod 600 .master.key) or migrate to OMNI_MASTER_KEY.',
        });
      } else {
        checks.push({
          id: 'vault.master_key',
          category: 'vault',
          severity: 'pass',
          title: 'Per-installation .master.key present',
          detail: 'AES-256-GCM secret vault key file exists in the data directory.',
          remediation: 'Keep .master.key excluded from VCS and backed up separately from SQLite dumps.',
        });
      }
    } else if (this.vault && this.db?.path === ':memory:') {
      checks.push({
        id: 'vault.master_key',
        category: 'vault',
        severity: 'info',
        title: 'Ephemeral vault key in use (in-memory DB)',
        detail: 'Running with an in-memory database and an ephemeral per-process vault key.',
        remediation: 'For persistent deployments, supply OMNI_MASTER_KEY or persist .master.key in the data directory.',
      });
    } else if (this.vault) {
      checks.push({
        id: 'vault.master_key',
        category: 'vault',
        severity: 'warn',
        title: 'No persistent vault key source detected',
        detail: 'Secret vault instance is active, but neither OMNI_MASTER_KEY nor <dataDir>/.master.key was found.',
        remediation: 'Set OMNI_MASTER_KEY or ensure dataDir is configured so .master.key persists across restarts.',
      });
    } else {
      checks.push({
        id: 'vault.master_key',
        category: 'vault',
        severity: 'high',
        title: 'Secret vault is not configured',
        detail: 'No AES-256-GCM secret vault is attached; stored secrets cannot be encrypted at rest.',
        remediation: 'Attach createSecretVault() with OMNI_MASTER_KEY or a persistent dataDir/.master.key file.',
      });
    }

    const { encryptedCount, plaintextIds, totalStored } = this._inspectProviderKeys();
    if (plaintextIds.length > 0) {
      checks.push({
        id: 'vault.provider_keys',
        category: 'vault',
        severity: 'critical',
        title: `${plaintextIds.length} plaintext provider API key(s) in storage`,
        detail: `Unencrypted api_key_value detected for provider(s): ${plaintextIds.slice(0, 10).join(', ')}.`,
        remediation: 'Re-save each affected provider key with the AES-256-GCM secret vault enabled so it is stored as enc:v1:*.',
      });
    } else if (encryptedCount > 0) {
      checks.push({
        id: 'vault.provider_keys',
        category: 'vault',
        severity: 'pass',
        title: 'All stored provider API keys are encrypted',
        detail: `${encryptedCount} of ${totalStored} stored provider API key(s) use enc:v1: AES-256-GCM encryption.`,
        remediation: 'Continue storing provider credentials encrypted via the secret vault or environment variables.',
      });
    } else {
      checks.push({
        id: 'vault.provider_keys',
        category: 'vault',
        severity: 'pass',
        title: 'No plaintext provider API keys in SQLite',
        detail: 'No provider API keys are persisted in the database (using environment variables or simulation mode).',
        remediation: 'When saving provider keys to SQLite, keep the secret vault enabled.',
      });
    }
  }

  _auditWebhooks(checks) {
    const hooks = this._readWebhooks();
    const plaintextSecretNames = [];
    const insecureHttpNames = [];
    let unsignedCount = 0;

    for (const w of hooks) {
      if (!w || typeof w !== 'object') continue;
      const label = String(w.name || w.id || 'unnamed');
      const hasRawSecret = typeof w.secret === 'string' && w.secret.trim().length > 0;
      const encrypted = hasRawSecret && this._isEncrypted(w.secret);
      if (hasRawSecret && !encrypted) {
        plaintextSecretNames.push(label);
      }
      if (!hasRawSecret && !w.hasSecret) {
        unsignedCount++;
      }

      const parsedUrl = parseUrlSafe(w.url);
      if (parsedUrl && parsedUrl.protocol === 'http:') {
        insecureHttpNames.push(`${label} (${parsedUrl.hostname})`);
      }
    }

    if (plaintextSecretNames.length > 0) {
      checks.push({
        id: 'webhooks.plaintext_secrets',
        category: 'webhooks',
        severity: 'high',
        title: `${plaintextSecretNames.length} webhook(s) store plaintext signing secrets`,
        detail: `Unencrypted webhook secret(s) detected for: ${plaintextSecretNames.slice(0, 8).join(', ')}.`,
        remediation: 'Enable the secret vault on WebhookService and run migrateSecrets() to encrypt stored secrets.',
      });
    } else {
      checks.push({
        id: 'webhooks.plaintext_secrets',
        category: 'webhooks',
        severity: 'pass',
        title: 'No plaintext webhook signing secrets',
        detail: hooks.length
          ? 'All webhooks with signing secrets are encrypted (or unsigned).'
          : 'No webhooks configured.',
        remediation: 'Always attach a vault when persisting webhook signing secrets.',
      });
    }

    if (insecureHttpNames.length > 0) {
      checks.push({
        id: 'webhooks.insecure_http',
        category: 'webhooks',
        severity: 'warn',
        title: `${insecureHttpNames.length} webhook(s) use unencrypted HTTP`,
        detail: `Plain HTTP webhook target(s): ${insecureHttpNames.slice(0, 8).join(', ')}.`,
        remediation: 'Switch webhook endpoints to HTTPS to protect payloads and HMAC headers in transit.',
      });
    } else {
      checks.push({
        id: 'webhooks.insecure_http',
        category: 'webhooks',
        severity: 'pass',
        title: 'All configured webhooks use HTTPS',
        detail: hooks.length ? 'No plain HTTP webhook destinations detected.' : 'No webhooks configured.',
        remediation: 'Require HTTPS for all newly registered webhooks.',
      });
    }

    if (hooks.length >= 20) {
      checks.push({
        id: 'webhooks.count',
        category: 'webhooks',
        severity: 'warn',
        title: `High webhook count (${hooks.length})`,
        detail: `${hooks.length} webhooks are registered (platform cap is 25), increasing outbound fan-out surface.`,
        remediation: 'Remove stale or redundant webhook subscriptions.',
      });
    } else {
      checks.push({
        id: 'webhooks.count',
        category: 'webhooks',
        severity: 'pass',
        title: 'Webhook count within safe threshold',
        detail: `${hooks.length} webhook(s) registered.`,
        remediation: 'Review active webhooks periodically.',
      });
    }

    if (unsignedCount > 0) {
      checks.push({
        id: 'webhooks.unsigned',
        category: 'webhooks',
        severity: 'info',
        title: `${unsignedCount} webhook(s) have no HMAC signing secret`,
        detail: 'Unsigned webhooks cannot be cryptographically verified by receiving services.',
        remediation: 'Configure a signing secret for each webhook so receivers can verify X-OmniAgent-Signature-256.',
      });
    }
  }

  _auditMcp(checks) {
    const servers = this._readMcpServers();
    const enabled = servers.filter((s) => s && s.enabled !== false && s.enabled !== 0);
    const stdioServers = enabled.filter((s) => s.transport === 'stdio');

    if (stdioServers.length > 0) {
      checks.push({
        id: 'mcp.stdio_servers',
        category: 'mcp',
        severity: 'warn',
        title: `${stdioServers.length} enabled stdio MCP server(s)`,
        detail: `Enabled local child-process MCP server(s): ${stdioServers.map((s) => s.name || s.id).slice(0, 8).join(', ')}.`,
        remediation: 'Audit each stdio MCP binary/package source and disable servers that are no longer needed.',
      });
    } else {
      checks.push({
        id: 'mcp.stdio_servers',
        category: 'mcp',
        severity: 'pass',
        title: 'No enabled stdio MCP servers',
        detail: enabled.length
          ? `${enabled.length} enabled MCP server(s) use remote HTTP transport.`
          : 'No enabled MCP servers configured.',
        remediation: 'Prefer isolated or reviewed HTTP MCP endpoints when possible.',
      });
    }

    const suspiciousDetails = [];
    let hasCriticalArg = false;
    const insecureHttpMcp = [];

    for (const s of enabled) {
      const label = String(s.name || s.id || 'unnamed');
      if (s.transport === 'stdio') {
        const cmd = String(s.endpoint || '').trim();
        const cmdBase = path.basename(cmd).toLowerCase();
        const args = Array.isArray(s.args) ? s.args.map((a) => String(a)) : [];
        const reasons = [];

        if (SHELL_BINARIES.has(cmdBase)) {
          reasons.push(`shell binary "${cmdBase}"`);
        }
        if (SHELL_META_RE.test(cmd)) {
          reasons.push('shell metacharacters in command');
          hasCriticalArg = true;
        }
        for (const arg of args) {
          if (SUSPICIOUS_FLAG_RE.test(arg.trim())) {
            reasons.push(`inline exec flag "${arg.trim()}"`);
          }
          if (SHELL_META_RE.test(arg)) {
            reasons.push('shell metacharacters in args');
            hasCriticalArg = true;
          }
          if (DOWNLOAD_EXEC_RE.test(arg)) {
            reasons.push('network download utility in args');
            hasCriticalArg = true;
          }
          if (DESTRUCTIVE_ARG_RE.test(arg)) {
            reasons.push('privileged/destructive command in args');
            hasCriticalArg = true;
          }
        }

        if (s.env && typeof s.env === 'object') {
          for (const [envKey, envVal] of Object.entries(s.env)) {
            if (typeof envVal === 'string' && (hasAnySecretMatch(envVal) || (SECRET_ENV_NAME_RE.test(envKey) && envVal.length >= 12 && !this._isEncrypted(envVal)))) {
              reasons.push(`literal credential in env "${envKey}"`);
            }
          }
        }

        if (reasons.length > 0) {
          suspiciousDetails.push(`${label}: ${[...new Set(reasons)].join(', ')}`);
        }
      } else if (s.transport === 'http') {
        const parsed = parseUrlSafe(s.endpoint);
        if (parsed && parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
          insecureHttpMcp.push(`${label} (${parsed.hostname})`);
        }
      }
    }

    if (suspiciousDetails.length > 0) {
      checks.push({
        id: 'mcp.suspicious_args',
        category: 'mcp',
        severity: hasCriticalArg ? 'critical' : 'high',
        title: `Suspicious configuration in ${suspiciousDetails.length} MCP server(s)`,
        detail: redactSecrets(suspiciousDetails.slice(0, 8).join(' | ')),
        remediation: 'Replace shell wrappers and inline code execution flags with pinned, direct executables and move secrets out of MCP env maps.',
      });
    } else {
      checks.push({
        id: 'mcp.suspicious_args',
        category: 'mcp',
        severity: 'pass',
        title: 'No suspicious MCP command arguments detected',
        detail: stdioServers.length
          ? `Inspected ${stdioServers.length} enabled stdio MCP server(s) with no dangerous flags or metacharacters.`
          : 'No stdio MCP commands to inspect.',
        remediation: 'Continue validating MCP command lines before enabling servers.',
      });
    }

    if (insecureHttpMcp.length > 0) {
      checks.push({
        id: 'mcp.insecure_http',
        category: 'mcp',
        severity: 'warn',
        title: `${insecureHttpMcp.length} remote HTTP MCP server(s) without TLS`,
        detail: `Plain HTTP remote MCP endpoint(s): ${insecureHttpMcp.slice(0, 8).join(', ')}.`,
        remediation: 'Use HTTPS for all non-loopback MCP endpoints.',
      });
    }
  }

  _auditSandbox(checks) {
    const profiles = this._readProfiles();
    const fullAccess = profiles.filter((p) => p.sandboxMode === 'full-access');
    const fullAccessAutopilot = fullAccess.filter((p) => p.approvalPolicy === 'autopilot');
    const writeAutopilot = profiles.filter(
      (p) => p.sandboxMode === 'workspace-write' && p.approvalPolicy === 'autopilot'
    );
    const readOnlyAutopilot = profiles.filter(
      (p) => p.sandboxMode === 'read-only' && p.approvalPolicy === 'autopilot'
    );

    if (fullAccessAutopilot.length > 0) {
      checks.push({
        id: 'sandbox.full_access',
        category: 'sandbox',
        severity: 'critical',
        title: `${fullAccessAutopilot.length} profile(s) combine full-access with autopilot`,
        detail: `Unrestricted auto-approved profile(s): ${fullAccessAutopilot.map((p) => p.name || p.id).join(', ')}.`,
        remediation: 'Downgrade sandboxMode to workspace-write or set approvalPolicy to balanced/strict.',
      });
    } else if (fullAccess.length > 0) {
      checks.push({
        id: 'sandbox.full_access',
        category: 'sandbox',
        severity: 'high',
        title: `${fullAccess.length} agent profile(s) use full-access sandbox`,
        detail: `Profiles with unrestricted filesystem/shell access: ${fullAccess.map((p) => p.name || p.id).join(', ')}.`,
        remediation: 'Restrict default agent profiles to workspace-write or read-only sandbox modes.',
      });
    } else {
      checks.push({
        id: 'sandbox.full_access',
        category: 'sandbox',
        severity: 'pass',
        title: 'No agent profiles default to full-access',
        detail: profiles.length
          ? `All ${profiles.length} agent profile(s) run inside read-only or workspace-write sandboxes.`
          : 'No agent profiles registered.',
        remediation: 'Keep default profiles constrained to least-privilege sandbox modes.',
      });
    }

    if (writeAutopilot.length > 0) {
      checks.push({
        id: 'sandbox.autopilot',
        category: 'sandbox',
        severity: 'warn',
        title: `${writeAutopilot.length} workspace-write profile(s) use autopilot`,
        detail: `Auto-approved mutating profile(s): ${writeAutopilot.map((p) => p.name || p.id).join(', ')}.`,
        remediation: 'Switch mutating profiles to balanced or strict approvalPolicy to gate medium/high-risk commands.',
      });
    } else if (readOnlyAutopilot.length > 0) {
      checks.push({
        id: 'sandbox.autopilot',
        category: 'sandbox',
        severity: 'info',
        title: `${readOnlyAutopilot.length} read-only profile(s) use autopilot`,
        detail: `Read-only autopilot profile(s): ${readOnlyAutopilot.map((p) => p.name || p.id).join(', ')}.`,
        remediation: 'Acceptable for read-only explorers/reviewers; avoid combining autopilot with write or full-access tiers.',
      });
    } else {
      checks.push({
        id: 'sandbox.autopilot',
        category: 'sandbox',
        severity: 'pass',
        title: 'No profiles use autopilot approval policy',
        detail: 'All agent profiles require balanced or strict approvals.',
        remediation: 'Keep approval policies balanced or strict for mutating roles.',
      });
    }

    if (this.agentBridge && typeof this.agentBridge.detectAll === 'function') {
      try {
        const bridges = this.agentBridge.detectAll();
        if (Array.isArray(bridges) && bridges.length > 0) {
          const activeBridges = bridges.filter((b) => b && b.enabled && b.installed);
          if (activeBridges.length > 0) {
            checks.push({
              id: 'sandbox.agent_bridges',
              category: 'sandbox',
              severity: 'info',
              title: `${activeBridges.length} local CLI agent bridge(s) available`,
              detail: `Installed & enabled CLI bridge(s): ${activeBridges.map((b) => b.id || b.name).join(', ')}.`,
              remediation: 'Ensure bridge invocations keep env scrubbing and call-chain depth guards enabled.',
            });
          }
        }
      } catch {
        // Skip optional bridge inspection errors gracefully
      }
    }
  }

  /**
   * Execute both workspace secret scanning and live platform posture auditing,
   * compute 0-100 Security Score and Grade (A+ / A / B / C / D / F).
   */
  runFullAudit({
    workspacePath = this.workspacePath,
    includeTests = false,
    maxFiles = 300,
    maxFileBytes = 256 * 1024,
  } = {}) {
    const secrets = this.scanWorkspaceSecrets({ workspacePath, includeTests, maxFiles, maxFileBytes });
    const posture = this.auditPlatformPosture();

    let penalty = 0;
    let critical = 0;
    let high = 0;
    let warn = 0;
    let pass = 0;

    for (const check of posture.checks) {
      penalty += POSTURE_PENALTIES[check.severity] ?? 0;
      if (check.severity === 'critical') critical++;
      else if (check.severity === 'high') high++;
      else if (check.severity === 'warn') warn++;
      else if (check.severity === 'pass') pass++;
    }

    for (const finding of secrets.findings) {
      penalty += SECRET_PENALTIES[finding.severity] ?? 0;
      if (finding.severity === 'critical') critical++;
      else if (finding.severity === 'high') high++;
      else if (finding.severity === 'warn') warn++;
    }

    const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));
    const grade = computeGrade(score);

    return {
      score,
      grade,
      scannedAt: new Date().toISOString(),
      summary: {
        critical,
        high,
        warn,
        pass,
        secretHits: secrets.findings.length,
      },
      posture,
      secrets,
    };
  }

  /**
   * Format an audit result as an executive Markdown report with guaranteed zero secret leakage.
   */
  toMarkdownReport(auditResult) {
    const r = auditResult || this.runFullAudit();
    const score = Number.isFinite(Number(r.score)) ? Number(r.score) : 0;
    const grade = escapeMdCell(r.grade || computeGrade(score));
    const scannedAt = escapeMdCell(r.scannedAt || new Date().toISOString());
    const summary = r.summary || { critical: 0, high: 0, warn: 0, pass: 0, secretHits: 0 };
    const checks = Array.isArray(r.posture?.checks) ? [...r.posture.checks] : [];
    const findings = Array.isArray(r.secrets?.findings) ? [...r.secrets.findings] : [];
    const scannedFiles = Number(r.secrets?.scannedFiles ?? 0);
    const truncated = Boolean(r.secrets?.truncated);

    checks.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
    findings.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));

    const lines = [
      '# OmniAgent Security Audit Report',
      '',
      `- **Generated At**: ${scannedAt}`,
      `- **Security Score**: **${score} / 100**`,
      `- **Grade**: **${grade}**`,
      `- **Files Scanned**: ${scannedFiles}${truncated ? ' *(truncated at scan limit)*' : ''}`,
      '',
      '## Executive Summary',
      '',
      '| Metric | Count |',
      '| --- | ---: |',
      `| Critical | ${Number(summary.critical || 0)} |`,
      `| High | ${Number(summary.high || 0)} |`,
      `| Warnings | ${Number(summary.warn || 0)} |`,
      `| Passed | ${Number(summary.pass || 0)} |`,
      `| Secret Hits | ${Number(summary.secretHits || 0)} |`,
      '',
      '## Platform Posture Checks',
      '',
    ];

    if (checks.length === 0) {
      lines.push('_No posture checks recorded._', '');
    } else {
      lines.push('| Severity | Category | Check | Detail | Remediation |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const c of checks) {
        lines.push(
          `| ${escapeMdCell(String(c.severity || '').toUpperCase())} | ${escapeMdCell(c.category)} | ${escapeMdCell(c.title)} | ${escapeMdCell(c.detail)} | ${escapeMdCell(c.remediation)} |`
        );
      }
      lines.push('');
    }

    lines.push('## Workspace Secret Scan Findings', '');
    if (findings.length === 0) {
      lines.push('No leaked secrets detected in scanned workspace files.', '');
    } else {
      lines.push('| Severity | Rule | Location | Redacted Preview |');
      lines.push('| --- | --- | --- | --- |');
      for (const f of findings) {
        const loc = `${f.file || 'unknown'}:${Number(f.line || 0)}`;
        const preview = escapeMdCell(f.previewRedacted || '[REDACTED]').replace(/`/g, "'");
        lines.push(
          `| ${escapeMdCell(String(f.severity || '').toUpperCase())} | ${escapeMdCell(f.label || f.ruleId)} | \`${escapeMdCell(loc)}\` | \`${preview}\` |`
        );
      }
      lines.push('');
    }

    lines.push('---');
    lines.push('_All matched secret values in this report are automatically redacted._');
    return lines.join('\n');
  }

  _safeGetSetting(key, fallback) {
    try {
      if (typeof this.db?.getSetting === 'function') {
        return this.db.getSetting(key, fallback);
      }
    } catch {
      // Ignore DB lookup errors
    }
    return fallback;
  }

  _isEncrypted(val) {
    if (typeof val !== 'string' || !val) return false;
    if (typeof this.vault?.isEncrypted === 'function') {
      try {
        return Boolean(this.vault.isEncrypted(val));
      } catch {
        // Fallback to standard prefix
      }
    }
    return val.startsWith('enc:v1:');
  }

  _readApiTokens() {
    if (typeof this.auth?.list === 'function') {
      try {
        const list = this.auth.list();
        if (Array.isArray(list)) {
          return list.map((t) => ({
            id: t.id,
            name: String(t.name || t.id || 'unnamed'),
            scopes: Array.isArray(t.scopes) ? t.scopes : [],
            enabled: t.enabled !== false && t.enabled !== 0,
            expiresAt: t.expiresAt ?? t.expires_at ?? null,
          }));
        }
      } catch {
        // Fallback to SQLite table
      }
    }
    if (this.db?.raw) {
      try {
        const rows = this.db.raw
          .prepare('SELECT id, name, scopes_json, enabled, expires_at FROM api_tokens')
          .all();
        return rows.map((r) => ({
          id: r.id,
          name: String(r.name || r.id || 'unnamed'),
          scopes: safeJsonParse(r.scopes_json, []),
          enabled: Boolean(r.enabled),
          expiresAt: r.expires_at ?? null,
        }));
      } catch {
        return [];
      }
    }
    return [];
  }

  _inspectProviderKeys() {
    let encryptedCount = 0;
    const plaintextIds = [];

    if (this.db?.raw) {
      try {
        const rows = this.db.raw
          .prepare('SELECT id, name, api_key_value FROM providers')
          .all();
        for (const row of rows) {
          const val = row.api_key_value;
          if (typeof val !== 'string' || !val.trim()) continue;
          if (this._isEncrypted(val.trim())) {
            encryptedCount++;
          } else {
            plaintextIds.push(String(row.id || row.name || 'unknown'));
          }
        }
        return { encryptedCount, plaintextIds, totalStored: encryptedCount + plaintextIds.length };
      } catch {
        // Fallback to registry
      }
    }

    if (typeof this.registry?.listProviders === 'function') {
      try {
        const providers = this.registry.listProviders();
        if (Array.isArray(providers)) {
          for (const p of providers) {
            if (!p || !p.hasKey) continue;
            const preview = String(p.keyPreview || '');
            if (preview.startsWith('ENV(')) continue;
            if (p.keyEncrypted === true) {
              encryptedCount++;
            } else if (p.keyEncrypted === false) {
              plaintextIds.push(String(p.id || p.name || 'unknown'));
            }
          }
        }
      } catch {
        // Ignore registry errors
      }
    }

    return { encryptedCount, plaintextIds, totalStored: encryptedCount + plaintextIds.length };
  }

  _readWebhooks() {
    const dbHooks = this._safeGetSetting('webhooks', null);
    if (Array.isArray(dbHooks)) return dbHooks;

    if (typeof this.webhooks?._listRaw === 'function') {
      try {
        const raw = this.webhooks._listRaw();
        if (Array.isArray(raw)) return raw;
      } catch {
        // Fallback to public list
      }
    }
    if (typeof this.webhooks?.list === 'function') {
      try {
        const list = this.webhooks.list();
        if (Array.isArray(list)) return list;
      } catch {
        // Ignore webhook lookup errors
      }
    }
    return [];
  }

  _readMcpServers() {
    if (typeof this.mcp?.list === 'function') {
      try {
        const list = this.mcp.list();
        if (Array.isArray(list)) return list;
      } catch {
        // Fallback to SQLite table
      }
    }
    if (this.db?.raw) {
      try {
        return this.db.raw
          .prepare('SELECT id, name, transport, endpoint, args, env, enabled FROM mcp_servers')
          .all()
          .map((r) => ({
            id: r.id,
            name: r.name,
            transport: r.transport,
            endpoint: r.endpoint,
            args: safeJsonParse(r.args, []),
            env: safeJsonParse(r.env, {}),
            enabled: Boolean(r.enabled),
          }));
      } catch {
        return [];
      }
    }
    return [];
  }

  _readProfiles() {
    if (typeof this.registry?.listProfiles === 'function') {
      try {
        const list = this.registry.listProfiles();
        if (Array.isArray(list)) return list;
      } catch {
        // Fallback to SQLite table
      }
    }
    if (this.db?.raw) {
      try {
        return this.db.raw
          .prepare('SELECT id, name, role, sandbox_mode, approval_policy FROM agent_profiles')
          .all()
          .map((r) => ({
            id: r.id,
            name: r.name,
            role: r.role,
            sandboxMode: r.sandbox_mode,
            approvalPolicy: r.approval_policy,
          }));
      } catch {
        return [];
      }
    }
    return [];
  }
}
