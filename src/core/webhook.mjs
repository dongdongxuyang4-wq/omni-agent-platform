import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const VALID_WEBHOOK_FORMATS = ['generic', 'feishu', 'dingtalk', 'wecom', 'slack', 'discord'];
const MAX_WEBHOOKS = 25;
const REQUEST_TIMEOUT_MS = 5000;

function stripBrackets(hostname) {
  return String(hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
}

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/**
 * Expand an IPv6 address (including compressed `::` and IPv4-mapped tails) into 8 16-bit groups.
 */
function parseIpv6Groups(rawIp) {
  let ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Convert trailing dotted IPv4 (e.g., ::ffff:127.0.0.1) to two hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    const v4 = parseIpv4(v4Part);
    if (!v4) return null;
    const g1 = ((v4[0] << 8) | v4[1]).toString(16);
    const g2 = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${g1}:${g2}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) {
    return null;
  }

  const full = [...left, ...new Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  const groups = full.map((g) => parseInt(g, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function classifyIpv4(nums) {
  const [a, b, c] = nums;
  if (a === 127) return 'loopback'; // 127.0.0.0/8
  if (a === 0) return 'unspecified'; // 0.0.0.0/8
  if (a === 10) return 'private'; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return 'private'; // 172.16.0.0/12
  if (a === 192 && b === 168) return 'private'; // 192.168.0.0/16
  if (a === 169 && b === 254) return 'link-local'; // 169.254.0.0/16 (incl. cloud metadata)
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat'; // 100.64.0.0/10
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved'; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return 'reserved'; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return 'reserved'; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return 'reserved'; // 203.0.113.0/24
  if (a >= 224 && a <= 239) return 'multicast'; // 224.0.0.0/4
  if (a >= 240) return 'reserved'; // 240.0.0.0/4 & 255.255.255.255
  return 'public';
}

function classifyIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const nums = parseIpv4(ip);
    return nums ? classifyIpv4(nums) : 'invalid';
  }
  if (family === 6) {
    const groups = parseIpv6Groups(ip);
    if (!groups) return 'invalid';
    const allZero = groups.every((g) => g === 0);
    if (allZero) return 'unspecified'; // ::
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'loopback'; // ::1
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
      groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
    ) {
      return classifyIpv4([
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ]);
    }
    // IPv4-translated IPv6 (::ffff:0:a.b.c.d, RFC 2765)
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
      groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0
    ) {
      return 'reserved';
    }
    // IPv4-compatible IPv6 (::a.b.c.d, deprecated RFC 4291)
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
      groups[3] === 0 && groups[4] === 0 && groups[5] === 0
    ) {
      return 'reserved';
    }
    // NAT64 well-known (64:ff9b::/96)
    if (
      groups[0] === 0x0064 && groups[1] === 0xff9b &&
      groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
    ) {
      return 'reserved';
    }
    // NAT64 local-use (64:ff9b:1::/48)
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
      return 'private';
    }
    if ((groups[0] & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 (ULA)
    if ((groups[0] & 0xffc0) === 0xfe80) return 'link-local'; // fe80::/10
    if ((groups[0] & 0xffc0) === 0xfec0) return 'private'; // fec0::/10 (deprecated site-local)
    if ((groups[0] & 0xff00) === 0xff00) return 'multicast'; // ff00::/8
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return 'reserved'; // 100::/64 (discard)
    if (groups[0] === 0x2001 && groups[1] === 0x0000) return 'reserved'; // 2001::/32 (Teredo)
    if (groups[0] === 0x2001 && groups[1] === 0x0002 && groups[2] === 0x0000) return 'reserved'; // 2001:2::/48 (benchmarking)
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return 'reserved'; // 2001:db8::/32
    if (groups[0] === 0x2002) return 'reserved'; // 2002::/16 (6to4)
    return 'public';
  }
  return 'invalid';
}

function assertIpAllowed(ip, allowLocalhost) {
  const kind = classifyIp(ip);
  if (kind === 'public') return;
  if (kind === 'loopback' && allowLocalhost) return;
  throw new Error(`Outbound URL blocked by SSRF guard: address "${ip}" is classified as ${kind}`);
}

