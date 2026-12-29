/**
 * Intelligent Multi-Model Router.
 * Matches tasks & sub-agent roles to the best model based on:
 *  1. Explicit user/caller override (`explicitModelId`)
 *  2. Role profile assignment (`agent_profiles`)
 *  3. Capability / cost / context-window optimization policy (`quality`, `balanced`, `cost`, `fast`, `local`)
 */
export class ModelRouter {
  constructor(registry) {
    this.registry = registry;
  }

  selectModel({ explicitModelId = null, role = 'coder', requiredCapability = null, strategy = 'balanced', preferLocal = false } = {}) {
    // 1. Always honor explicit user / orchestrator sub-agent model specification!
    if (explicitModelId) {
      const explicit = this.registry.getModel(explicitModelId);
      if (explicit) {
        return { model: explicit, reason: `Explicitly specified model: ${explicit.id}` };
      }
    }

    // 2. Check role profile mapping
    const profile = this.registry.getProfile(role);
    if (profile && strategy === 'balanced' && !preferLocal) {
      const profileModel = this.registry.getModel(profile.modelId);
      if (profileModel && profileModel.enabled) {
        return { model: profileModel, reason: `Assigned by role profile "${profile.name}" (${role})` };
      }
    }

    // 3. Score enabled models based on strategy & capability
    const models = this.registry.listModels({ enabledOnly: true });
    if (!models.length) {
      throw new Error('No enabled models available in registry');
    }

    const filtered = preferLocal ? models.filter((m) => m.tier === 'local') : models;
    const pool = filtered.length ? filtered : models;

    const scored = pool.map((m) => {
      let score = 0;
      if (requiredCapability && m.capabilities.includes(requiredCapability)) score += 40;
      if (role === 'explorer' && m.capabilities.includes('long-context')) score += 20;
      if (role === 'coder' && m.capabilities.includes('coding')) score += 20;
      if (role === 'reviewer' && m.capabilities.includes('review')) score += 20;
      if (role === 'debugger' && m.capabilities.includes('reasoning')) score += 25;

      if (strategy === 'cost') {
        score += Math.max(0, 30 - (m.inputPricePerM + m.outputPricePerM) * 2);
      } else if (strategy === 'fast') {
        score += Math.max(0, 30 - m.latencyMs / 50);
      } else if (strategy === 'quality') {
        if (m.tier === 'flagship') score += 35;
        else if (m.tier === 'balanced') score += 15;
      } else if (strategy === 'local') {
        if (m.tier === 'local') score += 60;
      } else {
        // balanced
        if (m.tier === 'balanced') score += 20;
        if (m.capabilities.includes('prefix-cache')) score += 8;
        score += Math.max(0, 12 - m.inputPricePerM);
      }
      return { model: m, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const winner = scored[0].model;
    return {
      model: winner,
      reason: `Auto-routed via strategy="${strategy}" role="${role}"${requiredCapability ? ` cap="${requiredCapability}"` : ''}`,
    };
  }
}
