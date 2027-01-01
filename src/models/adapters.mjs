import crypto from 'node:crypto';
import { isProviderLiveReady } from './registry.mjs';
import { BRIDGE_DEFS, resolveBridgeDef } from '../orchestration/agent-bridge.mjs';

/**
 * Structured provider error carrying retry, failover, and diagnostic metadata.
 */
export class ProviderError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'ProviderError';
    this.providerId = options.providerId ?? null;
    this.modelId = options.modelId ?? null;
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.type = options.type ?? null;
    this.retryable = Boolean(options.retryable);
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.isTimeout = Boolean(options.isTimeout);
    this.isAuthError = Boolean(options.isAuthError);
    this.isQuotaError = Boolean(options.isQuotaError);
    this.isContextOverflow = Boolean(options.isContextOverflow);
    this.shouldFailover = options.shouldFailover !== undefined ? Boolean(options.shouldFailover) : false;
    this.failoverTrail = Array.isArray(options.failoverTrail) ? options.failoverTrail : [];
    this.rawBody = options.rawBody ?? '';
  }
}

/**
 * Parse rate-limit / retry-after headers into a clamped delay in milliseconds.
 */
export function parseRetryAfterMs(headers, maxDelayMs = 30_000) {
  if (!headers) return null;
  const get = (name) => {
    if (typeof headers.get === 'function') return headers.get(name);
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return v;
    }
    return null;
  };

  const clamp = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return null;
    return Math.min(Math.round(ms), maxDelayMs);
  };

  // 1. retry-after-ms (exact milliseconds)
  const retryAfterMsRaw = get('retry-after-ms');
  if (retryAfterMsRaw !== null && retryAfterMsRaw !== '') {
    const val = Number(retryAfterMsRaw);
    if (Number.isFinite(val)) return clamp(val);
  }

  // 2. retry-after (seconds or HTTP-date)
  const retryAfterRaw = get('retry-after');
  if (retryAfterRaw !== null && retryAfterRaw !== '') {
    const trimmed = String(retryAfterRaw).trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return clamp(numeric * 1000);
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) return clamp(Math.max(0, parsedDate - Date.now()));
  }

  // 3. x-ratelimit-reset-* (Go duration strings like "6m0s", "1h2m3.5s", "250ms" or numeric seconds)
  for (const name of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset']) {
    const raw = get(name);
    if (!raw) continue;
    const ms = parseGoDurationMs(String(raw).trim());
    if (ms !== null) return clamp(ms);
  }

  // 4. anthropic-ratelimit-*-reset (ISO 8601 timestamps)
  for (const name of [
    'anthropic-ratelimit-requests-reset',
    'anthropic-ratelimit-tokens-reset',
    'anthropic-ratelimit-input-tokens-reset',
    'anthropic-ratelimit-output-tokens-reset',
  ]) {
    const raw = get(name);
    if (!raw) continue;
    const parsedDate = Date.parse(String(raw).trim());
    if (Number.isFinite(parsedDate)) return clamp(Math.max(0, parsedDate - Date.now()));
  }

  return null;
}

function parseGoDurationMs(str) {
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number(str);
    return Number.isFinite(n) ? n * 1000 : null;
  }
  const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  let match;
  let total = 0;
  let matched = false;
  while ((match = re.exec(str)) !== null) {
    matched = true;
    const value = Number(match[1]);
    const unit = match[2];
    if (unit === 'h') total += value * 3_600_000;
    else if (unit === 'm') total += value * 60_000;
    else if (unit === 's') total += value * 1000;
    else if (unit === 'ms') total += value;
    else if (unit === 'us' || unit === 'µs') total += value / 1000;
    else if (unit === 'ns') total += value / 1_000_000;
  }
  return matched ? total : null;
}

const DEFAULT_CB_POLICY = {
  failureThreshold: 4,
  windowMs: 60_000,
  openCooldownMs: 30_000,
  maxCooldownMs: 300_000,
  halfOpenMaxProbes: 1,
  requestTimeoutMs: 60_000,
  autoFallback: true,
};

/**
 * Per-provider circuit breaker with EWMA observed latency tracking.
 * States: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
 */
export class ProviderCircuitBreaker {
  constructor(policy = {}) {
    this.policy = { ...DEFAULT_CB_POLICY, ...policy };
    this._targets = new Map();
  }

  _ensure(targetId) {
    if (!this._targets.has(targetId)) {
      this._targets.set(targetId, {
        state: 'CLOSED',
        failures: [],
        consecutiveTrips: 0,
        openedAt: 0,
        openUntil: 0,
        halfOpenInFlight: 0,
        lastError: null,
        lastReason: null,
        ewmaLatencyMs: null,
        totalSuccess: 0,
        totalFailure: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
      });
    }
    return this._targets.get(targetId);
  }

  /**
   * Read-only availability check (does not consume a half-open probe slot).
   */
  isAvailable(targetId) {
    const entry = this._targets.get(targetId);
    if (!entry) return true;
    if (entry.state === 'CLOSED') return true;
    if (entry.state === 'OPEN') return Date.now() >= entry.openUntil;
    if (entry.state === 'HALF_OPEN') return entry.halfOpenInFlight < this.policy.halfOpenMaxProbes;
    return true;
  }

  canAttempt(targetId) {
    const entry = this._ensure(targetId);
    const now = Date.now();
    if (entry.state === 'CLOSED') return true;
    if (entry.state === 'OPEN') {
      if (now >= entry.openUntil) {
        entry.state = 'HALF_OPEN';
        entry.halfOpenInFlight = 1;
        return true;
      }
      return false;
    }
    // HALF_OPEN
    if (entry.halfOpenInFlight < this.policy.halfOpenMaxProbes) {
      entry.halfOpenInFlight += 1;
      return true;
    }
    return false;
  }

  recordSuccess(targetId, latencyMs) {
    const entry = this._ensure(targetId);
    entry.state = 'CLOSED';
    entry.failures = [];
    entry.consecutiveTrips = 0;
    entry.openedAt = 0;
    entry.openUntil = 0;
    entry.halfOpenInFlight = 0;
    entry.lastError = null;
    entry.lastReason = null;
    entry.totalSuccess += 1;
    entry.lastSuccessAt = new Date().toISOString();

    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      entry.ewmaLatencyMs =
        entry.ewmaLatencyMs === null
          ? latencyMs
          : entry.ewmaLatencyMs * 0.75 + latencyMs * 0.25;
    }
  }

  releaseProbe(targetId) {
    const entry = this._targets.get(targetId);
    if (!entry) return;
    if (entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }
  }

  recordFailure(targetId, err) {
    // Do NOT trip on caller AbortError, context_length_exceeded, or benign HTTP 400
    const isCallerAbort = err?.name === 'AbortError' && !err?.isTimeout;
    const isQuota = Boolean(
      err?.isQuotaError ||
      (err?.status === 429 && /insufficient_quota|quota|billing|credit/i.test(String(err?.rawBody || err?.message || '')))
    );
    const isAuth = Boolean(err?.isAuthError || err?.status === 401 || err?.status === 403);
    if (isCallerAbort || err?.isContextOverflow || (err?.status === 400 && !err?.isTimeout && !isQuota && !isAuth)) {
      this.releaseProbe(targetId);
      return;
    }

    const entry = this._ensure(targetId);
    const now = Date.now();
    if (entry.halfOpenInFlight > 0) entry.halfOpenInFlight -= 1;
    entry.totalFailure += 1;
    entry.lastFailureAt = new Date(now).toISOString();
    entry.lastError = err?.message || String(err);

    // If a half-open probe fails, immediately re-open with backoff
    if (entry.state === 'HALF_OPEN') {
      this._open(entry, err?.message || 'half_open_probe_failed', now);
      return;
    }

    // Fast-open on quota exhaustion (429 insufficient_quota) or auth errors (401/403)
    if (isQuota) {
      this._open(entry, 'quota_exceeded', now);
      return;
    }
    if (isAuth) {
      this._open(entry, 'auth_error', now);
      return;
    }

    const cutoff = now - this.policy.windowMs;
    entry.failures = entry.failures.filter((ts) => ts >= cutoff);
    entry.failures.push(now);

    if (entry.failures.length >= this.policy.failureThreshold) {
      this._open(entry, `failure_threshold_reached (${entry.failures.length})`, now);
    }
  }

  _open(entry, reason, now = Date.now()) {
    const cooldown = Math.min(
      this.policy.openCooldownMs * Math.pow(2, entry.consecutiveTrips),
      this.policy.maxCooldownMs
    );
    entry.state = 'OPEN';
    entry.openedAt = now;
    entry.openUntil = now + cooldown;
    entry.consecutiveTrips += 1;
    entry.halfOpenInFlight = 0;
    entry.lastReason = reason;
  }

  getObservedLatencyMs(providerId) {
    const entry = this._targets.get(providerId);
    if (!entry || entry.ewmaLatencyMs === null) return null;
    return Math.round(entry.ewmaLatencyMs);
  }

  reset(targetId) {
    if (targetId === undefined || targetId === null) {
      this._targets.clear();
      return;
    }
    this._targets.delete(targetId);
  }

  trip(targetId, reason = 'manual') {
    const entry = this._ensure(targetId);
    this._open(entry, reason, Date.now());
  }

  updatePolicy(patch = {}) {
    if (!patch || typeof patch !== 'object') return { ...this.policy };
    const allowed = [
      'failureThreshold',
      'windowMs',
      'openCooldownMs',
      'maxCooldownMs',
      'halfOpenMaxProbes',
      'requestTimeoutMs',
      'autoFallback',
    ];
    for (const key of allowed) {
      if (patch[key] !== undefined) {
        if (key === 'autoFallback') {
          this.policy[key] = Boolean(patch[key]);
        } else {
          const val = Number(patch[key]);
          if (Number.isFinite(val) && val > 0) this.policy[key] = val;
        }
      }
    }
    return { ...this.policy };
  }

  getSnapshot() {
    const targets = {};
    const now = Date.now();
    for (const [id, entry] of this._targets.entries()) {
      targets[id] = {
        state: entry.state,
        recentFailures: entry.failures.filter((ts) => ts >= now - this.policy.windowMs).length,
        consecutiveTrips: entry.consecutiveTrips,
        openUntil: entry.openUntil ? new Date(entry.openUntil).toISOString() : null,
        remainingCooldownMs: entry.state === 'OPEN' ? Math.max(0, entry.openUntil - now) : 0,
        halfOpenInFlight: entry.halfOpenInFlight,
        ewmaLatencyMs: entry.ewmaLatencyMs !== null ? Math.round(entry.ewmaLatencyMs) : null,
        totalSuccess: entry.totalSuccess,
        totalFailure: entry.totalFailure,
        lastError: entry.lastError,
        lastReason: entry.lastReason,
        lastSuccessAt: entry.lastSuccessAt,
        lastFailureAt: entry.lastFailureAt,
      };
    }
    return {
      policy: { ...this.policy },
      targets,
    };
  }
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Zero-dependency UTF-8 SSE parser safe across split multi-byte CJK chunks.
 */
