/**
 * Budget & Cost Guardrail Manager.
 * Prevents Claude-Code-style runaway token bills via real-time spend tracking,
 * warning thresholds, hard caps, and automatic fallback to cost-efficient models.
 */
export class BudgetManager {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
  }

  calculateCost(model, { inputTokens = 0, outputTokens = 0, cachedTokens = 0 }) {
    const uncachedInput = Math.max(0, inputTokens - cachedTokens);
    const inPrice = Number(model?.inputPricePerM ?? model?.input_price_per_m ?? 1.0);
    const outPrice = Number(model?.outputPricePerM ?? model?.output_price_per_m ?? 3.0);
    const cachePrice = Number(model?.cacheReadPricePerM ?? model?.cache_read_price_per_m ?? inPrice * 0.1);

    const cost =
      (uncachedInput / 1_000_000) * inPrice +
      (cachedTokens / 1_000_000) * cachePrice +
      (outputTokens / 1_000_000) * outPrice;
    return Number(cost.toFixed(6));
  }

  checkBudget(session, requestedModel) {
    const spent = Number(session.spent_usd ?? session.spentUsd ?? 0);
    const budget = Number(session.budget_usd ?? session.budgetUsd ?? 2.0);
    const ratio = budget > 0 ? spent / budget : 0;

    if (budget > 0 && spent >= budget) {
      this.kernel.runHook('on_budget_alert', {
        sessionId: session.id,
        level: 'exceeded',
        spent,
        budget,
        modelId: requestedModel?.id,
      });
      return {
        ok: false,
        level: 'exceeded',
        ratio,
        spent,
        budget,
        message: `Session budget exceeded (\$${spent.toFixed(4)} / \$${budget.toFixed(2)}). Raise budget or switch to a local/economy model.`,
      };
    }

    if (ratio >= 0.75) {
      this.kernel.runHook('on_budget_alert', {
        sessionId: session.id,
        level: 'warning',
        spent,
        budget,
        modelId: requestedModel?.id,
      });
      return {
        ok: true,
        level: 'warning',
        recommendDowngrade: requestedModel?.tier === 'flagship',
        ratio,
        spent,
        budget,
        message: `Budget at ${(ratio * 100).toFixed(0)}% (\$${spent.toFixed(4)} / \$${budget.toFixed(2)}).`,
      };
    }

    return { ok: true, level: 'normal', ratio, spent, budget };
  }
}
