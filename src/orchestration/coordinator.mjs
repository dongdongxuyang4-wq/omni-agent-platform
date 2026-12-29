import crypto from 'node:crypto';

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
    const s = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    return s;
  }

  _createRunRecord({ sessionId, parentRunId = null, role, modelId, workspaceMode, sandboxMode, taskPrompt }) {
    const id = `run_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO agent_runs (
        id, session_id, parent_run_id, role, model_id, workspace_mode, sandbox_mode,
        task_prompt, status, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
    `).run(id, sessionId, parentRunId, role, modelId, workspaceMode, sandboxMode, taskPrompt, now);
    return id;
  }

  _finishRunRecord(runId, { status = 'completed', summary = '', inputTokens = 0, outputTokens = 0, cachedTokens = 0, costUsd = 0, durationMs = 0 }) {
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      UPDATE agent_runs SET
        status = ?, result_summary = ?, input_tokens = ?, output_tokens = ?,
        cached_tokens = ?, cost_usd = ?, duration_ms = ?, finished_at = ?
      WHERE id = ?
    `).run(status, summary.slice(0, 2000), inputTokens, outputTokens, cachedTokens, costUsd, durationMs, now, runId);
  }

  /**
   * Direct model-to-model peer call (e.g. Claude asks DeepSeek-Reasoner or Codex asks Grok-4.7).
   */
  async callModel({ sessionId, parentRunId = null, callerModelId = 'user', targetModelId, prompt, systemPrompt = '', role = 'consultant' }) {
    const session = this._getSession(sessionId);
    const { model, reason } = this.router.selectModel({ explicitModelId: targetModelId, role });

    const budgetCheck = this.budget.checkBudget(session, model);
    if (!budgetCheck.ok) {
      throw new Error(budgetCheck.message);
    }

    const rules = this.configImporter.listRules();
    const runId = this._createRunRecord({
      sessionId,
      parentRunId,
      role,
      modelId: model.id,
      workspaceMode: 'inherit',
      sandboxMode: 'read-only',
      taskPrompt: prompt,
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

    await this.kernel.runHook('pre_model_call', { sessionId, runId, model, prompt, role });

    const res = await this.adapters.invoke({
      modelId: model.id,
      systemPrompt: systemPrompt || `You are ${model.displayName} invoked as a peer consultant (${role}). Be crisp, concrete, and accurate.`,
      messages: [{ role: 'user', content: prompt }],
      role,
      rules,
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
  }) {
    const session = this._getSession(sessionId);
    const profile = this.registry.getProfile(role);
    const { model, reason } = this.router.selectModel({
      explicitModelId: modelId,
      role,
      strategy,
    });

    const resolvedWorkspaceMode = workspaceMode || profile?.workspaceMode || 'inherit';
    const resolvedSandboxMode = sandboxMode || profile?.sandboxMode || session.sandbox_mode || 'workspace-write';

    const budgetCheck = this.budget.checkBudget(session, model);
    if (!budgetCheck.ok) {
      throw new Error(budgetCheck.message);
    }

    const runId = this._createRunRecord({
      sessionId,
      parentRunId,
      role,
      modelId: model.id,
      workspaceMode: resolvedWorkspaceMode,
      sandboxMode: resolvedSandboxMode,
      taskPrompt: prompt,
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
    if (preHook.blocked) {
      this._finishRunRecord(runId, { status: 'blocked', summary: preHook.reason });
      throw new Error(`Sub-agent blocked by plugin ${preHook.by}: ${preHook.reason}`);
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

    const rules = this.configImporter.listRules();
    const res = await this.adapters.invoke({
      modelId: model.id,
      systemPrompt: profile?.systemPrompt || `You are a specialized "${role}" sub-agent running in ${resolvedSandboxMode} sandbox.`,
      messages: [{ role: 'user', content: prompt }],
      role,
      rules,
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
  }

  /**
   * Parallel multi-model fan-out (Grok Build + Antigravity style parallel sub-agents).
   */
  async parallelFanout({ sessionId, parentRunId = null, tasks = [] }) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error('parallelFanout requires a non-empty tasks array');
    }

    this.trajectory.append({
      sessionId,
      runId: parentRunId,
      eventType: 'parallel_fanout_start',
      actor: 'coordinator',
      summary: `Launching ${tasks.length} parallel sub-agents across [${tasks.map((t) => t.modelId || t.model || t.role).join(', ')}]`,
      payload: { count: tasks.length, tasks },
    });

    const settled = await Promise.allSettled(
      tasks.map((t) =>
        this.invokeSubagent({
          sessionId,
          parentRunId,
          role: t.role || 'worker',
          modelId: t.modelId || t.model || null,
          prompt: t.prompt,
          workspaceMode: t.workspaceMode || 'branch',
          sandboxMode: t.sandboxMode || 'workspace-write',
          strategy: t.strategy || 'balanced',
        })
      )
    );

    const results = settled.map((s, idx) =>
      s.status === 'fulfilled'
        ? { ok: true, ...s.value }
        : { ok: false, task: tasks[idx], error: s.reason?.message || 'Unknown error' }
    );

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
   *  Step 1: Multiple distinct models independently analyze the problem in parallel.
   *  Step 2: A designated Judge model synthesizes the strongest consensus plan.
   */
  async debateSynthesize({ sessionId, parentRunId = null, question, models = null, judgeModelId = null }) {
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
      tasks: participantIds.map((mId) => ({
        role: 'reviewer',
        modelId: mId,
        workspaceMode: 'inherit',
        sandboxMode: 'read-only',
        prompt: `Provide your independent engineering proposal, key trade-offs, and risks for:\n${question}`,
      })),
    });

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
  async runTheater({ sessionId, topic, cast = null, rounds = 2, judgeModelId = null }) {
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
    const transcript = [];
    const rules = this.configImporter.listRules();
    let totalCostUsd = 0;

    this.trajectory.append({
      sessionId,
      eventType: 'theater_started',
      actor: 'theater',
      summary: `AI 娘群聊剧场开演：「${topic.slice(0, 60)}」 (${selectedCast.length} 位参演, ${totalRounds} 回合)`,
      payload: { topic, cast: selectedCast, rounds: totalRounds, judgeId },
    });

    for (let r = 1; r <= totalRounds; r++) {
      for (const member of selectedCast) {
        const recent = transcript.slice(-4).map((t) => `${t.speaker} (${t.modelId}): ${t.content.slice(0, 220)}`).join('\n');
        const prompt =
          r === 1
            ? `话题：「${topic}」。请你以「${member.name}」的口吻（${member.persona || '保持鲜明特色'}）发表你的第一轮看法，并 @ 一位队友提问或互动，控制在 120 字内。`
            : `话题：「${topic}」。这是第 ${r} 回合圆桌讨论。刚才大家说：\n${recent}\n请你以「${member.name}」的口吻回应队友的观点，提出补充、反驳或折中方案，控制在 120 字内。`;

        const runId = this._createRunRecord({
          sessionId,
          role: 'theater',
          modelId: member.modelId,
          workspaceMode: 'inherit',
          sandboxMode: 'read-only',
          taskPrompt: prompt,
        });

        const res = await this.adapters.invoke({
          modelId: member.modelId,
          role: 'reviewer',
          systemPrompt: `You are "${member.name}" in an energetic Chinese developer roundtable chat. Stay concise, witty, technically sharp, and cite trade-offs.`,
          messages: [{ role: 'user', content: prompt }],
          rules,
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

        totalCostUsd += res.costUsd || 0;
        const turn = {
          round: r,
          speaker: member.name,
          modelId: member.modelId,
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
          modelId: member.modelId,
          actor: member.name,
          summary: `[R${r}] ${member.name} (${member.modelId}) 发言`,
          payload: turn,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          cachedTokens: res.cachedTokens,
          costUsd: res.costUsd,
        });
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
      prompt: `请对以下 AI 娘圆桌讨论话题「${topic}」做简洁有力的最终裁决与落地建议：\n\n${summaryText}`,
    });
    totalCostUsd += verdict.costUsd || 0;

    // Save theater script as an Artifact
    const artifactMd = [
      `# 🎭 AI 娘群聊剧场纪要：${topic}`,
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
    `).run(artId, sessionId, `剧场纪要: ${topic.slice(0, 42)}`, artifactMd, verdict.modelId, new Date().toISOString());

    return {
      topic,
      rounds: totalRounds,
      cast: selectedCast,
      transcript,
      verdict,
      artifactId: artId,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };
  }

  /**
   * Live cross-model handoff preserving compacted context.
   */
  async handoff({ sessionId, fromRunId = null, fromModelId, toModelId, reason = '', summary = '' }) {
    const target = this.registry.getModel(toModelId);
    if (!target) throw new Error(`Target handoff model not found: ${toModelId}`);

    this.db.raw.prepare('UPDATE sessions SET root_model_id = ?, updated_at = ? WHERE id = ?')
      .run(target.id, new Date().toISOString(), sessionId);

    this.trajectory.append({
      sessionId,
      runId: fromRunId,
      eventType: 'model_handoff',
      modelId: target.id,
      actor: fromModelId || 'orchestrator',
      summary: `Handoff ${fromModelId || 'current'} → ${target.id} (${reason || 'context preserved'})`,
      payload: { fromModelId, toModelId: target.id, reason, summary },
    });

    return { sessionId, fromModelId, toModelId: target.id, reason, preservedSummary: summary };
  }
}