export async function parseSseStream(
  readableStream,
  { onEvent, signal = null, idleTimeoutMs = 30_000, maxBufferBytes = MAX_SSE_BUFFER_BYTES } = {}
) {
  if (!readableStream) return 0;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let eventName = '';
  let eventId = '';
  let dataLines = [];
  let dataBytes = 0;
  let dispatched = 0;
  let timedOut = false;

  const reader = typeof readableStream.getReader === 'function' ? readableStream.getReader() : null;
  const iterator = !reader && typeof readableStream[Symbol.asyncIterator] === 'function'
    ? readableStream[Symbol.asyncIterator]()
    : null;

  if (!reader && !iterator) {
    throw new Error('parseSseStream expected a ReadableStream or async iterable');
  }

  const abortErr = () => {
    const err = new Error('SSE stream aborted');
    err.name = 'AbortError';
    return err;
  };

  const timeoutErr = () => new ProviderError(`SSE stream idle timeout after ${idleTimeoutMs}ms`, {
    isTimeout: true,
    retryable: true,
    shouldFailover: true,
  });

  const bufferOverflowErr = (kind) => new ProviderError(`SSE ${kind} buffer exceeded ${maxBufferBytes} bytes`, {
    retryable: false,
    shouldFailover: false,
  });

  const onAbort = () => {
    if (reader) reader.cancel(abortErr()).catch(() => {});
  };

  if (signal) {
    if (signal.aborted) {
      if (reader) {
        reader.cancel(abortErr()).catch(() => {});
        try { reader.releaseLock(); } catch { /* ignore */ }
      } else if (iterator && typeof iterator.return === 'function') {
        try { Promise.resolve(iterator.return()).catch(() => {}); } catch { /* ignore */ }
      }
      throw abortErr();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const raceRead = (readPromise) => {
    // Prevent unhandled rejection if timeout/abort wins the race and the underlying read later rejects.
    readPromise.catch(() => {});
    if (signal?.aborted) return Promise.reject(abortErr());
    if (timedOut) return Promise.reject(timeoutErr());

    let onLocalAbort = null;
    let localTimer = null;
    const racers = [readPromise];

    if (signal) {
      racers.push(new Promise((_, reject) => {
        onLocalAbort = () => reject(abortErr());
        signal.addEventListener('abort', onLocalAbort, { once: true });
      }));
    }

    if (idleTimeoutMs > 0) {
      racers.push(new Promise((_, reject) => {
        localTimer = setTimeout(() => {
          timedOut = true;
          if (reader) reader.cancel(new Error('SSE idle timeout')).catch(() => {});
          reject(timeoutErr());
        }, idleTimeoutMs);
      }));
    }

    return Promise.race(racers).finally(() => {
      if (localTimer !== null) clearTimeout(localTimer);
      if (signal && onLocalAbort) signal.removeEventListener('abort', onLocalAbort);
    });
  };

  const pushDataLine = (value) => {
    dataBytes += Buffer.byteLength(value, 'utf8') + (dataLines.length > 0 ? 1 : 0);
    if (dataBytes > maxBufferBytes) {
      throw bufferOverflowErr('event data');
    }
    dataLines.push(value);
  };

  const flushEvent = async () => {
    if (dataLines.length === 0 && !eventName && !eventId) return;
    const ev = {
      event: eventName || 'message',
      id: eventId || undefined,
      data: dataLines.join('\n'),
    };
    eventName = '';
    eventId = '';
    dataLines = [];
    dataBytes = 0;
    dispatched += 1;
    if (onEvent) await onEvent(ev);
  };

  const processLines = async (final = false) => {
    const holdCr = !final && buffer.endsWith('\r');
    if (holdCr) buffer = buffer.slice(0, -1);
    buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      if (line === '') {
        await flushEvent();
        continue;
      }
      if (line.startsWith(':')) continue; // comment
      const colonIdx = line.indexOf(':');
      let field = line;
      let value = '';
      if (colonIdx !== -1) {
        field = line.slice(0, colonIdx);
        value = line.slice(colonIdx + 1);
        if (value.startsWith(' ')) value = value.slice(1);
      }
      if (field === 'event') eventName = value;
      else if (field === 'id') eventId = value;
      else if (field === 'data') pushDataLine(value);
    }
    if (holdCr) buffer += '\r';
    if (final && buffer.length > 0) {
      const line = buffer;
      buffer = '';
      if (!line.startsWith(':')) {
        const colonIdx = line.indexOf(':');
        if (colonIdx !== -1) {
          const field = line.slice(0, colonIdx);
          let value = line.slice(colonIdx + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'event') eventName = value;
          else if (field === 'id') eventId = value;
          else if (field === 'data') pushDataLine(value);
        }
      }
      await flushEvent();
    } else if (final) {
      await flushEvent();
    }
  };

  try {
    while (true) {
      if (signal?.aborted) throw abortErr();
      let result;
      try {
        const nextPromise = reader ? reader.read() : iterator.next();
        result = await raceRead(nextPromise);
      } catch (err) {
        if (timedOut) throw timeoutErr();
        if (signal?.aborted) throw abortErr();
        throw err;
      }
      if (timedOut) throw timeoutErr();
      if (signal?.aborted) throw abortErr();
      if (result.done) break;
      const chunk = result.value;
      if (typeof chunk === 'string') {
        buffer += chunk;
      } else if (chunk) {
        buffer += decoder.decode(chunk, { stream: true });
      }
      if (buffer.length > maxBufferBytes || (buffer.length > maxBufferBytes / 4 && Buffer.byteLength(buffer, 'utf8') > maxBufferBytes)) {
        throw bufferOverflowErr('line');
      }
      await processLines(false);
    }
    buffer += decoder.decode();
    if (buffer.length > maxBufferBytes || (buffer.length > maxBufferBytes / 4 && Buffer.byteLength(buffer, 'utf8') > maxBufferBytes)) {
      throw bufferOverflowErr('line');
    }
    await processLines(true);
    return dispatched;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (reader) {
      if (timedOut || signal?.aborted) {
        reader.cancel().catch(() => {});
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    if (iterator && typeof iterator.return === 'function') {
      try {
        Promise.resolve(iterator.return()).catch(() => {});
      } catch {
        // ignore
      }
    }
  }
}

function safeJsonParse(str, fallback) {
  if (str === null || str === undefined || str === '') return fallback;
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function normalizeToolArgs(rawArgs) {
  if (isPlainObject(rawArgs)) return rawArgs;
  if (Array.isArray(rawArgs)) return { value: rawArgs };
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    const sentinel = Symbol('parse_fail');
    const parsed = safeJsonParse(trimmed, sentinel);
    if (parsed === sentinel) return { raw: rawArgs };
    if (isPlainObject(parsed)) return parsed;
    return { value: parsed };
  }
  if (rawArgs === undefined || rawArgs === null) return {};
  return { value: rawArgs };
}

function normalizeToolDef(tool) {
  if (!tool || typeof tool !== 'object') return null;
  const fn = tool.type === 'function' && tool.function && typeof tool.function === 'object'
    ? tool.function
    : tool;
  const name = typeof fn.name === 'string' ? fn.name.trim() : '';
  if (!name) return null;
  return {
    name,
    description: fn.description || '',
    parameters: fn.parameters || fn.input_schema || tool.parameters || undefined,
  };
}

function isReasoningOrNewOpenAIModel(modelName = '') {
  return /^(gpt-5|o1|o3|o4)([-.]|$)/i.test(String(modelName));
}

function isDeepSeekReasoner(modelName = '') {
  return /deepseek-reasoner/i.test(String(modelName));
}

function classifyHttpError({ providerId, modelId, status, rawBody = '', headers = null, err = null }) {
  const parsed = safeJsonParse(rawBody, null);
  const errorObj = parsed?.error || parsed || {};
  const code = errorObj.code || errorObj.status || err?.code || null;
  const type = errorObj.type || null;
  const detailMsg = errorObj.message || err?.message || (rawBody ? rawBody.slice(0, 240) : `HTTP ${status}`);
  const haystack = `${code || ''} ${type || ''} ${detailMsg} ${rawBody}`.toLowerCase();

  const isTimeout = Boolean(
    err?.name === 'TimeoutError' ||
    status === 408 ||
    status === 504 ||
    /timed?\s*out|timeout/i.test(detailMsg)
  );
  const isAuthError = Boolean(
    status === 401 ||
    status === 403 ||
    /invalid_api_key|authentication_error|permission_denied|unauthorized|invalid x-api-key|api key not valid/.test(haystack)
  );
  const isQuotaError = Boolean(
    status === 402 ||
    /insufficient_quota|billing_hard_limit|quota exceeded|credit balance|out of credits|resource_exhausted.*quota/.test(haystack) ||
    (status === 429 && /insufficient_quota|quota|billing|credit|balance/.test(haystack))
  );
  const isContextOverflow = Boolean(
    (status === 400 || status === 413 || status === 422 || status === null) &&
    /context_length_exceeded|maximum context length|prompt is too long|too many tokens|exceeds.*context|context window/.test(haystack)
  );

  const retryAfterMs = parseRetryAfterMs(headers);
  const networkRetryable = status === null && !isContextOverflow && !isAuthError && err?.name !== 'AbortError';
  const statusRetryable = [408, 409, 425, 429, 500, 502, 503, 504, 529].includes(status);
  const retryable = Boolean(
    !isQuotaError &&
    !isAuthError &&
    !isContextOverflow &&
    (statusRetryable || isTimeout || networkRetryable)
  );
  const shouldFailover = Boolean(
    !isContextOverflow &&
    err?.name !== 'AbortError' &&
    (retryable || isAuthError || isQuotaError || isTimeout || status === 404)
  );

  const msg = status ? `HTTP ${status}: ${detailMsg}` : detailMsg;
  return new ProviderError(msg, {
    providerId,
    modelId,
    status,
    code,
    type,
    retryable,
    retryAfterMs,
    isTimeout,
    isAuthError,
    isQuotaError,
    isContextOverflow,
    shouldFailover,
    rawBody: rawBody.slice(0, 1000),
    cause: err || undefined,
  });
}

function combineSignals(callerSignal, timeoutMs) {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!callerSignal && !hasTimeout) {
    return {
      signal: null,
      didTimeout: () => false,
      clearTimeoutOnly: () => {},
      cleanup: () => {},
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const clearTimeoutOnly = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const onCallerAbort = () => {
    clearTimeoutOnly();
    if (!controller.signal.aborted) {
      controller.abort(callerSignal.reason);
    }
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  if (hasTimeout && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }, timeoutMs);
    timer.unref?.();
  }

  const cleanup = () => {
    clearTimeoutOnly();
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    clearTimeoutOnly,
    cleanup,
  };
}

function sleepWithAbort(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Operation aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Operation aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Unified Model Provider Adapter Layer v3.0 (v6.0 Ω Upgrade).
 *
 * Supports:
 *  - OpenAI-compatible APIs (OpenAI, DeepSeek, xAI Grok, Ollama, vLLM, OpenRouter, custom baseURL)
 *  - Anthropic Messages API (Claude) with prompt caching & extended thinking separation
 *  - Google Gemini generateContent / streamGenerateContent API with x-goog-api-key header & schema sanitization
 *  - Per-provider circuit breaker, AWS Full Jitter retries, Retry-After parsing, cross-provider failover
 *  - Real token-by-token SSE streaming via invokeStream()
 *  - Fast single-bridge lookup for `bridge/*` subscription CLI models
 *  - Safe simulation fallback in `auto` mode (never silent fallback in `live` mode)
 */
export class ModelAdapterService {
  constructor(registry, contextManager, budgetManager, agentBridge = null, { router = null, circuitBreaker = null } = {}) {
    this.registry = registry;
    this.contextManager = contextManager;
    this.budgetManager = budgetManager;
    this.agentBridge = agentBridge;
    this.router = router;
    this.circuitBreaker = circuitBreaker || new ProviderCircuitBreaker();
  }

  setRouter(router) {
    this.router = router;
  }

  async executeWithRetry(
    fn,
    {
      providerId = null,
      modelId = null,
      signal = null,
      timeoutMs = null,
      maxAttempts = 3,
      baseDelayMs = 400,
      maxDelayMs = 15_000,
      canRetry = null,
    } = {}
  ) {
    const effectiveTimeout = timeoutMs ?? this.circuitBreaker?.policy?.requestTimeoutMs ?? 60_000;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) {
        const abortErr = new Error('Request aborted by caller');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const combined = combineSignals(signal, effectiveTimeout);
      try {
        return await fn({
          attempt,
          signal: combined.signal,
          clearRequestTimeout: combined.clearTimeoutOnly,
        });
      } catch (rawErr) {
        // Distinguish caller abort from timeout
        if (signal?.aborted) {
          const abortErr = new Error('Request aborted by caller');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        let err;
        if (rawErr instanceof ProviderError) {
          err = rawErr;
        } else if (combined.didTimeout() || rawErr?.name === 'TimeoutError' || (rawErr?.name === 'AbortError' && !signal?.aborted)) {
          err = new ProviderError(`Request timed out after ${effectiveTimeout}ms`, {
            providerId,
            modelId,
            isTimeout: true,
            retryable: true,
            shouldFailover: true,
            cause: rawErr,
          });
        } else {
          err = classifyHttpError({
            providerId,
            modelId,
            status: rawErr?.status ?? null,
            rawBody: rawErr?.rawBody || '',
            headers: rawErr?.headers || null,
            err: rawErr,
          });
        }

        lastError = err;
        const allowedToRetry = typeof canRetry === 'function' ? canRetry(err, attempt) : true;
        if (!err.retryable || !allowedToRetry || attempt >= maxAttempts) {
          throw err;
        }

        // AWS Full Jitter + Retry-After header support
        const cap = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
        const jitterDelay = Math.floor(Math.random() * cap);
        const retryAfter = Number.isFinite(err.retryAfterMs) ? Math.min(err.retryAfterMs, maxDelayMs) : 0;
        const delayMs = Math.max(jitterDelay, retryAfter);
        await sleepWithAbort(delayMs, signal);
      } finally {
        combined.cleanup();
      }
    }

    throw lastError;
  }

  _resolveBridge(modelId) {
    if (!String(modelId || '').startsWith('bridge/') || !this.agentBridge) return null;
    const def = resolveBridgeDef(modelId);
    if (!def) return null;
    if (typeof this.agentBridge.getBridgeStatus === 'function') {
      return this.agentBridge.getBridgeStatus(def.id);
    }
    return null;
  }

  _buildCandidateModels(primaryModel, role) {
    const candidates = [primaryModel];
    if (this.circuitBreaker?.policy?.autoFallback === false) return candidates;
    const isLocal = primaryModel.tier === 'local';

    if (this.router && typeof this.router.selectModelChain === 'function') {
      try {
        const routed = this.router.selectModelChain({
          role,
          strategy: isLocal ? 'local' : 'balanced',
          preferLocal: isLocal,
          maxFallbacks: 3,
        });
        const extras = [routed.model, ...(routed.fallbackChain || [])].filter(Boolean);
        for (const ext of extras) {
          if (ext.id === primaryModel.id) continue;
          // NEVER fail over local -> cloud!
          if (isLocal && ext.tier !== 'local') continue;
          if (!candidates.some((c) => c.id === ext.id)) {
            candidates.push(ext);
          }
        }
      } catch {
        // ignore router lookup errors when building optional fallbacks
      }
    }
    return candidates;
  }

  _normalizeUsage(rawUsage, content, toolCalls, reasoningContent) {
    const rawIn = rawUsage?.inputTokens;
    const rawOut = rawUsage?.outputTokens;
    const rawCached = Number(rawUsage?.cachedTokens || 0);
    const rawCacheCreation = Number(rawUsage?.cacheCreationTokens || 0);
    const reasoningTokens = Math.max(0, Number(rawUsage?.reasoningTokens || 0));

    const hasUpstreamIn = Number.isFinite(rawIn) && rawIn > 0;
    const hasUpstreamOut = Number.isFinite(rawOut) && rawOut > 0;

    const inputTokens = hasUpstreamIn ? Math.round(rawIn) : Math.max(0, Number(rawUsage?.fallbackInputTokens || 0));
    const estimatedOut =
      this.contextManager.estimateTokens(content || '') +
      this.contextManager.estimateTokens(reasoningContent || '') +
      (Array.isArray(toolCalls) && toolCalls.length > 0 ? this.contextManager.estimateTokens(JSON.stringify(toolCalls)) : 0);
    const outputTokens = hasUpstreamOut ? Math.round(rawOut) : estimatedOut;

    const cacheCreationTokens = Math.max(0, Math.round(rawCacheCreation));
    const cachedTokens = Math.max(0, Math.min(inputTokens, Math.round(rawCached)));
    const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens - cacheCreationTokens);
    const cacheHitRate = inputTokens > 0
      ? Number(Math.max(0, Math.min(100, (cachedTokens / inputTokens) * 100)).toFixed(1))
      : 0;

    const usage = {
      inputTokens,
      uncachedInputTokens,
      cachedTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      estimated: !(hasUpstreamIn && hasUpstreamOut),
    };
    return { usage, cacheHitRate };
  }

  async invoke({
    modelId,
    systemPrompt = '',
    messages = [],
    temperature = 0.2,
    maxTokens = 2048,
    role = 'agent',
    rules = [],
    tools = [],
    memorySummary = '',
    signal = null,
    workspacePath = process.cwd(),
    sandboxMode = 'workspace-write',
    sessionId = null,
    runId = null,
    caller = 'orchestrator',
    allowSimulateFallback = true,
    timeoutMs = null,
  }) {
    const startedAt = Date.now();

    // Fast single-bridge lookup for `bridge/*` subscription CLI models
    const bridgeMatch = this._resolveBridge(modelId);
    if (bridgeMatch) {
      const promptParts = [];
      if (systemPrompt && String(systemPrompt).trim()) {
        promptParts.push(`[System Instructions]\n${String(systemPrompt).trim()}`);
      }
      if (Array.isArray(messages) && messages.length > 1) {
        const transcript = messages
          .map((m) => `${String(m.role || 'user').toUpperCase()}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`)
          .join('\n\n');
        promptParts.push(`[Conversation History]\n${transcript}`);
      } else {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
        if (lastUser) promptParts.push(typeof lastUser === 'string' ? lastUser : JSON.stringify(lastUser));
      }
      const bridgePrompt = promptParts.join('\n\n');
      const res = await this.agentBridge.invokeBridge({
        bridgeId: bridgeMatch.id,
        prompt: bridgePrompt,
        workspacePath,
        sandboxMode,
        caller,
        signal,
        sessionId,
        runId,
        allowSimulateFallback,
      });
      if (!res.ok) {
        throw new ProviderError(res.error || res.content || `Bridge "${bridgeMatch.id}" invocation failed`, {
          providerId: 'cli-bridge',
          modelId: bridgeMatch.modelId,
          status: res.mode === 'connect-error' ? 502 : 503,
          code: res.mode || 'bridge_error',
          retryable: false,
          shouldFailover: false,
        });
      }
      const { usage, cacheHitRate } = this._normalizeUsage(
        { fallbackInputTokens: this.contextManager.estimateTokens(bridgePrompt) },
        res.content,
        [],
        ''
      );
      return {
        mode: res.mode,
        modelId: bridgeMatch.modelId,
        providerId: 'cli-bridge',
        content: res.content,
        reasoningContent: '',
        toolCalls: [],
        stopReason: 'stop',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        cacheHitRate,
        usage,
        costUsd: 0,
        durationMs: res.durationMs,
        failoverTrail: [],
      };
    }

    const primaryModel = this.registry.getModel(modelId);
    if (!primaryModel) {
      throw new Error(`Unknown model: ${modelId}`);
    }
    const primaryProvider = this.registry.getProviderWithSecret(primaryModel.providerId);
    if (!primaryProvider) {
      throw new Error(`Unknown provider: ${primaryModel.providerId}`);
    }

    const ordered = this.contextManager.buildCacheOrderedPrompt({
      systemPrompt,
      rules,
      tools,
      memorySummary,
      messages,
    });

    const candidates = this._buildCandidateModels(primaryModel, role);
    const failoverTrail = [];
    let lastError = null;
    let attemptedLive = false;

    for (const candidate of candidates) {
      if (candidate.enabled === false) {
        failoverTrail.push({
          modelId: candidate.id,
          providerId: candidate.providerId,
          reason: 'model_disabled',
        });
        continue;
      }
      const provider = this.registry.getProviderWithSecret(candidate.providerId);
      if (!provider || !provider.enabled) {
        failoverTrail.push({
          modelId: candidate.id,
          providerId: candidate.providerId,
          reason: 'provider_disabled',
        });
        continue;
      }

      if (!isProviderLiveReady(provider)) {
        if (candidate.id === primaryModel.id && provider.mode === 'live') {
          lastError = new ProviderError(
            `Provider "${provider.id}" is in live mode but is not live-ready (missing API key or endpoint)`,
            {
              providerId: provider.id,
              modelId: candidate.id,
              isAuthError: true,
              shouldFailover: true,
              failoverTrail,
            }
          );
        }
        failoverTrail.push({
          modelId: candidate.id,
          providerId: provider.id,
          reason: provider.mode === 'simulate' ? 'provider_simulate_mode' : 'not_live_ready',
        });
        if (
          candidate.id === primaryModel.id &&
          provider.mode !== 'live' &&
          provider.enabled !== false &&
          allowSimulateFallback !== false
        ) {
          break;
        }
        continue;
      }

      if (!this.circuitBreaker.canAttempt(provider.id)) {
        failoverTrail.push({
          modelId: candidate.id,
          providerId: provider.id,
          reason: 'circuit_open',
        });
        lastError = new ProviderError(`Circuit breaker is OPEN for provider "${provider.id}"`, {
          providerId: provider.id,
          modelId: candidate.id,
          retryable: false,
          shouldFailover: true,
          failoverTrail,
        });
        continue;
      }

      attemptedLive = true;
      const attemptStarted = Date.now();
      try {
        const liveResult = await this.executeWithRetry(
          ({ signal: reqSignal }) => {
            if (provider.kind === 'anthropic') {
              return callAnthropic(provider, candidate, ordered, { temperature, maxTokens, tools, signal: reqSignal });
            }
            if (provider.kind === 'gemini') {
              return callGemini(provider, candidate, ordered, { temperature, maxTokens, tools, signal: reqSignal });
            }
            return callOpenAICompatible(provider, candidate, ordered, { temperature, maxTokens, tools, signal: reqSignal });
          },
          { providerId: provider.id, modelId: candidate.id, signal, timeoutMs }
        );

        const callLatencyMs = Date.now() - attemptStarted;
        this.circuitBreaker.recordSuccess(provider.id, callLatencyMs);

        const { usage, cacheHitRate } = this._normalizeUsage(
          {
            inputTokens: liveResult.inputTokens,
            outputTokens: liveResult.outputTokens,
            cachedTokens: liveResult.cachedTokens,
            cacheCreationTokens: liveResult.cacheCreationTokens,
            reasoningTokens: liveResult.reasoningTokens,
            fallbackInputTokens: ordered.metrics.totalInputTokens,
          },
          liveResult.content,
          liveResult.toolCalls,
          liveResult.reasoningContent
        );
        const costUsd = this.budgetManager.calculateCost(candidate, usage);

        return {
          mode: 'live',
          modelId: candidate.id,
          providerId: provider.id,
          content: liveResult.content || '',
          reasoningContent: liveResult.reasoningContent || '',
          toolCalls: liveResult.toolCalls || [],
          stopReason: liveResult.stopReason || null,
          blocked: Boolean(liveResult.blocked),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedTokens: usage.cachedTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          reasoningTokens: usage.reasoningTokens,
          cacheHitRate,
          usage,
          costUsd,
          durationMs: Date.now() - startedAt,
          failoverUsed: candidate.id !== primaryModel.id,
          failoverTrail,
        };
      } catch (rawErr) {
        if (signal?.aborted || (rawErr?.name === 'AbortError' && !rawErr?.isTimeout)) {
          this.circuitBreaker.releaseProbe(provider.id);
          throw rawErr;
        }
        const err = rawErr instanceof ProviderError
          ? rawErr
          : classifyHttpError({ providerId: provider.id, modelId: candidate.id, err: rawErr });
        this.circuitBreaker.recordFailure(provider.id, err);
        failoverTrail.push({
          modelId: candidate.id,
          providerId: provider.id,
          status: err.status,
          code: err.code,
          reason: err.message,
        });
        err.failoverTrail = [...failoverTrail];
        lastError = err;

        if (!err.shouldFailover) {
          throw err;
        }
      }
    }

    // Strict live mode or explicit disallow fallback: NEVER silently simulate!
    const disallowSimulate = primaryProvider.mode === 'live' || allowSimulateFallback === false;
    if (disallowSimulate && (attemptedLive || lastError || primaryProvider.mode === 'live')) {
      if (lastError) {
        lastError.failoverTrail = [...failoverTrail];
        throw lastError;
      }
      throw new ProviderError(`Live call failed for ${primaryModel.id}: no live-ready providers available`, {
        providerId: primaryProvider.id,
        modelId: primaryModel.id,
        shouldFailover: false,
        failoverTrail,
      });
    }

    const fallbackReason = attemptedLive && lastError ? lastError.message : null;
    const sim = this._simulate(
      primaryModel,
      ordered,
      role,
      fallbackReason ? `Fallback from live error: ${fallbackReason}` : null
    );
    return {
      ...sim,
      durationMs: Date.now() - startedAt,
      ...(fallbackReason ? { fallbackReason } : {}),
      failoverTrail,
    };
  }

  /**
   * Real upstream token-by-token streaming invocation.
   * Retries/failovers safely ONLY before the first emitted delta.
   */
  async invokeStream({
    modelId,
    systemPrompt = '',
    messages = [],
    temperature = 0.2,
    maxTokens = 2048,
    role = 'agent',
    rules = [],
    tools = [],
    memorySummary = '',
    signal = null,
    workspacePath = process.cwd(),
    sandboxMode = 'workspace-write',
    sessionId = null,
    runId = null,
    caller = 'orchestrator',
    allowSimulateFallback = true,
    timeoutMs = null,
    idleTimeoutMs = 30_000,
    onDelta = null,
  }) {
    const startedAt = Date.now();
    const emit = (ev) => {
      if (typeof onDelta === 'function') onDelta(ev);
    };

    // Fast single-bridge lookup
    const bridgeMatch = this._resolveBridge(modelId);
    if (bridgeMatch) {
      const res = await this.invoke({
        modelId,
        systemPrompt,
        messages,
        temperature,
        maxTokens,
        role,
        rules,
        tools,
        memorySummary,
        signal,
        workspacePath,
        sandboxMode,
        sessionId,
        runId,
        caller,
        allowSimulateFallback,
        timeoutMs,
      });
      if (res.content) emit({ type: 'text', delta: res.content });
      emit({ type: 'usage', usage: res.usage });
      return res;
    }

    const primaryModel = this.registry.getModel(modelId);
    if (!primaryModel) throw new Error(`Unknown model: ${modelId}`);
    const primaryProvider = this.registry.getProviderWithSecret(primaryModel.providerId);
    if (!primaryProvider) throw new Error(`Unknown provider: ${primaryModel.providerId}`);

    const ordered = this.contextManager.buildCacheOrderedPrompt({
      systemPrompt,
      rules,
      tools,
      memorySummary,
      messages,
    });

    const candidates = this._buildCandidateModels(primaryModel, role);
    const failoverTrail = [];
    let lastError = null;
    let attemptedLive = false;

    for (const candidate of candidates) {
      if (candidate.enabled === false) {
        failoverTrail.push({
          modelId: candidate.id,
          providerId: candidate.providerId,
          reason: 'model_disabled',
        });
        continue;
      }
      const provider = this.registry.getProviderWithSecret(candidate.providerId);
      if (!provider || !provider.enabled) {
        failoverTrail.push({ modelId: candidate.id, providerId: candidate.providerId, reason: 'provider_disabled' });
        continue;
      }
      if (!isProviderLiveReady(provider)) {
        if (candidate.id === primaryModel.id && provider.mode === 'live') {
          lastError = new ProviderError(
            `Provider "${provider.id}" is in live mode but is not live-ready`,
            { providerId: provider.id, modelId: candidate.id, isAuthError: true, shouldFailover: true, failoverTrail }
          );
        }
        failoverTrail.push({
          modelId: candidate.id,
          providerId: provider.id,
          reason: provider.mode === 'simulate' ? 'provider_simulate_mode' : 'not_live_ready',
        });
        if (
          candidate.id === primaryModel.id &&
          provider.mode !== 'live' &&
          provider.enabled !== false &&
          allowSimulateFallback !== false
        ) {
          break;
        }
        continue;
      }
      if (!this.circuitBreaker.canAttempt(provider.id)) {
        failoverTrail.push({ modelId: candidate.id, providerId: provider.id, reason: 'circuit_open' });
        lastError = new ProviderError(`Circuit breaker is OPEN for provider "${provider.id}"`, {
          providerId: provider.id,
          modelId: candidate.id,
          shouldFailover: true,
          failoverTrail,
        });
        continue;
      }

      attemptedLive = true;
      let emittedAnyDelta = false;
      const attemptStarted = Date.now();
      const trackedEmit = (ev) => {
        if (ev.type === 'text' || ev.type === 'reasoning' || ev.type === 'tool_call') {
          emittedAnyDelta = true;
        }
        emit(ev);
      };

      try {
        const streamResult = await this.executeWithRetry(
          ({ signal: reqSignal, clearRequestTimeout }) => {
            const onHeaders = () => clearRequestTimeout?.();
            const trackedEmitWithClear = (ev) => {
              clearRequestTimeout?.();
              trackedEmit(ev);
            };
            if (provider.kind === 'anthropic') {
              return callAnthropicStream(provider, candidate, ordered, {
                temperature,
                maxTokens,
                tools,
                signal: reqSignal,
                idleTimeoutMs,
                onHeaders,
                onDelta: trackedEmitWithClear,
              });
            }
            if (provider.kind === 'gemini') {
              return callGeminiStream(provider, candidate, ordered, {
                temperature,
                maxTokens,
                tools,
                signal: reqSignal,
                idleTimeoutMs,
                onHeaders,
                onDelta: trackedEmitWithClear,
              });
            }
            return callOpenAICompatibleStream(provider, candidate, ordered, {
              temperature,
              maxTokens,
              tools,
              signal: reqSignal,
              idleTimeoutMs,
              onHeaders,
              onDelta: trackedEmitWithClear,
            });
          },
          {
            providerId: provider.id,
            modelId: candidate.id,
            signal,
            timeoutMs,
            maxAttempts: 2,
            canRetry: () => !emittedAnyDelta,
          }
        );

        const callLatencyMs = Date.now() - attemptStarted;
        this.circuitBreaker.recordSuccess(provider.id, callLatencyMs);

        const { usage, cacheHitRate } = this._normalizeUsage(
          {
            inputTokens: streamResult.inputTokens,
            outputTokens: streamResult.outputTokens,
            cachedTokens: streamResult.cachedTokens,
            cacheCreationTokens: streamResult.cacheCreationTokens,
            reasoningTokens: streamResult.reasoningTokens,
            fallbackInputTokens: ordered.metrics.totalInputTokens,
          },
          streamResult.content,
          streamResult.toolCalls,
          streamResult.reasoningContent
        );
        emit({ type: 'usage', usage });
        const costUsd = this.budgetManager.calculateCost(candidate, usage);

        return {
          mode: 'live',
          modelId: candidate.id,
          providerId: provider.id,
          content: streamResult.content || '',
          reasoningContent: streamResult.reasoningContent || '',
          toolCalls: streamResult.toolCalls || [],
          stopReason: streamResult.stopReason || null,
          blocked: Boolean(streamResult.blocked),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedTokens: usage.cachedTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          reasoningTokens: usage.reasoningTokens,
          cacheHitRate,
          usage,
          costUsd,
          durationMs: Date.now() - startedAt,
          failoverUsed: candidate.id !== primaryModel.id,
          failoverTrail,
        };
      } catch (rawErr) {
        if (signal?.aborted || (rawErr?.name === 'AbortError' && !rawErr?.isTimeout)) {
          this.circuitBreaker.releaseProbe(provider.id);
          throw rawErr;
        }
        const err = rawErr instanceof ProviderError
          ? rawErr
          : classifyHttpError({ providerId: provider.id, modelId: candidate.id, err: rawErr });
        this.circuitBreaker.recordFailure(provider.id, err);
        failoverTrail.push({
          modelId: candidate.id,
          providerId: provider.id,
          status: err.status,
          code: err.code,
          reason: err.message,
        });
        err.failoverTrail = [...failoverTrail];
        lastError = err;

        // NEVER retry/failover after emitting partial output!
        if (emittedAnyDelta || !err.shouldFailover) {
          throw err;
        }
      }
    }

    const disallowSimulate = primaryProvider.mode === 'live' || allowSimulateFallback === false;
    if (disallowSimulate && (attemptedLive || lastError || primaryProvider.mode === 'live')) {
      if (lastError) {
        lastError.failoverTrail = [...failoverTrail];
        throw lastError;
      }
      throw new ProviderError(`Live stream failed for ${primaryModel.id}: no live-ready providers available`, {
        providerId: primaryProvider.id,
        modelId: primaryModel.id,
        shouldFailover: false,
        failoverTrail,
      });
    }

    const fallbackReason = attemptedLive && lastError ? lastError.message : null;
    const sim = this._simulate(
      primaryModel,
      ordered,
      role,
      fallbackReason ? `Fallback from live error: ${fallbackReason}` : null
    );
    const chunks = sim.content.match(/.{1,18}/gs) || [sim.content];
    for (const chunk of chunks) {
      if (signal?.aborted) {
        const abortErr = new Error('Stream aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      emit({ type: 'text', delta: chunk });
    }
    emit({ type: 'usage', usage: sim.usage });

    return {
      ...sim,
      durationMs: Date.now() - startedAt,
      ...(fallbackReason ? { fallbackReason } : {}),
      failoverTrail,
    };
  }

  _simulate(model, ordered, role, fallbackReason = null) {
    const lastUser = [...ordered.messages].reverse().find((m) => m.role === 'user')?.content || '';
    const snippet = String(lastUser).replace(/[`#*]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);

    const personaTone = {
      orchestrator: 'Structured orchestration plan & synthesis',
      explorer: 'Rapid codebase survey (read-only)',
      coder: 'Minimal, surgical implementation patch',
      reviewer: 'Independent security & architecture critique',
      debugger: 'Deep root-cause reasoning trace',
      judge: 'Cross-model debate consensus synthesis',
    }[role] || 'Direct model analysis';

    const contentLines = [
      `[${model.displayName} | \`${model.id}\` | role=${role} | mode=simulated]`,
      fallbackReason ? `> Note: ${fallbackReason}` : null,
      `**Strategy**: ${personaTone} — ${model.strengths}`,
      `**Task Received**: "${snippet || '(empty prompt)'}"`,
      '',
      buildRoleInsight(role, model, snippet),
    ].filter((line) => line !== null);

    const content = contentLines.join('\n');
    const inputTokens = Math.max(ordered.metrics.totalInputTokens, 180);
    const cachedTokens = ordered.messages.length > 1
      ? Math.floor(inputTokens * (model.providerId === 'deepseek' ? 0.94 : 0.72))
      : Math.floor(ordered.metrics.stableTokens * (model.providerId === 'deepseek' ? 0.88 : 0.55));
    const outputTokens = Math.max(this.contextManager.estimateTokens(content), 95);
    const uncachedInputTokens = Math.max(0, inputTokens - cachedTokens);
    const cacheHitRate = inputTokens > 0
      ? Number(Math.max(0, Math.min(100, (cachedTokens / inputTokens) * 100)).toFixed(1))
      : 0;
    const usage = {
      inputTokens,
      uncachedInputTokens,
      cachedTokens,
      cacheCreationTokens: 0,
      outputTokens,
      reasoningTokens: 0,
      estimated: true,
    };
    const costUsd = this.budgetManager.calculateCost(model, usage);

    return {
      mode: 'simulated',
      modelId: model.id,
      providerId: model.providerId,
      content,
      reasoningContent: '',
      toolCalls: [],
      stopReason: 'stop',
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      cacheHitRate,
      usage,
      costUsd,
    };
  }
}

function toJsonSchema(tool) {
  return (
    tool.parameters || {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Tool input payload' },
      },
    }
  );
}

/**
 * Recursively sanitize a JSON Schema for Gemini functionDeclarations compatibility.
 */
function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);

  const out = {};
  const stripKeys = new Set(['$schema', 'additionalProperties', 'default', 'const', '$defs', 'definitions', 'title']);

  for (const [k, v] of Object.entries(schema)) {
    if (stripKeys.has(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.filter((t) => t !== 'null');
      if (v.includes('null')) out.nullable = true;
      out.type = nonNull[0] || 'string';
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeGeminiSchema(pv);
      }
      out.properties = props;
      continue;
    }
    if (k === 'items') {
      out.items = sanitizeGeminiSchema(v);
      continue;
    }
    if ((k === 'anyOf' || k === 'oneOf') && Array.isArray(v)) {
      const nonNullBranches = v.filter((b) => !(b && b.type === 'null'));
      if (nonNullBranches.length < v.length) out.nullable = true;
      if (nonNullBranches.length === 1) {
        Object.assign(out, sanitizeGeminiSchema(nonNullBranches[0]));
        continue;
      }
      out[k] = nonNullBranches.map(sanitizeGeminiSchema);
      continue;
    }
    out[k] = typeof v === 'object' ? sanitizeGeminiSchema(v) : v;
  }
  return out;
}

function buildRoleInsight(role, model, snippet) {
  switch (role) {
    case 'explorer':
      return [
        '- Scanned workspace structure and indexed entry points without mutating files (`read-only` sandbox).',
        `- Identified key modules relevant to: \`${snippet.slice(0, 60)}\`.`,
        '- Recommendation: pass concise file map + target line ranges to the Coder sub-agent to save flagship tokens.',
      ].join('\n');
    case 'coder':
      return [
        '- Prepared minimal patch targeting the core requirement inside isolated `branch` workspace.',
        '- Verified boundary checks, path containment, and deterministic error handling.',
        '- Ready for independent cross-model review and Diff apply.',
      ].join('\n');
    case 'reviewer':
      return [
        '- Audit Checklist:',
        '  1. **Security**: No hardcoded secrets, path traversal guarded, sandbox policy enforced.',
        '  2. **Reliability**: Graceful fallbacks & structured error propagation verified.',
        '  3. **Cost/Context**: Prefix-cache ordering preserved; auto-compaction threshold active.',
        '- **Verdict**: PASS WITH NOTES — recommend adding regression test coverage for edge cases.',
      ].join('\n');
    case 'debugger':
      return [
        '- **Root-Cause Trace**:',
        '  - Isolated state transition path and verified invariants across async boundaries.',
        '  - Checked cache invalidation & retry idempotency.',
        '- **Suggested Fix**: enforce deterministic event ordering via append-only trajectory IDs.',
      ].join('\n');
    case 'judge':
      return [
        '- **Consensus Synthesis**:',
        '  - Merged strongest technical proposals across participating peer models.',
        '  - Resolved trade-offs favoring modularity, sandbox safety, and cost efficiency.',
        `  - Certified by **${model.displayName}** as the unified action plan.`,
      ].join('\n');
    default:
      return [
        '- Executed task using unified OmniAgent prefix-cache-ordered prompt pipeline.',
        '- Trajectory logged atomically; checkpoints & sub-agent routing metrics persisted to SQLite.',
      ].join('\n');
  }
}

function buildOpenAIMessages(ordered) {
  const messages = [];
  const systemText = [ordered.stablePrefix, ordered.memoryBlock].filter((s) => s && s.trim()).join('\n\n');
  if (systemText) messages.push({ role: 'system', content: systemText });

  for (const m of ordered.messages) {
    if (m.role === 'assistant') {
      const rawToolCalls = m.toolCalls || m.tool_calls || [];
      const msg = {
        role: 'assistant',
        content: m.content ?? (rawToolCalls.length ? null : ''),
      };
      if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
        msg.tool_calls = rawToolCalls.map((tc, i) => ({
          id: tc.id || `call_${i}_${crypto.randomUUID().slice(0, 6)}`,
          type: 'function',
          function: {
            name: tc.function?.name || tc.name,
            arguments:
              typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? tc.args ?? {}),
          },
        }));
      }
      messages.push(msg);
    } else if (m.role === 'tool') {
      const toolMsg = {
        role: 'tool',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      };
      const toolCallId = m.tool_call_id || m.toolCallId;
      if (toolCallId) toolMsg.tool_call_id = toolCallId;
      if (m.name) toolMsg.name = m.name;
      messages.push(toolMsg);
    } else {
      messages.push({
        role: m.role || 'user',
        content: m.content ?? '',
      });
    }
  }
  return messages;
}

function buildOpenAIBody(model, ordered, { temperature, maxTokens, tools = [], stream = false, includeUsage = false }) {
  const body = {
    model: model.modelName,
    messages: buildOpenAIMessages(ordered),
  };

  if (isReasoningOrNewOpenAIModel(model.modelName)) {
    body.max_completion_tokens = maxTokens;
    // Omit temperature for gpt-5*, o1*, o3*, o4*
  } else {
    body.max_tokens = maxTokens;
    if (!isDeepSeekReasoner(model.modelName)) {
      body.temperature = temperature;
    }
  }

  const normalizedTools = Array.isArray(tools) ? tools.map(normalizeToolDef).filter(Boolean) : [];
  if (normalizedTools.length > 0) {
    body.tools = normalizedTools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: toJsonSchema(t),
      },
    }));
  }

  if (stream) {
    body.stream = true;
    if (includeUsage) body.stream_options = { include_usage: true };
  }
  return body;
}

