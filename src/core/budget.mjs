import crypto from 'node:crypto';

function safeNonNegative(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Budget & Cost Guardrail Manager.
 * Prevents runaway token bills via real-time spend tracking, atomic in-flight
 * reservations, warning thresholds, hard caps, and automatic fallback recommendations.
 */
export class BudgetManager {
  constructor(db, kernel, { reservationTtlMs = 5 * 60_000 } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.reservationTtlMs = Number.isFinite(reservationTtlMs) && reservationTtlMs > 0
      ? reservationTtlMs
      : 5 * 60_000;
    this.reservations = new Map();
  }

  _sweepExpired(now = Date.now()) {
    for (const [id, r] of this.reservations.entries()) {
      if (!r || !Number.isFinite(r.createdAt) || now - r.createdAt > this.reservationTtlMs) {
        this.reservations.delete(id);
      }
    }
  }

  calculateCost(model, { inputTokens = 0, outputTokens = 0, cachedTokens = 0, cacheCreationTokens = 0 } = {}) {
    const inTok = safeNonNegative(inputTokens, 0);
    const outTok = safeNonNegative(outputTokens, 0);
    const rawCached = safeNonNegative(cachedTokens, 0);
    const rawCacheWrite = safeNonNegative(cacheCreationTokens, 0);

    const clampedCached = Math.min(inTok, rawCached);
    const clampedCacheWrite = Math.min(Math.max(0, inTok - clampedCached), rawCacheWrite);
    const uncachedInput = Math.max(0, inTok - clampedCached - clampedCacheWrite);

    const inPrice = safeNonNegative(model?.inputPricePerM ?? model?.input_price_per_m, 1.0);
    const outPrice = safeNonNegative(model?.outputPricePerM ?? model?.output_price_per_m, 3.0);
    const cacheReadPrice = safeNonNegative(
      model?.cacheReadPricePerM ?? model?.cache_read_price_per_m,
      inPrice * 0.1
    );
    const cacheWritePrice = safeNonNegative(
      model?.cacheWritePricePerM ?? model?.cache_write_price_per_m,
      inPrice * 1.25
    );

    const cost =
      (uncachedInput / 1_000_000) * inPrice +
      (clampedCached / 1_000_000) * cacheReadPrice +
      (clampedCacheWrite / 1_000_000) * cacheWritePrice +
      (outTok / 1_000_000) * outPrice;

    return Number.isFinite(cost) ? Number(cost.toFixed(8)) : 0;
  }

  getReserved(sessionId) {
    this._sweepExpired();
    if (!sessionId) return 0;
    let total = 0;
    for (const r of this.reservations.values()) {
      if (r.sessionId === sessionId) total += r.amountUsd;
    }
    return Number(total.toFixed(8));
  }

  /**
   * Atomically reserve estimated spend for an in-flight call so parallel
   * sub-agents/swarms cannot concurrently blow past the session hard cap.
   */
  reserve(sessionId, estimatedUsd, budgetUsd = null) {
    this._sweepExpired();
    const amount = safeNonNegative(estimatedUsd, 0);
    const row = sessionId
      ? this.db.raw.prepare('SELECT spent_usd, budget_usd FROM sessions WHERE id = ?').get(sessionId)
      : null;

    const spent = safeNonNegative(row?.spent_usd, 0);
    const rawBudget = budgetUsd !== null && budgetUsd !== undefined
      ? budgetUsd
      : (row ? row.budget_usd : null);
    const hasCap = rawBudget !== null && rawBudget !== undefined && Number.isFinite(Number(rawBudget)) && Number(rawBudget) >= 0;
    const budget = hasCap ? Number(rawBudget) : null;
    const reserved = this.getReserved(sessionId);

    if (hasCap && spent + reserved + amount > budget) {
      return {
        ok: false,
        reservationId: null,
        spent,
        reserved,
        budget,
        reason: `Insufficient budget: spent $${spent.toFixed(4)} + reserved $${reserved.toFixed(4)} + requested $${amount.toFixed(4)} exceeds cap $${budget.toFixed(2)}.`,
      };
    }

    const reservationId = `rsv_${crypto.randomUUID().slice(0, 12)}`;
    this.reservations.set(reservationId, {
      sessionId,
      amountUsd: amount,
      createdAt: Date.now(),
    });

    return {
      ok: true,
      reservationId,
      reservedUsd: amount,
      spent,
      reserved: Number((reserved + amount).toFixed(8)),
      budget,
    };
  }

  settle(reservationId) {
    if (!reservationId) return { settled: false, reservationId: null };
    const existed = this.reservations.delete(reservationId);
    return { settled: existed, reservationId };
  }

  _emitBudgetAlert(payload) {
    if (!this.kernel || typeof this.kernel.runHook !== 'function') return;
    Promise.resolve(this.kernel.runHook('on_budget_alert', payload)).catch(() => {});
  }

  checkBudget(session, requestedModel) {
    const spent = safeNonNegative(session?.spent_usd ?? session?.spentUsd, 0);
    const reserved = this.getReserved(session?.id);
    const effectiveSpent = spent + reserved;

    const rawBudget = session?.budget_usd ?? session?.budgetUsd;
    const hasExplicitBudget = rawBudget !== null && rawBudget !== undefined && Number.isFinite(Number(rawBudget));
    const budget = hasExplicitBudget ? Math.max(0, Number(rawBudget)) : 2.0;
    const hasCap = hasExplicitBudget ? Number(rawBudget) >= 0 : true;

    const rawInPrice = requestedModel?.inputPricePerM ?? requestedModel?.input_price_per_m;
    const rawOutPrice = requestedModel?.outputPricePerM ?? requestedModel?.output_price_per_m;
    const inPrice = rawInPrice !== undefined && rawInPrice !== null ? Number(rawInPrice) : NaN;
    const outPrice = rawOutPrice !== undefined && rawOutPrice !== null ? Number(rawOutPrice) : NaN;
    const isZeroCostModel = inPrice === 0 && outPrice === 0;

    const exceeded = hasCap && (isZeroCostModel ? effectiveSpent > budget : effectiveSpent >= budget);
    const ratio = budget > 0 ? effectiveSpent / budget : (exceeded ? 1 : 0);

    if (exceeded) {
      this._emitBudgetAlert({
        sessionId: session?.id,
        level: 'exceeded',
        spent,
        reserved,
        budget,
        modelId: requestedModel?.id,
      });
      return {
        ok: false,
        level: 'exceeded',
        ratio,
        spent,
        reserved,
        budget,
        message: `Session budget exceeded (\$${effectiveSpent.toFixed(4)} / \$${budget.toFixed(2)}). Raise budget or switch to a local/economy model.`,
      };
    }

    if (ratio >= 0.75) {
      this._emitBudgetAlert({
        sessionId: session?.id,
        level: 'warning',
        spent,
        reserved,
        budget,
        modelId: requestedModel?.id,
      });
      return {
        ok: true,
        level: 'warning',
        recommendDowngrade: requestedModel?.tier === 'flagship',
        ratio,
        spent,
        reserved,
        budget,
        message: `Budget at ${(ratio * 100).toFixed(0)}% (\$${effectiveSpent.toFixed(4)} / \$${budget.toFixed(2)}).`,
      };
    }

    return { ok: true, level: 'normal', ratio, spent, reserved, budget };
  }
}
