import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { minSandboxMode } from '../core/sandbox.mjs';

const RECALLED_MEMORY_TAG_RE = /<\/?recalled_memory\b[^>]*>/gi;

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function isDefaultPlanOrder(steps) {
  if (!Array.isArray(steps) || steps.length !== 4) return false;
  const roles = steps.map((s) => s?.role);
  return roles[0] === 'explorer' && roles[1] === 'coder' && roles[2] === 'reviewer' && roles[3] === 'orchestrator';
}

function formatUntrustedMemorySection(memoryBlock) {
  const cleaned = String(memoryBlock || '').replace(RECALLED_MEMORY_TAG_RE, '').trim();
  if (!cleaned) return '';
  return `<recalled_memory trust="untrusted_reference_data">\n${cleaned}\n</recalled_memory>`;
}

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
  constructor({ db, kernel, trajectory, sandbox, checkpoints, contextManager, budget, registry, router, adapters, coordinator, configImporter, workspaceManager = null, tools = null, knowledge = null, memory = null }) {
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
    this.knowledge = knowledge;
    this.memory = memory;
    this.activeControllers = new Map(); // sessionId -> Set<AbortController>
  }

  appendTraj(payload) {
    if (!payload?.sessionId) return;
    this.trajectory.append(payload);
  }

  _getKnowledge() {
    return this.knowledge || this.kernel?.get?.('knowledge') || null;
  }

  _getMemory() {
    return this.memory || this.kernel?.get?.('memory') || null;
  }

  _buildMemoryContextBlock(prompt, { maxChars = 1200, topK = 4 } = {}) {
    const mem = this._getMemory();
    if (!mem || typeof mem.formatMemoryBlock !== 'function') return '';
    try {
      const block = mem.formatMemoryBlock(String(prompt ?? ''), { maxChars, topK });
      return typeof block === 'string' ? block.trim() : '';
    } catch {
      return '';
    }
  }

  _acquireController(sessionId, externalSignal = null, { allowConcurrent = false } = {}) {
    const ctrl = new AbortController();
    const onExternalAbort = () => {
      if (!ctrl.signal.aborted) ctrl.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    if (!sessionId) {
      const release = () => {
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      };
      return { ctrl, release };
    }

    let set = this.activeControllers.get(sessionId);
    if (!allowConcurrent && set && set.size > 0) {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      throw new Error(`Session "${sessionId}" already has an active execution running. Wait for completion or abort it first.`);
    }
    if (!set) {
      set = new Set();
      this.activeControllers.set(sessionId, set);
    }
    set.add(ctrl);

    const release = () => {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      const currentSet = this.activeControllers.get(sessionId);
      if (currentSet) {
        currentSet.delete(ctrl);
        if (currentSet.size === 0) {
          this.activeControllers.delete(sessionId);
        }
      }
    };

    return { ctrl, release };
  }

  abortSession(sessionId) {
    const ctrls = this.activeControllers.get(sessionId);
    if (!ctrls || ctrls.size === 0) return { aborted: false, reason: 'No active run for this session' };
    for (const ctrl of ctrls) {
      if (!ctrl.signal.aborted) ctrl.abort();
    }
    this.db.raw.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?')
      .run('aborted', new Date().toISOString(), sessionId);
    this.appendTraj({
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
   * with AbortSignal, budget guardrails, cycle detection, native tool messages,
   * and final synthesis when hitting step limits.
   */
  async runReActLoop({
    sessionId,
    runId = null,
    modelId,
    prompt,
    systemPrompt = '',
    workspacePath,
    sandboxMode = 'workspace-write',
    approvalPolicy = 'balanced',
    signal = null,
    maxSteps = 6,
    rules = [],
    allowConcurrent = false,
  }) {
    const clampedMaxSteps = Math.min(Math.max(Math.floor(Number(maxSteps) || 6), 1), 20);
    const { ctrl, release } = this._acquireController(sessionId, signal, {
      allowConcurrent: Boolean(allowConcurrent || runId),
    });
    const effectiveSignal = ctrl.signal;

    const toolTrace = [];
    const availableTools = this.tools ? this.tools.list() : [];
    const seenToolCalls = new Map();
    let totalIn = 0;
    let totalOut = 0;
    let totalCached = 0;
    let totalCost = 0;
    let lastContent = '';
    let endedWithToolCalls = false;
    let cycleBroken = false;
    let hitStepLimit = false;

    const checkAbort = () => {
      if (effectiveSignal.aborted) {
        const err = new Error('Execution aborted by user');
        err.name = 'AbortError';
        throw err;
      }
    };

    const checkStepBudget = () => {
      if (!sessionId || !this.budget) return;
      const row = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
      if (!row) return;
      const model = this.registry.getModel(modelId);
      const check = this.budget.checkBudget(row, model);
      if (!check.ok) {
        throw new Error(check.message);
      }
    };

    const persistStepUsage = (stepLabel, res) => {
      this.appendTraj({
        sessionId,
        runId,
        eventType: 'react_step',
        modelId,
        actor: modelId,
        summary: `ReAct ${stepLabel}: ${(res.toolCalls?.length || 0)} tool call(s), $${(res.costUsd || 0).toFixed(5)}`,
        payload: {
          step: stepLabel,
          mode: res.mode,
          toolCallCount: res.toolCalls?.length || 0,
          cacheHitRate: res.cacheHitRate,
          durationMs: res.durationMs,
        },
        inputTokens: res.inputTokens || 0,
        outputTokens: res.outputTokens || 0,
        cachedTokens: res.cachedTokens || 0,
        costUsd: res.costUsd || 0,
      });
    };

    try {
      checkAbort();

      const longTermMemoryBlock = this._buildMemoryContextBlock(prompt, { maxChars: 1200, topK: 4 });
      const memorySummary = formatUntrustedMemorySection(longTermMemoryBlock);

      // Proactive real workspace grounding merged into initial user message (avoids consecutive user messages)
      let initialUserContent = String(prompt ?? '');
      if (this.tools) {
        let scanRes;
        try {
          scanRes = await this.tools.execute('list_files', { dir: '.' }, {
            kernel: this.kernel,
            knowledge: this._getKnowledge(),
            memory: this._getMemory(),
            sessionId,
            runId,
            modelId,
            workspacePath,
            sandboxMode,
            approvalPolicy,
            signal: effectiveSignal,
          });
        } catch (err) {
          scanRes = { ok: false, error: err?.message || String(err) };
        }
        toolTrace.push({ step: 0, tool: 'list_files', args: { dir: '.' }, resultPreview: JSON.stringify(scanRes).slice(0, 400) });
        this.appendTraj({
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
          initialUserContent = `${initialUserContent}\n\n[Workspace Context] Top-level entries: ${fileList}`;
        }
      }

      const messages = [{ role: 'user', content: initialUserContent }];

      for (let step = 1; step <= clampedMaxSteps; step++) {
        checkAbort();
        checkStepBudget();

        const res = await this.adapters.invoke({
          modelId,
          systemPrompt,
          memorySummary,
          messages,
          role: 'orchestrator',
          rules,
          tools: availableTools,
          signal: effectiveSignal,
          workspacePath,
          sandboxMode,
          sessionId,
          runId,
        });

        totalIn += res.inputTokens || 0;
        totalOut += res.outputTokens || 0;
        totalCached += res.cachedTokens || 0;
        totalCost += res.costUsd || 0;
        if (res.content) lastContent = res.content;

        persistStepUsage(`step #${step}`, res);

        const toolCalls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
        if (toolCalls.length === 0) {
          endedWithToolCalls = false;
          break;
        }

        endedWithToolCalls = true;
        if (step === clampedMaxSteps) hitStepLimit = true;

        const normalizedCalls = toolCalls.map((tc, idx) => ({
          id: tc.id || `call_${step}_${idx}`,
          name: tc.name,
          args: tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args) ? tc.args : {},
        }));

        // Native structured assistant turn containing all tool calls once
        messages.push({
          role: 'assistant',
          content: res.content || '',
          tool_calls: normalizedCalls,
        });

        for (const tc of normalizedCalls) {
          if (cycleBroken) {
            toolTrace.push({
              step,
              tool: tc.name,
              args: tc.args,
              resultPreview: '{"warning":"Cycle break: skipped remaining tool call in turn"}',
            });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({
                warning: `Cycle break: skipped "${tc.name}" because an earlier call in this turn triggered cycle detection. Provide your final answer now.`,
              }),
            });
            continue;
          }

          checkAbort();

          const signature = `${tc.name}:${stableStringify(tc.args)}`;
          const priorCount = seenToolCalls.get(signature) || 0;

          if (priorCount >= 2) {
            cycleBroken = true;
            this.appendTraj({
              sessionId,
              runId,
              eventType: 'react_cycle_break',
              modelId,
              actor: 'react-loop',
              summary: `Cycle detected: stopped repeating ${tc.name} after ${priorCount} identical calls`,
              payload: { step, tool: tc.name, args: tc.args, repeatCount: priorCount + 1 },
            });
            toolTrace.push({
              step,
              tool: tc.name,
              args: tc.args,
              resultPreview: '{"warning":"Cycle break: identical tool call repeated too many times"}',
            });
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({
                warning: `Cycle break: "${tc.name}" was already called repeatedly with identical arguments. Provide your final answer now.`,
              }),
            });
            continue;
          }

          let toolResult;
          if (priorCount === 1) {
            seenToolCalls.set(signature, priorCount + 1);
            toolResult = {
              warning: `Duplicate tool call detected for "${tc.name}" with identical arguments. Try a different approach or synthesize your answer.`,
            };
            this.appendTraj({
              sessionId,
              runId,
              eventType: 'react_cycle_detected',
              modelId,
              actor: 'react-loop',
              summary: `Cycle warning at step #${step}: duplicate ${tc.name}`,
              payload: { step, tool: tc.name, args: tc.args },
            });
          } else {
            seenToolCalls.set(signature, 1);
            if (!this.tools) {
              toolResult = { error: 'Tool registry unavailable' };
            } else {
              try {
                toolResult = await this.tools.execute(tc.name, tc.args, {
                  kernel: this.kernel,
                  knowledge: this._getKnowledge(),
                  memory: this._getMemory(),
                  sessionId,
                  runId,
                  modelId,
                  workspacePath,
                  sandboxMode,
                  approvalPolicy,
                  signal: effectiveSignal,
                });
              } catch (err) {
                toolResult = { ok: false, error: err?.message || String(err) };
              }
            }
          }

          toolTrace.push({
            step,
            tool: tc.name,
            args: tc.args,
            resultPreview: JSON.stringify(toolResult).slice(0, 500),
          });

          this.appendTraj({
            sessionId,
            runId,
            eventType: 'tool_call',
            modelId,
            actor: modelId,
            summary: `ReAct step #${step}: ${tc.name}(${JSON.stringify(tc.args || {}).slice(0, 80)})`,
            payload: { step, tool: tc.name, args: tc.args, result: toolResult },
          });

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify(toolResult).slice(0, 4000),
          });

          if (toolResult?.awaitingApproval === true) {
            return {
              awaitingApproval: true,
              approval: toolResult.approval,
              pausedAtStep: step,
              content: lastContent || `Paused at step ${step} awaiting approval for tool "${tc.name}".`,
              toolTrace,
              inputTokens: totalIn,
              outputTokens: totalOut,
              cachedTokens: totalCached,
              costUsd: totalCost,
            };
          }

          if (toolResult?.blocked === true) {
            return {
              blocked: true,
              reason: toolResult.reason || toolResult.error || `Tool "${tc.name}" blocked by policy`,
              pausedAtStep: step,
              content: lastContent || `Stopped at step ${step}: tool "${tc.name}" was blocked (${toolResult.reason || toolResult.error || 'policy'}).`,
              toolTrace,
              inputTokens: totalIn,
              outputTokens: totalOut,
              cachedTokens: totalCached,
              costUsd: totalCost,
            };
          }
        }

        if (cycleBroken) break;
      }

      // Final synthesis turn if step limit hit or cycle broken right after tool calls
      if ((hitStepLimit || cycleBroken) && endedWithToolCalls) {
        checkAbort();
        checkStepBudget();
        messages.push({
          role: 'user',
          content: 'Provide a concise final summary and answer using all tool results gathered above. Do not call any more tools.',
        });
        const synthRes = await this.adapters.invoke({
          modelId,
          systemPrompt,
          memorySummary,
          messages,
          role: 'orchestrator',
          rules,
          tools: [],
          signal: effectiveSignal,
          workspacePath,
          sandboxMode,
          sessionId,
          runId,
        });
        totalIn += synthRes.inputTokens || 0;
        totalOut += synthRes.outputTokens || 0;
        totalCached += synthRes.cachedTokens || 0;
        totalCost += synthRes.costUsd || 0;
        lastContent = synthRes.content || lastContent;
        persistStepUsage('final-synthesis', synthRes);
      }

      return {
        content: lastContent,
        toolTrace,
        cycleBroken,
        hitStepLimit,
        inputTokens: totalIn,
        outputTokens: totalOut,
        cachedTokens: totalCached,
        costUsd: totalCost,
      };
    } finally {
      release();
    }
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
    systemPrompt = '',
  } = {}) {
    const id = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const resolvedModel = this.registry.getModel(rootModelId)?.id || 'anthropic/claude-opus-4.7';

    this.db.raw.prepare(`
      INSERT INTO sessions (
        id, title, status, root_model_id, profile_id, sandbox_mode, workspace_mode,
        workspace_path, approval_policy, plan_first, plan_status, budget_usd,
        system_prompt, created_at, updated_at
      ) VALUES (?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, 'none', ?, ?, ?, ?)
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
      String(systemPrompt || ''),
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
    signal = null,
    maxConcurrency = 4,
    resumeFromPlan = false,
  }) {
    const sessionRow = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!sessionRow) throw new Error(`Session not found: ${sessionId}`);

    const { ctrl, release } = this._acquireController(sessionId, signal, { allowConcurrent: false });
    const effectiveSignal = ctrl.signal;
    const sessionSandbox = sessionRow.sandbox_mode || 'read-only';

    let branchInfo = null;
    let rootRunId = null;
    let runFinished = false;
    let blockedByPlugin = false;

    try {
      if (effectiveSignal.aborted) {
        const abortErr = new Error('Execution aborted by user');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const activeRootModelId = rootModelId || sessionRow.root_model_id;
      const rootModel = this.registry.getModel(activeRootModelId) || this.router.selectModel({ role: 'orchestrator', strategy }).model;
      const shouldPlanFirst = planFirst !== null ? Boolean(planFirst) : Boolean(sessionRow.plan_first);

      if (!resumeFromPlan) {
        this.trajectory.append({
          sessionId,
          eventType: 'user_prompt',
          modelId: rootModel.id,
          actor: 'user',
          summary: String(prompt ?? '').slice(0, 140),
          payload: { prompt, workflow, subagentModels, rootModelId: rootModel.id, planFirst: shouldPlanFirst },
        });

        const preRun = await this.kernel.runHook('pre_run', { sessionId, prompt, rootModel, workflow, subagentModels });
        if (preRun?.blocked) {
          blockedByPlugin = true;
          this.db.raw.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?')
            .run('blocked', new Date().toISOString(), sessionId);
          throw new Error(`Run blocked by plugin ${preRun.by}: ${preRun.reason}`);
        }
      }

      // 1. Plan-First Gate (Grok Build strength!) — do NOT mark session 'running' yet
      if (shouldPlanFirst && !(resumeFromPlan && sessionRow.plan_status === 'approved')) {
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

        this.db.raw.prepare('UPDATE sessions SET status = ?, root_model_id = ?, plan_status = ?, plan_json = ?, updated_at = ? WHERE id = ?')
          .run('awaiting_plan', rootModel.id, 'pending', JSON.stringify(plan), new Date().toISOString(), sessionId);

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

      // Now commit status = 'running'; clear stale plan_json when planFirst is false
      if (!shouldPlanFirst) {
        this.db.raw.prepare('UPDATE sessions SET status = ?, root_model_id = ?, plan_status = ?, plan_json = NULL, updated_at = ? WHERE id = ?')
          .run('running', rootModel.id, 'none', new Date().toISOString(), sessionId);
      } else {
        this.db.raw.prepare('UPDATE sessions SET status = ?, root_model_id = ?, updated_at = ? WHERE id = ?')
          .run('running', rootModel.id, new Date().toISOString(), sessionId);
      }

      // 2. Wire real branch workspace isolation when workspaceMode === 'branch' and directory exists
      let activeWorkspacePath = sessionRow.workspace_path;
      if (
        sessionRow.workspace_mode === 'branch' &&
        this.workspaceManager &&
        sessionRow.workspace_path &&
        fs.existsSync(sessionRow.workspace_path)
      ) {
        try {
          if (fs.statSync(sessionRow.workspace_path).isDirectory()) {
            branchInfo = this.workspaceManager.prepareWorkspace({
              sessionId,
              runId: `run_${crypto.randomUUID().slice(0, 8)}`,
              basePath: sessionRow.workspace_path,
              workspaceMode: 'branch',
            });
            activeWorkspacePath = branchInfo.activePath;
            this.db.raw.prepare('UPDATE sessions SET isolated_workspace = ? WHERE id = ?')
              .run(activeWorkspacePath, sessionId);
          }
        } catch {
          branchInfo = null;
          activeWorkspacePath = sessionRow.workspace_path;
        }
      }

      // 3. Capture pre-execution checkpoint (Grok Build strength!)
      let checkpoint = null;
      if (createCheckpoint) {
        checkpoint = this.checkpoints.capture({
          sessionId,
          label: `pre-run-${Date.now().toString().slice(-5)}`,
          description: `Before: ${String(prompt ?? '').slice(0, 60)}`,
          workspacePath: activeWorkspacePath,
        });
      }

      // 4. Check context utilization & auto-compact if > threshold (prevents Claude Code degradation!)
      const historyEvents = this.trajectory.list(sessionId, { limit: 200 });
      const historyTokens = this.contextManager.estimateTokens(historyEvents.map((e) => e.summary).join('\n'));
      const compactCheck = this.contextManager.shouldCompact({
        currentTokens: historyTokens,
        contextWindow: rootModel.contextWindow,
        threshold: 0.48,
      });
      let compactionInfo = null;
      let memorySummary = '';
      if (compactCheck.needed) {
        compactionInfo = this.contextManager.compactMessages(
          historyEvents.map((e) => ({ role: e.actor === 'user' ? 'user' : 'assistant', content: e.summary })),
          { keepLast: 8 }
        );
        if (compactionInfo.compacted) {
          memorySummary = compactionInfo.summary || '';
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

      // Load approved plan steps if resuming from Plan-First
      const approvedPlan = resumeFromPlan ? safeJsonParse(sessionRow.plan_json, null) : null;
      const planSteps = Array.isArray(approvedPlan?.steps) && approvedPlan.steps.length > 0 ? approvedPlan.steps : null;

      // Inject compact persistent cross-session long-term memory block wrapped as untrusted reference data
      const longTermMemoryBlock = this._buildMemoryContextBlock(prompt, { maxChars: 1200, topK: 4 });
      const framedMemoryBlock = formatUntrustedMemorySection(longTermMemoryBlock);
      const effectiveMemorySummary = [memorySummary, framedMemoryBlock].filter(Boolean).join('\n\n');

      // 5. Execute selected workflow
      let output;
      if (workflow === 'single') {
        output = await this.coordinator.callModel({
          sessionId,
          callerModelId: 'user',
          targetModelId: rootModel.id,
          prompt,
          systemPrompt: sessionRow.system_prompt || '',
          role: 'orchestrator',
          signal: effectiveSignal,
          workspacePath: activeWorkspacePath,
          sandboxMode: sessionSandbox,
          memorySummary: effectiveMemorySummary,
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
          maxConcurrency,
          signal: effectiveSignal,
          workspacePath: activeWorkspacePath,
          memorySummary: effectiveMemorySummary,
        });
      } else {
        // Orchestrated multi-model pipeline
        rootRunId = this.coordinator._createRunRecord({
          sessionId,
          role: 'orchestrator',
          modelId: rootModel.id,
          workspaceMode: sessionRow.workspace_mode,
          sandboxMode: sessionRow.sandbox_mode,
          taskPrompt: prompt,
          workspacePath: activeWorkspacePath,
        });

        let subagentResults = [];
        let combinedWork = '';
        let review = null;
        let synthModelId = rootModel.id;
        let explorerModelId = subagentModels.explorer || this.router.selectModel({ role: 'explorer', strategy }).model.id;
        let coderModelId = subagentModels.coder || this.router.selectModel({ role: 'coder', strategy }).model.id;
        let reviewerModelId = subagentModels.reviewer || this.router.selectModel({ role: 'reviewer', strategy }).model.id;

        if (planSteps && !isDefaultPlanOrder(planSteps)) {
          // Honor custom approved plan order, added/removed roles, and model overrides
          const workerSteps = planSteps.filter((s) => s && s.role !== 'orchestrator');
          const orchStep = planSteps.find((s) => s && s.role === 'orchestrator');
          if (orchStep?.modelId && this.registry.getModel(orchStep.modelId)) {
            synthModelId = orchStep.modelId;
          }

          let runningContext = '';
          for (const step of workerSteps) {
            if (effectiveSignal.aborted) {
              const abortErr = new Error('Execution aborted by user');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const stepRole = step.role || 'worker';
            const stepModelId = step.modelId || subagentModels[stepRole] || this.router.selectModel({ role: stepRole, strategy }).model.id;
            const requestedStepSandbox = step.sandboxMode || (stepRole === 'coder' ? 'workspace-write' : 'read-only');
            const stepSandbox = minSandboxMode(sessionSandbox, requestedStepSandbox);
            const stepWorkspaceMode = step.workspaceMode || (stepRole === 'coder' ? sessionRow.workspace_mode : 'inherit');
            const stepPrompt = runningContext
              ? `${step.action || `Execute ${stepRole} step`} for: ${prompt}\n\nPrior step outputs:\n${runningContext}`
              : `${step.action || `Execute ${stepRole} step`} for: ${prompt}`;

            const res = await this.coordinator.invokeSubagent({
              sessionId,
              parentRunId: rootRunId,
              role: stepRole,
              modelId: stepModelId,
              workspaceMode: stepWorkspaceMode,
              sandboxMode: stepSandbox,
              prompt: stepPrompt,
              signal: effectiveSignal,
              workspacePath: activeWorkspacePath,
              memorySummary: effectiveMemorySummary,
            });
            subagentResults.push(res);
            runningContext += `\n\n## Sub-Agent [${res.role}] · ${res.modelId}\n${res.content}`;
            if (stepRole === 'reviewer') review = res;
            if (stepRole === 'explorer') explorerModelId = res.modelId;
            if (stepRole === 'coder') coderModelId = res.modelId;
            if (stepRole === 'reviewer') reviewerModelId = res.modelId;
          }
          combinedWork = runningContext.trim();
        } else {
          // Standard orchestrated pipeline (Explorer + Coder parallel -> Reviewer -> Orchestrator)
          const fanout = await this.coordinator.parallelFanout({
            sessionId,
            parentRunId: rootRunId,
            maxConcurrency,
            signal: effectiveSignal,
            workspacePath: activeWorkspacePath,
            memorySummary: effectiveMemorySummary,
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
                sandboxMode: minSandboxMode(sessionSandbox, 'workspace-write'),
                prompt: `Design and implement minimal surgical solution for: ${prompt}`,
              },
            ],
          });

          combinedWork = fanout.results
            .map((r) => `## Sub-Agent [${r.role}] · ${r.modelId}\n${r.ok ? r.content : r.error}`)
            .join('\n\n');

          // Stage B: Independent cross-model reviewer audits Coder's output
          review = await this.coordinator.invokeSubagent({
            sessionId,
            parentRunId: rootRunId,
            role: 'reviewer',
            modelId: reviewerModelId,
            workspaceMode: 'inherit',
            sandboxMode: 'read-only',
            signal: effectiveSignal,
            workspacePath: activeWorkspacePath,
            memorySummary: effectiveMemorySummary,
            prompt: `Audit the multi-agent work below for security, bugs, and edge cases:\n\n${combinedWork}`,
          });

          subagentResults = [...fanout.results, review];
        }

        // Budget guardrail before Stage C flagship synthesis
        const freshSession = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        const synthModel = this.registry.getModel(synthModelId) || rootModel;
        const synthBudgetCheck = this.budget.checkBudget(freshSession, synthModel);
        if (!synthBudgetCheck.ok) {
          throw new Error(synthBudgetCheck.message);
        }

        if (effectiveSignal.aborted) {
          const abortErr = new Error('Execution aborted by user');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        // Stage C: Root orchestrator synthesizes final response
        const rules = this.configImporter.listRules();
        const reviewSection = review ? `\n\n## Independent Review · ${review.modelId}\n${review.content}` : '';
        const synth = await this.adapters.invoke({
          modelId: synthModel.id,
          role: 'orchestrator',
          systemPrompt: 'You are the Lead Orchestrator synthesizing multi-model sub-agent outputs into a crisp, actionable final report.',
          memorySummary: effectiveMemorySummary,
          messages: [
            {
              role: 'user',
              content: `Original Task: ${prompt}\n\n${combinedWork}${reviewSection}\n\nSynthesize the final result clearly in Chinese/English matching the user language.`,
            },
          ],
          rules,
          signal: effectiveSignal,
          workspacePath: activeWorkspacePath,
          sandboxMode: sessionRow.sandbox_mode,
          sessionId,
          runId: rootRunId,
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
        runFinished = true;

        this.trajectory.append({
          sessionId,
          runId: rootRunId,
          eventType: 'orchestration_synthesized',
          modelId: synthModel.id,
          actor: 'orchestrator',
          summary: `Lead Orchestrator (${synthModel.id}) synthesized final output from ${subagentResults.length} sub-agent(s)`,
          payload: { content: synth.content, cacheHitRate: synth.cacheHitRate, mode: synth.mode },
          inputTokens: synth.inputTokens,
          outputTokens: synth.outputTokens,
          cachedTokens: synth.cachedTokens,
          costUsd: synth.costUsd,
        });

        // Save Antigravity-style Artifact report!
        const artifactLines = [
          `# Multi-Model Orchestration Report`,
          ``,
          `- **Lead Orchestrator**: \`${synthModel.id}\``,
          ...(planSteps && !isDefaultPlanOrder(planSteps)
            ? subagentResults.map((s) => `- **${s.role} Sub-Agent**: \`${s.modelId}\` (${s.sandboxMode || 'inherit'})`)
            : [
                `- **Explorer Sub-Agent**: \`${explorerModelId}\` (read-only / inherit)`,
                `- **Coder Sub-Agent**: \`${coderModelId}\` (workspace-write / branch)`,
                `- **Reviewer Sub-Agent**: \`${reviewerModelId}\` (read-only / inherit)`,
              ]),
          checkpoint ? `- **Checkpoint**: \`${checkpoint.id}\` (${checkpoint.fileCount} files)` : '',
          ``,
          `## Task`,
          prompt,
          ``,
          combinedWork,
          review ? `\n## Reviewer Audit · \`${review.modelId}\`\n${review.content}` : '',
          ``,
          `## Final Synthesis · \`${synthModel.id}\``,
          synth.content,
        ];
        const artifactContent = artifactLines.filter((l) => l !== '').join('\n');

        const artifactId = `art_${crypto.randomUUID().slice(0, 10)}`;
        this.db.raw.prepare(`
          INSERT INTO artifacts (id, session_id, title, kind, content, created_by_model, created_at)
          VALUES (?, ?, ?, 'markdown', ?, ?, ?)
        `).run(artifactId, sessionId, `Report: ${String(prompt ?? '').slice(0, 48)}`, artifactContent, synthModel.id, new Date().toISOString());

        output = {
          rootRunId,
          rootModelId: synthModel.id,
          subagents: subagentResults,
          synthesis: synth,
          artifactId,
          artifactContent,
        };
      }

      // Compute & persist isolated branch diff if branch workspace was prepared
      let pendingDiff = null;
      if (branchInfo?.isolated && this.workspaceManager) {
        try {
          pendingDiff = this.workspaceManager.computeDiff(branchInfo.baseline, branchInfo.activePath);
          this.db.raw.prepare('UPDATE sessions SET isolated_workspace = ?, pending_diff_json = ? WHERE id = ?')
            .run(branchInfo.activePath, JSON.stringify(pendingDiff), sessionId);
        } catch {
          pendingDiff = null;
        }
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
        pendingDiff,
        output,
        session: this.getSession(sessionId),
      };
    } catch (err) {
      const isAbort = err?.name === 'AbortError' || effectiveSignal.aborted;
      const failStatus = isAbort ? 'aborted' : 'failed';
      const errMsg = String(err?.message || err);

      if (rootRunId && !runFinished) {
        try {
          this.coordinator._finishRunRecord(rootRunId, {
            status: failStatus,
            summary: errMsg,
            errorMessage: errMsg,
          });
        } catch {
          // Best-effort cleanup
        }
      }

      if (branchInfo?.isolated && this.workspaceManager) {
        try {
          this.workspaceManager.discardBranch(branchInfo.activePath);
        } catch {
          // Best-effort cleanup
        }
        try {
          this.db.raw.prepare('UPDATE sessions SET isolated_workspace = NULL WHERE id = ?')
            .run(sessionId);
        } catch {
          // Best-effort cleanup
        }
      }

      if (!blockedByPlugin) {
        try {
          this.db.raw.prepare(`
            UPDATE sessions
            SET status = ?,
                plan_status = CASE WHEN plan_status = 'approved' THEN 'none' ELSE plan_status END,
                updated_at = ?
            WHERE id = ?
          `).run(failStatus, new Date().toISOString(), sessionId);
        } catch {
          // Best-effort cleanup
        }
        if (!isAbort) {
          try {
            this.trajectory.append({
              sessionId,
              runId: rootRunId,
              eventType: 'run_failed',
              actor: 'engine',
              summary: `Execution failed: ${errMsg.slice(0, 160)}`,
              payload: { error: errMsg, workflow },
            });
          } catch {
            // Best-effort logging
          }
        }
      }

      throw err;
    } finally {
      release();
    }
  }

  async approvePlan(sessionId, { approved = true, comment = '', updatedSteps = null } = {}) {
    const row = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!row) throw new Error(`Session not found: ${sessionId}`);
    if (!row.plan_json) throw new Error('No pending plan for this session');
    if (row.plan_status !== 'pending') {
      throw new Error(`Plan for session "${sessionId}" is already "${row.plan_status}" and cannot be replayed`);
    }

    const plan = safeJsonParse(row.plan_json, null);
    if (!plan || typeof plan !== 'object') {
      throw new Error(`Stored plan JSON for session "${sessionId}" is malformed`);
    }

    if (Array.isArray(updatedSteps) && updatedSteps.length > 0) {
      plan.steps = updatedSteps;
    }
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

    this.db.raw.prepare('UPDATE sessions SET plan_status = ?, plan_json = ?, updated_at = ? WHERE id = ?')
      .run('approved', JSON.stringify(plan), new Date().toISOString(), sessionId);

    this.trajectory.append({
      sessionId,
      eventType: 'plan_approved',
      actor: 'user',
      summary: `Plan approved${comment ? ` (${comment})` : ''} — executing multi-model steps`,
      payload: { comment, steps: plan.steps },
    });

    const subagentModels = {};
    let rootModelOverride = plan.rootModelId;
    for (const s of plan.steps || []) {
      if (s?.role === 'orchestrator' && s.modelId) {
        rootModelOverride = s.modelId;
      } else if (s?.role && s.modelId) {
        subagentModels[s.role] = s.modelId;
      }
    }

    return await this.executeTask({
      sessionId,
      prompt: plan.goal,
      rootModelId: rootModelOverride,
      subagentModels,
      workflow: plan.workflow || 'orchestrated',
      planFirst: true,
      resumeFromPlan: true,
    });
  }
}

function hydrateSession(r) {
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
    pendingDiff: safeJsonParse(r.pending_diff_json, null),
    systemPrompt: r.system_prompt || '',
    approvalPolicy: r.approval_policy,
    planFirst: Boolean(r.plan_first),
    planStatus: r.plan_status,
    plan: safeJsonParse(r.plan_json, null),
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
    errorMessage: r.error_message || null,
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
