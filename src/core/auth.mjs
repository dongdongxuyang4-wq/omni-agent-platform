import crypto from 'node:crypto';

export const VALID_SCOPES = ['chat', 'orchestrate', 'bridge', 'admin'];
const MAX_RPM_LIMIT = 10_000;
const MIN_RPM_LIMIT = 1;
const DEFAULT_RPM_LIMIT = 60;
const MAX_EXPIRY_DAYS = 3650;
const WINDOW_MS = 60_000;
const CLEANUP_INTERVAL_MS = 60_000;

/**
 * API Token & Scope-Based Permission Manager for OmniAgent v6.0.
 * - Tokens are generated as `omni_sk_<random>` and shown in plaintext ONCE at creation.
 * - Only SHA-256 hashes are stored in SQLite.
 * - Enforces fine-grained scopes (`chat`, `orchestrate`, `bridge`, `admin`) and sliding-window RPM limits.
 */
export class ApiTokenService {
  constructor(db, logger = null) {
    this.db = db;
    this.logger = logger;
    this.rateWindows = new Map(); // tokenId -> number[] (timestamps ms)
    this._cleanupTimer = setInterval(() => this._pruneRateWindows(), CLEANUP_INTERVAL_MS);
    if (this._cleanupTimer.unref) this._cleanupTimer.unref();
  }

  stop() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  _pruneRateWindows(nowMs = Date.now()) {
    for (const [id, timestamps] of this.rateWindows.entries()) {
      const fresh = timestamps.filter((ts) => nowMs - ts < WINDOW_MS);
      if (fresh.length === 0) {
        this.rateWindows.delete(id);
      } else if (fresh.length !== timestamps.length) {
        this.rateWindows.set(id, fresh);
      }
    }
  }

  _getById(id) {
    const row = this.db.raw
      .prepare('SELECT id, name, prefix, scopes_json, rpm_limit, usage_count, enabled, last_used_at, expires_at, created_at FROM api_tokens WHERE id = ? LIMIT 1')
      .get(id);
    return row ? hydrateToken(row) : null;
  }

  list() {
    return this.db.raw
      .prepare('SELECT id, name, prefix, scopes_json, rpm_limit, usage_count, enabled, last_used_at, expires_at, created_at FROM api_tokens ORDER BY created_at DESC')
      .all()
      .map(hydrateToken);
  }

