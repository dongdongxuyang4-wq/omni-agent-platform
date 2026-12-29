import crypto from 'node:crypto';
import path from 'node:path';

/**
 * Main OmniAgent Execution Engine.
 * Ties together all 5 platforms' best workflows:
 *  - Plan-First review & approval gate (Grok Build)
 *  - Auto workspace checkpointing before execution (Grok Build)
 *  - Multi-model sub-agent delegation with explicit model routing (OmniAgent core)
 *  - Append-only trajectory logging & fork/replay (DeepSeek Harness)
 *  - Granular sandbox & balanced approval policy (Codex)
 *  - Visual artifacts & context-compaction handoff (Antigravity + anti-Claude-Code-degradation)
 */
export class AgentEngine {
  constructor({ db, kernel, trajectory, sandbox, checkpoints, contextManager, budget, registry, router, adapters, coordinator, configImporter, workspaceManager = null, tools = null }) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
    this.sandbox = sandbox;
    this.checkpoints = checkpoints;
    this.contextManager = contextManager;
    this.budget = budget;
    this.registry = registry;
    this.router = router;
    this.adapters = adapters;
    this.coordinator = coordinator;
    this.configImporter = configImporter;
    this.workspaceManager = workspaceManager;
    this.tools = tools;
    this.activeControllers = new Map(); // sessionId -> AbortController
  }

  abortSession(sessionId) {
    const ctrl = this.activeControllers.get(sessionId);
    if (!ctrl) return { aborted: false, reason: 'No active run for this session' };
    ctrl.abort();
    this.activeControllers.delete(sessionId);
    this.db.raw.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?')
      .run('aborted', new Date().toISOString(), sessionId);
    this.trajectory.append({
      sessionId,
      eventType: 'run_aborted',
      actor: 'user',
      summary: 'Active execution aborted by user',
      payload: {},
    });
    return { aborted: true, sessionId };
  }

  /**
   * Run a true multi-step ReAct tool-calling loop for a model/sub-agent.
   * Executes real workspace tools (`list_files`, `grep_search`, `read_file`, etc.)
   * and supports `AbortSignal`, sandbox enforcement, and structured tool trace recording.
   */
  async runReActLoop({ sessionId, runId, modelId, prompt, systemPrompt = '', workspacePath, sandboxMode, approvalPolicy, signal, maxSteps = 5, rules = [] }) {
    const toolTrace = [];
    const messages = [{ role: 'user', content: prompt }];
    const availableTools = this.tools ? this.tools.list() : [];
    let totalIn = 0;
    let totalOut = 0;
    let totalCached = 0;
    let totalCost = 0;
    let lastContent = '';

    // Proactive real workspace grounding when tools are available (so even simulated mode inspects real files!)
    if (this.tools) {
      const scanRes = await this.tools.execute('list_files', { dir: '.' }, {
        kernel: this.kernel,
        sessionId,
        runId,
        modelId,
        workspacePath,
        sandboxMode,
        approvalPolicy,
        signal,
      });
      toolTrace.push({ step: 0, tool: 'list_files', args: { dir: '.' }, resultPreview: JSON.stringify(scanRes).slice(0, 400) });
      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'tool_call',
        modelId,
        actor: 'react-loop',
        summary: `Tool list_files(.) returned ${scanRes.entries?.length ?? 0} entries`,
        payload: { tool: 'list_files', args: { dir: '.' }, resultCount: scanRes.entries?.length ?? 0 },
      });
      if (scanRes.entries?.length) {
        const fileList = scanRes.entries.slice(0, 20).map((e) => `${e.type === 'dir' ? '[D]' : '[F]'} ${e.name}`).join(', ');
        messages.push({ role: 'user', content: `[Workspace Context] Top-level entries: ${fileList}` });
      }
    }

    for (let step = 1; step <= maxSteps; step++) {
      if (signal?.aborted) {
        const err = new Error('Execution aborted by user');
        err.name = 'AbortError';
        throw err;
      }

      const res = await this.adapters.invoke({
        modelId,
        systemPrompt,
        messages,
        role: 'orchestrator',
        rules,
        tools: availableTools,
        signal,
        workspacePath,
        sandboxMode,
        sessionId,
        runId,
      });

      totalIn += res.inputTokens || 0;
      totalOut += res.outputTokens || 0;
      totalCached += res.cachedTokens || 0;
      totalCost += res.costUsd || 0;
      lastContent = res.content || lastContent;

      if (!res.toolCalls || res.toolCalls.length === 0) {
        break;
      }

      for (const tc of res.toolCalls) {
        const toolResult = this.tools
          ? await this.tools.execute(tc.name, tc.args || {}, {
              kernel: this.kernel,
              sessionId,
              runId,
              modelId,
              workspacePath,
              sandboxMode,
              approvalPolicy,
              signal,
            })
          : { error: 'Tool registry unavailable' };

        toolTrace.push({
          step,
          tool: tc.name,
          args: tc.args,
          resultPreview: JSON.stringify(toolResult).slice(0, 500),
        });

        this.trajectory.append({
          sessionId,
          runId,
          eventType: 'tool_call',
          modelId,
          actor: modelId,
          summary: `ReAct step #${step}: ${tc.name}(${JSON.stringify(tc.args || {}).slice(0, 80)})`,
          payload: { step, tool: tc.name, args: tc.args, result: toolResult },
        });

        messages.push({
          role: 'assistant',
          content: `[Called tool ${tc.name} with args ${JSON.stringify(tc.args || {})}]`,
        });
        messages.push({
          role: 'user',
          content: `[Tool Result for ${tc.name}]\n${JSON.stringify(toolResult).slice(0, 4000)}`,
        });
      }
    }

    return {
      content: lastContent,
      toolTrace,
      inputTokens: totalIn,
      outputTokens: totalOut,
      cachedTokens: totalCached,
      costUsd: totalCost,
    };
  }

  createSession({
    title = 'New Multi-Model Session',
    rootModelId = 'anthropic/claude-opus-4.7',
    profileId = 'profile-orchestrator',
    sandboxMode = 'workspace-write',
    workspaceMode = 'inherit',
    workspacePath = process.cwd(),
    approvalPolicy = 'balanced',
    planFirst = false,
    budgetUsd = 2.0,
  } = {}) {
    const id = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const resolvedModel = this.registry.getModel(rootModelId)?.id || 'anthropic/claude-opus-4.7';

    this.db.raw.prepare(`
      INSERT INTO sessions (
        id, title, status, root_model_id, profile_id, sandbox_mode, workspace_mode,
        workspace_path, approval_policy, plan_first, plan_status, budget_usd,
        created_at, updated_at
      ) VALUES (?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, 'none', ?, ?, ?)
    `).run(
      id,
      title,
      resolvedModel,
      profileId,
      sandboxMode,
      workspaceMode,
      path.resolve(workspacePath),
      approvalPolicy,
      planFirst ? 1 : 0,
      Number(budgetUsd || 2.0),
      now,
      now
    );

    this.trajectory.append({
      sessionId: id,
      eventType: 'session_created',
      modelId: resolvedModel,
      actor: 'system',
      summary: `Session "${title}" created · root=${resolvedModel} · sandbox=${sandboxMode} · planFirst=${Boolean(planFirst)}`,
      payload: { rootModelId: resolvedModel, sandboxMode, workspaceMode, approvalPolicy, planFirst, budgetUsd },
    });

    return this.getSession(id);
  }

  listSessions() {
    return this.db.raw.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 100').all().map(hydrateSession);
  }

  getSession(sessionId) {
    const row = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!row) return null;
    const session = hydrateSession(row);
    const runs = this.db.raw.prepare('SELECT * FROM agent_runs WHERE session_id = ? ORDER BY started_at ASC').all(sessionId).map(hydrateRun);
    const artifacts = this.db.raw.prepare('SELECT * FROM artifacts WHERE session_id = ? ORDER BY created_at DESC').all(sessionId).map(hydrateArtifact);
    const checkpoints = this.checkpoints.list(sessionId);
    const pendingApprovals = this.sandbox.listApprovals({ sessionId, status: 'pending' });
    const cacheHitRate = session.totalInputTokens > 0
      ? Number(((session.cachedInputTokens / session.totalInputTokens) * 100).toFixed(1))
      : 0;
    return { ...session, cacheHitRate, runs, artifacts, checkpoints, pendingApprovals };
  }

  /**
   * Execute a multi-model orchestrated task in a session.
   * Supports explicit per-role sub-agent model overrides via `subagentModels`.
   */
  async executeTask({
    sessionId,
    prompt,
    rootModelId = null,
    subagentModels = {},
    workflow = 'orchestrated', // 'single' | 'orchestrated' | 'debate'
    planFirst = null,
    strategy = 'balanced',
    createCheckpoint = true,
  }) {
    const sessionRow = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!sessionRow) throw new Error(`Session not found: ${sessionId}`);

    const activeRootModelId = rootModelId || sessionRow.root_model_id;
    const rootModel = this.registry.getModel(activeRootModelId) || this.router.selectModel({ role: 'orchestrator', strategy }).model;

    const shouldPlanFirst = planFirst !== null ? Boolean(planFirst) : Boolean(sessionRow.plan_first);

    this.db.raw.prepare('UPDATE sessions SET status = ?, root_model_id = ?, updated_at = ? WHERE id = ?')
      .run('running', rootModel.id, new Date().toISOString(), sessionId);

    this.trajectory.append({
      sessionId,
      eventType: 'user_prompt',
      modelId: rootModel.id,
      actor: 'user',
      summary: prompt.slice(0, 140),
      payload: { prompt, workflow, subagentModels, rootModelId: rootModel.id, planFirst: shouldPlanFirst },
    });

    const preRun = await this.kernel.runHook('pre_run', { sessionId, prompt, rootModel, workflow, subagentModels });
    if (preRun.blocked) {
      this.db.raw.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('blocked', sessionId);
      throw new Error(`Run blocked by plugin ${preRun.by}: ${preRun.reason}`);
    }

    // 1. Plan-First Gate (Grok Build strength!)
    if (shouldPlanFirst && sessionRow.plan_status !== 'approved') {
      const plan = {
        goal: prompt,
        rootModelId: rootModel.id,
        workflow,
        steps: [
          {
            index: 1,
            role: 'explorer',
            modelId: subagentModels.explorer || this.router.selectModel({ role: 'explorer', strategy }).model.id,
            action: 'Survey repository structure, relevant files, and project rules (read-only sandbox).',
          },
          {
            index: 2,
            role: 'coder',
            modelId: subagentModels.coder || this.router.selectModel({ role: 'coder', strategy }).model.id,
            action: 'Implement surgical changes inside isolated branch workspace with checkpoint safety.',
          },
          {
            index: 3,
            role: 'reviewer',
            modelId: subagentModels.reviewer || this.router.selectModel({ role: 'reviewer', strategy }).model.id,
            action: 'Run independent cross-model security, edge-case, and architecture audit.',
          },
          {
            index: 4,
            role: 'orchestrator',
            modelId: rootModel.id,
            action: 'Synthesize final deliverable, update artifact report, and record trajectory.',
          },
        ],
        createdAt: new Date().toISOString(),
      };

      this.db.raw.prepare('UPDATE sessions SET status = ?, plan_status = ?, plan_json = ?, updated_at = ? WHERE id = ?')
        .run('awaiting_plan', 'pending', JSON.stringify(plan), new Date().toISOString(), sessionId);

      this.trajectory.append({
        sessionId,
        eventType: 'plan_proposed',
        modelId: rootModel.id,
        actor: 'planner',
        summary: `Plan-First proposal awaiting user approval (${plan.steps.length} steps across multi-model sub-agents)`,
        payload: plan,
      });

      await this.kernel.runHook('on_plan', { sessionId, plan });
      return { status: 'awaiting_plan', sessionId, plan, session: this.getSession(sessionId) };
    }

    // 2. Capture pre-execution checkpoint (Grok Build strength!)
    let checkpoint = null;
    if (createCheckpoint) {
      checkpoint = this.checkpoints.capture({
        sessionId,
        label: `pre-run-${Date.now().toString().slice(-5)}`,
        description: `Before: ${prompt.slice(0, 60)}`,
        workspacePath: sessionRow.workspace_path,
      });
    }

    // 3. Check context utilization & auto-compact if > threshold (prevents Claude Code degradation!)
    const historyEvents = this.trajectory.list(sessionId, { limit: 200 });
    const historyTokens = this.contextManager.estimateTokens(historyEvents.map((e) => e.summary).join('\n'));
    const compactCheck = this.contextManager.shouldCompact({
      currentTokens: historyTokens,
      contextWindow: rootModel.contextWindow,
      threshold: 0.48,
    });
    let compactionInfo = null;
    if (compactCheck.needed) {
      compactionInfo = this.contextManager.compactMessages(
        historyEvents.map((e) => ({ role: e.actor === 'user' ? 'user' : 'assistant', content: e.summary })),
        { keepLast: 8 }
      );
      if (compactionInfo.compacted) {
        this.db.raw.prepare('UPDATE sessions SET compaction_count = compaction_count + 1 WHERE id = ?').run(sessionId);
        this.trajectory.append({
          sessionId,
          eventType: 'context_compacted',
          actor: 'context-manager',
          summary: `Auto-compacted ${compactionInfo.compactedCount} events (saved ~${compactionInfo.savedTokens} tokens; prevented mid-context degradation)`,
          payload: { savedTokens: compactionInfo.savedTokens, ratio: compactCheck.ratio },
        });
        await this.kernel.runHook('on_compact', { sessionId, compactionInfo });
      }
    }

    const updatedRatio = Math.min(0.95, Number(((historyTokens / Math.max(rootModel.contextWindow, 1)) * 1.2).toFixed(3)));
    this.db.raw.prepare('UPDATE sessions SET context_used_ratio = ? WHERE id = ?').run(updatedRatio, sessionId);

    // 4. Execute selected workflow
    let output;
    if (workflow === 'single') {
      output = await this.coordinator.callModel({
        sessionId,
        callerModelId: 'user',
        targetModelId: rootModel.id,
        prompt,
        role: 'orchestrator',
      });
    } else if (workflow === 'debate') {
      const debateModels = Array.isArray(subagentModels.debate) && subagentModels.debate.length >= 2
        ? subagentModels.debate
        : ['openai/codex-gpt-5', 'anthropic/claude-sonnet-4.6', 'deepseek/deepseek-v4-reasoner', 'xai/grok-4.7-build'];
      output = await this.coordinator.debateSynthesize({
        sessionId,
        question: prompt,
        models: debateModels,
        judgeModelId: rootModel.id,
      });
    } else {
      // Orchestrated multi-model pipeline:
      // Stage A: Fast Explorer + Deep Debugger run in parallel on distinct models
      const explorerModelId = subagentModels.explorer || this.router.selectModel({ role: 'explorer', strategy }).model.id;
      const coderModelId = subagentModels.coder || this.router.selectModel({ role: 'coder', strategy }).model.id;
      const reviewerModelId = subagentModels.reviewer || this.router.selectModel({ role: 'reviewer', strategy }).model.id;

      const rootRunId = this.coordinator._createRunRecord({
        sessionId,
        role: 'orchestrator',
        modelId: rootModel.id,
        workspaceMode: sessionRow.workspace_mode,
        sandboxMode: sessionRow.sandbox_mode,
        taskPrompt: prompt,
      });

      const fanout = await this.coordinator.parallelFanout({
        sessionId,
        parentRunId: rootRunId,
        tasks: [
          {
            role: 'explorer',
            modelId: explorerModelId,
            workspaceMode: 'inherit',
            sandboxMode: 'read-only',
            prompt: `Survey workspace context and extract relevant files & constraints for: ${prompt}`,
          },
          {
            role: 'coder',
            modelId: coderModelId,
            workspaceMode: 'branch',
            sandboxMode: 'workspace-write',
            prompt: `Design and implement minimal surgical solution for: ${prompt}`,
          },
        ],
      });

      const combinedWork = fanout.results
        .map((r) => `## Sub-Agent [${r.role}] · ${r.modelId}\n${r.ok ? r.content : r.error}`)
        .join('\n\n');

      // Stage B: Independent cross-model reviewer audits Coder's output
      const review = await this.coordinator.invokeSubagent({
        sessionId,
        parentRunId: rootRunId,
        role: 'reviewer',
        modelId: reviewerModelId,
        workspaceMode: 'inherit',
        sandboxMode: 'read-only',
        prompt: `Audit the multi-agent work below for security, bugs, and edge cases:\n\n${combinedWork}`,
      });

      // Stage C: Root orchestrator synthesizes final response
      const rules = this.configImporter.listRules();
      const synth = await this.adapters.invoke({
        modelId: rootModel.id,
        role: 'orchestrator',
        systemPrompt: 'You are the Lead Orchestrator synthesizing multi-model sub-agent outputs into a crisp, actionable final report.',
        messages: [
          {
            role: 'user',
            content: `Original Task: ${prompt}\n\n${combinedWork}\n\n## Independent Review · ${review.modelId}\n${review.content}\n\nSynthesize the final result clearly in Chinese/English matching the user language.`,
          },
        ],
        rules,
      });

      this.coordinator._finishRunRecord(rootRunId, {
        status: 'completed',
        summary: synth.content,
        inputTokens: synth.inputTokens,
        outputTokens: synth.outputTokens,
        cachedTokens: synth.cachedTokens,
        costUsd: synth.costUsd,
        durationMs: synth.durationMs,
      });

      this.trajectory.append({
        sessionId,
        runId: rootRunId,
        eventType: 'orchestration_synthesized',
        modelId: rootModel.id,
        actor: 'orchestrator',
        summary: `Lead Orchestrator (${rootModel.id}) synthesized final output from 3 sub-agents`,
        payload: { content: synth.content, cacheHitRate: synth.cacheHitRate, mode: synth.mode },
        inputTokens: synth.inputTokens,
        outputTokens: synth.outputTokens,
        cachedTokens: synth.cachedTokens,
        costUsd: synth.costUsd,
      });

      // Save Antigravity-style Artifact report!
      const artifactContent = [
        `# Multi-Model Orchestration Report`,
        ``,
        `- **Lead Orchestrator**: \`${rootModel.id}\``,
        `- **Explorer Sub-Agent**: \`${explorerModelId}\` (read-only / inherit)`,
        `- **Coder Sub-Agent**: \`${coderModelId}\` (workspace-write / branch)`,
        `- **Reviewer Sub-Agent**: \`${reviewerModelId}\` (read-only / inherit)`,
        checkpoint ? `- **Checkpoint**: \`${checkpoint.id}\` (${checkpoint.fileCount} files)` : '',
        ``,
        `## Task`,
        prompt,
        ``,
        combinedWork,
        ``,
        `## Reviewer Audit · \`${review.modelId}\``,
        review.content,
        ``,
        `## Final Synthesis · \`${rootModel.id}\``,
        synth.content,
      ].filter((l) => l !== '').join('\n');

      const artifactId = `art_${crypto.randomUUID().slice(0, 10)}`;
      this.db.raw.prepare(`
        INSERT INTO artifacts (id, session_id, title, kind, content, created_by_model, created_at)
        VALUES (?, ?, ?, 'markdown', ?, ?, ?)
      `).run(artifactId, sessionId, `Report: ${prompt.slice(0, 48)}`, artifactContent, rootModel.id, new Date().toISOString());

      output = {
        rootRunId,
        rootModelId: rootModel.id,
        subagents: [...fanout.results, review],
        synthesis: synth,
        artifactId,
        artifactContent,
      };
    }

    this.db.raw.prepare('UPDATE sessions SET status = ?, plan_status = ?, updated_at = ? WHERE id = ?')
      .run('completed', shouldPlanFirst ? 'completed' : 'none', new Date().toISOString(), sessionId);

    await this.kernel.runHook('post_run', { sessionId, prompt, workflow, output });

    return {
      status: 'completed',
      sessionId,
      workflow,
      checkpoint,
      compaction: compactionInfo,
      output,
      session: this.getSession(sessionId),
    };
  }

  async approvePlan(sessionId, { approved = true, comment = '', updatedSteps = null } = {}) {
    const row = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!row) throw new Error(`Session not found: ${sessionId}`);
    if (!row.plan_json) throw new Error('No pending plan for this session');

    const plan = JSON.parse(row.plan_json);
    if (updatedSteps) plan.steps = updatedSteps;
    plan.comment = comment;

    if (!approved) {
      this.db.raw.prepare('UPDATE sessions SET status = ?, plan_status = ?, plan_json = ?, updated_at = ? WHERE id = ?')
        .run('idle', 'rejected', JSON.stringify(plan), new Date().toISOString(), sessionId);
      this.trajectory.append({
        sessionId,
        eventType: 'plan_rejected',
        actor: 'user',
        summary: `Plan rejected${comment ? `: ${comment}` : ''}`,
        payload: { comment },
      });
      return { status: 'rejected', session: this.getSession(sessionId) };
    }

    this.db.raw.prepare('UPDATE sessions SET status = ?, plan_status = ?, plan_json = ?, updated_at = ? WHERE id = ?')
      .run('running', 'approved', JSON.stringify(plan), new Date().toISOString(), sessionId);

    this.trajectory.append({
      sessionId,
      eventType: 'plan_approved',
      actor: 'user',
      summary: `Plan approved${comment ? ` (${comment})` : ''} — executing multi-model steps`,
      payload: { comment, steps: plan.steps },
    });

    const subagentModels = {};
    for (const s of plan.steps || []) {
      if (s.role && s.modelId) subagentModels[s.role] = s.modelId;
    }

    return await this.executeTask({
      sessionId,
      prompt: plan.goal,
      rootModelId: plan.rootModelId,
      subagentModels,
      workflow: plan.workflow || 'orchestrated',
      planFirst: true,
    });
  }
}