async function callOpenAICompatible(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null }) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', ...provider.defaultHeaders };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

  const body = buildOpenAIBody(model, ordered, { temperature, maxTokens, tools, stream: false });
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw classifyHttpError({
      providerId: provider.id,
      modelId: model.id,
      status: res.status,
      rawBody: errText,
      headers: res.headers,
    });
  }

  const data = await res.json();
  const choice = data.choices?.[0] || {};
  const msg = choice.message || {};
  const toolCalls = (msg.tool_calls || []).map((tc, i) => ({
    id: tc.id || `call_${i}_${crypto.randomUUID().slice(0, 6)}`,
    name: tc.function?.name,
    args: normalizeToolArgs(tc.function?.arguments),
  }));

  const usage = data.usage || {};
  return {
    content: msg.content || '',
    reasoningContent: msg.reasoning_content || msg.reasoning || '',
    toolCalls,
    stopReason: choice.finish_reason || null,
    inputTokens: usage.prompt_tokens || 0,
    outputTokens: usage.completion_tokens || 0,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens || usage.prompt_cache_hit_tokens || 0,
    cacheCreationTokens: 0,
    reasoningTokens: usage.completion_tokens_details?.reasoning_tokens || 0,
  };
}

async function callOpenAICompatibleStream(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null, idleTimeoutMs = 30_000, onHeaders = null, onDelta }) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', ...provider.defaultHeaders };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

  let includeUsage = true;
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const body = buildOpenAIBody(model, ordered, { temperature, maxTokens, tools, stream: true, includeUsage });
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: signal || undefined,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (attempt === 0 && includeUsage && res.status === 400 && /stream_options/i.test(errText)) {
        includeUsage = false;
        continue;
      }
      throw classifyHttpError({
        providerId: provider.id,
        modelId: model.id,
        status: res.status,
        rawBody: errText,
        headers: res.headers,
      });
    }
    onHeaders?.();
    break;
  }

  let content = '';
  let reasoningContent = '';
  let stopReason = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  const toolAcc = new Map();

  await parseSseStream(res.body, {
    signal,
    idleTimeoutMs,
    onEvent: (ev) => {
      if (!ev.data || ev.data === '[DONE]') return;
      const chunk = safeJsonParse(ev.data, null);
      if (!chunk) return;
      if (chunk.error) {
        throw classifyHttpError({
          providerId: provider.id,
          modelId: model.id,
          status: chunk.error.status || 500,
          rawBody: JSON.stringify(chunk),
        });
      }

      if (chunk.usage) {
        inputTokens = chunk.usage.prompt_tokens || inputTokens;
        outputTokens = chunk.usage.completion_tokens || outputTokens;
        cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens || chunk.usage.prompt_cache_hit_tokens || cachedTokens;
        reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens || reasoningTokens;
      }

      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) stopReason = choice.finish_reason;
      const delta = choice.delta || {};

      if (delta.reasoning_content || delta.reasoning) {
        const rd = delta.reasoning_content || delta.reasoning;
        reasoningContent += rd;
        onDelta?.({ type: 'reasoning', delta: rd });
      }
      if (delta.content) {
        content += delta.content;
        onDelta?.({ type: 'text', delta: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolAcc.has(idx)) {
            toolAcc.set(idx, { id: '', name: '', argsRaw: '' });
          }
          const entry = toolAcc.get(idx);
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') {
            if (typeof entry.argsRaw === 'string') {
              entry.argsRaw += tc.function.arguments;
            }
          } else if (tc.function?.arguments && typeof tc.function.arguments === 'object') {
            entry.argsRaw = tc.function.arguments;
          }
        }
      }
    },
  });

  const toolCalls = [];
  for (const [, entry] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
    const tc = {
      id: entry.id || `call_${crypto.randomUUID().slice(0, 8)}`,
      name: entry.name,
      args: normalizeToolArgs(entry.argsRaw),
    };
    toolCalls.push(tc);
    onDelta?.({ type: 'tool_call', toolCall: tc });
  }

  return {
    content,
    reasoningContent,
    toolCalls,
    stopReason,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens: 0,
    reasoningTokens,
  };
}

