import { BRIDGE_DEFS } from '../orchestration/agent-bridge.mjs';

const ROLE_CAPABILITY_MAP = {
  orchestrator: { architecture: 22, planning: 20, subagents: 18, reasoning: 16, tools: 12 },
  explorer: { 'long-context': 24, fast: 18, research: 14, summarization: 12 },
  coder: { coding: 22, patch: 18, tools: 12, 'prefix-cache': 10 },
  reviewer: { review: 24, reasoning: 18, architecture: 14 },
  debugger: { debugging: 26, reasoning: 24, math: 12 },
  judge: { reasoning: 24, architecture: 20, review: 20, verification: 16 },
};

/**
 * Intelligent Multi-Model Router v3.0 (v6.0 Ω Upgrade).
 * Matches tasks & sub-agent roles to the best model and diverse fallback chain based on:
 *  1. Explicit user/caller override (`explicitModelId`, including `bridge/*`)
 *  2. Role profile assignment (`agent_profiles`, including `fallbackModelId`)
 *  3. Strict local isolation (`preferLocal` or `strategy === 'local'`)
 *  4. Circuit-breaker health, `liveReady` status, EWMA latency, context window, and log-scaled blended cost
 */
export class ModelRouter {
  constructor(registry, { circuitBreaker = null, agentBridge = null } = {}) {
    this.registry = registry;
    this.circuitBreaker = circuitBreaker;
    this.agentBridge = agentBridge;
  }

  _resolveBridgeModel(modelId) {
    if (!String(modelId || '').startsWith('bridge/') || !this.agentBridge) return null;
    const def = BRIDGE_DEFS.find((b) => b.modelId === modelId);
    if (!def) return null;
    const status = typeof this.agentBridge.getBridgeStatus === 'function'
      ? this.agentBridge.getBridgeStatus(def.id)
      : null;
    if (!status) return null;
    return {
      id: status.modelId,
      providerId: 'cli-bridge',
      providerName: status.name,
      providerKind: 'bridge',
      providerEnabled: Boolean(status.enabled),
      displayName: status.name,
      modelName: status.id,
      tier: status.id === 'ollama' ? 'local' : 'balanced',
      contextWindow: 200000,
      inputPricePerM: 0,
      outputPricePerM: 0,
      cacheReadPricePerM: 0,
      capabilities: ['bridge', 'coding', 'tools'],
      strengths: status.description || '',
      latencyMs: 1200,
      enabled: Boolean(status.enabled),
      liveReady: Boolean(status.installed || status.httpEndpoint),
      isBridge: true,
      bridgeId: status.id,
    };
  }

  _isProviderHealthy(providerId) {
    if (!this.circuitBreaker) return true;
    if (typeof this.circuitBreaker.isAvailable === 'function') {
      return this.circuitBreaker.isAvailable(providerId);
    }
    if (typeof this.circuitBreaker.getSnapshot === 'function') {
      const snap = this.circuitBreaker.getSnapshot();
      const target = snap?.targets?.[providerId];
      if (!target) return true;
      if (target.state === 'OPEN') return target.remainingCooldownMs <= 0;
      return true;
    }
    return true;
  }

  _getEffectiveLatency(model) {
    if (this.circuitBreaker && typeof this.circuitBreaker.getObservedLatencyMs === 'function') {
      const ewma = this.circuitBreaker.getObservedLatencyMs(model.providerId);
      if (ewma !== null && Number.isFinite(ewma)) return ewma;
    }
    if (Number.isFinite(model.observedLatencyMs)) return model.observedLatencyMs;
    return Number.isFinite(model.latencyMs) ? model.latencyMs : 1000;
  }

  _getBlendedPrice(model) {
    const inP = Number(model.inputPricePerM || 0);
    const outP = Number(model.outputPricePerM || 0);
    return (inP * 3 + outP) / 4;
  }

