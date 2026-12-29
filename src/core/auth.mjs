import crypto from 'node:crypto';

export const VALID_SCOPES = ['chat', 'orchestrate', 'bridge', 'admin'];

/**
 * API Token & Scope-Based Permission Manager for OmniAgent v4.5.
 * - Tokens are generated as `omni_sk_<random>` and shown in plaintext ONCE at creation.
 * - Only SHA-256 hashes are stored in SQLite.
 * - Enforces fine-grained scopes (`chat`, `orchestrate`, `bridge`, `admin`) and sliding-window RPM limits.
 */
export class ApiTokenService {
  constructor(db, logger = null) {
    this.db = db;
    this.logger = logger;
    this.rateWindows = new Map(); // tokenId -> number[] (timestamps ms)
  }

  list() {
    return this.db.raw
      .prepare('SELECT id, name, prefix, scopes_json, rpm_limit, usage_count, enabled, last_used_at, expires_at, created_at FROM api_tokens ORDER BY created_at DESC')
      .all()
      .map(hydrateToken);
  }

  create({ name, scopes = ['chat', 'orchestrate'], rpmLimit = 60, expiresInDays = null }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('Token name is required');
    const cleanScopes = Array.isArray(scopes)
      ? [...new Set(scopes.filter((s) => VALID_SCOPES.includes(s)))]
      : ['chat'];
    if (cleanScopes.length === 0) throw new Error('At least one valid scope is required');

    const secret = `omni_sk_${crypto.randomBytes(24).toString('base64url')}`;
    const prefix = `${secret.slice(0, 12)}••••${secret.slice(-4)}`;
    const tokenHash = hashToken(secret);
    const id = `tok_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const expiresAt = expiresInDays && Number(expiresInDays) > 0
      ? new Date(Date.now() + Number(expiresInDays) * 86_400_000).toISOString()
      : null;

    this.db.raw.prepare(`
      INSERT INTO api_tokens (id, name, prefix, token_hash, scopes_json, rpm_limit, usage_count, enabled, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
    `).run(id, cleanName, prefix, tokenHash, JSON.stringify(cleanScopes), Math.max(1, Number(rpmLimit) || 60), expiresAt, now);

    this.logger?.info('auth', `Created API token "${cleanName}" (${prefix})`, { scopes: cleanScopes, rpmLimit });

    return {
      token: secret, // Returned ONCE!
      record: this.list().find((t) => t.id === id),
    };
  }

  toggle(id, enabled) {
    this.db.raw.prepare('UPDATE api_tokens SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    this.logger?.info('auth', `API token ${id} ${enabled ? 'enabled' : 'revoked'}`);
    return this.list().find((t) => t.id === id) || null;
  }

  delete(id) {
    this.rateWindows.delete(id);
    this.db.raw.prepare('DELETE FROM api_tokens WHERE id = ?').run(id);
    this.logger?.info('auth', `API token ${id} deleted`);
    return { deleted: true, id };
  }

  isEnforced() {
    return Boolean(process.env.OMNI_API_KEY) || Boolean(this.db.getSetting('enforce_api_auth', false));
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

    // Master env key grants full access
    if (process.env.OMNI_API_KEY && token === process.env.OMNI_API_KEY) {
      return { ok: true, kind: 'env-master', scopes: VALID_SCOPES };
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
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      return { ok: false, status: 403, error: 'API token has expired' };
    }

    const scopes = JSON.parse(row.scopes_json || '[]');
    if (requiredScope && !scopes.includes('admin') && !scopes.includes(requiredScope)) {
      this.logger?.warn('auth', `Token "${row.name}" missing required scope "${requiredScope}"`);
      return { ok: false, status: 403, error: `Insufficient scope: requires "${requiredScope}"` };
    }

    // Sliding 60-second RPM rate limit
    const nowMs = Date.now();
    const history = (this.rateWindows.get(row.id) || []).filter((ts) => nowMs - ts < 60_000);
    if (history.length >= Number(row.rpm_limit || 60)) {
      this.logger?.warn('auth', `Rate limit exceeded for token "${row.name}" (${row.rpm_limit} RPM)`);
      return { ok: false, status: 429, error: `Rate limit exceeded (${row.rpm_limit} RPM)` };
    }
    history.push(nowMs);
    this.rateWindows.set(row.id, history);

    this.db.raw.prepare('UPDATE api_tokens SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ?')
      .run(new Date(nowMs).toISOString(), row.id);

    return { ok: true, kind: 'db-token', tokenId: row.id, name: row.name, scopes };
  }
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function hydrateToken(r) {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: JSON.parse(r.scopes_json || '[]'),
    rpmLimit: r.rpm_limit,
    usageCount: r.usage_count,
    enabled: Boolean(r.enabled),
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  };
}
