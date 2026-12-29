/**
 * Built-in Prefix-Cache & Cost Optimizer Plugin.
 * Tracks cache-hit efficiency and emits advisory warnings when a flagship model is used on trivial tasks.
 */
export function createCostSaverPlugin() {
  return {
    id: 'builtin.cost-saver',
    name: 'Prefix-Cache & Cost Optimizer',
    version: '1.0.0',
    category: 'cost',
    description: 'Monitors prompt prefix cache hit rates and recommends economy sub-agents for routine lookups.',
    enabled: true,
    isBuiltin: true,
    config: { suggestEconomyBelowChars: 120, minCacheWarnPct: 40 },
    hooks: {
      pre_model_call(ctx, { config }) {
        const promptLen = String(ctx.prompt || '').length;
        if (ctx.model?.tier === 'flagship' && promptLen > 0 && promptLen < (config?.suggestEconomyBelowChars || 120)) {
          return {
            tip: `Short prompt (${promptLen} chars) routed to flagship model ${ctx.model.id}. Consider using a fast/economy model for sub-tasks.`,
          };
        }
      },
      post_model_call(ctx, { config }) {
        const hitRate = ctx.cacheHitRate ?? 0;
        if (ctx.turnIndex > 1 && hitRate < (config?.minCacheWarnPct || 40)) {
          return {
            tip: `Prefix cache hit rate ${hitRate}% is below target (${config?.minCacheWarnPct || 40}%). Check dynamic content injected into system prefix.`,
          };
        }
      },
    },
  };
}