function normalizeAnthropicMessages(rawMessages = []) {
  const normalized = [];

  for (const m of rawMessages) {
    let role;
    let blocks = [];

    if (m.role === 'assistant') {
      role = 'assistant';
      if (m.content) {
        const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        if (txt && txt.trim().length > 0) blocks.push({ type: 'text', text: txt });
      }
      const rawToolCalls = m.toolCalls || m.tool_calls || [];
      for (let i = 0; i < rawToolCalls.length; i++) {
        const tc = rawToolCalls[i];
        blocks.push({
          type: 'tool_use',
          id: tc.id || `toolu_${crypto.randomUUID().slice(0, 8)}`,
          name: tc.function?.name || tc.name,
          input: normalizeToolArgs(tc.function?.arguments ?? tc.args),
        });
      }
      if (blocks.length === 0) blocks.push({ type: 'text', text: '(empty)' });
    } else if (m.role === 'tool') {
      role = 'user';
      blocks.push({
        type: 'tool_result',
        tool_use_id: m.tool_call_id || m.toolCallId || 'unknown_tool_call',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      });
    } else {
      role = 'user';
      const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      blocks.push({ type: 'text', text: txt && txt.trim().length > 0 ? txt : '(empty)' });
    }

    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === role) {
      prev.content = prev.content.concat(blocks);
    } else {
      normalized.push({ role, content: blocks });
    }
  }

  // Ensure first message is always 'user'
  if (normalized.length > 0 && normalized[0].role !== 'user') {
    normalized.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation continued)' }] });
  }
  return normalized;
}

