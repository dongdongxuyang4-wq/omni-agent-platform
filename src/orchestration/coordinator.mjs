import crypto from 'node:crypto';
import { isPathInsideWorkspace, minSandboxMode } from '../core/sandbox.mjs';

const DEFAULT_MAX_CONCURRENCY = 4;

async function runWithConcurrency(items, maxConcurrency, worker) {
  const limit = Math.min(Math.max(Math.floor(Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY), 1), 16);
  const results = new Array(items.length);
  let cursor = 0;

  const runner = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runner()));
  return results;
}

function appendMemorySummary(systemPrompt, memorySummary) {
  const base = String(systemPrompt || '').trim();
  const mem = String(memorySummary || '').trim();
  if (!mem) return base;
  return `${base}\n\n# Compacted Session Memory\n${mem}`.trim();
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Execution aborted by user');
    err.name = 'AbortError';
    throw err;
  }
}

/**
 * Multi-Model Collaboration & Sub-Agent Coordinator.
 * Enables different models to collaborate, mutually invoke each other, run in parallel,
 * debate & synthesize consensus, and perform live handoffs — with explicit per-subagent
 * model selection at every level!
 */
export class MultiModelCoordinator {
  constructor({ db, kernel, trajectory, registry, router, adapters, budget, configImporter }) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
    this.registry = registry;
    this.router = router;
    this.adapters = adapters;
    this.budget = budget;
    this.configImporter = configImporter;
  }

  _getSession(sessionId) {
    if (!sessionId) throw new Error('Session ID is required');
    const s = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    return s;
  }

  _estimateReservationUsd(model, prompt) {
    if (!this.budget || typeof this.budget.calculateCost !== 'function') return 0;
    const estIn = Math.max(256, Math.ceil(String(prompt || '').length / 3.5));
    const estOut = 512;
    return this.budget.calculateCost(model, { inputTokens: estIn, outputTokens: estOut });
  }

  _reserveBudget(session, model, prompt) {
    const budgetCheck = this.budget.checkBudget(session, model);
    if (!budgetCheck.ok) {
      throw new Error(budgetCheck.message);
    }
    if (typeof this.budget.reserve !== 'function') {
      return { reservationId: null };
    }
    const estUsd = this._estimateReservationUsd(model, prompt);
    const rsv = this.budget.reserve(session.id, estUsd, session.budget_usd);
    if (!rsv.ok) {
      throw new Error(`Session budget exceeded: ${rsv.reason}`);
    }
    return { reservationId: rsv.reservationId || null };
  }

  _settleBudget(reservationId) {
    if (reservationId && typeof this.budget?.settle === 'function') {
      try {
        this.budget.settle(reservationId);
      } catch {
        // Ignore settlement errors
      }
    }
  }

  _createRunRecord({ sessionId, parentRunId = null, role, modelId, workspaceMode, sandboxMode, taskPrompt, workspacePath = null }) {
    const id = `run_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO agent_runs (
        id, session_id, parent_run_id, role, model_id, workspace_mode, sandbox_mode,
        task_prompt, workspace_path, status, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
    `).run(id, sessionId, parentRunId, role, modelId, workspaceMode, sandboxMode, String(taskPrompt ?? ''), workspacePath, now);
    return id;
  }

  _finishRunRecord(runId, {
    status = 'completed',
    summary = '',
    errorMessage = null,
    inputTokens = 0,
    outputTokens = 0,
    cachedTokens = 0,
    costUsd = 0,
    durationMs = 0,
  } = {}) {
    if (!runId) return;
    const now = new Date().toISOString();
    const safeSummary = String(summary ?? '').slice(0, 2000);
    const safeError = errorMessage !== null && errorMessage !== undefined
      ? String(errorMessage).slice(0, 1000)
      : null;
    this.db.raw.prepare(`
      UPDATE agent_runs SET
        status = ?, result_summary = ?, error_message = ?, input_tokens = ?, output_tokens = ?,
        cached_tokens = ?, cost_usd = ?, duration_ms = ?, finished_at = ?
      WHERE id = ?
    `).run(status, safeSummary, safeError, inputTokens, outputTokens, cachedTokens, costUsd, durationMs, now, runId);
  }

  /**
   * Direct model-to-model peer call (e.g. Claude asks DeepSeek-Reasoner or Codex asks Grok-4.7).
   */
  async callModel({
    sessionId,
    parentRunId = null,
    callerModelId = 'user',
    targetModelId,
    prompt,
    systemPrompt = '',
    role = 'consultant',
    signal = null,
    workspacePath = null,
    sandboxMode = 'read-only',
    memorySummary = '',
  }) {
    throwIfAborted(signal);
    const session = this._getSession(sessionId);
    const { model, reason } = this.router.selectModel({ explicitModelId: targetModelId, role });

    const resolvedWorkspacePath = workspacePath || session.workspace_path;
    const resolvedSandboxMode = sandboxMode || 'read-only';
    const startedAt = Date.now();
    let reservationId = null;
    let runId = null;
    let runFinished = false;

    try {
      ({ reservationId } = this._reserveBudget(session, model, prompt));
      const rules = this.configImporter.listRules();
      runId = this._createRunRecord({
        sessionId,
        parentRunId,
        role,
        modelId: model.id,
        workspaceMode: 'inherit',
        sandboxMode: resolvedSandboxMode,
        taskPrompt: prompt,
        workspacePath: resolvedWorkspacePath,
      });

      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'model_call_start',
        modelId: model.id,
        actor: callerModelId,
        summary: `${callerModelId} → called ${model.id} (${role})`,
        payload: { targetModelId: model.id, routingReason: reason, prompt },
      });

      const preHook = await this.kernel.runHook('pre_model_call', { sessionId, runId, model, prompt, role });
      if (preHook?.blocked) {
        const blockMsg = `Model call blocked by plugin ${preHook.by}: ${preHook.reason}`;
        this._finishRunRecord(runId, {
          status: 'blocked',
          summary: blockMsg,
          errorMessage: preHook.reason || blockMsg,
          durationMs: Date.now() - startedAt,
        });
        runFinished = true;
        this.trajectory.append({
          sessionId,
          runId,
          eventType: 'model_call_blocked',
          modelId: model.id,
          actor: preHook.by || 'plugin',
          summary: blockMsg,
          payload: { reason: preHook.reason, by: preHook.by },
        });
        throw new Error(blockMsg);
      }

      throwIfAborted(signal);

      const baseSys = systemPrompt || `You are ${model.displayName} invoked as a peer consultant (${role}). Be crisp, concrete, and accurate.`;
      const res = await this.adapters.invoke({
        modelId: model.id,
        systemPrompt: baseSys,
        memorySummary,
        messages: [{ role: 'user', content: prompt }],
        role,
        rules,
        signal,
        workspacePath: resolvedWorkspacePath,
        sandboxMode: resolvedSandboxMode,
        sessionId,
        runId,
      });

      this._finishRunRecord(runId, {
        status: 'completed',
        summary: res.content,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        cachedTokens: res.cachedTokens,
        costUsd: res.costUsd,
        durationMs: res.durationMs,
      });
      runFinished = true;

      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'model_call_end',
        modelId: model.id,
        actor: model.id,
        summary: `${model.id} replied (${res.mode}, ${res.cacheHitRate}% cache hit, $${res.costUsd.toFixed(5)})`,
        payload: { content: res.content, mode: res.mode, cacheHitRate: res.cacheHitRate, durationMs: res.durationMs },
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        cachedTokens: res.cachedTokens,
        costUsd: res.costUsd,
      });

      await this.kernel.runHook('post_model_call', { sessionId, runId, model, cacheHitRate: res.cacheHitRate, turnIndex: 1 });

      return {
        runId,
        modelId: model.id,
        modelDisplayName: model.displayName,
        routingReason: reason,
        ...res,
      };
    } catch (err) {
      if (!runFinished && runId) {
        const isAbort = err?.name === 'AbortError' || signal?.aborted;
        const status = isAbort ? 'aborted' : 'failed';
        const message = err?.message || String(err);
        this._finishRunRecord(runId, {
          status,
          summary: message,
          errorMessage: message,
          durationMs: Date.now() - startedAt,
        });
        this.trajectory.append({
          sessionId,
          runId,
          eventType: isAbort ? 'model_call_aborted' : 'model_call_failed',
          modelId: model.id,
          actor: model.id,
          summary: `${model.id} ${status}: ${message.slice(0, 140)}`,
          payload: { error: message, status },
        });
      }
      throw err;
    } finally {
      this._settleBudget(reservationId);
    }
  }

  /**
   * Spawn a sub-agent explicitly pinned to a chosen model, role, workspace mode, and sandbox tier.
   */
  async invokeSubagent({
    sessionId,
    parentRunId = null,
    role = 'coder',
    modelId = null,
    prompt,
    workspaceMode = null,
    sandboxMode = null,
    strategy = 'balanced',
    signal = null,
    workspacePath = null,
    memorySummary = '',
  }) {
    throwIfAborted(signal);
    const session = this._getSession(sessionId);
    const profile = this.registry.getProfile(role);
    const { model, reason } = this.router.selectModel({
      explicitModelId: modelId,
      role,
      strategy,
    });

    const resolvedWorkspaceMode = workspaceMode || profile?.workspaceMode || 'inherit';
    const resolvedSandboxMode = sandboxMode || profile?.sandboxMode || session.sandbox_mode || 'workspace-write';
    const resolvedWorkspacePath = workspacePath || session.workspace_path;

    const startedAt = Date.now();
    let reservationId = null;
    let runId = null;
    let runFinished = false;

    try {
      ({ reservationId } = this._reserveBudget(session, model, prompt));
      runId = this._createRunRecord({
        sessionId,
        parentRunId,
        role,
        modelId: model.id,
        workspaceMode: resolvedWorkspaceMode,
        sandboxMode: resolvedSandboxMode,
        taskPrompt: prompt,
        workspacePath: resolvedWorkspacePath,
      });

      const preHook = await this.kernel.runHook('pre_subagent', {
        sessionId,
        parentRunId,
        runId,
        role,
        model,
        workspaceMode: resolvedWorkspaceMode,
        sandboxMode: resolvedSandboxMode,
        prompt,
      });
      if (preHook?.blocked) {
        const blockMsg = `Sub-agent blocked by plugin ${preHook.by}: ${preHook.reason}`;
        this._finishRunRecord(runId, {
          status: 'blocked',
          summary: blockMsg,
          errorMessage: preHook.reason || blockMsg,
          durationMs: Date.now() - startedAt,
        });
        runFinished = true;
        throw new Error(blockMsg);
      }

      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'subagent_spawned',
        modelId: model.id,
        actor: parentRunId ? `run:${parentRunId}` : 'orchestrator',
        summary: `Spawned sub-agent [${role}] using ${model.id} (workspace=${resolvedWorkspaceMode}, sandbox=${resolvedSandboxMode})`,
        payload: {
          role,
          modelId: model.id,
          routingReason: reason,
          workspaceMode: resolvedWorkspaceMode,
          sandboxMode: resolvedSandboxMode,
          prompt,
        },
      });

      throwIfAborted(signal);

      const rules = this.configImporter.listRules();
      const baseSys = profile?.systemPrompt || `You are a specialized "${role}" sub-agent running in ${resolvedSandboxMode} sandbox.`;
      const res = await this.adapters.invoke({
        modelId: model.id,
        systemPrompt: baseSys,
        memorySummary,
        messages: [{ role: 'user', content: prompt }],
        role,
        rules,
        signal,
        workspacePath: resolvedWorkspacePath,
        sandboxMode: resolvedSandboxMode,
        sessionId,
        runId,
      });

      this._finishRunRecord(runId, {
        status: 'completed',
        summary: res.content,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        cachedTokens: res.cachedTokens,
        costUsd: res.costUsd,
        durationMs: res.durationMs,
      });
      runFinished = true;

      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'subagent_completed',
        modelId: model.id,
        actor: `subagent:${role}`,
        summary: `Sub-agent [${role}] (${model.id}) completed in ${res.durationMs}ms · $${res.costUsd.toFixed(5)}`,
        payload: {
          role,
          modelId: model.id,
          mode: res.mode,
          content: res.content,
          cacheHitRate: res.cacheHitRate,
          durationMs: res.durationMs,
        },
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        cachedTokens: res.cachedTokens,
        costUsd: res.costUsd,
      });

      await this.kernel.runHook('post_subagent', { sessionId, runId, role, model, result: res });

      return {
        runId,
        parentRunId,
        role,
        modelId: model.id,
        modelDisplayName: model.displayName,
        routingReason: reason,
        workspaceMode: resolvedWorkspaceMode,
        sandboxMode: resolvedSandboxMode,
        ...res,
      };
    } catch (err) {
      if (!runFinished && runId) {
        const isAbort = err?.name === 'AbortError' || signal?.aborted;
        const status = isAbort ? 'aborted' : 'failed';
        const message = err?.message || String(err);
        this._finishRunRecord(runId, {
          status,
          summary: message,
          errorMessage: message,
          durationMs: Date.now() - startedAt,
        });
        this.trajectory.append({
          sessionId,
          runId,
          eventType: isAbort ? 'subagent_aborted' : 'subagent_failed',
          modelId: model.id,
          actor: `subagent:${role}`,
          summary: `Sub-agent [${role}] (${model.id}) ${status}: ${message.slice(0, 140)}`,
          payload: { role, modelId: model.id, error: message, status },
        });
      }
      throw err;
    } finally {
      this._settleBudget(reservationId);
    }
  }

  /**
   * Parallel multi-model fan-out with bounded concurrency and atomic budget reservations.
   */
  async parallelFanout({
    sessionId,
    parentRunId = null,
    tasks = [],
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    signal = null,
    workspacePath = null,
    memorySummary = '',
  }) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error('parallelFanout requires a non-empty tasks array');
    }

    const session = this._getSession(sessionId);
    const parentWorkspacePath = workspacePath || session.workspace_path;
    const parentSandbox = session.sandbox_mode || 'read-only';
    const limit = Math.min(Math.max(Math.floor(Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY), 1), 16);

    this.trajectory.append({
      sessionId,
      runId: parentRunId,
      eventType: 'parallel_fanout_start',
      actor: 'coordinator',
      summary: `Launching ${tasks.length} parallel sub-agents (maxConcurrency=${limit}) across [${tasks.map((t) => t.modelId || t.model || t.role).join(', ')}]`,
      payload: { count: tasks.length, maxConcurrency: limit, tasks },
    });

    const settled = await runWithConcurrency(tasks, limit, (t) => {
      const taskWorkspacePath = (
        typeof t.workspacePath === 'string' &&
        t.workspacePath.trim() &&
        isPathInsideWorkspace(parentWorkspacePath, t.workspacePath)
      )
        ? t.workspacePath
        : parentWorkspacePath;
      const clampedSandboxMode = minSandboxMode(parentSandbox, t.sandboxMode || 'workspace-write');

      return this.invokeSubagent({
        sessionId,
        parentRunId,
        role: t.role || 'worker',
        modelId: t.modelId || t.model || null,
        prompt: t.prompt,
        workspaceMode: t.workspaceMode || 'branch',
        sandboxMode: clampedSandboxMode,
        strategy: t.strategy || 'balanced',
        signal,
        workspacePath: taskWorkspacePath,
        memorySummary: t.memorySummary || memorySummary,
      });
    });

    const results = settled.map((s, idx) => {
      if (s.status === 'fulfilled') {
        return { ok: true, ...s.value };
      }
      const task = tasks[idx] || {};
      return {
        ok: false,
        role: task.role || 'worker',
        modelId: task.modelId || task.model || null,
        task,
        error: s.reason?.message || 'Unknown error',
      };
    });

    const totalCostUsd = results.reduce((sum, r) => sum + (r.costUsd || 0), 0);
    this.trajectory.append({
      sessionId,
      runId: parentRunId,
      eventType: 'parallel_fanout_end',
      actor: 'coordinator',
      summary: `Parallel fan-out finished: ${results.filter((r) => r.ok).length}/${results.length} succeeded · $${totalCostUsd.toFixed(5)}`,
      payload: { succeeded: results.filter((r) => r.ok).length, total: results.length, totalCostUsd },
    });

    return { count: results.length, totalCostUsd, results };
  }

  /**
   * Multi-model debate & consensus synthesis:
   *  Step 1: Multiple distinct models independently analyze the problem with bounded concurrency.
   *  Step 2: A designated Judge model synthesizes the strongest consensus plan
   *          (skipped if 100% of Round-1 participants failed).
   */
  async debateSynthesize({
    sessionId,
    parentRunId = null,
    question,
    models = null,
    judgeModelId = null,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    signal = null,
    workspacePath = null,
    memorySummary = '',
  }) {
    throwIfAborted(signal);
    this._getSession(sessionId);

    const participantIds = Array.isArray(models) && models.length >= 2
      ? models
      : ['openai/codex-gpt-5', 'anthropic/claude-sonnet-4.6', 'deepseek/deepseek-v4-reasoner', 'xai/grok-4.7-build'];
    const judgeId = judgeModelId || 'google/gemini-pro';

    this.trajectory.append({
      sessionId,
      runId: parentRunId,
      eventType: 'debate_started',
      actor: 'coordinator',
      summary: `Multi-model debate started (${participantIds.length} models → judge: ${judgeId})`,
      payload: { question, participantIds, judgeId },
    });

    const round1 = await this.parallelFanout({
      sessionId,
      parentRunId,
      maxConcurrency,
      signal,
      workspacePath,
      memorySummary,
      tasks: participantIds.map((mId) => ({
        role: 'reviewer',
        modelId: mId,
        workspaceMode: 'inherit',
        sandboxMode: 'read-only',
        prompt: `Provide your independent engineering proposal, key trade-offs, and risks for:\n${question}`,
      })),
    });

    const succeeded = round1.results.filter((r) => r.ok);
    if (succeeded.length === 0) {
      const failureSummary = `All ${round1.results.length} debate participants failed; skipped judge synthesis (${judgeId}).`;
      const errors = round1.results.map((r) => ({ modelId: r.modelId, role: r.role, error: r.error }));
      const verdict = {
        ok: false,
        skipped: true,
        role: 'judge',
        modelId: judgeId,
        content: failureSummary,
        errors,
        costUsd: 0,
      };
      this.trajectory.append({
        sessionId,
        runId: parentRunId,
        eventType: 'debate_failed',
        modelId: judgeId,
        actor: 'coordinator',
        summary: failureSummary,
        payload: { participantCount: participantIds.length, errors },
      });
      return {
        ok: false,
        question,
        participants: round1.results,
        verdict,
        totalCostUsd: Number((round1.totalCostUsd || 0).toFixed(6)),
      };
    }

    const proposalsText = round1.results
      .map((r, i) => `### Proposal ${i + 1} (${r.modelId || 'error'})\n${r.ok ? r.content : `ERROR: ${r.error}`}`)
      .join('\n\n');

    const verdict = await this.invokeSubagent({
      sessionId,
      parentRunId,
      role: 'judge',
      modelId: judgeId,
      workspaceMode: 'inherit',
      sandboxMode: 'read-only',
      signal,
      workspacePath,
      memorySummary,
      prompt: `You are the Chief Judge. Compare the following peer model proposals for "${question}", highlight agreements & conflicts, and produce the single best unified recommendation:\n\n${proposalsText}`,
    });

    this.trajectory.append({
      sessionId,
      runId: parentRunId,
      eventType: 'debate_synthesized',
      modelId: verdict.modelId,
      actor: 'judge',
      summary: `Consensus verdict synthesized by ${verdict.modelId}`,
      payload: { judgeModelId: verdict.modelId, participantCount: participantIds.length },
    });

    return {
      question,
      participants: round1.results,
      verdict,
      totalCostUsd: Number(((round1.totalCostUsd || 0) + (verdict.costUsd || 0)).toFixed(6)),
    };
  }

  /**
   * AI-chan Group Chat Theater Mode:
   * Multi-round collaborative banter / debate where each participating model speaks
   * in character, responds to previous speakers, and a Judge synthesizes conclusions.
   */
  async runTheater({ sessionId, topic, cast = null, rounds = 2, judgeModelId = null, signal = null, workspacePath = null }) {
    const session = this._getSession(sessionId);
    const topicText = String(topic || '').trim();
    if (!topicText) throw new Error('Theater topic must be a non-empty string');

    const selectedCast = Array.isArray(cast) && cast.length >= 2
      ? cast
      : [
          { name: '鲸鱼娘', modelId: 'deepseek/deepseek-v4', persona: '理性省钱学霸，喜欢提缓存命中与性价比' },
          { name: '克劳德大小姐', modelId: 'anthropic/claude-opus-4.7', persona: '优雅傲娇架构师，重视安全与长期可维护性' },
          { name: '白龙娘', modelId: 'openai/codex-gpt-5', persona: '干练工程师，关注最小 diff 与落地效率' },
          { name: '格洛克小恶魔', modelId: 'xai/grok-4.7-build', persona: '毒舌犀利审查官，爱挑刺并强调先规划再动手' },
        ];
    const totalRounds = Math.min(Math.max(Number(rounds) || 2, 1), 4);
    const judgeId = judgeModelId || 'google/gemini-pro';
    const resolvedWorkspacePath = workspacePath || session.workspace_path;
    const transcript = [];
    const rules = this.configImporter.listRules();
    let totalCostUsd = 0;

    this.trajectory.append({
      sessionId,
      eventType: 'theater_started',
      actor: 'theater',
      summary: `AI 娘群聊剧场开演：「${topicText.slice(0, 60)}」 (${selectedCast.length} 位参演, ${totalRounds} 回合)`,
      payload: { topic: topicText, cast: selectedCast, rounds: totalRounds, judgeId },
    });

    for (let r = 1; r <= totalRounds; r++) {
      for (const member of selectedCast) {
        throwIfAborted(signal);
        const freshSession = this._getSession(sessionId);
        const memberModel = this.registry.getModel(member.modelId) || this.router.selectModel({ role: 'reviewer' }).model;
        const recent = transcript.slice(-4).map((t) => `${t.speaker} (${t.modelId}): ${String(t.content ?? '').slice(0, 220)}`).join('\n');
        const prompt =
          r === 1
            ? `话题：「${topicText}」。请你以「${member.name}」的口吻（${member.persona || '保持鲜明特色'}）发表你的第一轮看法，并 @ 一位队友提问或互动，控制在 120 字内。`
            : `话题：「${topicText}」。这是第 ${r} 回合圆桌讨论。刚才大家说：\n${recent}\n请你以「${member.name}」的口吻回应队友的观点，提出补充、反驳或折中方案，控制在 120 字内。`;

        const startedAt = Date.now();
        let reservationId = null;
        let runId = null;
        let runFinished = false;

        try {
          ({ reservationId } = this._reserveBudget(freshSession, memberModel, prompt));
          runId = this._createRunRecord({
            sessionId,
            role: 'theater',
            modelId: memberModel.id,
            workspaceMode: 'inherit',
            sandboxMode: 'read-only',
            taskPrompt: prompt,
            workspacePath: resolvedWorkspacePath,
          });
          const res = await this.adapters.invoke({
            modelId: memberModel.id,
            role: 'reviewer',
            systemPrompt: `You are "${member.name}" in an energetic Chinese developer roundtable chat. Stay concise, witty, technically sharp, and cite trade-offs.`,
            messages: [{ role: 'user', content: prompt }],
            rules,
            signal,
            workspacePath: resolvedWorkspacePath,
            sandboxMode: 'read-only',
            sessionId,
            runId,
          });

          this._finishRunRecord(runId, {
            status: 'completed',
            summary: res.content,
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            cachedTokens: res.cachedTokens,
            costUsd: res.costUsd,
            durationMs: res.durationMs,
          });
          runFinished = true;

          totalCostUsd += res.costUsd || 0;
          const turn = {
            round: r,
            speaker: member.name,
            modelId: memberModel.id,
            mode: res.mode,
            content: res.content,
            costUsd: res.costUsd,
            durationMs: res.durationMs,
          };
          transcript.push(turn);

          this.trajectory.append({
            sessionId,
            runId,
            eventType: 'theater_turn',
            modelId: memberModel.id,
            actor: member.name,
            summary: `[R${r}] ${member.name} (${memberModel.id}) 发言`,
            payload: turn,
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            cachedTokens: res.cachedTokens,
            costUsd: res.costUsd,
          });
        } catch (err) {
          if (!runFinished && runId) {
            const isAbort = err?.name === 'AbortError' || signal?.aborted;
            const status = isAbort ? 'aborted' : 'failed';
            const message = err?.message || String(err);
            this._finishRunRecord(runId, {
              status,
              summary: message,
              errorMessage: message,
              durationMs: Date.now() - startedAt,
            });
            this.trajectory.append({
              sessionId,
              runId,
              eventType: isAbort ? 'theater_turn_aborted' : 'theater_turn_failed',
              modelId: memberModel.id,
              actor: member.name,
              summary: `[R${r}] ${member.name} (${memberModel.id}) ${status}: ${message.slice(0, 120)}`,
              payload: { round: r, speaker: member.name, error: message, status },
            });
          }
          throw err;
        } finally {
          this._settleBudget(reservationId);
        }
      }
    }

    // Final Judge synthesis
    const summaryText = transcript.map((t) => `[R${t.round}] ${t.speaker} (${t.modelId}): ${t.content}`).join('\n\n');
    const verdict = await this.invokeSubagent({
      sessionId,
      role: 'judge',
      modelId: judgeId,
      workspaceMode: 'inherit',
      sandboxMode: 'read-only',
      signal,
      workspacePath: resolvedWorkspacePath,
      prompt: `请对以下 AI 娘圆桌讨论话题「${topicText}」做简洁有力的最终裁决与落地建议：\n\n${summaryText}`,
    });
    totalCostUsd += verdict.costUsd || 0;

    // Save theater script as an Artifact
    const artifactMd = [
      `# 🎭 AI 娘群聊剧场纪要：${topicText}`,
      '',
      ...transcript.map((t) => `### [R${t.round}] ${t.speaker} · \`${t.modelId}\`\n${t.content}`),
      '',
      `## ⚖️ 最终裁决 · \`${verdict.modelId}\``,
      verdict.content,
    ].join('\n\n');

    const artId = `art_${crypto.randomUUID().slice(0, 10)}`;
    this.db.raw.prepare(`
      INSERT INTO artifacts (id, session_id, title, kind, content, created_by_model, created_at)
      VALUES (?, ?, ?, 'markdown', ?, ?, ?)
    `).run(artId, sessionId, `剧场纪要: ${topicText.slice(0, 42)}`, artifactMd, verdict.modelId, new Date().toISOString());

    return {
      topic: topicText,
      rounds: totalRounds,
      cast: selectedCast,
      transcript,
      verdict,
      artifactId: artId,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };
  }

  /**
   * Live cross-model handoff preserving compacted context into run_messages.
   */
  async handoff({ sessionId, fromRunId = null, fromModelId, toModelId, reason = '', summary = '' }) {
    this._getSession(sessionId);
    const { model: target } = this.router.selectModel({ explicitModelId: toModelId, role: 'orchestrator' });
    const resolvedFromRegistry = this.registry.getModel(toModelId);
    const resolvedBridge = String(toModelId || '').startsWith('bridge/') && target?.isBridge ? target : null;
    if (!resolvedFromRegistry && !resolvedBridge) {
      throw new Error(`Target handoff model not found: ${toModelId}`);
    }
    const finalTarget = resolvedFromRegistry || resolvedBridge;

    const now = new Date().toISOString();
    this.db.raw.prepare('UPDATE sessions SET root_model_id = ?, updated_at = ? WHERE id = ?')
      .run(finalTarget.id, now, sessionId);

    const handoffContent = [
      `[Handoff] ${fromModelId || 'current'} → ${finalTarget.id}`,
      reason ? `Reason: ${reason}` : null,
      summary ? `Preserved Context:\n${summary}` : null,
    ].filter(Boolean).join('\n');

    this.db.raw.prepare(`
      INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at)
      VALUES (?, 'system', ?, ?, ?, ?)
    `).run(
      sessionId,
      finalTarget.id,
      handoffContent,
      JSON.stringify({ event: 'model_handoff', fromRunId, fromModelId: fromModelId || null, toModelId: finalTarget.id, reason }),
      now
    );

    this.trajectory.append({
      sessionId,
      runId: fromRunId,
      eventType: 'model_handoff',
      modelId: finalTarget.id,
      actor: fromModelId || 'orchestrator',
      summary: `Handoff ${fromModelId || 'current'} → ${finalTarget.id} (${reason || 'context preserved'})`,
      payload: { fromModelId, toModelId: finalTarget.id, reason, summary },
    });

    return { sessionId, fromModelId, toModelId: finalTarget.id, reason, preservedSummary: summary };
  }
}