  _scoreModel(model, { role, reqCaps, strategy }) {
    let score = 0;

    // Required capability match bonus
    for (const cap of reqCaps) {
      if (model.capabilities?.includes(cap)) score += 40;
    }

    // Role capability affinity map
    const affinity = ROLE_CAPABILITY_MAP[role];
    if (affinity) {
      for (const [cap, weight] of Object.entries(affinity)) {
        if (model.capabilities?.includes(cap)) score += weight;
      }
    }

    // Prefer live-ready providers
    if (model.liveReady) score += 25;

    const latencyMs = this._getEffectiveLatency(model);
    const blendedPrice = this._getBlendedPrice(model);
    const costLog = Math.log1p(Math.max(0, blendedPrice));

    if (strategy === 'cost') {
      score += Math.max(0, 40 - costLog * 12);
      if (model.capabilities?.includes('prefix-cache')) score += 8;
    } else if (strategy === 'fast') {
      score += Math.max(0, 40 - latencyMs / 60);
    } else if (strategy === 'quality') {
      if (model.tier === 'flagship') score += 40;
      else if (model.tier === 'balanced') score += 18;
      else if (model.tier === 'local') score += 8;
      else score += 4;
      score += Math.log10(Math.max(1000, model.contextWindow || 128000)) * 2;
    } else if (strategy === 'local') {
      if (model.tier === 'local') score += 60;
    } else {
      // balanced
      if (model.tier === 'balanced') score += 22;
      else if (model.tier === 'flagship') score += 14;
      else if (model.tier === 'economy') score += 12;
      else if (model.tier === 'local') score += 10;
      if (model.capabilities?.includes('prefix-cache')) score += 8;
      score += Math.max(0, 14 - costLog * 4);
    }

    return { model, score, latencyMs, blendedPrice };
  }

