import crypto from 'node:crypto';

const DEFAULT_PROVIDERS = [
  {
    id: 'openai',
    name: 'OpenAI (Codex)',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    mode: 'auto',
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude Code)',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    mode: 'auto',
  },
  {
    id: 'google',
    name: 'Google (Antigravity / Gemini)',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyEnv: 'GEMINI_API_KEY',
    mode: 'auto',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek (Harness)',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    mode: 'auto',
  },
  {
    id: 'xai',
    name: 'xAI (Grok Build)',
    kind: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    apiKeyEnv: 'XAI_API_KEY',
    mode: 'auto',
  },
  {
    id: 'ollama',
    name: 'Ollama / Local OpenAI-Compatible',
    kind: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: 'OLLAMA_API_KEY',
    mode: 'auto',
  },
];

const DEFAULT_MODELS = [
  // OpenAI / Codex
  {
    id: 'openai/codex-gpt-5',
    providerId: 'openai',
    displayName: 'GPT-5 Codex',
    modelName: 'gpt-5-codex',
    tier: 'flagship',
    contextWindow: 400000,
    inputPricePerM: 1.75,
    outputPricePerM: 10.0,
    cacheReadPricePerM: 0.18,
    capabilities: ['coding', 'patch', 'reasoning', 'tools', 'subagents'],
    strengths: 'Precision code edits, diff/patch accuracy, autonomous CLI execution.',
    latencyMs: 1100,
  },
  {
    id: 'openai/gpt-5-mini',
    providerId: 'openai',
    displayName: 'GPT-5 Mini',
    modelName: 'gpt-5-mini',
    tier: 'economy',
    contextWindow: 200000,
    inputPricePerM: 0.25,
    outputPricePerM: 1.5,
    cacheReadPricePerM: 0.03,
    capabilities: ['coding', 'fast', 'tools', 'summarization'],
    strengths: 'Low-cost worker sub-agent for fast edits and unit tests.',
    latencyMs: 420,
  },
  // Anthropic / Claude Code
  {
    id: 'anthropic/claude-opus-4.7',
    providerId: 'anthropic',
    displayName: 'Claude Opus 4.7',
    modelName: 'claude-opus-4-7',
    tier: 'flagship',
    contextWindow: 200000,
    inputPricePerM: 12.0,
    outputPricePerM: 60.0,
    cacheReadPricePerM: 1.2,
    capabilities: ['architecture', 'reasoning', 'coding', 'review', 'tools'],
    strengths: 'Deep system design, complex multi-file refactors, high-stakes code review.',
    latencyMs: 1550,
  },
  {
    id: 'anthropic/claude-sonnet-4.6',
    providerId: 'anthropic',
    displayName: 'Claude Sonnet 4.6',
    modelName: 'claude-sonnet-4-6',
    tier: 'balanced',
    contextWindow: 200000,
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    cacheReadPricePerM: 0.3,
    capabilities: ['coding', 'review', 'reasoning', 'tools', 'mcp'],
    strengths: 'Balanced daily engineering workhorse with crisp MCP tool adherence.',
    latencyMs: 880,
  },
  // Google / Gemini / Antigravity
  {
    id: 'google/gemini-4-neon',
    providerId: 'google',
    displayName: 'Gemini 4 Neon (Antigravity)',
    modelName: 'gemini-4-neon',
    tier: 'flagship',
    contextWindow: 1000000,
    inputPricePerM: 2.0,
    outputPricePerM: 12.0,
    cacheReadPricePerM: 0.4,
    capabilities: ['antigravity', 'reasoning', 'architecture', 'coding', 'long-context', 'tools'],
    strengths: 'Flagship Antigravity Gemini reasoning model (Low/Medium/High/Extra thinking).',
    latencyMs: 1150,
  },
  {
    id: 'google/gemini-4-carbon',
    providerId: 'google',
    displayName: 'Gemini 4 Carbon (Antigravity)',
    modelName: 'gemini-4-carbon',
    tier: 'flagship',
    contextWindow: 1000000,
    inputPricePerM: 1.5,
    outputPricePerM: 10.0,
    cacheReadPricePerM: 0.35,
    capabilities: ['antigravity', 'long-context', 'architecture', 'coding', 'tools'],
    strengths: 'Frontier Antigravity Gemini model for deep planning and synthesis.',
    latencyMs: 1020,
  },
  {
    id: 'google/gemini-4-hydrogen',
    providerId: 'google',
    displayName: 'Gemini 4 Hydrogen (Antigravity)',
    modelName: 'gemini-4-hydrogen',
    tier: 'economy',
    contextWindow: 1000000,
    inputPricePerM: 0.2,
    outputPricePerM: 0.8,
    cacheReadPricePerM: 0.05,
    capabilities: ['antigravity', 'fast', 'long-context', 'coding', 'tools'],
    strengths: 'Fast Antigravity Gemini executor model available across all plans.',
    latencyMs: 390,
  },
  {
    id: 'google/gemini-pro',
    providerId: 'google',
    displayName: 'Gemini 2.5 Pro',
    modelName: 'gemini-2.5-pro',
    tier: 'flagship',
    contextWindow: 1000000,
    inputPricePerM: 1.25,
    outputPricePerM: 10.0,
    cacheReadPricePerM: 0.31,
    capabilities: ['long-context', 'multimodal', 'architecture', 'verification', 'tools'],
    strengths: 'Massive 1M+ context repo analysis, visual verification, architectural synthesis.',
    latencyMs: 1050,
  },
  {
    id: 'google/gemini-flash',
    providerId: 'google',
    displayName: 'Gemini 2.5 Flash',
    modelName: 'gemini-2.5-flash',
    tier: 'economy',
    contextWindow: 1000000,
    inputPricePerM: 0.15,
    outputPricePerM: 0.6,
    cacheReadPricePerM: 0.04,
    capabilities: ['fast', 'long-context', 'research', 'summarization', 'tools'],
    strengths: 'Ultra-fast, huge context codebase scanning and parallel sub-agent search.',
    latencyMs: 360,
  },
  // DeepSeek / Harness
  {
    id: 'deepseek/deepseek-v4',
    providerId: 'deepseek',
    displayName: 'DeepSeek V4',
    modelName: 'deepseek-chat',
    tier: 'balanced',
    contextWindow: 256000,
    inputPricePerM: 0.28,
    outputPricePerM: 0.85,
    cacheReadPricePerM: 0.02,
    capabilities: ['coding', 'reasoning', 'cost-efficient', 'prefix-cache', 'tools'],
    strengths: 'Unbeatable price/performance with 97%+ prefix caching for long agent loops.',
    latencyMs: 650,
  },
  {
    id: 'deepseek/deepseek-v4-reasoner',
    providerId: 'deepseek',
    displayName: 'DeepSeek V4 Reasoner',
    modelName: 'deepseek-reasoner',
    tier: 'flagship',
    contextWindow: 256000,
    inputPricePerM: 0.55,
    outputPricePerM: 2.19,
    cacheReadPricePerM: 0.07,
    capabilities: ['reasoning', 'debugging', 'math', 'architecture', 'prefix-cache'],
    strengths: 'Deep chain-of-thought root-cause analysis at a fraction of frontier pricing.',
    latencyMs: 1250,
  },
  // xAI / Grok Build
  {
    id: 'xai/grok-4.7-build',
    providerId: 'xai',
    displayName: 'Grok 4.7 Build',
    modelName: 'grok-4-7',
    tier: 'flagship',
    contextWindow: 512000,
    inputPricePerM: 2.0,
    outputPricePerM: 8.0,
    cacheReadPricePerM: 0.25,
    capabilities: ['coding', 'planning', 'fast', 'review', 'tools'],
    strengths: 'Low-latency plan-first execution, parallel sub-agent synthesis, sharp critique.',
    latencyMs: 540,
  },
  {
    id: 'xai/grok-4.5-fast',
    providerId: 'xai',
    displayName: 'Grok 4.5 Fast',
    modelName: 'grok-4-5-fast',
    tier: 'economy',
    contextWindow: 256000,
    inputPricePerM: 0.2,
    outputPricePerM: 0.5,
    cacheReadPricePerM: 0.03,
    capabilities: ['fast', 'coding', 'triage', 'tools'],
    strengths: 'Ultra-low-latency parallel worker and quick bug triage.',
    latencyMs: 310,
  },
  // Local / Ollama
  {
    id: 'ollama/qwen3:14b',
    providerId: 'ollama',
    displayName: 'Qwen3 14B (Local Live)',
    modelName: 'qwen3:14b',
    tier: 'local',
    contextWindow: 128000,
    inputPricePerM: 0.0,
    outputPricePerM: 0.0,
    cacheReadPricePerM: 0.0,
    capabilities: ['local', 'offline', 'coding', 'reasoning', 'privacy', 'tools'],
    strengths: 'Zero-cost live local Ollama Qwen3 14B for coding, review, and private reasoning.',
    latencyMs: 650,
  },
  {
    id: 'ollama/qwen3-coder-local',
    providerId: 'ollama',
    displayName: 'Qwen3 Coder (Local)',
    modelName: 'qwen3-coder:latest',
    tier: 'local',
    contextWindow: 128000,
    inputPricePerM: 0.0,
    outputPricePerM: 0.0,
    cacheReadPricePerM: 0.0,
    capabilities: ['local', 'offline', 'coding', 'privacy'],
    strengths: 'Zero-cost offline local execution for sensitive codebases.',
    latencyMs: 700,
  },
];

