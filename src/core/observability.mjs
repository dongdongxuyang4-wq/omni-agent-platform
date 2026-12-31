import crypto from 'node:crypto';
import { safeJsonStringify } from './trajectory.mjs';

const SERVICE_NAME = 'omni-agent-platform';
const SERVICE_VERSION = '7.0.0';

const OTLP_SPAN_KIND = Object.freeze({
  internal: 1,
  server: 2,
  client: 3,
  llm: 3,
  model: 3,
  tool: 3,
  mcp: 3,
  http: 3,
  agent: 1,
  swarm: 1,
  eval: 1,
  workflow: 1,
  producer: 4,
  consumer: 5,
});

const ERROR_STATUSES = new Set(['error', 'failed', 'timeout', 'cancelled', 'aborted']);
const AGGREGATE_COST_EVENTS = new Set(['swarm_completed', 'swarm_aborted', 'eval_completed', 'eval_aborted']);
const HEX_16_RE = /^[0-9a-f]{16}$/i;
const HEX_32_RE = /^[0-9a-f]{32}$/i;
const ALL_ZERO_HEX_RE = /^0+$/;

/**
 * Compute percentile with linear interpolation (R-7 method).
 * Safe on empty or non-array inputs (returns 0).
 * Accepts `p` in `[0, 100]` (and fractional `(0, 1)` values such as `0.95`).
 */