  create({ name, scopes = ['chat', 'orchestrate'], rpmLimit = DEFAULT_RPM_LIMIT, expiresInDays = null }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Token name is required');
    const cleanScopes = Array.isArray(scopes)
      ? [...new Set(scopes.filter((s) => VALID_SCOPES.includes(s)))]
      : ['chat'];
    if (cleanScopes.length === 0) throw new Error('At least one valid scope is required');

    const safeRpm = clampRpmLimit(rpmLimit);

    let expiresAt = null;
    if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== '') {
      const days = Number(expiresInDays);
      if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) {
        throw new Error(`expiresInDays must be a finite number greater than 0 and at most ${MAX_EXPIRY_DAYS}`);
      }
      expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
    }

    const secret = `omni_sk_${crypto.randomBytes(24).toString('base64url')}`;
    const prefix = `${secret.slice(0, 12)}••••`;
    const tokenHash = hashToken(secret);
    const id = `tok_${crypto.randomBytes(12).toString('hex')}`;
    const now = new Date().toISOString();

    this.db.raw.prepare(`
      INSERT INTO api_tokens (id, name, prefix, token_hash, scopes_json, rpm_limit, usage_count, enabled, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
    `).run(id, cleanName, prefix, tokenHash, JSON.stringify(cleanScopes), safeRpm, expiresAt, now);

    this.logger?.info('auth', `Created API token "${cleanName}" (${prefix})`, { scopes: cleanScopes, rpmLimit: safeRpm });

    return {
      token: secret, // Returned ONCE!
      record: this._getById(id),
    };
  }

  toggle(id, enabled) {
    const isEnabled = Boolean(enabled);
    this.db.raw.prepare('UPDATE api_tokens SET enabled = ? WHERE id = ?').run(isEnabled ? 1 : 0, id);
    if (!isEnabled) {
      this.rateWindows.delete(id);
    }
    this.logger?.info('auth', `API token ${id} ${isEnabled ? 'enabled' : 'revoked'}`);
    return this._getById(id);
  }

  delete(id) {
    this.rateWindows.delete(id);
    this.db.raw.prepare('DELETE FROM api_tokens WHERE id = ?').run(id);
    this.logger?.info('auth', `API token ${id} deleted`);
    return { deleted: true, id };
  }

  isEnforced() {
    return Boolean((process.env.OMNI_API_KEY || '').trim()) || Boolean(this.db.getSetting('enforce_api_auth', false));
  }

  setEnforced(flag) {
    this.db.setSetting('enforce_api_auth', Boolean(flag));
    this.logger?.warn('auth', `External API token enforcement set to ${Boolean(flag)}`);
    return { enforced: this.isEnforced() };
  }

  /**
   * Verify a presented Bearer / x-api-key token against env key or SQLite hashed tokens.
   */
  verify(rawToken, requiredScope = 'chat') {
    const token = String(rawToken || '').trim();
    if (!token) return { ok: false, status: 401, error: 'Missing API token' };

    // Fail closed if requiredScope is null, empty, or unrecognized
    if (!VALID_SCOPES.includes(requiredScope)) {
      this.logger?.warn('auth', `Denied token check for invalid required scope "${String(requiredScope)}"`);
      return { ok: false, status: 403, error: 'Invalid required scope' };
    }

    // Master env key grants full access (constant-time SHA-256 digest comparison)
    const envKey = (process.env.OMNI_API_KEY || '').trim();
    if (envKey) {
      const presentedDigest = hashTokenBuffer(token);
      const expectedDigest = hashTokenBuffer(envKey);
      if (crypto.timingSafeEqual(presentedDigest, expectedDigest)) {
        return { ok: true, kind: 'env-master', scopes: [...VALID_SCOPES] };
      }
    }

    const row = this.db.raw
      .prepare('SELECT * FROM api_tokens WHERE token_hash = ? LIMIT 1')
      .get(hashToken(token));

    if (!row) {
      this.logger?.warn('auth', 'Rejected invalid API token attempt');
      return { ok: false, status: 401, error: 'Invalid API token' };
    }
    if (!row.enabled) {
      this.logger?.warn('auth', `Rejected revoked API token "${row.name}"`);
      return { ok: false, status: 403, error: 'API token has been revoked' };
    }
    if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at !== '') {
      const expiresMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        return { ok: false, status: 403, error: 'API token has expired' };
      }
    }

    const scopes = parseScopes(row.scopes_json);
    if (!scopes.includes('admin') && !scopes.includes(requiredScope)) {
      this.logger?.warn('auth', `Token "${row.name}" missing required scope "${requiredScope}"`);
      return { ok: false, status: 403, error: `Insufficient scope: requires "${requiredScope}"` };
    }

    // Sliding 60-second RPM rate limit
    const limit = clampRpmLimit(row.rpm_limit);
    const nowMs = Date.now();
    const history = (this.rateWindows.get(row.id) || []).filter((ts) => nowMs - ts < WINDOW_MS);
    if (history.length >= limit) {
      this.logger?.warn('auth', `Rate limit exceeded for token "${row.name}" (${limit} RPM)`);
      return { ok: false, status: 429, error: `Rate limit exceeded (${limit} RPM)` };
    }
    history.push(nowMs);
    this.rateWindows.set(row.id, history);

    this.db.raw.prepare('UPDATE api_tokens SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?')
      .run(new Date(nowMs).toISOString(), row.id);

    return { ok: true, kind: 'db-token', tokenId: row.id, name: row.name, scopes };
  }
}

function clampRpmLimit(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_RPM_LIMIT;
  return Math.min(MAX_RPM_LIMIT, Math.max(MIN_RPM_LIMIT, Math.trunc(n)));
}

function hashTokenBuffer(raw) {
  return crypto.createHash('sha256').update(raw).digest();
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function parseScopes(rawJson) {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s) => typeof s === 'string');
  } catch {
    return [];
  }
}

function hydrateToken(r) {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: parseScopes(r.scopes_json),
    rpmLimit: clampRpmLimit(r.rpm_limit),
    usageCount: r.usage_count,
    enabled: Boolean(r.enabled),
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  };
}
