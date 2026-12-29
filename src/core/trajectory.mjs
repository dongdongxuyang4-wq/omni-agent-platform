import crypto from 'node:crypto';

/**
 * Append-only Unified Execution Trajectory Log (DeepSeek Harness strength).
 * Supports chronological inspection, filtering, fork-from-any-event, and replay export.
 */
export class TrajectoryService {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
  }

  append({
    sessionId,
    runId = null,
    parentEventId = null,
    eventType,
    modelId = null,
    actor = 'system',
    summary,
    payload = {},
    inputTokens = 0,
    outputTokens = 0,
    cachedTokens = 0,
    costUsd = 0,
  }) {
    const now = new Date().toISOString();
    const stmt = this.db.raw.prepare(`
      INSERT INTO trajectory_events (
        session_id, run_id, parent_event_id, event_type, model_id, actor,
        summary, payload, input_tokens, output_tokens, cached_tokens, cost_usd, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const info = stmt.run(
      sessionId,
      runId,
      parentEventId,
      eventType,
      modelId,
      actor,
      summary,
      JSON.stringify(payload ?? {}),
      Math.round(inputTokens || 0),
      Math.round(outputTokens || 0),
      Math.round(cachedTokens || 0),
      Number(costUsd || 0),
      now
    );

    const event = {
      id: Number(info.lastInsertRowid),
      sessionId,
      runId,
      parentEventId,
      eventType,
      modelId,
      actor,
      summary,
      payload,
      inputTokens: Math.round(inputTokens || 0),
      outputTokens: Math.round(outputTokens || 0),
      cachedTokens: Math.round(cachedTokens || 0),
      costUsd: Number(costUsd || 0),
      createdAt: now,
    };

    // Update session totals atomically
    if (inputTokens || outputTokens || cachedTokens || costUsd) {
      this.db.raw.prepare(`
        UPDATE sessions
        SET total_input_tokens = total_input_tokens + ?,
            total_output_tokens = total_output_tokens + ?,
            cached_input_tokens = cached_input_tokens + ?,
            spent_usd = ROUND(spent_usd + ?, 6),
            updated_at = ?
        WHERE id = ?
      `).run(event.inputTokens, event.outputTokens, event.cachedTokens, event.costUsd, now, sessionId);
    } else {
      this.db.raw.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    }

    this.kernel.emit('trajectory:event', event);
    return event;
  }

  list(sessionId, { eventType = null, search = null, limit = 500, sinceId = 0 } = {}) {
    const clauses = ['session_id = ?', 'id > ?'];
    const params = [sessionId, Number(sinceId) || 0];

    if (eventType) {
      clauses.push('event_type = ?');
      params.push(eventType);
    }
    if (search) {
      clauses.push('(summary LIKE ? OR payload LIKE ? OR actor LIKE ?)');
      const pat = `%${search}%`;
      params.push(pat, pat, pat);
    }

    params.push(Math.min(Number(limit) || 500, 2000));
    const rows = this.db.raw
      .prepare(`SELECT * FROM trajectory_events WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ?`)
      .all(...params);

    return rows.map((r) => this._hydrate(r));
  }

  getEvent(eventId) {
    const row = this.db.raw.prepare('SELECT * FROM trajectory_events WHERE id = ?').get(Number(eventId));
    return row ? this._hydrate(row) : null;
  }

  /**
   * Fork a new session branching from any historical trajectory event.
   * Copies all events up to `eventId` so developers can try an alternative model or prompt!
   */
  forkSession(sessionId, eventId, { title = null, newModelId = null } = {}) {
    const source = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!source) throw new Error(`Session not found: ${sessionId}`);

    const targetEvent = eventId
      ? this.db.raw.prepare('SELECT * FROM trajectory_events WHERE id = ? AND session_id = ?').get(Number(eventId), sessionId)
      : null;

    if (eventId && !targetEvent) {
      throw new Error(`Trajectory event ${eventId} not found in session ${sessionId}`);
    }

    const newSessionId = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const forkTitle = title || `${source.title} (Fork #${eventId || 'head'})`;
    const rootModelId = newModelId || source.root_model_id;

    this.db.raw.prepare(`
      INSERT INTO sessions (
        id, title, status, parent_session_id, fork_from_event_id, root_model_id, profile_id,
        sandbox_mode, workspace_mode, workspace_path, approval_policy, plan_first, plan_status,
        plan_json, budget_usd, spent_usd, total_input_tokens, total_output_tokens,
        cached_input_tokens, context_used_ratio, compaction_count, created_at, updated_at
      ) VALUES (?, ?, 'idle', ?, ?, ?, ?, ?, 'branch', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, 0, ?, ?)
    `).run(
      newSessionId,
      forkTitle,
      sessionId,
      eventId ? Number(eventId) : null,
      rootModelId,
      source.profile_id,
      source.sandbox_mode,
      source.workspace_path,
      source.approval_policy,
      source.plan_first,
      source.plan_status,
      source.plan_json,
      source.budget_usd,
      source.context_used_ratio,
      now,
      now
    );

    const cutoff = eventId ? Number(eventId) : Number.MAX_SAFE_INTEGER;
    const history = this.db.raw
      .prepare('SELECT * FROM trajectory_events WHERE session_id = ? AND id <= ? ORDER BY id ASC')
      .all(sessionId, cutoff);

    for (const row of history) {
      this.db.raw.prepare(`
        INSERT INTO trajectory_events (
          session_id, run_id, parent_event_id, event_type, model_id, actor,
          summary, payload, input_tokens, output_tokens, cached_tokens, cost_usd, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newSessionId,
        row.run_id,
        row.parent_event_id,
        row.event_type,
        row.model_id,
        row.actor,
        row.summary,
        row.payload,
        row.input_tokens,
        row.output_tokens,
        row.cached_tokens,
        row.cost_usd,
        row.created_at
      );
    }

    this.append({
      sessionId: newSessionId,
      eventType: 'session_forked',
      modelId: rootModelId,
      actor: 'system',
      summary: `Forked from ${sessionId} at event #${eventId || 'latest'} (${history.length} events copied)${newModelId ? ` -> switched model to ${newModelId}` : ''}`,
      payload: { sourceSessionId: sessionId, forkFromEventId: eventId, copiedEvents: history.length, rootModelId },
    });

    return {
      sessionId: newSessionId,
      title: forkTitle,
      rootModelId,
      parentSessionId: sessionId,
      forkFromEventId: eventId,
      copiedEvents: history.length,
    };
  }

  getReplayBundle(sessionId) {
    const session = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const events = this.list(sessionId, { limit: 2000 });
    const runs = this.db.raw.prepare('SELECT * FROM agent_runs WHERE session_id = ? ORDER BY started_at ASC').all(sessionId);
    const totalIn = Number(session.total_input_tokens || 0);
    const cachedIn = Number(session.cached_input_tokens || 0);
    return {
      session,
      cacheHitRate: totalIn > 0 ? Number(((cachedIn / totalIn) * 100).toFixed(2)) : 0,
      eventCount: events.length,
      runs,
      events,
    };
  }

  _hydrate(row) {
    let payload = {};
    try {
      payload = JSON.parse(row.payload || '{}');
    } catch {
      payload = { raw: row.payload };
    }
    return {
      id: row.id,
      sessionId: row.session_id,
      runId: row.run_id,
      parentEventId: row.parent_event_id,
      eventType: row.event_type,
      modelId: row.model_id,
      actor: row.actor,
      summary: row.summary,
      payload,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cachedTokens: row.cached_tokens,
      costUsd: row.cost_usd,
      createdAt: row.created_at,
    };
  }
}