  _compareScored(a, b) {
    if (b.score !== a.score) return b.score - a.score;
    const aLive = a.model.liveReady ? 1 : 0;
    const bLive = b.model.liveReady ? 1 : 0;
    if (bLive !== aLive) return bLive - aLive;
    if (a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
    if (a.blendedPrice !== b.blendedPrice) return a.blendedPrice - b.blendedPrice;
    const ctxDiff = (b.model.contextWindow || 0) - (a.model.contextWindow || 0);
    if (ctxDiff !== 0) return ctxDiff;
    return String(a.model.id).localeCompare(String(b.model.id));
  }

  _buildFallbackChain(winner, rankedModels, { profile = null, strictLocal = false, maxFallbacks = 3 } = {}) {
    if (maxFallbacks <= 0) return [];
    const chain = [];
    const usedIds = new Set([winner.id]);
    const usedProviders = new Set([winner.providerId]);

    const allow = (m) => {
      if (!m || usedIds.has(m.id)) return false;
      if (!m.enabled || m.providerEnabled === false) return false;
      if (strictLocal && m.tier !== 'local') return false;
      if (!this._isProviderHealthy(m.providerId)) return false;
      return true;
    };

    // 1. Prefer profile's configured fallbackModelId when healthy
    if (profile?.fallbackModelId) {
      const profFallback = rankedModels.find((m) => m.id === profile.fallbackModelId)
        || this.registry.getModel(profile.fallbackModelId);
      if (allow(profFallback)) {
        chain.push(profFallback);
        usedIds.add(profFallback.id);
        usedProviders.add(profFallback.providerId);
      }
    }

    // 2. Diverse cross-provider fallbacks
    for (const m of rankedModels) {
      if (chain.length >= maxFallbacks) break;
      if (usedProviders.has(m.providerId)) continue;
      if (allow(m)) {
        chain.push(m);
        usedIds.add(m.id);
        usedProviders.add(m.providerId);
      }
    }

    // 3. Fill remaining slots with distinct models if fewer providers exist
    for (const m of rankedModels) {
      if (chain.length >= maxFallbacks) break;
      if (allow(m)) {
        chain.push(m);
        usedIds.add(m.id);
      }
    }

    return chain;
  }

  selectModelChain({
    explicitModelId = null,
    role = 'coder',
    requiredCapability = null,
    requiredCapabilities = [],
    strategy = 'balanced',
    preferLocal = false,
    minContextTokens = 0,
    maxFallbacks = 3,
  } = {}) {
    const warnings = [];
    const reqCaps = [...new Set([
      ...(requiredCapability ? [requiredCapability] : []),
      ...(Array.isArray(requiredCapabilities) ? requiredCapabilities : []),
    ].filter(Boolean))];
    const strictLocal = Boolean(preferLocal || strategy === 'local');
    const profile = this.registry.getProfile(role);

    const allEnabled = this.registry
      .listModels({ enabledOnly: true })
      .filter((m) => m.enabled && m.providerEnabled !== false);

    // 1. Honor explicit user / orchestrator model override (including bridge/*)
    if (explicitModelId) {
      const explicit = String(explicitModelId).startsWith('bridge/')
        ? this._resolveBridgeModel(explicitModelId)
        : this.registry.getModel(explicitModelId);
      if (explicit) {
        if (!explicit.enabled || explicit.providerEnabled === false) {
          warnings.push(`Explicit model "${explicit.id}" or its provider is disabled`);
        }
        const localBarrier = strictLocal || explicit.tier === 'local';
        const fallbackPool = (localBarrier ? allEnabled.filter((m) => m.tier === 'local') : allEnabled)
          .map((m) => this._scoreModel(m, { role, reqCaps, strategy }))
          .sort((a, b) => this._compareScored(a, b))
          .map((s) => s.model);
        const fallbackChain = this._buildFallbackChain(explicit, fallbackPool, {
          profile,
          strictLocal: localBarrier,
          maxFallbacks,
        });
        return {
          model: explicit,
          reason: `Explicitly specified model: ${explicit.id}`,
          fallbackChain,
          warnings,
        };
      }
      warnings.push(`Explicit model "${explicitModelId}" was not found; falling back to auto-routing`);
    }

    if (!allEnabled.length) {
      throw new Error('No enabled models available in registry');
    }

    // 2. Strict local isolation — NEVER route local/sensitive requests to cloud!
    let pool = strictLocal ? allEnabled.filter((m) => m.tier === 'local') : [...allEnabled];
    if (strictLocal && pool.length === 0) {
      throw new Error('No enabled local models available for local/private routing request');
    }

    // 3. Hard filter: minContextTokens
    if (minContextTokens > 0) {
      const ctxMatches = pool.filter((m) => (m.contextWindow || 0) >= minContextTokens);
      if (ctxMatches.length > 0) {
        pool = ctxMatches;
      } else {
        warnings.push(`No model satisfies minContextTokens=${minContextTokens}; using largest available pool`);
      }
    }

    // 4. Hard filter: requiredCapabilities
    if (reqCaps.length > 0) {
      const capMatches = pool.filter((m) => reqCaps.every((c) => m.capabilities?.includes(c)));
      if (capMatches.length > 0) {
        pool = capMatches;
      } else {
        warnings.push(`No model satisfies all required capabilities [${reqCaps.join(', ')}]; scoring best partial match`);
      }
    }

    // 5. Skip providers with OPEN circuit breakers (unless ALL candidates are OPEN)
    const healthyPool = pool.filter((m) => this._isProviderHealthy(m.providerId));
    if (healthyPool.length > 0) {
      pool = healthyPool;
    } else {
      warnings.push('All candidate providers currently have open circuit breakers');
    }

    // Rank pool deterministically
    const scored = pool
      .map((m) => this._scoreModel(m, { role, reqCaps, strategy }))
      .sort((a, b) => this._compareScored(a, b));
    const rankedModels = scored.map((s) => s.model);

    // 6. Role profile assignment (including fallbackModelId) when balanced & not strictLocal
    if (profile && strategy === 'balanced' && !strictLocal) {
      const profilePrimary = pool.find((m) => m.id === profile.modelId);
      if (profilePrimary) {
        const fallbackChain = this._buildFallbackChain(profilePrimary, rankedModels, {
          profile,
          strictLocal,
          maxFallbacks,
        });
        return {
          model: profilePrimary,
          reason: `Assigned by role profile "${profile.name}" (${role})`,
          fallbackChain,
          warnings,
        };
      }
      if (profile.fallbackModelId) {
        const profileFallback = pool.find((m) => m.id === profile.fallbackModelId);
        if (profileFallback) {
          warnings.push(`Primary profile model "${profile.modelId}" unavailable; using profile fallback "${profileFallback.id}"`);
          const fallbackChain = this._buildFallbackChain(profileFallback, rankedModels, {
            profile: null,
            strictLocal,
            maxFallbacks,
          });
          return {
            model: profileFallback,
            reason: `Fallback model from role profile "${profile.name}" (${role})`,
            fallbackChain,
            warnings,
          };
        }
      }
      warnings.push(`Role profile "${profile.name}" model "${profile.modelId}" is unavailable; auto-selecting best match`);
    }

    const winner = rankedModels[0];
    const fallbackChain = this._buildFallbackChain(winner, rankedModels, {
      profile,
      strictLocal,
      maxFallbacks,
    });
    return {
      model: winner,
      reason: `Auto-routed via strategy="${strategy}" role="${role}"${reqCaps.length ? ` cap="${reqCaps.join(',')}"` : ''}`,
      fallbackChain,
      warnings,
    };
  }

  selectModel(options = {}) {
    return this.selectModelChain(options);
  }
}