function buildAnthropicBody(model, ordered, { temperature, maxTokens, tools = [], stream = false }) {
  const body = {
    model: model.modelName,
    max_tokens: maxTokens,
    temperature,
    messages: normalizeAnthropicMessages(ordered.messages),
  };

  // Omit system completely if stablePrefix (and memoryBlock) are empty/whitespace
  const systemBlocks = [];
  if (ordered.stablePrefix && ordered.stablePrefix.trim()) {
    systemBlocks.push({ type: 'text', text: ordered.stablePrefix, cache_control: { type: 'ephemeral' } });
  }
  if (ordered.memoryBlock && ordered.memoryBlock.trim()) {
    systemBlocks.push({ type: 'text', text: ordered.memoryBlock });
  }
  if (systemBlocks.length > 0) {
    body.system = systemBlocks;
  }

  const normalizedTools = Array.isArray(tools) ? tools.map(normalizeToolDef).filter(Boolean) : [];
  if (normalizedTools.length > 0) {
    body.tools = normalizedTools.map((t, idx) => {
      const entry = {
        name: t.name,
        description: t.description,
        input_schema: toJsonSchema(t),
      };
      if (idx === normalizedTools.length - 1) {
        entry.cache_control = { type: 'ephemeral' };
      }
      return entry;
    });
  }

  if (stream) body.stream = true;
  return body;
}