function hydrateSession(r) {
  let pendingDiff = null;
  if (r.pending_diff_json) {
    try { pendingDiff = JSON.parse(r.pending_diff_json); } catch {}
  }
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    parentSessionId: r.parent_session_id,
    forkFromEventId: r.fork_from_event_id,
    rootModelId: r.root_model_id,
    profileId: r.profile_id,
    sandboxMode: r.sandbox_mode,
    workspaceMode: r.workspace_mode,
    workspacePath: r.workspace_path,
    isolatedWorkspace: r.isolated_workspace || null,
    pendingDiff,
    systemPrompt: r.system_prompt || '',
    approvalPolicy: r.approval_policy,
    planFirst: Boolean(r.plan_first),
    planStatus: r.plan_status,
    plan: r.plan_json ? JSON.parse(r.plan_json) : null,
    budgetUsd: r.budget_usd,
    spentUsd: r.spent_usd,
    totalInputTokens: r.total_input_tokens,
    totalOutputTokens: r.total_output_tokens,
    cachedInputTokens: r.cached_input_tokens,
    contextUsedRatio: r.context_used_ratio,
    compactionCount: r.compaction_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function hydrateRun(r) {
  return {
    id: r.id,
    sessionId: r.session_id,
    parentRunId: r.parent_run_id,
    role: r.role,
    modelId: r.model_id,
    workspaceMode: r.workspace_mode,
    sandboxMode: r.sandbox_mode,
    taskPrompt: r.task_prompt,
    status: r.status,
    resultSummary: r.result_summary,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cachedTokens: r.cached_tokens,
    costUsd: r.cost_usd,
    durationMs: r.duration_ms,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

function hydrateArtifact(r) {
  return {
    id: r.id,
    sessionId: r.session_id,
    title: r.title,
    kind: r.kind,
    content: r.content,
    createdByModel: r.created_by_model,
    createdAt: r.created_at,
  };
}