export function computePercentile(sortedNumbers, p) {
  if (!Array.isArray(sortedNumbers) || sortedNumbers.length === 0) {
    return 0;
  }

  const values = [];
  for (let i = 0; i < sortedNumbers.length; i++) {
    const n = Number(sortedNumbers[i]);
    if (Number.isFinite(n)) values.push(n);
  }
  if (values.length === 0) return 0;
  if (values.length === 1) return values[0];

  const rawP = Number(p);
  if (!Number.isFinite(rawP) || rawP <= 0) return values[0];
  const normalized = rawP > 0 && rawP < 1 ? rawP * 100 : rawP;
  if (normalized >= 100) return values[values.length - 1];

  const index = (normalized / 100) * (values.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return values[lower];
  const weight = index - lower;
  return values[lower] + (values[upper] - values[lower]) * weight;
}

function generateSpanId() {
  return `sp_${crypto.randomBytes(6).toString('hex')}`;
}

function generateTraceId() {
  return `tr_${crypto.randomBytes(8).toString('hex')}`;
}

function deterministicTraceId(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest('hex');
  return `tr_${hash.slice(0, 16)}`;
}

function toOtlpHex(id, targetLength) {
  const raw = String(id || '');
  if (targetLength === 32 && HEX_32_RE.test(raw) && !ALL_ZERO_HEX_RE.test(raw)) return raw.toLowerCase();
  if (targetLength === 16 && HEX_16_RE.test(raw) && !ALL_ZERO_HEX_RE.test(raw)) return raw.toLowerCase();
  let hex = crypto.createHash('sha256').update(raw).digest('hex').slice(0, targetLength);
  if (ALL_ZERO_HEX_RE.test(hex)) {
    hex = `${'0'.repeat(Math.max(0, targetLength - 1))}1`;
  }
  return hex;
}

function isoToUnixNanoString(isoOrMs) {
  let ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

function clampInt(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function clampFloat(value, fallback = 0, min = 0, max = 1e9, decimals = null) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(max, Math.max(min, num));
  return decimals === null ? clamped : Number(clamped.toFixed(decimals));
}

function normalizeKind(kind) {
  const s = String(kind || 'internal').trim().toLowerCase();
  return s || 'internal';
}

function normalizeStatus(status, fallback = 'ok') {
  if (status === null || status === undefined || status === '') return fallback;
  return String(status).trim().toLowerCase() || fallback;
}

function normalizeAttributes(attrs) {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return {};
  return attrs;
}

function parseAttributes(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toOtlpValue(val) {
  if (val === null || val === undefined) return { stringValue: '' };
  if (typeof val === 'boolean') return { boolValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { stringValue: String(val) };
    if (Number.isInteger(val)) return { intValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'bigint') return { intValue: val.toString() };
  if (typeof val === 'string') return { stringValue: val };
  return { stringValue: safeJsonStringify(val) };
}

function toOtlpAttributes(obj) {
  const out = [];
  for (const [key, val] of Object.entries(obj || {})) {
    if (val === undefined || val === null) continue;
    out.push({ key: String(key), value: toOtlpValue(val) });
  }
  return out;
}

function inferKindFromEventType(eventType) {
  const t = String(eventType || '').toLowerCase();
  if (t.includes('model') || t.includes('llm') || t.includes('completion') || t.includes('chat')) return 'llm';
  if (t.includes('tool') || t.includes('mcp')) return 'tool';
  if (t.includes('swarm')) return 'swarm';
  if (t.includes('eval')) return 'eval';
  if (t.includes('agent') || t.includes('subagent') || t.includes('run')) return 'agent';
  if (t.includes('http') || t.includes('webhook')) return 'http';
  return 'internal';
}

function rowToSpan(row) {
  return {
    spanId: row.span_id,
    traceId: row.trace_id,
    parentSpanId: row.parent_span_id || null,
    sessionId: row.session_id || null,
    kind: row.kind || 'internal',
    name: row.name,
    status: row.status || 'ok',
    modelId: row.model_id || null,
    providerId: row.provider_id || null,
    durationMs: Number(row.duration_ms || 0),
    inputTokens: Number(row.input_tokens || 0),
    outputTokens: Number(row.output_tokens || 0),
    cachedTokens: Number(row.cached_tokens || 0),
    costUsd: Number(row.cost_usd || 0),
    errorMessage: row.error_message || null,
    attributes: parseAttributes(row.attributes_json),
    startedAt: row.started_at,
    endedAt: row.ended_at || null,
  };
}

function isErrorStatus(status) {
  return ERROR_STATUSES.has(String(status || '').toLowerCase());
}

/**
 * Observability Traces, Latency Percentiles & Cost Anomaly Engine (v7.0 Ω).
 * Persists structured spans in SQLite (`obs_spans`), renders waterfall trees,
 * computes p50/p95/p99 latency & token/cache metrics, detects cost/error/latency/cache
 * anomalies, exports OpenTelemetry OTLP/JSON, and auto-binds to kernel events.
 */
export class ObservabilityService {
  constructor({ db, kernel = null, logger = null, maxRetentionDays = 30 } = {}) {
    if (!db) {
      throw new TypeError('ObservabilityService requires a db instance');
    }
    this.db = db;
    this.raw = db.raw || db;
    this.kernel = kernel;
    this.logger = logger;
    this.maxRetentionDays = clampFloat(maxRetentionDays, 30, 0.01, 3650);
    this._boundHandlers = null;

    if (this.kernel) {
      this._bindKernel();
    }
  }

  /**
   * Start a persistent span and return a handle with `.end(...)`.
   */
  startSpan({
    traceId = null,
    parentSpanId = null,
    sessionId = null,
    kind = 'internal',
    name = 'span',
    modelId = null,
    providerId = null,
    attributes = {},
  } = {}) {
    const spanId = generateSpanId();
    const resolvedTraceId = traceId ? String(traceId) : generateTraceId();
    const resolvedKind = normalizeKind(kind);
    const resolvedName = String(name || 'span').slice(0, 240);
    const startedAt = new Date().toISOString();
    const startPerf = performance.now();
    const startEpoch = Date.now();
    let currentAttrs = { ...normalizeAttributes(attributes) };
    let ended = false;
    let finalizedSpan = null;

    this.raw.prepare(`
      INSERT INTO obs_spans (
        span_id, trace_id, parent_span_id, session_id, kind, name, status,
        model_id, provider_id, duration_ms, input_tokens, output_tokens,
        cached_tokens, cost_usd, error_message, attributes_json, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, 0, 0, 0, 0, 0.0, NULL, ?, ?, NULL)
    `).run(
      spanId,
      resolvedTraceId,
      parentSpanId ? String(parentSpanId) : null,
      sessionId ? String(sessionId) : null,
      resolvedKind,
      resolvedName,
      modelId ? String(modelId) : null,
      providerId ? String(providerId) : null,
      safeJsonStringify(currentAttrs),
      startedAt
    );

    const self = this;

    const handle = {
      spanId,
      traceId: resolvedTraceId,
      parentSpanId: parentSpanId ? String(parentSpanId) : null,
      sessionId: sessionId ? String(sessionId) : null,
      kind: resolvedKind,
      name: resolvedName,
      modelId: modelId ? String(modelId) : null,
      providerId: providerId ? String(providerId) : null,
      startedAt,
      get ended() {
        return ended;
      },
      setAttribute(key, value) {
        if (!ended && key !== undefined && key !== null) {
          currentAttrs[String(key)] = value;
        }
        return handle;
      },
      end({
        status = null,
        inputTokens = 0,
        outputTokens = 0,
        cachedTokens = 0,
        costUsd = 0,
        errorMessage = null,
        attributes: endAttributes = null,
        durationMs = null,
      } = {}) {
        if (ended) return finalizedSpan;
        ended = true;

        const mergedAttrs = endAttributes
          ? { ...currentAttrs, ...normalizeAttributes(endAttributes) }
          : currentAttrs;
        const errMsg = errorMessage ? String(errorMessage).slice(0, 2000) : null;
        const finalStatus = normalizeStatus(status, errMsg ? 'error' : 'ok');
        const elapsedPerf = Math.max(0, Math.round(performance.now() - startPerf));
        const finalDurationMs =
          durationMs !== null && durationMs !== undefined
            ? clampInt(durationMs, elapsedPerf, 0)
            : elapsedPerf;
        const endedAt = new Date(
          durationMs !== null && durationMs !== undefined ? startEpoch + finalDurationMs : Date.now()
        ).toISOString();
        const inTok = clampInt(inputTokens, 0, 0);
        const outTok = clampInt(outputTokens, 0, 0);
        const caTok = clampInt(cachedTokens, 0, 0);
        const cost = clampFloat(costUsd, 0, 0, 1e6, 6);

        self.raw.prepare(`
          UPDATE obs_spans
          SET status = ?,
              duration_ms = ?,
              input_tokens = ?,
              output_tokens = ?,
              cached_tokens = ?,
              cost_usd = ?,
              error_message = ?,
              attributes_json = ?,
              ended_at = ?
          WHERE span_id = ?
        `).run(
          finalStatus,
          finalDurationMs,
          inTok,
          outTok,
          caTok,
          cost,
          errMsg,
          safeJsonStringify(mergedAttrs),
          endedAt,
          spanId
        );

        finalizedSpan = {
          spanId,
          traceId: resolvedTraceId,
          parentSpanId: handle.parentSpanId,
          sessionId: handle.sessionId,
          kind: resolvedKind,
          name: resolvedName,
          status: finalStatus,
          modelId: handle.modelId,
          providerId: handle.providerId,
          durationMs: finalDurationMs,
          inputTokens: inTok,
          outputTokens: outTok,
          cachedTokens: caTok,
          costUsd: cost,
          errorMessage: errMsg,
          attributes: mergedAttrs,
          startedAt,
          endedAt,
        };

        return finalizedSpan;
      },
    };

    return handle;
  }

  /**
   * Single-shot convenience insert with circular-safe JSON attributes and clamped numbers.
   */
  recordSpan(span = {}) {
    const spanId = span.spanId ? String(span.spanId) : generateSpanId();
    const traceId = span.traceId ? String(span.traceId) : generateTraceId();
    const parentSpanId = span.parentSpanId ? String(span.parentSpanId) : null;
    const sessionId = span.sessionId ? String(span.sessionId) : null;
    const kind = normalizeKind(span.kind);
    const name = String(span.name || 'span').slice(0, 240);
    const errorMessage = span.errorMessage ? String(span.errorMessage).slice(0, 2000) : null;
    const status = normalizeStatus(span.status, errorMessage ? 'error' : 'ok');
    const modelId = span.modelId ? String(span.modelId) : null;
    const providerId = span.providerId ? String(span.providerId) : null;
    const durationMs = clampInt(span.durationMs, 0, 0);
    const inputTokens = clampInt(span.inputTokens, 0, 0);
    const outputTokens = clampInt(span.outputTokens, 0, 0);
    const cachedTokens = clampInt(span.cachedTokens, 0, 0);
    const costUsd = clampFloat(span.costUsd, 0, 0, 1e6, 6);
    const attrs = normalizeAttributes(span.attributes);
    const attrsJson = safeJsonStringify(attrs);

    const parsedStart = span.startedAt ? Date.parse(span.startedAt) : Date.now();
    const startMs = Number.isFinite(parsedStart) ? parsedStart : Date.now();
    const startedAt = new Date(startMs).toISOString();

    let endedAt = null;
    if (span.endedAt) {
      const parsedEnd = Date.parse(span.endedAt);
      endedAt = Number.isFinite(parsedEnd) ? new Date(parsedEnd).toISOString() : null;
    } else if (status !== 'running') {
      endedAt = new Date(startMs + durationMs).toISOString();
    }

    this.raw.prepare(`
      INSERT INTO obs_spans (
        span_id, trace_id, parent_span_id, session_id, kind, name, status,
        model_id, provider_id, duration_ms, input_tokens, output_tokens,
        cached_tokens, cost_usd, error_message, attributes_json, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(span_id) DO UPDATE SET
        trace_id = excluded.trace_id,
        parent_span_id = excluded.parent_span_id,
        session_id = excluded.session_id,
        kind = excluded.kind,
        name = excluded.name,
        status = excluded.status,
        model_id = excluded.model_id,
        provider_id = excluded.provider_id,
        duration_ms = excluded.duration_ms,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cached_tokens = excluded.cached_tokens,
        cost_usd = excluded.cost_usd,
        error_message = excluded.error_message,
        attributes_json = excluded.attributes_json,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at
    `).run(
      spanId,
      traceId,
      parentSpanId,
      sessionId,
      kind,
      name,
      status,
      modelId,
      providerId,
      durationMs,
      inputTokens,
      outputTokens,
      cachedTokens,
      costUsd,
      errorMessage,
      attrsJson,
      startedAt,
      endedAt
    );

    return {
      spanId,
      traceId,
      parentSpanId,
      sessionId,
      kind,
      name,
      status,
      modelId,
      providerId,
      durationMs,
      inputTokens,
      outputTokens,
      cachedTokens,
      costUsd,
      errorMessage,
      attributes: parseAttributes(attrsJson),
      startedAt,
      endedAt,
    };
  }

  /**
   * Group `obs_spans` by `trace_id` and return trace summaries sorted newest first.
   */
  listTraces({ sessionId = null, kind = null, status = null, limit = 50 } = {}) {
    const safeLimit = clampInt(limit, 50, 1, 500);
    const desiredStatus = status ? normalizeStatus(status) : null;
    if (desiredStatus && desiredStatus !== 'error' && desiredStatus !== 'running' && desiredStatus !== 'ok') {
      return [];
    }

    const clauses = [];
    const params = [];

    if (sessionId) {
      clauses.push('trace_id IN (SELECT DISTINCT trace_id FROM obs_spans WHERE session_id = ?)');
      params.push(String(sessionId));
    }
    if (kind) {
      clauses.push('trace_id IN (SELECT DISTINCT trace_id FROM obs_spans WHERE kind = ?)');
      params.push(normalizeKind(kind));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const errExpr = "MAX(CASE WHEN LOWER(status) IN ('error', 'failed', 'timeout', 'cancelled', 'aborted') THEN 1 ELSE 0 END)";
    const runExpr = "MAX(CASE WHEN LOWER(status) = 'running' THEN 1 ELSE 0 END)";
    let havingSql = '';
    if (desiredStatus === 'error') {
      havingSql = `HAVING ${errExpr} = 1`;
    } else if (desiredStatus === 'running') {
      havingSql = `HAVING ${errExpr} = 0 AND ${runExpr} = 1`;
    } else if (desiredStatus === 'ok') {
      havingSql = `HAVING ${errExpr} = 0 AND ${runExpr} = 0`;
    }

    // Step 1: bounded trace_id selection before loading full span rows
    const traceIdRows = this.raw.prepare(`
      SELECT trace_id
      FROM obs_spans
      ${whereSql}
      GROUP BY trace_id
      ${havingSql}
      ORDER BY MIN(started_at) DESC
      LIMIT ?
    `).all(...params, safeLimit);

    if (traceIdRows.length === 0) return [];
    const traceIds = traceIdRows.map((r) => r.trace_id);
    const placeholders = traceIds.map(() => '?').join(', ');

    // Step 2: load spans strictly for the selected trace_ids
    const rows = this.raw.prepare(`
      SELECT
        span_id, trace_id, parent_span_id, session_id, kind, name, status,
        model_id, duration_ms, input_tokens, output_tokens, cost_usd,
        started_at, ended_at
      FROM obs_spans
      WHERE trace_id IN (${placeholders})
      ORDER BY started_at ASC, span_id ASC
    `).all(...traceIds);

    const traceMap = new Map();
    for (const row of rows) {
      const tid = row.trace_id;
      let group = traceMap.get(tid);
      if (!group) {
        group = {
          traceId: tid,
          sessionId: null,
          rootName: null,
          rootStartedAt: null,
          fallbackName: row.name,
          hasError: false,
          hasRunning: false,
          spanCount: 0,
          totalCostUsd: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          startedAt: row.started_at,
          minStartMs: Infinity,
          maxEndMs: -Infinity,
          maxSpanDurationMs: 0,
          models: new Set(),
        };
        traceMap.set(tid, group);
      }

      group.spanCount += 1;
      if (!group.sessionId && row.session_id) group.sessionId = row.session_id;
      if (!row.parent_span_id && group.rootName === null) {
        group.rootName = row.name;
        group.rootStartedAt = row.started_at;
        if (row.session_id) group.sessionId = row.session_id;
      }

      if (isErrorStatus(row.status)) group.hasError = true;
      else if (String(row.status).toLowerCase() === 'running') group.hasRunning = true;

      group.totalCostUsd += Number(row.cost_usd || 0);
      group.totalInputTokens += Number(row.input_tokens || 0);
      group.totalOutputTokens += Number(row.output_tokens || 0);

      if (row.model_id) group.models.add(row.model_id);

      const dur = Number(row.duration_ms || 0);
      if (dur > group.maxSpanDurationMs) group.maxSpanDurationMs = dur;

      const sMs = Date.parse(row.started_at);
      if (Number.isFinite(sMs)) {
        if (sMs < group.minStartMs) {
          group.minStartMs = sMs;
          group.startedAt = row.started_at;
        }
        const eMs = row.ended_at ? Date.parse(row.ended_at) : sMs + dur;
        if (Number.isFinite(eMs) && eMs > group.maxEndMs) {
          group.maxEndMs = eMs;
        }
      }
    }

    const summaries = [];
    for (const g of traceMap.values()) {
      const traceStatus = g.hasError ? 'error' : g.hasRunning ? 'running' : 'ok';
      if (desiredStatus && traceStatus !== desiredStatus) continue;

      const wallClockMs =
        Number.isFinite(g.minStartMs) && Number.isFinite(g.maxEndMs) && g.maxEndMs >= g.minStartMs
          ? Math.round(g.maxEndMs - g.minStartMs)
          : 0;

      summaries.push({
        traceId: g.traceId,
        sessionId: g.sessionId,
        rootName: g.rootName || g.fallbackName || 'trace',
        status: traceStatus,
        spanCount: g.spanCount,
        totalDurationMs: Math.max(wallClockMs, g.maxSpanDurationMs),
        totalCostUsd: Number(g.totalCostUsd.toFixed(6)),
        totalInputTokens: g.totalInputTokens,
        totalOutputTokens: g.totalOutputTokens,
        startedAt: g.startedAt,
        models: Array.from(g.models),
      });
    }

    summaries.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
    return summaries.slice(0, safeLimit);
  }

  /**
   * Return ordered spans for a trace annotated with `relativeStartMs`, `depth`, and `childrenCount`.
   */
  getTraceWaterfall(traceId) {
    if (!traceId) return [];
    const rows = this.raw.prepare(`
      SELECT
        span_id, trace_id, parent_span_id, session_id, kind, name, status,
        model_id, provider_id, duration_ms, input_tokens, output_tokens,
        cached_tokens, cost_usd, error_message, attributes_json, started_at, ended_at
      FROM obs_spans
      WHERE trace_id = ?
      ORDER BY started_at ASC, span_id ASC
    `).all(String(traceId));

    if (rows.length === 0) return [];

    const spans = rows.map(rowToSpan);
    const byId = new Map();
    const childrenMap = new Map();
    let minStartMs = Infinity;

    for (const s of spans) {
      byId.set(s.spanId, s);
      const t = Date.parse(s.startedAt);
      if (Number.isFinite(t) && t < minStartMs) minStartMs = t;
    }
    if (!Number.isFinite(minStartMs)) minStartMs = 0;

    const roots = [];
    for (const s of spans) {
      if (s.parentSpanId && s.parentSpanId !== s.spanId && byId.has(s.parentSpanId)) {
        let list = childrenMap.get(s.parentSpanId);
        if (!list) {
          list = [];
          childrenMap.set(s.parentSpanId, list);
        }
        list.push(s);
      } else {
        roots.push(s);
      }
    }

    const sortByStart = (a, b) => {
      if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
      return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
    };

    roots.sort(sortByStart);
    for (const list of childrenMap.values()) {
      list.sort(sortByStart);
    }

    const ordered = [];
    const visited = new Set();

    const visit = (span, depth) => {
      if (visited.has(span.spanId)) return;
      visited.add(span.spanId);
      const children = childrenMap.get(span.spanId) || [];
      const startMs = Date.parse(span.startedAt);
      const relativeStartMs = Number.isFinite(startMs) ? Math.max(0, Math.round(startMs - minStartMs)) : 0;

      ordered.push({
        ...span,
        relativeStartMs,
        depth,
        childrenCount: children.length,
      });

      for (const child of children) {
        visit(child, depth + 1);
      }
    };

    for (const root of roots) {
      visit(root, 0);
    }
    // Safety fallback for cyclic parent references with no root
    for (const s of spans) {
      if (!visited.has(s.spanId)) {
        visit(s, 0);
      }
    }

    return ordered;
  }

  /**
   * Compute latency percentiles (p50/p95/p99), error/cache rates, cost totals,
   * breakdowns by kind & model, and hourly time-series within `windowHours`.
   */
  getMetrics({ windowHours = 24 } = {}) {
    const hours = clampFloat(windowHours, 24, 1 / 60, 24 * 365);
    const cutoffIso = new Date(Date.now() - hours * 3_600_000).toISOString();

    const rows = this.raw.prepare(`
      SELECT
        kind, status, model_id, duration_ms,
        input_tokens, output_tokens, cached_tokens, cost_usd, started_at
      FROM obs_spans
      WHERE started_at >= ?
      ORDER BY started_at ASC
    `).all(cutoffIso);

    const durations = [];
    let errorCount = 0;
    let totalCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let durationSum = 0;
    let maxDuration = 0;

    const kindMap = new Map();
    const modelMap = new Map();
    const hourMap = new Map();

    for (const row of rows) {
      const dur = Math.max(0, Number(row.duration_ms || 0));
      const inTok = Math.max(0, Number(row.input_tokens || 0));
      const outTok = Math.max(0, Number(row.output_tokens || 0));
      const caTok = Math.max(0, Number(row.cached_tokens || 0));
      const cost = Math.max(0, Number(row.cost_usd || 0));
      const errored = isErrorStatus(row.status);
      const isRunning = String(row.status || '').toLowerCase() === 'running';
      const kind = row.kind || 'internal';

      if (!isRunning) {
        durations.push(dur);
        durationSum += dur;
        if (dur > maxDuration) maxDuration = dur;
      }
      if (errored) errorCount += 1;
      totalCostUsd += cost;
      totalInputTokens += inTok;
      totalOutputTokens += outTok;
      totalCachedTokens += caTok;

      // By kind
      let kBucket = kindMap.get(kind);
      if (!kBucket) {
        kBucket = { kind, count: 0, errorCount: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, durationSum: 0, durations: [] };
        kindMap.set(kind, kBucket);
      }
      kBucket.count += 1;
      if (errored) kBucket.errorCount += 1;
      kBucket.costUsd += cost;
      kBucket.inputTokens += inTok;
      kBucket.outputTokens += outTok;
      if (!isRunning) {
        kBucket.durationSum += dur;
        kBucket.durations.push(dur);
      }

      // By model
      if (row.model_id) {
        let mBucket = modelMap.get(row.model_id);
        if (!mBucket) {
          mBucket = {
            modelId: row.model_id,
            count: 0,
            errorCount: 0,
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            durationSum: 0,
            durations: [],
          };
          modelMap.set(row.model_id, mBucket);
        }
        mBucket.count += 1;
        if (errored) mBucket.errorCount += 1;
        mBucket.costUsd += cost;
        mBucket.inputTokens += inTok;
        mBucket.outputTokens += outTok;
        mBucket.cachedTokens += caTok;
        if (!isRunning) {
          mBucket.durationSum += dur;
          mBucket.durations.push(dur);
        }
      }

      // Hourly bucket (UTC YYYY-MM-DDTHH:00:00.000Z)
      const startDate = new Date(row.started_at);
      if (!Number.isNaN(startDate.getTime())) {
        startDate.setUTCMinutes(0, 0, 0);
        const hourKey = startDate.toISOString();
        let hBucket = hourMap.get(hourKey);
        if (!hBucket) {
          hBucket = {
            hour: hourKey,
            spanCount: 0,
            errorCount: 0,
            costUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            durationSum: 0,
            durations: [],
          };
          hourMap.set(hourKey, hBucket);
        }
        hBucket.spanCount += 1;
        if (errored) hBucket.errorCount += 1;
        hBucket.costUsd += cost;
        hBucket.inputTokens += inTok;
        hBucket.outputTokens += outTok;
        hBucket.cachedTokens += caTok;
        if (!isRunning) {
          hBucket.durationSum += dur;
          hBucket.durations.push(dur);
        }
      }
    }

    const totalSpans = rows.length;
    durations.sort((a, b) => a - b);

    const byKind = Array.from(kindMap.values())
      .map((b) => {
        b.durations.sort((a, c) => a - c);
        return {
          kind: b.kind,
          count: b.count,
          errorCount: b.errorCount,
          errorRate: b.count > 0 ? Number((b.errorCount / b.count).toFixed(4)) : 0,
          totalCostUsd: Number(b.costUsd.toFixed(6)),
          totalTokens: b.inputTokens + b.outputTokens,
          avgDurationMs: b.durations.length > 0 ? Math.round(b.durationSum / b.durations.length) : 0,
          p95DurationMs: Math.round(computePercentile(b.durations, 95)),
        };
      })
      .sort((a, b) => b.count - a.count || b.totalCostUsd - a.totalCostUsd);

    const byModel = Array.from(modelMap.values())
      .map((b) => {
        b.durations.sort((a, c) => a - c);
        return {
          modelId: b.modelId,
          count: b.count,
          errorCount: b.errorCount,
          errorRate: b.count > 0 ? Number((b.errorCount / b.count).toFixed(4)) : 0,
          totalCostUsd: Number(b.costUsd.toFixed(6)),
          totalInputTokens: b.inputTokens,
          totalOutputTokens: b.outputTokens,
          totalCachedTokens: b.cachedTokens,
          cacheHitRate: b.inputTokens > 0 ? Math.min(1, Number((b.cachedTokens / b.inputTokens).toFixed(4))) : 0,
          avgDurationMs: b.durations.length > 0 ? Math.round(b.durationSum / b.durations.length) : 0,
          p95DurationMs: Math.round(computePercentile(b.durations, 95)),
        };
      })
      .sort((a, b) => b.count - a.count || b.totalCostUsd - a.totalCostUsd);

    const hourlySeries = Array.from(hourMap.values())
      .sort((a, b) => (a.hour < b.hour ? -1 : a.hour > b.hour ? 1 : 0))
      .map((b) => {
        b.durations.sort((a, c) => a - c);
        return {
          hour: b.hour,
          spanCount: b.spanCount,
          errorCount: b.errorCount,
          errorRate: b.spanCount > 0 ? Number((b.errorCount / b.spanCount).toFixed(4)) : 0,
          totalCostUsd: Number(b.costUsd.toFixed(6)),
          totalTokens: b.inputTokens + b.outputTokens,
          inputTokens: b.inputTokens,
          cachedTokens: b.cachedTokens,
          cacheHitRate: b.inputTokens > 0 ? Math.min(1, Number((b.cachedTokens / b.inputTokens).toFixed(4))) : 0,
          avgDurationMs: b.durations.length > 0 ? Math.round(b.durationSum / b.durations.length) : 0,
          p95DurationMs: Math.round(computePercentile(b.durations, 95)),
        };
      });

    return {
      windowHours: hours,
      totalSpans,
      errorRate: totalSpans > 0 ? Number((errorCount / totalSpans).toFixed(4)) : 0,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalTokens: totalInputTokens + totalOutputTokens,
      cacheHitRate: totalInputTokens > 0 ? Math.min(1, Number((totalCachedTokens / totalInputTokens).toFixed(4))) : 0,
      latency: {
        p50: Math.round(computePercentile(durations, 50)),
        p95: Math.round(computePercentile(durations, 95)),
        p99: Math.round(computePercentile(durations, 99)),
        avg: durations.length > 0 ? Math.round(durationSum / durations.length) : 0,
        max: Math.round(maxDuration),
      },
      byKind,
      byModel,
      hourlySeries,
    };
  }

  /**
   * Detect hourly cost spikes, elevated error rates (by model/kind), slow p95 latency,
   * and prefix cache hit-rate drops within `windowHours`.
   */
  detectAnomalies({
    windowHours = 24,
    costSpikeMultiplier = 3.0,
    errorRateThreshold = 0.25,
    latencyThresholdMs = 15000,
  } = {}) {
    const metrics = this.getMetrics({ windowHours });
    const anomalies = [];
    const makeId = () => `anom_${crypto.randomBytes(6).toString('hex')}`;
    const spikeMult = clampFloat(costSpikeMultiplier, 3.0, 1.05, 1000);
    const errThresh = clampFloat(errorRateThreshold, 0.25, 0.01, 1.0);
    const latThresh = clampFloat(latencyThresholdMs, 15000, 1, 3_600_000);

    // 1. Hourly cost spikes vs median baseline (excluding the peak hour when possible)
    const activeCostHours = metrics.hourlySeries.filter((h) => h.totalCostUsd > 0);
    if (activeCostHours.length >= 2) {
      const sortedCosts = activeCostHours.map((h) => h.totalCostUsd).sort((a, b) => a - b);
      const baselinePool = sortedCosts.length >= 3 ? sortedCosts.slice(0, -1) : sortedCosts.slice(0, 1);
      const baseline = computePercentile(baselinePool, 50);
      if (baseline > 0) {
        const threshold = Number((baseline * spikeMult).toFixed(6));
        for (const h of activeCostHours) {
          if (h.totalCostUsd >= threshold) {
            const ratio = h.totalCostUsd / baseline;
            anomalies.push({
              id: makeId(),
              severity: ratio >= spikeMult * 2 ? 'critical' : 'warning',
              kind: 'cost_spike',
              title: `Hourly cost spike at ${h.hour}`,
              detail: `Spend $${h.totalCostUsd.toFixed(6)} is ${ratio.toFixed(2)}x the baseline median ($${baseline.toFixed(6)}/hr) across ${h.spanCount} spans.`,
              value: h.totalCostUsd,
              threshold,
            });
          }
        }
      }
    }

    // 2. High error rate by model and kind
    for (const m of metrics.byModel) {
      if (m.count >= 2 && m.errorRate >= errThresh) {
        anomalies.push({
          id: makeId(),
          severity: m.errorRate >= Math.min(1, errThresh * 2) ? 'critical' : 'warning',
          kind: 'error_rate',
          title: `High error rate on model ${m.modelId}`,
          detail: `${m.errorCount}/${m.count} spans failed (${(m.errorRate * 100).toFixed(1)}%), exceeding ${(errThresh * 100).toFixed(1)}% threshold.`,
          value: m.errorRate,
          threshold: errThresh,
        });
      }
    }
    for (const k of metrics.byKind) {
      if (k.count >= 2 && k.errorRate >= errThresh) {
        anomalies.push({
          id: makeId(),
          severity: k.errorRate >= Math.min(1, errThresh * 2) ? 'critical' : 'warning',
          kind: 'error_rate',
          title: `High error rate for kind "${k.kind}"`,
          detail: `${k.errorCount}/${k.count} ${k.kind} spans failed (${(k.errorRate * 100).toFixed(1)}%), exceeding ${(errThresh * 100).toFixed(1)}% threshold.`,
          value: k.errorRate,
          threshold: errThresh,
        });
      }
    }

    // 3. Slow p95 latency (overall and per-model)
    if (metrics.totalSpans > 0 && metrics.latency.p95 >= latThresh) {
      anomalies.push({
        id: makeId(),
        severity: metrics.latency.p95 >= latThresh * 2 ? 'critical' : 'warning',
        kind: 'latency',
        title: 'Elevated overall p95 latency',
        detail: `Overall p95 latency is ${metrics.latency.p95}ms (p50=${metrics.latency.p50}ms, p99=${metrics.latency.p99}ms), exceeding ${Math.round(latThresh)}ms.`,
        value: metrics.latency.p95,
        threshold: Math.round(latThresh),
      });
    }
    for (const m of metrics.byModel) {
      if (m.count >= 1 && m.p95DurationMs >= latThresh) {
        anomalies.push({
          id: makeId(),
          severity: m.p95DurationMs >= latThresh * 2 ? 'critical' : 'warning',
          kind: 'latency',
          title: `Slow p95 latency on model ${m.modelId}`,
          detail: `Model ${m.modelId} p95 latency reached ${m.p95DurationMs}ms across ${m.count} spans (threshold ${Math.round(latThresh)}ms).`,
          value: m.p95DurationMs,
          threshold: Math.round(latThresh),
        });
      }
    }

    // 4. Prefix cache hit rate drop (compare earlier baseline vs recent activity)
    const tokenHours = metrics.hourlySeries.filter((h) => h.inputTokens > 0);
    if (tokenHours.length >= 2) {
      const splitIdx = Math.max(1, tokenHours.length - 1);
      let baseIn = 0;
      let baseCache = 0;
      for (let i = 0; i < splitIdx; i++) {
        baseIn += tokenHours[i].inputTokens;
        baseCache += tokenHours[i].cachedTokens;
      }
      const recent = tokenHours[tokenHours.length - 1];
      const baseRate = baseIn > 0 ? baseCache / baseIn : 0;
      const recentRate = recent.inputTokens > 0 ? recent.cachedTokens / recent.inputTokens : 0;
      const dropThreshold = Number((baseRate * 0.5).toFixed(4));
      if (baseRate >= 0.3 && baseRate - recentRate >= 0.15 && recentRate <= dropThreshold) {
        anomalies.push({
          id: makeId(),
          severity: recentRate < 0.1 ? 'critical' : 'warning',
          kind: 'cache_drop',
          title: `Prefix cache hit drop at ${recent.hour}`,
          detail: `Cache hit rate fell from ${(baseRate * 100).toFixed(1)}% baseline to ${(recentRate * 100).toFixed(1)}% (${recent.cachedTokens}/${recent.inputTokens} tokens).`,
          value: Number(recentRate.toFixed(4)),
          threshold: dropThreshold,
        });
      }
    } else if (metrics.totalSpans >= 4) {
      // Fallback: compare first half vs second half of token-bearing spans inside the same hour
      const cutoffIso = new Date(Date.now() - metrics.windowHours * 3_600_000).toISOString();
      const tokRows = this.raw.prepare(`
        SELECT input_tokens, cached_tokens
        FROM obs_spans
        WHERE started_at >= ? AND input_tokens > 0
        ORDER BY started_at ASC, span_id ASC
      `).all(cutoffIso);
      if (tokRows.length >= 4) {
        const mid = Math.floor(tokRows.length / 2);
        let baseIn = 0;
        let baseCache = 0;
        let recentIn = 0;
        let recentCache = 0;
        for (let i = 0; i < tokRows.length; i++) {
          const inT = Number(tokRows[i].input_tokens || 0);
          const caT = Number(tokRows[i].cached_tokens || 0);
          if (i < mid) {
            baseIn += inT;
            baseCache += caT;
          } else {
            recentIn += inT;
            recentCache += caT;
          }
        }
        const baseRate = baseIn > 0 ? baseCache / baseIn : 0;
        const recentRate = recentIn > 0 ? recentCache / recentIn : 0;
        const dropThreshold = Number((baseRate * 0.5).toFixed(4));
        if (baseRate >= 0.3 && baseRate - recentRate >= 0.15 && recentRate <= dropThreshold) {
          anomalies.push({
            id: makeId(),
            severity: recentRate < 0.1 ? 'critical' : 'warning',
            kind: 'cache_drop',
            title: 'Recent prefix cache hit rate drop',
            detail: `Cache hit rate fell from ${(baseRate * 100).toFixed(1)}% in earlier spans to ${(recentRate * 100).toFixed(1)}% in recent spans.`,
            value: Number(recentRate.toFixed(4)),
            threshold: dropThreshold,
          });
        }
      }
    }

    return {
      anomalies,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Export spans as valid OpenTelemetry OTLP/JSON (`resourceSpans[0].scopeSpans[0].spans`).
   * Compatible with Jaeger, Grafana Tempo, and Honeycomb ingest endpoints.
   */
  exportOtlpJson({ traceId = null, limit = 200 } = {}) {
    const safeLimit = clampInt(limit, 200, 1, 5000);
    let rows;
    if (traceId) {
      rows = this.raw.prepare(`
        SELECT
          span_id, trace_id, parent_span_id, session_id, kind, name, status,
          model_id, provider_id, duration_ms, input_tokens, output_tokens,
          cached_tokens, cost_usd, error_message, attributes_json, started_at, ended_at
        FROM obs_spans
        WHERE trace_id = ?
        ORDER BY started_at ASC, span_id ASC
        LIMIT ?
      `).all(String(traceId), safeLimit);
    } else {
      rows = this.raw.prepare(`
        SELECT
          span_id, trace_id, parent_span_id, session_id, kind, name, status,
          model_id, provider_id, duration_ms, input_tokens, output_tokens,
          cached_tokens, cost_usd, error_message, attributes_json, started_at, ended_at
        FROM obs_spans
        ORDER BY started_at DESC, span_id DESC
        LIMIT ?
      `).all(safeLimit);
      rows.reverse();
    }

    const spans = rows.map((row) => {
      const attrs = parseAttributes(row.attributes_json);
      const rawStartMs = Date.parse(row.started_at);
      const startMs = Number.isFinite(rawStartMs) ? rawStartMs : 0;
      const rawEndMs = row.ended_at
        ? Date.parse(row.ended_at)
        : startMs + Number(row.duration_ms || 0);
      const endMs = Number.isFinite(rawEndMs) && rawEndMs >= startMs ? rawEndMs : startMs;

      const otlpAttrs = {
        ...attrs,
        'omni.span.kind': row.kind || 'internal',
        'omni.original_trace_id': row.trace_id,
        'omni.original_span_id': row.span_id,
        'omni.duration_ms': Number(row.duration_ms || 0),
        'omni.cost_usd': Number(row.cost_usd || 0),
      };
      if (row.session_id) otlpAttrs['omni.session.id'] = row.session_id;
      if (row.model_id) otlpAttrs['gen_ai.request.model'] = row.model_id;
      if (row.provider_id) otlpAttrs['gen_ai.provider.name'] = row.provider_id;
      if (row.input_tokens) otlpAttrs['gen_ai.usage.input_tokens'] = Number(row.input_tokens);
      if (row.output_tokens) otlpAttrs['gen_ai.usage.output_tokens'] = Number(row.output_tokens);
      if (row.cached_tokens) otlpAttrs['gen_ai.usage.cache_read_input_tokens'] = Number(row.cached_tokens);
      if (row.error_message) otlpAttrs['error.message'] = row.error_message;

      const statusCode = isErrorStatus(row.status)
        ? 2
        : String(row.status).toLowerCase() === 'ok'
          ? 1
          : 0;

      const statusObj = { code: statusCode };
      if (row.error_message) statusObj.message = row.error_message;

      const otlpSpan = {
        traceId: toOtlpHex(row.trace_id, 32),
        spanId: toOtlpHex(row.span_id, 16),
        name: row.name,
        kind: OTLP_SPAN_KIND[normalizeKind(row.kind)] || 1,
        startTimeUnixNano: isoToUnixNanoString(startMs),
        endTimeUnixNano: isoToUnixNanoString(endMs),
        attributes: toOtlpAttributes(otlpAttrs),
        status: statusObj,
      };
      if (row.parent_span_id) {
        otlpSpan.parentSpanId = toOtlpHex(row.parent_span_id, 16);
      }
      return otlpSpan;
    });

    return {
      resourceSpans: [
        {
          resource: {
            attributes: toOtlpAttributes({
              'service.name': SERVICE_NAME,
              'service.version': SERVICE_VERSION,
            }),
          },
          scopeSpans: [
            {
              scope: {
                name: 'omni.observability',
                version: SERVICE_VERSION,
              },
              spans,
            },
          ],
        },
      ],
    };
  }

  /**
   * Delete spans older than `maxDays` days based on `started_at`.
   */
  pruneOldSpans(maxDays = this.maxRetentionDays) {
    const days = clampFloat(maxDays, this.maxRetentionDays, 0, 36500);
    const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
    const info = this.raw.prepare('DELETE FROM obs_spans WHERE started_at < ?').run(cutoffIso);
    return {
      deleted: Number(info?.changes || 0),
      cutoff: cutoffIso,
      maxDays: days,
    };
  }

  /**
   * Automatically bind to kernel events (`trajectory:event`, `swarm:event`, `eval:event`)
   * so live platform activity populates traces, waterfalls, and metrics.
   */
  _bindKernel() {
    if (!this.kernel || typeof this.kernel.on !== 'function') return false;
    if (this._boundHandlers) return true;

    const onTrajectoryEvent = (event) => {
      try {
        if (!event || typeof event !== 'object') return;
        const traceSeed = event.runId
          ? `run:${event.runId}`
          : event.sessionId
            ? `session:${event.sessionId}`
            : `traj:${event.id || generateTraceId()}`;
        const eventType = String(event.eventType || 'event');
        const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const errorMessage = payload.error || payload.errorMessage || null;
        const status =
          errorMessage || isErrorStatus(payload.status) || eventType.toLowerCase().includes('error')
            ? 'error'
            : 'ok';

        const isAggregateCostEvent = AGGREGATE_COST_EVENTS.has(eventType.toLowerCase());

        this.recordSpan({
          spanId: event.id ? `sp_${toOtlpHex(`traj:${event.id}`, 12)}` : null,
          traceId: deterministicTraceId(traceSeed),
          sessionId: event.sessionId || null,
          kind: inferKindFromEventType(eventType),
          name: event.summary ? `${eventType}: ${String(event.summary).slice(0, 120)}` : eventType,
          status,
          modelId: event.modelId || payload.modelId || null,
          providerId: payload.providerId || null,
          durationMs: payload.durationMs ?? payload.latencyMs ?? 0,
          inputTokens: isAggregateCostEvent ? 0 : (event.inputTokens || 0),
          outputTokens: isAggregateCostEvent ? 0 : (event.outputTokens || 0),
          cachedTokens: isAggregateCostEvent ? 0 : (event.cachedTokens || 0),
          costUsd: isAggregateCostEvent ? 0 : (event.costUsd || 0),
          errorMessage,
          attributes: {
            source: 'trajectory:event',
            eventType,
            actor: event.actor || 'system',
            runId: event.runId || null,
            trajectoryEventId: event.id ?? null,
          },
          startedAt: event.createdAt || null,
        });
      } catch (err) {
        this.logger?.warn?.('[ObservabilityService] trajectory:event capture failed:', err?.message || err);
      }
    };

    const onSwarmEvent = (event) => {
      try {
        if (!event || typeof event !== 'object') return;
        const eventType = String(event.type || 'event');
        const traceSeed = event.swarmId
          ? `swarm:${event.swarmId}`
          : event.sessionId
            ? `session:${event.sessionId}`
            : `swarm:${Date.now()}`;
        const node = event.node && typeof event.node === 'object' ? event.node : {};
        const nodeLabel = event.label || node.label || null;
        const errorMessage = event.error || event.errorMessage || node.errorMessage || null;
        const rawStatus = event.status || node.status || null;
        const status =
          errorMessage || isErrorStatus(rawStatus) || isErrorStatus(eventType) || eventType.toLowerCase().includes('error')
            ? 'error'
            : 'ok';

        this.recordSpan({
          traceId: deterministicTraceId(traceSeed),
          sessionId: event.sessionId || null,
          kind: 'swarm',
          name: nodeLabel ? `swarm:${eventType}:${nodeLabel}` : `swarm:${eventType}`,
          status,
          modelId: event.modelId || node.modelId || null,
          durationMs: event.durationMs ?? node.durationMs ?? 0,
          inputTokens: event.inputTokens ?? node.inputTokens ?? 0,
          outputTokens: event.outputTokens ?? node.outputTokens ?? 0,
          cachedTokens: event.cachedTokens ?? node.cachedTokens ?? 0,
          costUsd: event.costUsd ?? node.costUsd ?? 0,
          errorMessage,
          attributes: {
            source: 'swarm:event',
            eventType,
            swarmId: event.swarmId || null,
            nodeId: event.nodeId || node.id || null,
            topic: event.topic || null,
          },
          startedAt: event.timestamp || null,
        });
      } catch (err) {
        this.logger?.warn?.('[ObservabilityService] swarm:event capture failed:', err?.message || err);
      }
    };

    const onEvalEvent = (event) => {
      try {
        if (!event || typeof event !== 'object') return;
        const eventType = String(event.type || 'event');
        const traceSeed = event.runId ? `eval:${event.runId}` : `eval:${event.suiteId || Date.now()}`;
        const res = event.result && typeof event.result === 'object' ? event.result : null;
        const errorMessage = res?.errorMessage || event.error || event.reason || null;
        const rawStatus = res?.status || event.status || null;
        const status = isErrorStatus(rawStatus) || isErrorStatus(eventType) || eventType.toLowerCase().includes('error') ? 'error' : 'ok';

        // Record per-cell usage on `cell_completed` only to avoid double-counting run totals
        const recordUsage = eventType === 'cell_completed' && res;

        this.recordSpan({
          traceId: deterministicTraceId(traceSeed),
          sessionId: event.sessionId || null,
          kind: 'eval',
          name: res?.caseId ? `eval:${eventType}:${res.caseId}` : `eval:${eventType}`,
          status,
          modelId: res?.modelId || event.modelId || event.judgeModelId || null,
          durationMs: recordUsage ? res.latencyMs || 0 : event.durationMs || 0,
          inputTokens: recordUsage ? res.inputTokens || 0 : 0,
          outputTokens: recordUsage ? res.outputTokens || 0 : 0,
          cachedTokens: recordUsage ? res.cachedTokens || 0 : 0,
          costUsd: recordUsage ? res.costUsd || 0 : 0,
          errorMessage: status === 'error' ? errorMessage : null,
          attributes: {
            source: 'eval:event',
            eventType,
            runId: event.runId || null,
            suiteId: event.suiteId || null,
            caseId: res?.caseId || null,
            passed: res?.passed ?? null,
            finalScore: res?.finalScore ?? null,
            totalCostUsd: event.totalCostUsd ?? null,
          },
          startedAt: event.startedAt || event.finishedAt || event.timestamp || null,
        });
      } catch (err) {
        this.logger?.warn?.('[ObservabilityService] eval:event capture failed:', err?.message || err);
      }
    };

    this.kernel.on('trajectory:event', onTrajectoryEvent);
    this.kernel.on('swarm:event', onSwarmEvent);
    this.kernel.on('eval:event', onEvalEvent);

    this._boundHandlers = {
      'trajectory:event': onTrajectoryEvent,
      'swarm:event': onSwarmEvent,
      'eval:event': onEvalEvent,
    };
    return true;
  }

  /**
   * Detach previously bound kernel event listeners.
   */
  unbind() {
    if (!this._boundHandlers || !this.kernel) return false;
    const off = typeof this.kernel.off === 'function' ? this.kernel.off.bind(this.kernel) : this.kernel.removeListener?.bind(this.kernel);
    if (off) {
      for (const [eventName, fn] of Object.entries(this._boundHandlers)) {
        off(eventName, fn);
      }
    }
    this._boundHandlers = null;
    return true;
  }
}