async function callAnthropic(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null }) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/messages`;
  const body = buildAnthropicBody(model, ordered, { temperature, maxTokens, tools, stream: false });

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
      ...provider.defaultHeaders,
    },
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw classifyHttpError({
      providerId: provider.id,
      modelId: model.id,
      status: res.status,
      rawBody: errText,
      headers: res.headers,
    });
  }

  const data = await res.json();
  const blocks = data.content || [];
  const reasoningContent = blocks
    .filter((b) => b.type === 'thinking')
    .map((b) => b.thinking || b.text || '')
    .join('\n');
  const content = blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text || '')
    .join('\n');
  const toolCalls = blocks
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, args: b.input || {} }));
  const usage = data.usage || {};
  const cacheCreationTokens = usage.cache_creation_input_tokens || 0;
  const cachedTokens = usage.cache_read_input_tokens || 0;
  return {
    content,
    reasoningContent,
    toolCalls,
    stopReason: data.stop_reason || null,
    inputTokens: (usage.input_tokens || 0) + cacheCreationTokens + cachedTokens,
    outputTokens: usage.output_tokens || 0,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens: 0,
  };
}

async function callAnthropicStream(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null, idleTimeoutMs = 30_000, onHeaders = null, onDelta }) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/messages`;
  const body = buildAnthropicBody(model, ordered, { temperature, maxTokens, tools, stream: true });

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
      ...provider.defaultHeaders,
    },
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw classifyHttpError({
      providerId: provider.id,
      modelId: model.id,
      status: res.status,
      rawBody: errText,
      headers: res.headers,
    });
  }
  onHeaders?.();

  let content = '';
  let reasoningContent = '';
  let stopReason = null;
  let baseInputTokens = 0;
  let cacheCreationTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  const activeBlocks = new Map();
  const toolCalls = [];

  await parseSseStream(res.body, {
    signal,
    idleTimeoutMs,
    onEvent: (ev) => {
      if (!ev.data) return;
      const payload = safeJsonParse(ev.data, null);
      if (!payload) return;
      const type = ev.event || payload.type;

      if (type === 'error' || payload.type === 'error') {
        throw classifyHttpError({
          providerId: provider.id,
          modelId: model.id,
          status: 500,
          rawBody: JSON.stringify(payload),
        });
      }
      if (type === 'message_start') {
        const u = payload.message?.usage || {};
        baseInputTokens = u.input_tokens || 0;
        cacheCreationTokens = u.cache_creation_input_tokens || 0;
        cachedTokens = u.cache_read_input_tokens || 0;
        outputTokens = u.output_tokens || outputTokens;
      } else if (type === 'content_block_start') {
        const idx = payload.index ?? activeBlocks.size;
        const cb = payload.content_block || {};
        activeBlocks.set(idx, {
          type: cb.type,
          id: cb.id || '',
          name: cb.name || '',
          inputRaw: cb.input && Object.keys(cb.input).length > 0 ? JSON.stringify(cb.input) : '',
        });
      } else if (type === 'content_block_delta') {
        const idx = payload.index ?? 0;
        const d = payload.delta || {};
        if (d.type === 'text_delta' && d.text) {
          content += d.text;
          onDelta?.({ type: 'text', delta: d.text });
        } else if (d.type === 'thinking_delta' && d.thinking) {
          reasoningContent += d.thinking;
          onDelta?.({ type: 'reasoning', delta: d.thinking });
        } else if (d.type === 'input_json_delta' && d.partial_json !== undefined) {
          const blk = activeBlocks.get(idx);
          if (blk) blk.inputRaw += d.partial_json;
        }
      } else if (type === 'content_block_stop') {
        const idx = payload.index ?? 0;
        const blk = activeBlocks.get(idx);
        if (blk && blk.type === 'tool_use') {
          const tc = {
            id: blk.id || `toolu_${crypto.randomUUID().slice(0, 8)}`,
            name: blk.name,
            args: normalizeToolArgs(blk.inputRaw),
          };
          toolCalls.push(tc);
          onDelta?.({ type: 'tool_call', toolCall: tc });
        }
        activeBlocks.delete(idx);
      } else if (type === 'message_delta') {
        if (payload.delta?.stop_reason) stopReason = payload.delta.stop_reason;
        if (payload.usage?.output_tokens !== undefined) outputTokens = payload.usage.output_tokens;
      }
    },
  });

  return {
    content,
    reasoningContent,
    toolCalls,
    stopReason,
    inputTokens: baseInputTokens + cacheCreationTokens + cachedTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens: 0,
  };
}

