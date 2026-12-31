/**
 * Real SQLite-backed Analytics Service for OmniAgent Platform v6.0 Ω.
 * Computes token efficiency, prefix cache hit rates, per-model spend/latency,
 * and estimated savings compared to routing every call to a flagship model.
 */
export class AnalyticsService {
  constructor(db, registry) {
    this.db = db;
    this.registry = registry;
  }

  getSummary() {
    const sessions = this.db.raw
      .prepare(
        'SELECT COUNT(*) as count, COALESCE(SUM(spent_usd),0) as spent, COALESCE(SUM(total_input_tokens),0) as in_tok, COALESCE(SUM(total_output_tokens),0) as out_tok, COALESCE(SUM(cached_input_tokens),0) as cache_tok, COALESCE(SUM(compaction_count),0) as compactions FROM sessions'
      )
      .get() || {};

    const runsByModel = this.db.raw
      .prepare(`
        SELECT
          model_id,
          COUNT(*) as calls,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
          COALESCE(SUM(input_tokens), 0) as input_tokens,
          COALESCE(SUM(output_tokens), 0) as output_tokens,
          COALESCE(SUM(cached_tokens), 0) as cached_tokens,
          COALESCE(SUM(cost_usd), 0) as cost_usd,
          COALESCE(AVG(duration_ms), 0) as avg_duration_ms
        FROM agent_runs
        GROUP BY model_id
        ORDER BY calls DESC, cost_usd DESC
      `)
      .all();

    const runsByRole = this.db.raw
      .prepare(`
        SELECT
          role,
          COUNT(*) as calls,
          COALESCE(SUM(cost_usd), 0) as cost_usd,
          COALESCE(AVG(duration_ms), 0) as avg_duration_ms
        FROM agent_runs
        GROUP BY role
        ORDER BY calls DESC
      `)
      .all();

    // Batch-load models into a Map once to eliminate N+1 registry lookups
    const modelMap = new Map();
    if (this.registry) {
      const list = typeof this.registry.listModels === 'function' ? this.registry.listModels() : [];
      for (const m of list) {
        if (m?.id) modelMap.set(m.id, m);
      }
    }
    const getModelMeta = (modelId) => {
      if (modelMap.has(modelId)) return modelMap.get(modelId);
      if (typeof this.registry?.getModel === 'function') {
        const fetched = this.registry.getModel(modelId);
        if (fetched) {
          modelMap.set(modelId, fetched);
          return fetched;
        }
      }
      return null;
    };

    const eventRow = this.db.raw.prepare('SELECT COUNT(*) as count FROM trajectory_events').get();
    const eventCount = Number(eventRow?.count || 0);
    const totalInput = Number(sessions.in_tok || 0);
    const totalOutput = Number(sessions.out_tok || 0);
    const totalCached = Number(sessions.cache_tok || 0);
    const actualSpent = Number(sessions.spent || 0);

    // Baseline comparison: what if 100% of tokens hit Claude Opus 4.7 with 0% cache optimization?
    const opusRef = { inPrice: 12.0, outPrice: 60.0 };
    const baselineCost = (totalInput / 1_000_000) * opusRef.inPrice + (totalOutput / 1_000_000) * opusRef.outPrice;
    const estimatedSaved = Math.max(0, baselineCost - actualSpent);
    const savingsPct = baselineCost > 0 && Number.isFinite(estimatedSaved / baselineCost)
      ? Number(((estimatedSaved / baselineCost) * 100).toFixed(1))
      : 0;
    const cacheHitRate = totalInput > 0 && Number.isFinite(totalCached / totalInput)
      ? Number(((totalCached / totalInput) * 100).toFixed(1))
      : 0;

    return {
      totals: {
        sessions: Number(sessions.count || 0),
        runs: runsByModel.reduce((s, r) => s + Number(r.calls || 0), 0),
        trajectoryEvents: eventCount,
        compactions: Number(sessions.compactions || 0),
        inputTokens: totalInput,
        outputTokens: totalOutput,
        cachedTokens: totalCached,
        cacheHitRate,
        spentUsd: Number(actualSpent.toFixed(6)),
        baselineFlagshipCostUsd: Number(baselineCost.toFixed(6)),
        estimatedSavedUsd: Number(estimatedSaved.toFixed(6)),
        savingsPct,
      },
      byModel: runsByModel.map((r) => {
        const meta = getModelMeta(r.model_id);
        const inTok = Number(r.input_tokens || 0);
        const caTok = Number(r.cached_tokens || 0);
        const modelCacheHit = inTok > 0 && Number.isFinite(caTok / inTok)
          ? Number(((caTok / inTok) * 100).toFixed(1))
          : 0;
        return {
          modelId: r.model_id,
          displayName: meta?.displayName || r.model_id,
          tier: meta?.tier || (String(r.model_id).startsWith('bridge/') ? 'subscription' : 'custom'),
          calls: Number(r.calls || 0),
          completed: Number(r.completed || 0),
          inputTokens: inTok,
          outputTokens: Number(r.output_tokens || 0),
          cachedTokens: caTok,
          cacheHitRate: modelCacheHit,
          costUsd: Number(Number(r.cost_usd || 0).toFixed(6)),
          avgDurationMs: Math.round(Number(r.avg_duration_ms || 0)),
        };
      }),
      byRole: runsByRole.map((r) => ({
        role: r.role,
        calls: Number(r.calls || 0),
        costUsd: Number(Number(r.cost_usd || 0).toFixed(6)),
        avgDurationMs: Math.round(Number(r.avg_duration_ms || 0)),
      })),
      generatedAt: new Date().toISOString(),
    };
  }
}
