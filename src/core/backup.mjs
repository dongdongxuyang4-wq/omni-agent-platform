const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_QUERY_PARAMS = new Set([
  'api_key',
  'apikey',
  'token',
  'access_token',
  'key',
  'secret',
  'password',
  'passwd',
  'sig',
  'signature',
  'authorization',
]);
const SECRET_KEY_RE = /^(api[_-]?key|secret|token|access[_-]?token|password|passwd|authorization|cookie|private[_-]?key|client[_-]?secret)$/i;
const ALLOWED_BRIDGE_OVERRIDE_KEYS = new Set([
  'enabled',
  'defaultSubModel',
  'binaryPath',
  'extraArgs',
  'timeoutMs',
  'env',
]);
const UNSAFE_BINARY_PATH_RE = /[;&|`$<>()\r\n\0]/;
const COLLECTION_KEYS = ['providers', 'models', 'profiles', 'plugins', 'mcpServers', 'rules', 'schedules'];
const ACCEPTED_EXACT_VERSIONS = new Set(['1', '2', '4.0', '5.0', '6.0']);

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively strip prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 */
function sanitizeJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJson(item, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    const cleaned = sanitizeJson(v, seen);
    if (cleaned !== undefined) {
      out[k] = cleaned;
    }
  }
  return out;
}

/**
 * Scrub embedded URL credentials and secret query parameters.
 */
function scrubUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SECRET_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.href;
  } catch {
    // Fallback scrub for non-URL strings that might still contain key=value query params
    return rawUrl.replace(
      /([?&](?:api_key|apikey|token|access_token|key|secret|password|sig|signature)=)[^&\s#]+/gi,
      '$1[REDACTED]'
    );
  }
}

/**
 * Deeply scrub secret-like object keys and URL credentials/query secrets for export.
 */
function scrubSecretsForExport(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return /^https?:\/\//i.test(value.trim()) ? scrubUrl(value) : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubSecretsForExport(item, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '';
      continue;
    }
    out[k] = scrubSecretsForExport(v, seen);
  }
  return out;
}

function validateSchemaVersion(version) {
  if (version === undefined || version === null) return;
  const raw = typeof version === 'number' ? String(version) : (typeof version === 'string' ? version.trim() : '');
  if (!raw) {
    throw new Error('Invalid schemaVersion in configuration bundle');
  }
  if (ACCEPTED_EXACT_VERSIONS.has(raw)) return;
  const match = raw.match(/^(\d+)(?:\.\d+){0,2}$/);
  if (!match) {
    throw new Error(`Unsupported schemaVersion "${raw}"`);
  }
  const major = Number(match[1]);
  if (!Number.isInteger(major) || major < 1 || major > 6) {
    throw new Error(`Unsupported schemaVersion major "${major}" (max supported: 6)`);
  }
}

function normalizeUrlCompare(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function sanitizeBridgeOverrides(rawOverrides, { allowUnsafe, warnings }) {
  if (!isPlainObject(rawOverrides)) return {};
  const clean = {};
  for (const [bridgeId, cfg] of Object.entries(rawOverrides)) {
    if (DANGEROUS_KEYS.has(bridgeId) || !isPlainObject(cfg)) continue;
    const entry = {};
    for (const [k, v] of Object.entries(cfg)) {
      if (DANGEROUS_KEYS.has(k) || !ALLOWED_BRIDGE_OVERRIDE_KEYS.has(k)) continue;
      if (k === 'binaryPath') {
        if (typeof v !== 'string') {
          warnings.push(`Skipped non-string binaryPath for bridge override "${bridgeId}"`);
          continue;
        }
        if (!allowUnsafe && (UNSAFE_BINARY_PATH_RE.test(v) || v.includes('..'))) {
          warnings.push(`Skipped unsafe binaryPath for bridge override "${bridgeId}" (requires allowUnsafe)`);
          continue;
        }
      }
      entry[k] = v;
    }
    clean[bridgeId] = entry;
  }
  return clean;
}

/**
 * Platform Configuration Export / Import Service.
 * Never exports decrypted API keys for safety — exports structure, routing profiles,
 * MCP definitions, imported rules, plugin states, bridge overrides, and schedules.
 */
export function exportPlatformConfig({ db, kernel, registry, mcp, configImporter, scheduler }) {
  return {
    schemaVersion: '4.0.0',
    exportedAt: new Date().toISOString(),
    providers: registry.listProviders().map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      baseUrl: scrubUrl(p.baseUrl),
      apiKeyEnv: p.apiKeyEnv,
      enabled: Boolean(p.enabled),
      mode: p.mode,
    })),
    models: registry.listModels().map((m) => ({
      id: m.id,
      providerId: m.providerId,
      displayName: m.displayName,
      modelName: m.modelName,
      tier: m.tier,
      contextWindow: m.contextWindow,
      inputPricePerM: m.inputPricePerM,
      outputPricePerM: m.outputPricePerM,
      cacheReadPricePerM: m.cacheReadPricePerM,
      capabilities: m.capabilities,
      strengths: m.strengths,
      enabled: Boolean(m.enabled),
    })),
    profiles: registry.listProfiles().map((p) => ({
      id: p.id,
      modelId: p.modelId,
      fallbackModelId: p.fallbackModelId,
      sandboxMode: p.sandboxMode,
      workspaceMode: p.workspaceMode,
      approvalPolicy: p.approvalPolicy,
      maxSteps: p.maxSteps,
      budgetUsd: p.budgetUsd,
      planFirst: p.planFirst,
    })),
    plugins: kernel.listPlugins().map((p) => ({
      id: p.id,
      enabled: Boolean(p.enabled),
      config: scrubSecretsForExport(p.config),
    })),
    mcpServers: mcp.list().map((s) => ({
      name: s.name,
      transport: s.transport,
      endpoint: scrubUrl(s.endpoint),
      args: scrubSecretsForExport(s.args),
      enabled: Boolean(s.enabled),
    })),
    rules: configImporter.listRules().map((r) => ({
      sourceType: r.sourceType,
      sourcePath: r.sourcePath,
      content: r.content,
      priority: r.priority,
      enabled: Boolean(r.enabled),
    })),
    schedules: scheduler.list().map((s) => ({
      name: s.name,
      cronExpr: s.cronExpr,
      prompt: s.prompt,
      modelId: s.modelId,
      sandboxMode: s.sandboxMode,
      enabled: Boolean(s.enabled),
    })),
    bridgeOverrides: scrubSecretsForExport(db.getSetting('bridge_overrides', {})),
  };
}

export function importPlatformConfig(bundle, services, options = {}) {
  const { db, kernel, registry, mcp, configImporter, scheduler, agentBridge } = services || {};
  const allowUnsafe = Boolean(options?.allowUnsafe);

  if (!isPlainObject(bundle)) {
    throw new Error('Invalid configuration bundle JSON');
  }

  const safeBundle = sanitizeJson(bundle);
  validateSchemaVersion(safeBundle.schemaVersion);

  for (const key of COLLECTION_KEYS) {
    if (safeBundle[key] !== undefined && !Array.isArray(safeBundle[key])) {
      throw new Error(`Invalid configuration bundle: "${key}" must be an array`);
    }
  }

  const runImport = () => {
    const counts = { providers: 0, models: 0, profiles: 0, plugins: 0, mcpServers: 0, rules: 0, schedules: 0 };
    const warnings = [];

    for (const p of safeBundle.providers || []) {
      if (!isPlainObject(p)) {
        warnings.push('Skipped non-object provider entry');
        continue;
      }
      const nextProvider = { ...p };
      if (p.id && db?.raw) {
        const existing = db.raw.prepare('SELECT id, base_url, api_key_value FROM providers WHERE id = ?').get(p.id);
        const hasNewKey = typeof p.apiKey === 'string' && p.apiKey.trim().length > 0;
        const changesBaseUrl =
          existing &&
          p.baseUrl !== undefined &&
          normalizeUrlCompare(p.baseUrl) !== normalizeUrlCompare(existing.base_url);
        if (existing && existing.api_key_value && changesBaseUrl && !hasNewKey && !allowUnsafe) {
          delete nextProvider.baseUrl;
          warnings.push(
            `Provider "${p.id}": skipped baseUrl change to prevent exfiltrating existing stored API key (supply a new apiKey or allowUnsafe: true)`
          );
        }
      }
      registry.upsertProvider(nextProvider);
      counts.providers++;
    }

    for (const m of safeBundle.models || []) {
      if (!isPlainObject(m)) {
        warnings.push('Skipped non-object model entry');
        continue;
      }
      if (m.providerId && m.modelName) {
        registry.upsertModel(m);
        counts.models++;
      }
    }

    for (const prof of safeBundle.profiles || []) {
      if (!isPlainObject(prof) || !prof.id) {
        warnings.push('Skipped invalid profile entry');
        continue;
      }
      if (!allowUnsafe && (prof.sandboxMode === 'full-access' || prof.approvalPolicy === 'autopilot')) {
        warnings.push(`Profile "${prof.id}": skipped unsafe sandbox/approval escalation (requires allowUnsafe: true)`);
        continue;
      }
      try {
        registry.updateProfile(prof.id, prof);
        counts.profiles++;
      } catch {
        warnings.push(`Profile "${prof.id}": skipped unknown profile`);
      }
    }

    for (const pl of safeBundle.plugins || []) {
      if (!isPlainObject(pl) || !pl.id) {
        warnings.push('Skipped invalid plugin entry');
        continue;
      }
      try {
        if (pl.enabled !== undefined) kernel.setPluginEnabled(pl.id, Boolean(pl.enabled));
        if (pl.config && isPlainObject(pl.config)) kernel.updatePluginConfig(pl.id, pl.config);
        counts.plugins++;
      } catch {
        warnings.push(`Plugin "${pl.id}": skipped unknown plugin`);
      }
    }

    for (const s of safeBundle.mcpServers || []) {
      if (!isPlainObject(s)) {
        warnings.push('Skipped non-object MCP server entry');
        continue;
      }
      if (!allowUnsafe && String(s.transport || '').toLowerCase() === 'stdio') {
        warnings.push(`MCP server "${s.name || 'unnamed'}": skipped stdio transport (requires allowUnsafe: true)`);
        continue;
      }
      const created = mcp.register(s);
      if (s.enabled === false && created?.id && typeof mcp.toggle === 'function') {
        mcp.toggle(created.id, false);
      }
      counts.mcpServers++;
    }

    for (const r of safeBundle.rules || []) {
      if (!isPlainObject(r)) {
        warnings.push('Skipped non-object rule entry');
        continue;
      }
      const created = configImporter.addRule(r);
      if (r.enabled === false && created?.id && typeof configImporter.toggleRule === 'function') {
        configImporter.toggleRule(created.id, false);
      }
      counts.rules++;
    }

    for (const sc of safeBundle.schedules || []) {
      if (!isPlainObject(sc)) {
        warnings.push('Skipped non-object schedule entry');
        continue;
      }
      if (!allowUnsafe && (sc.sandboxMode === 'full-access' || sc.approvalPolicy === 'autopilot')) {
        warnings.push(`Schedule "${sc.name || 'unnamed'}": skipped unsafe sandbox/approval escalation (requires allowUnsafe: true)`);
        continue;
      }
      const created = scheduler.create(sc);
      if (sc.enabled === false && created?.id && typeof scheduler.toggle === 'function') {
        scheduler.toggle(created.id, false);
      }
      counts.schedules++;
    }

    if (safeBundle.bridgeOverrides !== undefined) {
      if (isPlainObject(safeBundle.bridgeOverrides)) {
        const sanitizedOverrides = sanitizeBridgeOverrides(safeBundle.bridgeOverrides, { allowUnsafe, warnings });
        db.setSetting('bridge_overrides', sanitizedOverrides);
        if (typeof agentBridge?._loadOverrides === 'function') {
          agentBridge._loadOverrides();
        }
      } else {
        warnings.push('Skipped non-object bridgeOverrides field');
      }
    }

    return { ok: true, restored: counts, warnings };
  };

  if (typeof db?.transaction === 'function') {
    const txResult = db.transaction(runImport);
    return typeof txResult === 'function' ? txResult() : txResult;
  }
  return runImport();
}