function normalizeGeminiContents(rawMessages = []) {
  const contents = [];

  for (const m of rawMessages) {
    let role;
    const parts = [];

    if (m.role === 'assistant') {
      role = 'model';
      if (m.content) {
        parts.push({ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
      }
      const rawToolCalls = m.toolCalls || m.tool_calls || [];
      for (const tc of rawToolCalls) {
        parts.push({
          functionCall: {
            name: tc.function?.name || tc.name,
            args: normalizeToolArgs(tc.function?.arguments ?? tc.args),
          },
        });
      }
      if (parts.length === 0) parts.push({ text: '' });
    } else if (m.role === 'tool') {
      role = 'user';
      const parsed = typeof m.content === 'string' ? safeJsonParse(m.content, { result: m.content }) : (m.content ?? {});
      const responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed };
      parts.push({
        functionResponse: {
          name: m.name || m.tool_call_id || m.toolCallId || 'tool',
          response: responseObj,
        },
      });
    } else {
      role = 'user';
      parts.push({ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') });
    }

    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts = prev.parts.concat(parts);
    } else {
      contents.push({ role, parts });
    }
  }
  return contents;
}

function buildGeminiBody(ordered, { temperature, maxTokens, tools = [] }) {
  const systemText = [ordered.stablePrefix, ordered.memoryBlock].filter((s) => s && s.trim()).join('\n\n');
  const body = {
    contents: normalizeGeminiContents(ordered.messages),
    generationConfig: { temperature, maxOutputTokens: maxTokens },
  };
  if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
  const normalizedTools = Array.isArray(tools) ? tools.map(normalizeToolDef).filter(Boolean) : [];
  if (normalizedTools.length > 0) {
    body.tools = [
      {
        functionDeclarations: normalizedTools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(toJsonSchema(t)),
        })),
      },
    ];
  }
  return body;
}