const DEFAULT_PROFILES = [
  {
    id: 'profile-orchestrator',
    name: 'Lead Orchestrator',
    role: 'orchestrator',
    description: 'Plans tasks (Plan-First), delegates to specialized sub-agents across different models, synthesizes final output.',
    modelId: 'anthropic/claude-opus-4.7',
    fallbackModelId: 'deepseek/deepseek-v4',
    sandboxMode: 'workspace-write',
    workspaceMode: 'inherit',
    approvalPolicy: 'balanced',
    systemPrompt: 'You are the Lead Orchestrator. Decompose complex tasks, delegate to the optimal model for each sub-agent, enforce safety & quality, and synthesize cohesive results.',
    allowedTools: ['read_file', 'write_file', 'edit_file', 'list_files', 'grep_search', 'run_shell', 'invoke_subagent', 'call_model', 'parallel_fanout', 'debate_synthesize', 'handoff_agent', 'checkpoint_create'],
    maxSteps: 14,
    budgetUsd: 2.5,
    compactThreshold: 0.48,
    planFirst: true,
  },
  {
    id: 'profile-coder',
    name: 'Precision Coder',
    role: 'coder',
    description: 'Writes clean, minimal, surgical diffs and runs targeted tests inside workspace-write sandbox.',
    modelId: 'openai/codex-gpt-5',
    fallbackModelId: 'deepseek/deepseek-v4',
    sandboxMode: 'workspace-write',
    workspaceMode: 'branch',
    approvalPolicy: 'balanced',
    systemPrompt: 'You are a Precision Coder sub-agent. Focus on minimal, rock-solid code changes and verification tests.',
    allowedTools: ['read_file', 'write_file', 'edit_file', 'list_files', 'grep_search', 'run_shell', 'call_model'],
    maxSteps: 10,
    budgetUsd: 1.0,
    compactThreshold: 0.5,
    planFirst: false,
  },
  {
    id: 'profile-explorer',
    name: 'Fast Repo Explorer',
    role: 'explorer',
    description: 'Read-only, ultra-fast, massive-context codebase surveyor that saves flagship tokens.',
    modelId: 'google/gemini-flash',
    fallbackModelId: 'deepseek/deepseek-v4',
    sandboxMode: 'read-only',
    workspaceMode: 'inherit',
    approvalPolicy: 'autopilot',
    systemPrompt: 'You are a Fast Repo Explorer (read-only). Survey files accurately, trace dependencies, and return concise grounded summaries.',
    allowedTools: ['read_file', 'list_files', 'grep_search'],
    maxSteps: 8,
    budgetUsd: 0.25,
    compactThreshold: 0.6,
    planFirst: false,
  },
  {
    id: 'profile-reviewer',
    name: 'Security & Architecture Reviewer',
    role: 'reviewer',
    description: 'Independent cross-model critic that audits diffs for bugs, edge cases, and security issues.',
    modelId: 'xai/grok-4.7-build',
    fallbackModelId: 'deepseek/deepseek-v4-reasoner',
    sandboxMode: 'read-only',
    workspaceMode: 'inherit',
    approvalPolicy: 'autopilot',
    systemPrompt: 'You are an independent Reviewer. Critically verify architecture, security boundaries, error handling, and edge cases.',
    allowedTools: ['read_file', 'list_files', 'grep_search', 'call_model'],
    maxSteps: 6,
    budgetUsd: 0.5,
    compactThreshold: 0.5,
    planFirst: false,
  },
  {
    id: 'profile-debugger',
    name: 'Deep Root-Cause Debugger',
    role: 'debugger',
    description: 'Cost-efficient deep reasoning sub-agent specializing in tricky bugs, concurrency, and algorithms.',
    modelId: 'deepseek/deepseek-v4-reasoner',
    fallbackModelId: 'anthropic/claude-sonnet-4.6',
    sandboxMode: 'read-only',
    workspaceMode: 'inherit',
    approvalPolicy: 'autopilot',
    systemPrompt: 'You are a Deep Root-Cause Debugger. Trace failure paths step-by-step and isolate exact bugs with evidence.',
    allowedTools: ['read_file', 'list_files', 'grep_search', 'run_shell', 'call_model'],
    maxSteps: 8,
    budgetUsd: 0.6,
    compactThreshold: 0.48,
    planFirst: false,
  },
];