function parseAndCheckUrlSyntax(url, { allowLocalhost = false } = {}) {
  const rawUrl = String(url || '').trim();
  if (/[\r\n\t\0]/.test(rawUrl)) {
    throw new Error('Invalid webhook URL');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid webhook URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must start with http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not contain embedded credentials');
  }
  const hostname = stripBrackets(parsed.hostname).replace(/\.+$/, '');
  if (!hostname) {
    throw new Error('Webhook URL must include a valid hostname');
  }
  if ((hostname === 'localhost' || hostname.endsWith('.localhost')) && !allowLocalhost) {
    throw new Error('Outbound URL blocked by SSRF guard: localhost is not allowed');
  }
  if (net.isIP(hostname)) {
    assertIpAllowed(hostname, allowLocalhost);
  }
  return { parsed, hostname };
}

/**
 * Validate and pin an outbound HTTP(S) URL against SSRF targets by resolving DNS once
 * and returning the checked IP address & family to prevent DNS rebinding TOCTOU races.
 */
export async function resolvePinnedOutboundUrl(url, { allowLocalhost = false } = {}) {
  const { parsed, hostname } = parseAndCheckUrlSyntax(url, { allowLocalhost });
  const ipFamily = net.isIP(hostname);
  if (ipFamily) {
    assertIpAllowed(hostname, allowLocalhost);
    return { parsed, hostname, address: hostname, family: ipFamily };
  }

  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Unable to resolve hostname "${hostname}"`);
  }
  for (const rec of records) {
    assertIpAllowed(rec.address, allowLocalhost);
  }
  const chosen = records[0];
  return {
    parsed,
    hostname,
    address: chosen.address,
    family: chosen.family || net.isIP(chosen.address) || 4,
  };
}

/**
 * Validate an outbound HTTP(S) URL against SSRF targets, resolving DNS when given a hostname.
 * Blocks loopback, RFC1918 private, link-local/metadata, CGNAT, unspecified, multicast,
 * reserved, IPv6 ULA, special-use IPv6, and embedded/mapped IPv4 addresses.
 * When `allowLocalhost` is true, only loopback addresses are additionally permitted.
 */
export async function validateOutboundUrl(url, { allowLocalhost = false } = {}) {
  const { parsed } = await resolvePinnedOutboundUrl(url, { allowLocalhost });
  return parsed.href;
}

function sanitizeWebhook(w) {
  if (!w) return w;
  const { secret, ...rest } = w;
  return {
    ...rest,
    hasSecret: Boolean(secret),
  };
}

function buildHeaders(secret, rawBody) {
  const headers = { 'Content-Type': 'application/json' };
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    headers['X-OmniAgent-Timestamp'] = timestamp;
    headers['X-OmniAgent-Signature-256'] = `sha256=${sig}`;
  }
  return headers;
}

/**
 * Webhook Notification Service for OmniAgent v6.0.
 * Dispatches structured JSON notifications (compatible with Feishu, DingTalk,
 * Slack, Discord, WeCom, or custom HTTP receivers) on key lifecycle events:
 * `task_completed`, `plan_proposed`, `budget_alert`, `workflow_completed`, `error`.
 */
export class WebhookService {
  constructor(db, kernel, logger = null, vault = null) {
    this.db = db;
    this.kernel = kernel;
    this.logger = logger;
    this.vault = vault;
    if (this.vault) {
      this.migrateSecrets();
    }
    this._bindHooks();
  }

  setVault(vault) {
    this.vault = vault || null;
    if (this.vault) {
      this.migrateSecrets();
    }
  }

  migrateSecrets() {
    if (!this.vault) return 0;
    const list = this._listRaw();
    let migrated = 0;
    for (const w of list) {
      if (typeof w.secret === 'string' && w.secret.trim() && !this.vault.isEncrypted(w.secret)) {
        w.secret = this.vault.encrypt(w.secret.trim(), `webhook:${w.id}`);
        migrated++;
      }
    }
    if (migrated > 0) {
      this.db.setSetting('webhooks', list);
      this.logger?.info('webhook', `Encrypted ${migrated} legacy webhook secret(s)`);
    }
    return migrated;
  }

  _resolveSecret(wh) {
    if (!wh?.secret || typeof wh.secret !== 'string') return '';
    if (this.vault?.isEncrypted(wh.secret)) {
      return this.vault.decrypt(wh.secret, `webhook:${wh.id}`);
    }
    if (wh.secret.startsWith('enc:v1:')) {
      this.logger?.warn('webhook', `Encrypted secret for webhook "${wh.id}" cannot be decrypted without a vault`);
      return '';
    }
    return wh.secret;
  }

  _listRaw() {
    const raw = this.db.getSetting('webhooks', []);
    return Array.isArray(raw) ? raw : [];
  }

  list() {
    return this._listRaw().map(sanitizeWebhook);
  }

  add({ name, url, events = ['plan_proposed', 'budget_alert', 'workflow_completed'], format = 'generic', secret = '' }) {
    const { parsed } = parseAndCheckUrlSyntax(url, { allowLocalhost: false });
    if (!VALID_WEBHOOK_FORMATS.includes(format)) {
      throw new Error(`Invalid webhook format "${format}". Allowed: ${VALID_WEBHOOK_FORMATS.join(', ')}`);
    }

    const record = this.db.transaction(() => {
      const list = this._listRaw();
      if (list.length >= MAX_WEBHOOKS) {
        throw new Error(`Webhook limit reached (max ${MAX_WEBHOOKS})`);
      }

      const id = `wh_${crypto.randomUUID().slice(0, 8)}`;
      const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
      const storedSecret = cleanSecret
        ? (this.vault ? this.vault.encrypt(cleanSecret, `webhook:${id}`) : cleanSecret)
        : '';
      const entry = {
        id,
        name: String(name || 'Webhook').trim().slice(0, 100),
        url: parsed.href,
        events: Array.isArray(events) && events.length ? events.map((e) => String(e).trim()).filter(Boolean) : ['task_completed'],
        format,
        ...(storedSecret ? { secret: storedSecret } : {}),
        enabled: true,
        sentCount: 0,
        lastStatus: null,
        createdAt: new Date().toISOString(),
      };
      list.push(entry);
      this.db.setSetting('webhooks', list);
      return entry;
    });
    this.logger?.info('webhook', `Registered webhook "${record.name}"`, { events: record.events, format });
    return sanitizeWebhook(record);
  }

  remove(id) {
    return this.db.transaction(() => {
      const list = this._listRaw();
      const next = list.filter((w) => w.id !== id);
      const deleted = next.length !== list.length;
      if (deleted) {
        this.db.setSetting('webhooks', next);
      }
      return { deleted, id };
    });
  }

  toggle(id, enabled) {
    return this.db.transaction(() => {
      const list = this._listRaw();
      const target = list.find((w) => w.id === id);
      if (!target) throw new Error(`Webhook not found: ${id}`);
      target.enabled = Boolean(enabled);
      this.db.setSetting('webhooks', list);
      return sanitizeWebhook(target);
    });
  }

  _sendPinnedRequest(pinned, headers, rawBody) {
    const isHttps = pinned.parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const port = pinned.parsed.port ? Number(pinned.parsed.port) : (isHttps ? 443 : 80);
    const reqPath = `${pinned.parsed.pathname || '/'}${pinned.parsed.search || ''}`;
    const pinnedLookup = (_h, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (opts && typeof opts === 'object' && opts.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };

      const timer = setTimeout(() => {
        const timeoutErr = new Error('Webhook request timed out');
        if (req) req.destroy(timeoutErr);
        done(reject, timeoutErr);
      }, REQUEST_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();

      const options = {
        protocol: pinned.parsed.protocol,
        hostname: pinned.hostname,
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          ...headers,
          Host: pinned.parsed.host,
          'Content-Length': Buffer.byteLength(rawBody),
        },
        lookup: pinnedLookup,
        timeout: REQUEST_TIMEOUT_MS,
        ...(isHttps && !net.isIP(pinned.hostname) ? { servername: pinned.hostname } : {}),
      };

      req = transport.request(options, (res) => {
        const status = res.statusCode || 0;
        res.resume();
        if (status >= 300 && status < 400) {
          res.destroy();
          done(reject, new Error(`Outbound redirect blocked (HTTP ${status})`));
          return;
        }
        done(resolve, {
          ok: status >= 200 && status < 300,
          status,
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error('Webhook request timed out'));
      });
      req.on('error', (err) => {
        done(reject, err);
      });

      req.write(rawBody);
      req.end();
    });
  }

  async _sendSingle(wh, eventType, summary, payload) {
    try {
      const pinned = await resolvePinnedOutboundUrl(wh.url, { allowLocalhost: false });
      const rawBody = JSON.stringify(formatPayload(wh.format, eventType, summary, payload));
      const resolvedSecret = this._resolveSecret(wh);
      const headers = buildHeaders(resolvedSecret, rawBody);
      const res = await this._sendPinnedRequest(pinned, headers, rawBody);
      return {
        id: wh.id,
        ok: res.ok,
        status: res.status,
        lastStatus: res.status,
        sentDelta: 1,
      };
    } catch (err) {
      const errText = String(err?.message || err).slice(0, 80);
      return {
        id: wh.id,
        ok: false,
        error: errText,
        lastStatus: `ERR:${errText}`,
        sentDelta: 0,
      };
    }
  }

  _mergeDeliveryUpdates(updates) {
    if (!updates.length) return;
    const byId = new Map(updates.map((u) => [u.id, u]));
    this.db.transaction(() => {
      const fresh = this._listRaw();
      let changed = false;
      for (const w of fresh) {
        const upd = byId.get(w.id);
        if (!upd) continue;
        w.sentCount = (Number(w.sentCount) || 0) + upd.sentDelta;
        w.lastStatus = upd.lastStatus;
        w.lastAttemptAt = new Date().toISOString();
        changed = true;
      }
      if (changed) {
        this.db.setSetting('webhooks', fresh);
      }
    });
  }

  async testOne(id) {
    const wh = this._listRaw().find((w) => w.id === id);
    if (!wh) throw new Error(`Webhook not found: ${id}`);
    const outcome = await this._sendSingle(wh, 'test_ping', `Test ping from OmniAgent to "${wh.name}"`, {
      webhookId: wh.id,
      test: true,
    });
    this._mergeDeliveryUpdates([outcome]);
    return outcome.ok
      ? { id: outcome.id, ok: true, status: outcome.status }
      : { id: outcome.id, ok: false, ...(outcome.status !== undefined ? { status: outcome.status } : {}), error: outcome.error || `HTTP ${outcome.status}` };
  }

  async dispatch(eventType, summary, payload = {}) {
    const hooks = this._listRaw().filter(
      (w) => w.enabled && Array.isArray(w.events) && (w.events.includes('*') || w.events.includes(eventType))
    );
    if (!hooks.length) return [];

    const settled = await Promise.allSettled(
      hooks.map((wh) => this._sendSingle(wh, eventType, summary, payload))
    );

    const updates = [];
    const results = [];
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i];
      const wh = hooks[i];
      if (s.status === 'fulfilled') {
        const outcome = s.value;
        updates.push(outcome);
        results.push(
          outcome.ok
            ? { id: outcome.id, ok: true, status: outcome.status }
            : { id: outcome.id, ok: false, ...(outcome.status !== undefined ? { status: outcome.status } : {}), ...(outcome.error ? { error: outcome.error } : {}) }
        );
      } else {
        const errText = String(s.reason?.message || s.reason).slice(0, 80);
        updates.push({ id: wh.id, ok: false, error: errText, lastStatus: `ERR:${errText}`, sentDelta: 0 });
        results.push({ id: wh.id, ok: false, error: errText });
      }
    }

    this._mergeDeliveryUpdates(updates);
    return results;
  }

  _bindHooks() {
    if (!this.kernel) return;
    this.kernel.on('trajectory:event', (ev) => {
      if (['plan_proposed', 'workflow_completed', 'orchestration_synthesized'].includes(ev.eventType)) {
        this.dispatch(ev.eventType, ev.summary, { sessionId: ev.sessionId, modelId: ev.modelId }).catch(() => {});
      }
    });
  }
}

function formatPayload(format, eventType, summary, payload) {
  const text = `[OmniAgent · ${eventType}] ${summary}`;
  if (format === 'feishu') return { msg_type: 'text', content: { text } };
  if (format === 'dingtalk' || format === 'wecom') return { msgtype: 'text', text: { content: text } };
  if (format === 'slack') return { text };
  if (format === 'discord') return { content: text };
  return { event: eventType, summary, payload, timestamp: new Date().toISOString() };
}
