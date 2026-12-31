/**
 * Built-in Prefix-Cache & Cost Optimizer Plugin.
 * Tracks cache-hit efficiency and emits advisory warnings when a flagship model is used on trivial tasks.
 */
export function createCostSaverPlugin() {
  return {
    id: 'builtin.cost-saver',
    name: 'Prefix-Cache & Cost Optimizer',
    version: '1.1.0',
    category: 'cost',
    description: 'Monitors prompt prefix cache hit rates and recommends economy sub-agents for routine lookups.',
    enabled: true,
    isBuiltin: true,
    config: { suggestEconomyBelowChars: 120, minCacheWarnPct: 40 },
    hooks: {
      pre_model_call(ctx, { config } = {}) {
        const promptLen = String(ctx.prompt || '').length;
        const threshold = Number(config?.suggestEconomyBelowChars ?? 120);
        if (
          threshold > 0 &&
          ctx.model?.tier === 'flagship' &&
          promptLen > 0 &&
          promptLen < threshold
        ) {
          return {
            tip: `Short prompt (${promptLen} chars) routed to flagship model ${ctx.model.id}. Consider using a fast/economy model for sub-tasks.`,
          };
        }
      },
      post_model_call(ctx, { config } = {}) {
        const hitRate = Number(ctx.cacheHitRate ?? 0);
        const minPct = Number(config?.minCacheWarnPct ?? 40);
        const turnIndex = Number(ctx.turnIndex ?? 0);
        if (turnIndex >= 1 && minPct > 0 && hitRate < minPct) {
          return {
            tip: `Prefix cache hit rate ${hitRate}% is below target (${minPct}%). Check dynamic content injected into system prefix.`,
          };
        }
      },
    },
  };
}