function safeJsonParse(str, fallback) {
  if (str === null || str === undefined || str === '') return fallback;
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function isLocalhostBaseUrl(baseUrl) {
  if (!baseUrl || typeof baseUrl !== 'string') return false;
  try {
    const parsed = new URL(baseUrl);
    const host = (parsed.hostname || '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Determine whether a provider is eligible to execute real upstream API calls.
 */
export function isProviderLiveReady(provider) {
  if (!provider) return false;
  if (provider.enabled === false || provider.enabled === 0) return false;
  if (provider.mode === 'simulate') return false;
  const hasApiKey = Boolean(
    typeof provider.apiKey === 'string' ? provider.apiKey.trim() : provider.hasKey
  );
  if (hasApiKey) return true;
  if (provider.id === 'ollama') return true;
  if (provider.requiresApiKey === false) return true;
  if (provider.kind === 'openai' && isLocalhostBaseUrl(provider.baseUrl)) return true;
  return false;
}

export class ModelRegistry {
  constructor(db, vault = null) {
    this.db = db;
    this.vault = vault;
    this.lastLatencies = new Map();
    this._ollamaInstalledModels = null; // null = not probed yet; Set = exact installed model tags
    this._ollamaSyncedAt = 0;
    this.seedDefaults();
  }

  async syncOllamaModels({ force = false, timeoutMs = 2000 } = {}) {
    if (!force && this._ollamaInstalledModels !== null && Date.now() - this._ollamaSyncedAt < 30_000) {
      return [...this._ollamaInstalledModels];
    }
    const prov = this.getProviderWithSecret('ollama');
    if (!prov || !prov.enabled) return [];
    const base = (prov.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return [];
      const data = await res.json();
      const set = new Set();
      for (const m of data?.models || []) {
        if (typeof m?.name === 'string' && m.name.trim()) {
          set.add(m.name.trim().toLowerCase());
        }
      }
      this._ollamaInstalledModels = set;
      this._ollamaSyncedAt = Date.now();
      return [...set];
    } catch {
      this._ollamaInstalledModels = new Set();
      this._ollamaSyncedAt = Date.now();
      return [];
    }
  }

  seedDefaults() {
    const now = new Date().toISOString();
    const insertProvider = this.db.raw.prepare(`
      INSERT OR IGNORE INTO providers (id, name, kind, base_url, api_key_env, enabled, mode, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `);
    for (const p of DEFAULT_PROVIDERS) {
      insertProvider.run(p.id, p.name, p.kind, p.baseUrl, p.apiKeyEnv, p.mode, now);
    }

    const insertModel = this.db.raw.prepare(`
      INSERT OR IGNORE INTO models (
        id, provider_id, display_name, model_name, tier, context_window,
        input_price_per_m, output_price_per_m, cache_read_price_per_m,
        capabilities, strengths, latency_ms, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);
    for (const m of DEFAULT_MODELS) {
      insertModel.run(
        m.id,
        m.providerId,
        m.displayName,
        m.modelName,
        m.tier,
        m.contextWindow,
        m.inputPricePerM,
        m.outputPricePerM,
        m.cacheReadPricePerM,
        JSON.stringify(m.capabilities),
        m.strengths,
        m.latencyMs
      );
    }

    const insertProfile = this.db.raw.prepare(`
      INSERT OR IGNORE INTO agent_profiles (
        id, name, role, description, model_id, fallback_model_id,
        sandbox_mode, workspace_mode, approval_policy, system_prompt,
        allowed_tools, max_steps, budget_usd, compact_threshold, plan_first, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const prof of DEFAULT_PROFILES) {
      insertProfile.run(
        prof.id,
        prof.name,
        prof.role,
        prof.description,
        prof.modelId,
        prof.fallbackModelId,
        prof.sandboxMode,
        prof.workspaceMode,
        prof.approvalPolicy,
        prof.systemPrompt,
        JSON.stringify(prof.allowedTools),
        prof.maxSteps,
        prof.budgetUsd,
        prof.compactThreshold,
        prof.planFirst ? 1 : 0,
        now
      );
    }
  }

  getLastLatency(providerId) {
    return this.lastLatencies.get(providerId) || null;
  }

  listProviders({ includeKeyPresence = true } = {}) {
    return this.db.raw.prepare('SELECT * FROM providers ORDER BY id ASC').all().map((p) => {
      const envVal = p.api_key_env ? process.env[p.api_key_env] : null;
      const decrypted = this.vault ? this.vault.decrypt(p.api_key_value) : (p.api_key_value || '');
      const hasStoredKey = Boolean(decrypted && decrypted.trim());
      const hasEnvKey = Boolean(envVal && envVal.trim());
      const apiKey = (decrypted && decrypted.trim()) || (envVal && envVal.trim()) || '';
      const isEncrypted = this.vault ? this.vault.isEncrypted(p.api_key_value) : false;
      const masked = hasStoredKey
        ? (this.vault ? this.vault.mask(p.api_key_value) : `${decrypted.slice(0, 4)}••••${decrypted.slice(-3)}`)
        : hasEnvKey
          ? `ENV(${p.api_key_env})`
          : null;
      const liveReady = isProviderLiveReady({
        id: p.id,
        kind: p.kind,
        baseUrl: p.base_url,
        mode: p.mode,
        enabled: p.enabled,
        apiKey,
      });
      const probe = this.lastLatencies.get(p.id) || null;
      return {
        id: p.id,
        name: p.name,
        kind: p.kind,
        baseUrl: p.base_url,
        apiKeyEnv: p.api_key_env,
        enabled: Boolean(p.enabled),
        mode: p.mode,
        defaultHeaders: safeJsonParse(p.default_headers, {}),
        hasKey: includeKeyPresence ? hasStoredKey || hasEnvKey : undefined,
        keyPreview: masked,
        keyEncrypted: isEncrypted,
        liveReady,
        effectiveExecution: liveReady ? 'live' : 'simulate',
        lastLatencyMs: probe ? probe.latencyMs : null,
        lastProbeAt: probe ? probe.testedAt : null,
        lastProbeOk: probe ? probe.ok : null,
        createdAt: p.created_at,
      };
    });
  }

  getProviderWithSecret(providerId) {
    const p = this.db.raw.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
    if (!p) return null;
    const envVal = p.api_key_env ? process.env[p.api_key_env] : null;
    const decrypted = this.vault ? this.vault.decrypt(p.api_key_value) : (p.api_key_value || '');
    const apiKey = (decrypted && decrypted.trim()) || (envVal && envVal.trim()) || '';
    const provider = {
      id: p.id,
      name: p.name,
      kind: p.kind,
      baseUrl: p.base_url,
      apiKeyEnv: p.api_key_env,
      apiKey,
      enabled: Boolean(p.enabled),
      mode: p.mode,
      defaultHeaders: safeJsonParse(p.default_headers, {}),
    };
    provider.liveReady = isProviderLiveReady(provider);
    return provider;
  }

  upsertProvider(payload) {
    const now = new Date().toISOString();
    const id = payload.id || `custom-${crypto.randomUUID().slice(0, 6)}`;
    const existing = this.db.raw.prepare('SELECT * FROM providers WHERE id = ?').get(id);
    const hasKeyUpdate = payload.apiKey !== undefined;
    const storedKey = hasKeyUpdate
      ? (payload.apiKey ? (this.vault ? this.vault.encrypt(payload.apiKey) : payload.apiKey) : '')
      : null;
    const hasHeadersUpdate = payload.defaultHeaders !== undefined;
    const serializedHeaders = hasHeadersUpdate
      ? JSON.stringify(payload.defaultHeaders && typeof payload.defaultHeaders === 'object' ? payload.defaultHeaders : {})
      : null;

    if (!existing) {
      this.db.raw.prepare(`
        INSERT INTO providers (id, name, kind, base_url, api_key_env, api_key_value, enabled, mode, default_headers, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        payload.name || id,
        payload.kind || 'openai',
        payload.baseUrl || '',
        payload.apiKeyEnv || null,
        storedKey || null,
        payload.enabled !== false ? 1 : 0,
        payload.mode || 'auto',
        serializedHeaders ?? '{}',
        now
      );
    } else {
      this.db.raw.prepare(`
        UPDATE providers SET
          name = COALESCE(?, name),
          kind = COALESCE(?, kind),
          base_url = COALESCE(?, base_url),
          api_key_env = COALESCE(?, api_key_env),
          api_key_value = CASE WHEN ? THEN ? ELSE api_key_value END,
          enabled = COALESCE(?, enabled),
          mode = COALESCE(?, mode),
          default_headers = COALESCE(?, default_headers)
        WHERE id = ?
      `).run(
        payload.name ?? null,
        payload.kind ?? null,
        payload.baseUrl ?? null,
        payload.apiKeyEnv ?? null,
        hasKeyUpdate ? 1 : 0,
        hasKeyUpdate ? storedKey : null,
        payload.enabled !== undefined ? (payload.enabled ? 1 : 0) : null,
        payload.mode ?? null,
        serializedHeaders,
        id
      );
    }
    return this.listProviders().find((p) => p.id === id);
  }

  /**
   * Live connectivity check & latency probe against a provider's configured endpoint.
   */
  async testProvider(providerId) {
    const provider = this.getProviderWithSecret(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);
    if (!provider.enabled) {
      return {
        ok: false,
        providerId,
        mode: 'disabled',
        latencyMs: 0,
        message: 'Provider 已禁用，启用后可进行连通性测速。',
      };
    }
    if (!isProviderLiveReady(provider)) {
      return {
        ok: false,
        providerId,
        mode: 'simulate',
        latencyMs: 0,
        message: '未配置 API Key 或处于模拟模式，当前运行在智能模拟模式（配置后可进行真实连通性测速）。',
      };
    }

    const startedAt = Date.now();
    const base = provider.baseUrl.replace(/\/$/, '');
    try {
      let url;
      const headers = { ...provider.defaultHeaders };
      if (provider.kind === 'anthropic') {
        url = `${base}/models`;
        if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else if (provider.kind === 'gemini') {
        url = `${base}/models`;
        if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;
      } else {
        url = `${base}/models`;
        if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
      }

      const res = await fetch(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
      const latencyMs = Date.now() - startedAt;
      const text = await res.text();
      this.lastLatencies.set(providerId, {
        latencyMs,
        ok: res.ok,
        status: res.status,
        testedAt: new Date().toISOString(),
      });
      if (!res.ok) {
        return { ok: false, providerId, status: res.status, latencyMs, message: `HTTP ${res.status}: ${text.slice(0, 180)}` };
      }
      let remoteModels = [];
      const parsed = safeJsonParse(text, null);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.data)) remoteModels = parsed.data.map((m) => m.id).slice(0, 30);
        else if (Array.isArray(parsed.models)) remoteModels = parsed.models.map((m) => m.name || m.id).slice(0, 30);
      }
      return {
        ok: true,
        providerId,
        mode: 'live',
        latencyMs,
        remoteModels,
        message: `连通成功 (${latencyMs}ms)${remoteModels.length ? ` · 发现 ${remoteModels.length}+ 个模型` : ''}`,
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      this.lastLatencies.set(providerId, {
        latencyMs,
        ok: false,
        status: null,
        testedAt: new Date().toISOString(),
      });
      return {
        ok: false,
        providerId,
        latencyMs,
        message: `连接失败: ${err.message}`,
      };
    }
  }

  listModels({ enabledOnly = false, providerId = null } = {}) {
    const clauses = [];
    const params = [];
    if (enabledOnly) clauses.push('m.enabled = 1 AND p.enabled = 1');
    if (providerId) {
      clauses.push('m.provider_id = ?');
      params.push(providerId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.raw
      .prepare(`
        SELECT m.*, p.name as provider_name, p.kind as provider_kind, p.mode as provider_mode,
               p.enabled as provider_enabled, p.base_url as provider_base_url,
               p.api_key_env, p.api_key_value
        FROM models m
        JOIN providers p ON p.id = m.provider_id
        ${where}
        ORDER BY p.id ASC, m.tier DESC, m.display_name ASC
      `)
      .all(...params)
      .map((r) => this._hydrateModel(r));
  }

  getModel(modelId) {
    if (!modelId) return null;
    const row = this.db.raw
      .prepare(`
        SELECT m.*, p.name as provider_name, p.kind as provider_kind, p.mode as provider_mode,
               p.enabled as provider_enabled, p.base_url as provider_base_url,
               p.api_key_env, p.api_key_value
        FROM models m
        JOIN providers p ON p.id = m.provider_id
        WHERE m.id = ? OR m.model_name = ?
        ORDER BY (m.id = ?) DESC
        LIMIT 1
      `)
      .get(modelId, modelId, modelId);
    return row ? this._hydrateModel(row) : null;
  }

  upsertModel(payload) {
    const id = payload.id || `${payload.providerId}/${payload.modelName}`;
    this.db.raw.prepare(`
      INSERT INTO models (
        id, provider_id, display_name, model_name, tier, context_window,
        input_price_per_m, output_price_per_m, cache_read_price_per_m,
        capabilities, strengths, latency_ms, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        model_name = excluded.model_name,
        tier = excluded.tier,
        context_window = excluded.context_window,
        input_price_per_m = excluded.input_price_per_m,
        output_price_per_m = excluded.output_price_per_m,
        cache_read_price_per_m = excluded.cache_read_price_per_m,
        capabilities = excluded.capabilities,
        strengths = excluded.strengths,
        enabled = excluded.enabled
    `).run(
      id,
      payload.providerId,
      payload.displayName || payload.modelName,
      payload.modelName,
      payload.tier || 'balanced',
      Number(payload.contextWindow || 128000),
      Number(payload.inputPricePerM ?? 1.0),
      Number(payload.outputPricePerM ?? 3.0),
      Number(payload.cacheReadPricePerM ?? 0.1),
      JSON.stringify(payload.capabilities || ['coding', 'tools']),
      payload.strengths || '',
      Number(payload.latencyMs || 800),
      payload.enabled !== false ? 1 : 0
    );
    return this.getModel(id);
  }

  listProfiles() {
    return this.db.raw.prepare('SELECT * FROM agent_profiles ORDER BY id ASC').all().map(hydrateProfile);
  }

  getProfile(idOrRole) {
    const r = this.db.raw
      .prepare('SELECT * FROM agent_profiles WHERE id = ? OR role = ? LIMIT 1')
      .get(idOrRole, idOrRole);
    return r ? hydrateProfile(r) : null;
  }

  updateProfile(id, patch) {
    const existing = this.db.raw.prepare('SELECT * FROM agent_profiles WHERE id = ?').get(id);
    if (!existing) throw new Error(`Agent profile not found: ${id}`);
    this.db.raw.prepare(`
      UPDATE agent_profiles SET
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        model_id = COALESCE(?, model_id),
        fallback_model_id = COALESCE(?, fallback_model_id),
        sandbox_mode = COALESCE(?, sandbox_mode),
        workspace_mode = COALESCE(?, workspace_mode),
        approval_policy = COALESCE(?, approval_policy),
        system_prompt = COALESCE(?, system_prompt),
        max_steps = COALESCE(?, max_steps),
        budget_usd = COALESCE(?, budget_usd),
        compact_threshold = COALESCE(?, compact_threshold),
        plan_first = COALESCE(?, plan_first)
      WHERE id = ?
    `).run(
      patch.name ?? null,
      patch.description ?? null,
      patch.modelId ?? null,
      patch.fallbackModelId ?? null,
      patch.sandboxMode ?? null,
      patch.workspaceMode ?? null,
      patch.approvalPolicy ?? null,
      patch.systemPrompt ?? null,
      patch.maxSteps ?? null,
      patch.budgetUsd ?? null,
      patch.compactThreshold ?? null,
      patch.planFirst !== undefined ? (patch.planFirst ? 1 : 0) : null,
      id
    );
    return this.getProfile(id);
  }

  _hydrateModel(r) {
    const envVal = r.api_key_env ? process.env[r.api_key_env] : null;
    const decrypted = this.vault ? this.vault.decrypt(r.api_key_value) : (r.api_key_value || '');
    const apiKey = (decrypted && decrypted.trim()) || (envVal && envVal.trim()) || '';
    const providerEnabled = Boolean(r.provider_enabled ?? 1);
    let liveReady = isProviderLiveReady({
      id: r.provider_id,
      kind: r.provider_kind,
      baseUrl: r.provider_base_url,
      mode: r.provider_mode,
      enabled: providerEnabled,
      apiKey,
    });
    if (liveReady && r.provider_id === 'ollama' && this._ollamaInstalledModels instanceof Set) {
      const modelNameLower = String(r.model_name || '').trim().toLowerCase();
      liveReady = this._ollamaInstalledModels.has(modelNameLower) || this._ollamaInstalledModels.has(`${modelNameLower}:latest`);
    }
    const probe = this.lastLatencies.get(r.provider_id);
    return {
      id: r.id,
      providerId: r.provider_id,
      providerName: r.provider_name,
      providerKind: r.provider_kind,
      providerEnabled,
      displayName: r.display_name,
      modelName: r.model_name,
      tier: r.tier,
      contextWindow: r.context_window,
      inputPricePerM: r.input_price_per_m,
      outputPricePerM: r.output_price_per_m,
      cacheReadPricePerM: r.cache_read_price_per_m,
      capabilities: safeJsonParse(r.capabilities, []),
      strengths: r.strengths,
      latencyMs: r.latency_ms,
      observedLatencyMs: probe && probe.ok ? probe.latencyMs : null,
      enabled: Boolean(r.enabled),
      liveReady,
    };
  }
}

function hydrateProfile(r) {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    description: r.description,
    modelId: r.model_id,
    fallbackModelId: r.fallback_model_id,
    sandboxMode: r.sandbox_mode,
    workspaceMode: r.workspace_mode,
    approvalPolicy: r.approval_policy,
    systemPrompt: r.system_prompt,
    allowedTools: safeJsonParse(r.allowed_tools, []),
    maxSteps: r.max_steps,
    budgetUsd: r.budget_usd,
    compactThreshold: r.compact_threshold,
    planFirst: Boolean(r.plan_first),
    createdAt: r.created_at,
  };
}