async function callGemini(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null }) {
  const base = provider.baseUrl.replace(/\/$/, '');
  const url = `${base}/models/${encodeURIComponent(model.modelName)}:generateContent`;
  const headers = { 'Content-Type': 'application/json', ...provider.defaultHeaders };
  if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;

  const body = buildGeminiBody(ordered, { temperature, maxTokens, tools });
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw classifyHttpError({
      providerId: provider.id,
      modelId: model.id,
      status: res.status,
      rawBody: errText,
      headers: res.headers,
    });
  }

  const data = await res.json();
  const blockReason = data.promptFeedback?.blockReason;
  const candidate = data.candidates?.[0] || {};
  const finishReason = candidate.finishReason || null;
  const parts = candidate.content?.parts || [];

  const reasoningParts = [];
  const textParts = [];
  const toolCalls = [];
  for (const p of parts) {
    if (p.thought === true && p.text) {
      reasoningParts.push(p.text);
    } else if (p.text) {
      textParts.push(p.text);
    } else if (p.functionCall) {
      toolCalls.push({
        id: `gem_tc_${crypto.randomUUID().slice(0, 8)}`,
        name: p.functionCall.name,
        args: p.functionCall.args || {},
      });
    }
  }

  const blocked = Boolean(blockReason || finishReason === 'SAFETY' || finishReason === 'RECITATION');
  let content = textParts.join('\n');
  if (!content && blocked) {
    content = `[Blocked by Gemini filter: ${blockReason || finishReason}]`;
  }

  const usage = data.usageMetadata || {};
  const reasoningTokens = usage.thoughtsTokenCount || 0;
  return {
    content,
    reasoningContent: reasoningParts.join('\n'),
    toolCalls,
    stopReason: blockReason || finishReason || null,
    blocked,
    inputTokens: usage.promptTokenCount || 0,
    outputTokens: (usage.candidatesTokenCount || 0) + reasoningTokens,
    cachedTokens: usage.cachedContentTokenCount || 0,
    cacheCreationTokens: 0,
    reasoningTokens,
  };
}

async function callGeminiStream(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null, idleTimeoutMs = 30_000, onHeaders = null, onDelta }) {
  const base = provider.baseUrl.replace(/\/$/, '');
  const url = `${base}/models/${encodeURIComponent(model.modelName)}:streamGenerateContent?alt=sse`;
  const headers = { 'Content-Type': 'application/json', ...provider.defaultHeaders };
  if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;

  const body = buildGeminiBody(ordered, { temperature, maxTokens, tools });
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw classifyHttpError({
      providerId: provider.id,
      modelId: model.id,
      status: res.status,
      rawBody: errText,
      headers: res.headers,
    });
  }
  onHeaders?.();

  let content = '';
  let reasoningContent = '';
  const toolCalls = [];
  let stopReason = null;
  let blocked = false;
  let inputTokens = 0;
  let candidatesTokens = 0;
  let reasoningTokens = 0;
  let cachedTokens = 0;

  await parseSseStream(res.body, {
    signal,
    idleTimeoutMs,
    onEvent: (ev) => {
      if (!ev.data || ev.data === '[DONE]') return;
      const chunk = safeJsonParse(ev.data, null);
      if (!chunk) return;
      if (chunk.error) {
        throw classifyHttpError({
          providerId: provider.id,
          modelId: model.id,
          status: chunk.error.code || 500,
          rawBody: JSON.stringify(chunk),
        });
      }

      if (chunk.promptFeedback?.blockReason) {
        blocked = true;
        stopReason = chunk.promptFeedback.blockReason;
      }

      if (chunk.usageMetadata) {
        inputTokens = chunk.usageMetadata.promptTokenCount ?? inputTokens;
        candidatesTokens = chunk.usageMetadata.candidatesTokenCount ?? candidatesTokens;
        reasoningTokens = chunk.usageMetadata.thoughtsTokenCount ?? reasoningTokens;
        cachedTokens = chunk.usageMetadata.cachedContentTokenCount ?? cachedTokens;
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) return;
      if (candidate.finishReason) {
        stopReason = candidate.finishReason;
        if (candidate.finishReason === 'SAFETY' || candidate.finishReason === 'RECITATION') {
          blocked = true;
        }
      }

      for (const p of candidate.content?.parts || []) {
        if (p.thought === true && p.text) {
          reasoningContent += p.text;
          onDelta?.({ type: 'reasoning', delta: p.text });
        } else if (p.text) {
          content += p.text;
          onDelta?.({ type: 'text', delta: p.text });
        } else if (p.functionCall) {
          const tc = {
            id: `gem_tc_${crypto.randomUUID().slice(0, 8)}`,
            name: p.functionCall.name,
            args: p.functionCall.args || {},
          };
          toolCalls.push(tc);
          onDelta?.({ type: 'tool_call', toolCall: tc });
        }
      }
    },
  });

  if (!content && blocked) {
    content = `[Blocked by Gemini filter: ${stopReason}]`;
    onDelta?.({ type: 'text', delta: content });
  }

  return {
    content,
    reasoningContent,
    toolCalls,
    stopReason,
    blocked,
    inputTokens,
    outputTokens: candidatesTokens + reasoningTokens,
    cachedTokens,
    cacheCreationTokens: 0,
    reasoningTokens,
  };
}
