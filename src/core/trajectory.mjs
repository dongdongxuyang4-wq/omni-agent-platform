import crypto from 'node:crypto';

export function safeJsonStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value ?? {}, (_key, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (val instanceof Error) {
        return { name: val.name, message: val.message, stack: val.stack };
      }
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    return JSON.stringify({ error: 'unserializable_payload' });
  }
}

function escapeLike(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function parseJsonSafe(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Append-only Unified Execution Trajectory Log (DeepSeek Harness strength).
 * Supports chronological inspection, escaped search filtering, atomic fork-from-any-event
 * with ID remapping, session diffing, fork lineage trees, and timeline views.
 */
export class TrajectoryService {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
  }

  _runInTx(fn) {
    return typeof this.db.transaction === 'function' ? this.db.transaction(fn) : fn();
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
    const event = this._runInTx(() => {
      const now = new Date().toISOString();
      const inTok = Math.round(Number(inputTokens) || 0);
      const outTok = Math.round(Number(outputTokens) || 0);
      const caTok = Math.round(Number(cachedTokens) || 0);
      const cost = Number(costUsd || 0);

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
        safeJsonStringify(payload ?? {}),
        inTok,
        outTok,
        caTok,
        cost,
        now
      );

      const ev = {
        id: Number(info.lastInsertRowid),
        sessionId,
        runId,
        parentEventId,
        eventType,
        modelId,
        actor,
        summary,
        payload,
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: caTok,
        costUsd: cost,
        createdAt: now,
      };

      if (inTok || outTok || caTok || cost) {
        this.db.raw.prepare(`
          UPDATE sessions
          SET total_input_tokens = total_input_tokens + ?,
              total_output_tokens = total_output_tokens + ?,
              cached_input_tokens = cached_input_tokens + ?,
              spent_usd = ROUND(spent_usd + ?, 6),
              updated_at = ?
          WHERE id = ?
        `).run(ev.inputTokens, ev.outputTokens, ev.cachedTokens, ev.costUsd, now, sessionId);
      } else {
        this.db.raw.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
      }

      return ev;
    });

    this.kernel?.emit('trajectory:event', event);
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
      clauses.push("(summary LIKE ? ESCAPE '\\' OR payload LIKE ? ESCAPE '\\' OR actor LIKE ? ESCAPE '\\')");
      const pat = `%${escapeLike(search)}%`;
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
   * Atomically clones events (with event/run ID remapping), agent_runs, run_messages,
   * system_prompt, workspace_mode, and recomputes exact token/cost totals.
   */
  forkSession(sessionId, eventId, { title = null, newModelId = null, workspaceMode = null } = {}) {
    const result = this._runInTx(() => {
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
      const effectiveWorkspaceMode = workspaceMode || source.workspace_mode || 'inherit';

      const cutoff = eventId ? Number(eventId) : Number.MAX_SAFE_INTEGER;
      const history = this.db.raw
        .prepare('SELECT * FROM trajectory_events WHERE session_id = ? AND id <= ? ORDER BY id ASC')
        .all(sessionId, cutoff);

      const cutoffTs = targetEvent ? targetEvent.created_at : (history.length ? history[history.length - 1].created_at : null);
      const referencedRunIds = new Set(history.map((h) => h.run_id).filter(Boolean));

      // Clone agent_runs up to cutoff (preserving parent_run_id hierarchy)
      const allSourceRuns = this.db.raw
        .prepare('SELECT * FROM agent_runs WHERE session_id = ? ORDER BY started_at ASC')
        .all(sessionId);
      const runsToClone = allSourceRuns.filter((r) => {
        if (!eventId) return true;
        if (referencedRunIds.has(r.id)) return true;
        return cutoffTs ? r.started_at <= cutoffTs : false;
      });

      const runIdMap = new Map();
      for (const r of runsToClone) {
        runIdMap.set(r.id, `run_${crypto.randomUUID().slice(0, 12)}`);
      }

      // Compute exact totals from copied events
      let sumIn = 0;
      let sumOut = 0;
      let sumCached = 0;
      let sumCost = 0;
      for (const h of history) {
        sumIn += Number(h.input_tokens || 0);
        sumOut += Number(h.output_tokens || 0);
        sumCached += Number(h.cached_tokens || 0);
        sumCost += Number(h.cost_usd || 0);
      }

      this.db.raw.prepare(`
        INSERT INTO sessions (
          id, title, status, parent_session_id, fork_from_event_id, root_model_id, profile_id,
          sandbox_mode, workspace_mode, workspace_path, approval_policy, plan_first, plan_status,
          plan_json, system_prompt, budget_usd, spent_usd, total_input_tokens, total_output_tokens,
          cached_input_tokens, context_used_ratio, compaction_count, created_at, updated_at
        ) VALUES (?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(
        newSessionId,
        forkTitle,
        sessionId,
        eventId ? Number(eventId) : null,
        rootModelId,
        source.profile_id,
        source.sandbox_mode,
        effectiveWorkspaceMode,
        source.workspace_path,
        source.approval_policy,
        source.plan_first,
        source.plan_status,
        source.plan_json,
        source.system_prompt || '',
        source.budget_usd,
        Number(sumCost.toFixed(6)),
        sumIn,
        sumOut,
        sumCached,
        source.context_used_ratio,
        now,
        now
      );

      // Insert cloned agent_runs
      const insertRun = this.db.raw.prepare(`
        INSERT INTO agent_runs (
          id, session_id, parent_run_id, role, model_id, workspace_mode, sandbox_mode,
          task_prompt, status, result_summary, input_tokens, output_tokens, cached_tokens,
          cost_usd, duration_ms, started_at, finished_at, tool_calls_json, diff_json,
          workspace_path, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of runsToClone) {
        insertRun.run(
          runIdMap.get(r.id),
          newSessionId,
          r.parent_run_id ? (runIdMap.get(r.parent_run_id) || null) : null,
          r.role,
          r.model_id,
          r.workspace_mode,
          r.sandbox_mode,
          r.task_prompt,
          r.status,
          r.result_summary,
          r.input_tokens,
          r.output_tokens,
          r.cached_tokens,
          r.cost_usd,
          r.duration_ms,
          r.started_at,
          r.finished_at,
          r.tool_calls_json || '[]',
          r.diff_json || null,
          r.workspace_path || null,
          r.error_message || null
        );
      }

      // Copy trajectory_events remapping event IDs & run IDs
      const eventIdMap = new Map();
      const insertEvent = this.db.raw.prepare(`
        INSERT INTO trajectory_events (
          session_id, run_id, parent_event_id, event_type, model_id, actor,
          summary, payload, input_tokens, output_tokens, cached_tokens, cost_usd, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of history) {
        const mappedRunId = row.run_id ? (runIdMap.get(row.run_id) || null) : null;
        const mappedParentEventId = row.parent_event_id ? (eventIdMap.get(row.parent_event_id) || null) : null;
        const info = insertEvent.run(
          newSessionId,
          mappedRunId,
          mappedParentEventId,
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
        eventIdMap.set(row.id, Number(info.lastInsertRowid));
      }

      // Clone run_messages up to cutoff timestamp
      const msgsToClone = eventId && cutoffTs
        ? this.db.raw.prepare('SELECT * FROM run_messages WHERE session_id = ? AND created_at <= ? ORDER BY id ASC').all(sessionId, cutoffTs)
        : this.db.raw.prepare('SELECT * FROM run_messages WHERE session_id = ? ORDER BY id ASC').all(sessionId);

      const insertMsg = this.db.raw.prepare(`
        INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const m of msgsToClone) {
        insertMsg.run(newSessionId, m.role, m.model_id, m.content, m.meta_json || '{}', m.created_at);
      }

      return {
        newSessionId,
        forkTitle,
        rootModelId,
        workspaceMode: effectiveWorkspaceMode,
        copiedEvents: history.length,
        copiedRuns: runsToClone.length,
        copiedMessages: msgsToClone.length,
      };
    });

    this.append({
      sessionId: result.newSessionId,
      eventType: 'session_forked',
      modelId: result.rootModelId,
      actor: 'system',
      summary: `Forked from ${sessionId} at event #${eventId || 'latest'} (${result.copiedEvents} events, ${result.copiedRuns} runs, ${result.copiedMessages} msgs copied)${newModelId ? ` -> switched model to ${newModelId}` : ''}`,
      payload: {
        sourceSessionId: sessionId,
        forkFromEventId: eventId,
        copiedEvents: result.copiedEvents,
        copiedRuns: result.copiedRuns,
        copiedMessages: result.copiedMessages,
        rootModelId: result.rootModelId,
      },
    });

    return {
      sessionId: result.newSessionId,
      title: result.forkTitle,
      rootModelId: result.rootModelId,
      workspaceMode: result.workspaceMode,
      parentSessionId: sessionId,
      forkFromEventId: eventId,
      copiedEvents: result.copiedEvents,
      copiedRuns: result.copiedRuns,
      copiedMessages: result.copiedMessages,
    };
  }

  /**
   * Side-by-side structural & metrics diff between two sessions/trajectories.
   */
  diffSessions(leftId, rightId) {
    const leftSession = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(leftId);
    const rightSession = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(rightId);
    if (!leftSession) throw new Error(`Left session not found: ${leftId}`);
    if (!rightSession) throw new Error(`Right session not found: ${rightId}`);

    const leftEvents = this.list(leftId, { limit: 2000 });
    const rightEvents = this.list(rightId, { limit: 2000 });
    const leftRuns = this.db.raw.prepare('SELECT duration_ms FROM agent_runs WHERE session_id = ?').all(leftId);
    const rightRuns = this.db.raw.prepare('SELECT duration_ms FROM agent_runs WHERE session_id = ?').all(rightId);

    const maxLen = Math.max(leftEvents.length, rightEvents.length);
    const alignedEvents = [];
    const modelSwaps = [];
    let commonPrefixCount = 0;
    let prefixBroken = false;
    let firstDivergentIndex = -1;
    let forkPointEventId = null;

    const toolCounts = (events) => {
      const counts = {};
      for (const ev of events) {
        const toolName = ev.payload?.toolName || ev.payload?.tool || (String(ev.eventType).includes('tool') ? ev.actor : null);
        if (toolName) counts[toolName] = (counts[toolName] || 0) + 1;
      }
      return counts;
    };

    for (let i = 0; i < maxLen; i++) {
      const l = leftEvents[i] || null;
      const r = rightEvents[i] || null;

      if (l && r) {
        const sameType = l.eventType === r.eventType;
        const sameSummary = l.summary === r.summary;
        const sameModel = (l.modelId || null) === (r.modelId || null);
        const sameActor = l.actor === r.actor;
        const isSame = sameType && sameSummary && sameModel && sameActor;

        if (!sameModel) {
          modelSwaps.push({
            index: i,
            eventType: l.eventType,
            leftModelId: l.modelId || null,
            rightModelId: r.modelId || null,
          });
        }

        if (isSame) {
          if (!prefixBroken) {
            commonPrefixCount++;
            forkPointEventId = l.id;
          }
          alignedEvents.push({ index: i, status: 'same', left: l, right: r });
        } else {
          if (!prefixBroken) {
            prefixBroken = true;
            firstDivergentIndex = i;
          }
          alignedEvents.push({
            index: i,
            status: 'modified',
            left: l,
            right: r,
            changes: {
              eventType: !sameType,
              summary: !sameSummary,
              modelId: !sameModel,
              actor: !sameActor,
            },
          });
        }
      } else if (l) {
        if (!prefixBroken) {
          prefixBroken = true;
          firstDivergentIndex = i;
        }
        alignedEvents.push({ index: i, status: 'only_left', left: l, right: null });
      } else {
        if (!prefixBroken) {
          prefixBroken = true;
          firstDivergentIndex = i;
        }
        alignedEvents.push({ index: i, status: 'only_right', left: null, right: r });
      }
    }

    const leftIn = Number(leftSession.total_input_tokens || 0);
    const rightIn = Number(rightSession.total_input_tokens || 0);
    const leftHit = leftIn > 0 ? (Number(leftSession.cached_input_tokens || 0) / leftIn) * 100 : 0;
    const rightHit = rightIn > 0 ? (Number(rightSession.cached_input_tokens || 0) / rightIn) * 100 : 0;
    const leftDur = leftRuns.reduce((s, x) => s + Number(x.duration_ms || 0), 0);
    const rightDur = rightRuns.reduce((s, x) => s + Number(x.duration_ms || 0), 0);

    const leftTools = toolCounts(leftEvents);
    const rightTools = toolCounts(rightEvents);
    const allTools = new Set([...Object.keys(leftTools), ...Object.keys(rightTools)]);
    const onlyLeft = [];
    const onlyRight = [];
    const shared = [];
    for (const t of [...allTools].sort()) {
      if (leftTools[t] && rightTools[t]) shared.push(t);
      else if (leftTools[t]) onlyLeft.push(t);
      else onlyRight.push(t);
    }

    return {
      leftSessionId: leftId,
      rightSessionId: rightId,
      divergence: {
        commonPrefixCount,
        forkPointEventId,
        firstDivergentIndex,
      },
      metricsDelta: {
        costUsdDelta: Number((Number(rightSession.spent_usd || 0) - Number(leftSession.spent_usd || 0)).toFixed(6)),
        inputTokensDelta: rightIn - leftIn,
        outputTokensDelta: Number(rightSession.total_output_tokens || 0) - Number(leftSession.total_output_tokens || 0),
        cacheHitRateDelta: Number((rightHit - leftHit).toFixed(2)),
        durationMsDelta: rightDur - leftDur,
        stepCountDelta: rightEvents.length - leftEvents.length,
      },
      modelSwaps,
      toolDiff: {
        onlyLeft,
        onlyRight,
        shared,
        leftCounts: leftTools,
        rightCounts: rightTools,
      },
      alignedEvents,
    };
  }

  /**
   * Walk up to the root ancestor session and build the full recursive fork lineage tree.
   */
  getLineage(sessionId) {
    const start = this.db.raw.prepare('SELECT id, parent_session_id FROM sessions WHERE id = ?').get(sessionId);
    if (!start) throw new Error(`Session not found: ${sessionId}`);

    let rootId = start.id;
    const visitedUp = new Set([rootId]);
    let cur = start;
    while (cur?.parent_session_id && !visitedUp.has(cur.parent_session_id)) {
      const parent = this.db.raw.prepare('SELECT id, parent_session_id FROM sessions WHERE id = ?').get(cur.parent_session_id);
      if (!parent) break;
      rootId = parent.id;
      visitedUp.add(rootId);
      cur = parent;
    }

    const allSessions = this.db.raw.prepare(`
      SELECT id, title, parent_session_id, fork_from_event_id, root_model_id, status,
             spent_usd, total_input_tokens, total_output_tokens, created_at, updated_at
      FROM sessions
      ORDER BY created_at ASC
    `).all();

    const childrenMap = new Map();
    const byId = new Map();
    for (const s of allSessions) {
      byId.set(s.id, s);
      if (s.parent_session_id) {
        if (!childrenMap.has(s.parent_session_id)) childrenMap.set(s.parent_session_id, []);
        childrenMap.get(s.parent_session_id).push(s.id);
      }
    }

    const buildNode = (id, seen = new Set()) => {
      if (seen.has(id)) return null;
      const row = byId.get(id);
      if (!row) return null;
      seen.add(id);
      const kids = (childrenMap.get(id) || [])
        .map((cid) => buildNode(cid, seen))
        .filter(Boolean);
      return {
        id: row.id,
        title: row.title,
        parentSessionId: row.parent_session_id,
        forkFromEventId: row.fork_from_event_id,
        rootModelId: row.root_model_id,
        status: row.status,
        spentUsd: Number(row.spent_usd || 0),
        totalInputTokens: Number(row.total_input_tokens || 0),
        totalOutputTokens: Number(row.total_output_tokens || 0),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        isCurrent: row.id === sessionId,
        children: kids,
      };
    };

    return {
      rootSessionId: rootId,
      tree: buildNode(rootId),
    };
  }

  /**
   * Time-travel timeline with cumulative spend/token/context metrics and nearest checkpoint per event.
   */
  getTimeline(sessionId, { includePayloads = true, fromEventId = null, toEventId = null } = {}) {
    const session = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const clauses = ['session_id = ?'];
    const params = [sessionId];
    if (fromEventId !== null && fromEventId !== undefined) {
      clauses.push('id >= ?');
      params.push(Number(fromEventId));
    }
    if (toEventId !== null && toEventId !== undefined) {
      clauses.push('id <= ?');
      params.push(Number(toEventId));
    }

    const rows = this.db.raw
      .prepare(`SELECT * FROM trajectory_events WHERE ${clauses.join(' AND ')} ORDER BY id ASC`)
      .all(...params);

    const checkpoints = this.db.raw
      .prepare('SELECT id, label, description, file_count, trajectory_event_id, created_at FROM checkpoints WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId)
      .map((c) => ({
        id: c.id,
        label: c.label,
        description: c.description,
        fileCount: Number(c.file_count || 0),
        trajectoryEventId: c.trajectory_event_id,
        createdAt: c.created_at,
      }));

    let cumCost = 0;
    let cumIn = 0;
    let cumOut = 0;
    let cumCached = 0;
    let lastCkptId = null;

    const ckptByEventId = new Map();
    for (const c of checkpoints) {
      if (c.trajectoryEventId) ckptByEventId.set(Number(c.trajectoryEventId), c.id);
    }

    const timeline = rows.map((r, idx) => {
      cumCost += Number(r.cost_usd || 0);
      cumIn += Number(r.input_tokens || 0);
      cumOut += Number(r.output_tokens || 0);
      cumCached += Number(r.cached_tokens || 0);

      if (ckptByEventId.has(r.id)) {
        lastCkptId = ckptByEventId.get(r.id);
      } else {
        for (const c of checkpoints) {
          if (!c.trajectoryEventId && c.createdAt <= r.created_at) {
            lastCkptId = c.id;
          }
        }
      }

      const item = {
        step: idx + 1,
        id: r.id,
        runId: r.run_id,
        parentEventId: r.parent_event_id,
        eventType: r.event_type,
        modelId: r.model_id,
        actor: r.actor,
        summary: r.summary,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cachedTokens: r.cached_tokens,
        costUsd: r.cost_usd,
        cumCostUsd: Number(cumCost.toFixed(6)),
        cumInputTokens: cumIn,
        cumOutputTokens: cumOut,
        cumCachedTokens: cumCached,
        cumContextTokens: cumIn + cumOut,
        nearestCheckpointId: lastCkptId,
        createdAt: r.created_at,
      };
      if (includePayloads) {
        item.payload = parseJsonSafe(r.payload, {});
      }
      return item;
    });

    return { session, timeline, checkpoints };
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
