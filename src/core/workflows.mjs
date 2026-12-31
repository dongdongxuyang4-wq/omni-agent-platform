import crypto from 'node:crypto';

const MAX_TEMPLATE_CONTEXT_CHARS = 16_000;

const DEFAULT_WORKFLOWS = [
  {
    id: 'wf-five-platform',
    name: '五平台全链路研发流水线',
    description: '双子星哈基米勘探 → 白龙娘分支编码 → 格洛克小恶魔审计 → 克劳德大小姐汇总裁决。',
    nodes: [
      { id: 'n1', label: '仓库勘探', type: 'agent', modelId: 'google/gemini-flash', role: 'explorer', sandboxMode: 'read-only', promptTemplate: '请勘探并总结完成此任务所需的关键模块与风险：{{input}}' },
      { id: 'n2', label: '精准编码', type: 'agent', modelId: 'openai/codex-gpt-5', role: 'coder', sandboxMode: 'workspace-write', promptTemplate: '基于勘探结果设计最小手术刀方案：\n任务：{{input}}\n勘探：{{prev}}' },
      { id: 'n3', label: '毒舌审计', type: 'agent', modelId: 'xai/grok-4.7-build', role: 'reviewer', sandboxMode: 'read-only', promptTemplate: '请以安全与架构专家视角审查以下方案，列出漏洞与改进点：\n{{prev}}' },
      { id: 'n4', label: '终审汇总', type: 'judge', modelId: 'anthropic/claude-opus-4.7', role: 'orchestrator', sandboxMode: 'read-only', promptTemplate: '整合前序所有节点的结论，输出最终可执行交付清单：\n原需求：{{input}}\n审计意见：{{prev}}' },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3' },
      { from: 'n3', to: 'n4' },
    ],
  },
  {
    id: 'wf-cross-bridge',
    name: '跨订阅制 CLI 协同审查流',
    description: '复用本机订阅登录：Antigravity 勘探 → Codex 写代码 → DeepSeek Harness 深度推理审查。',
    nodes: [
      { id: 'b1', label: 'Antigravity 扫描', type: 'bridge', bridgeId: 'antigravity', modelId: 'bridge/antigravity-agy', role: 'explorer', sandboxMode: 'read-only', promptTemplate: '分析需求与上下文：{{input}}' },
      { id: 'b2', label: 'Codex 编码', type: 'bridge', bridgeId: 'codex', modelId: 'bridge/codex-cli', role: 'coder', sandboxMode: 'workspace-write', promptTemplate: '实现最小代码变更：\n{{prev}}' },
      { id: 'b3', label: 'DSH 深度审查', type: 'bridge', bridgeId: 'deepseek-harness', modelId: 'bridge/dsh-harness', targetSubModel: 'deepseek-v4-reasoner', role: 'reviewer', sandboxMode: 'read-only', promptTemplate: '调用 DeepSeek Reasoner 复核边界与性能：\n{{prev}}' },
    ],
    edges: [
      { from: 'b1', to: 'b2' },
      { from: 'b2', to: 'b3' },
    ],
  },
  {
    id: 'wf-economy-saver',
    name: '鲸鱼娘极致省钱流水线',
    description: '全程 DeepSeek V4 + Gemini Flash，97% 前缀缓存命中，把成本压到极限。',
    nodes: [
      { id: 'e1', label: '长文检索', type: 'agent', modelId: 'google/gemini-flash', role: 'explorer', sandboxMode: 'read-only', promptTemplate: '快速提取核心约束：{{input}}' },
      { id: 'e2', label: '主力编写', type: 'agent', modelId: 'deepseek/deepseek-v4', role: 'coder', sandboxMode: 'workspace-write', promptTemplate: '编写高质量实现：\n{{prev}}' },
      { id: 'e3', label: '深度复盘', type: 'agent', modelId: 'deepseek/deepseek-v4-reasoner', role: 'debugger', sandboxMode: 'read-only', promptTemplate: '排查逻辑隐患并给出最终版：\n{{prev}}' },
    ],
    edges: [
      { from: 'e1', to: 'e2' },
      { from: 'e2', to: 'e3' },
    ],
  },
];

/**
 * Validate a workflow DAG structure.
 * Rejects missing/duplicate node IDs, unknown edge endpoints, self-loops, and cycles via Kahn's algorithm.
 */
export function validateDag(nodes = [], edges = []) {
  if (!Array.isArray(nodes)) {
    throw new Error('Workflow nodes must be an array');
  }
  if (!Array.isArray(edges)) {
    throw new Error('Workflow edges must be an array');
  }

  const byId = new Map();
  for (const node of nodes) {
    if (!node || !node.id || typeof node.id !== 'string') {
      throw new Error('Each workflow node must have a string id');
    }
    if (byId.has(node.id)) {
      throw new Error(`Duplicate workflow node id: ${node.id}`);
    }
    byId.set(node.id, node);
  }

  const parentsOf = new Map(nodes.map((n) => [n.id, []]));
  const childrenOf = new Map(nodes.map((n) => [n.id, []]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const seenEdges = new Set();

  for (const edge of edges) {
    const from = edge?.from;
    const to = edge?.to;
    if (!from || !to) {
      throw new Error('Each edge must specify from and to node ids');
    }
    if (!byId.has(from)) {
      throw new Error(`Edge references unknown source node: ${from}`);
    }
    if (!byId.has(to)) {
      throw new Error(`Edge references unknown target node: ${to}`);
    }
    if (from === to) {
      throw new Error(`Self-loop detected on node: ${from}`);
    }
    const key = `${from}->${to}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);

    childrenOf.get(from).push(to);
    parentsOf.get(to).push(from);
    indeg.set(to, (indeg.get(to) || 0) + 1);
  }

  const queue = [];
  for (const n of nodes) {
    if ((indeg.get(n.id) || 0) === 0) queue.push(n.id);
  }

  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(byId.get(id));
    for (const childId of childrenOf.get(id)) {
      const nextDeg = (indeg.get(childId) || 0) - 1;
      indeg.set(childId, nextDeg);
      if (nextDeg === 0) queue.push(childId);
    }
  }

  if (order.length !== nodes.length) {
    const cycleNodes = nodes.filter((n) => !order.some((o) => o.id === n.id)).map((n) => n.id);
    throw new Error(`Workflow DAG contains a cycle involving nodes: ${cycleNodes.join(', ')}`);
  }

  return { valid: true, order, byId, parentsOf, childrenOf };
}

function capContext(text, maxChars = MAX_TEMPLATE_CONTEXT_CHARS) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  const marker = '\n...[truncated]';
  return str.slice(0, maxChars - marker.length) + marker;
}

function parseJsonSafe(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Visual Workflow Orchestration Engine for OmniAgent v6.0 Ω.
 * Persists custom DAG pipelines in SQLite and executes independent branches
 * concurrently with template interpolation (`{{input}}`, `{{prev}}`, `{{parents}}`, `{{node.<id>}}`).
 */
export class WorkflowService {
  constructor({ db, coordinator, agentBridge, trajectory, logger, budget = null }) {
    this.db = db;
    this.coordinator = coordinator;
    this.agentBridge = agentBridge;
    this.trajectory = trajectory;
    this.logger = logger;
    this.budget = budget || coordinator?.budget || null;
    this._seedDefaults();
  }

  _seedDefaults() {
    const now = new Date().toISOString();
    const stmt = this.db.raw.prepare(`
      INSERT OR IGNORE INTO workflows (id, name, description, nodes_json, edges_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const wf of DEFAULT_WORKFLOWS) {
      stmt.run(wf.id, wf.name, wf.description, JSON.stringify(wf.nodes), JSON.stringify(wf.edges), now, now);
    }
  }

  list() {
    return this.db.raw.prepare('SELECT * FROM workflows ORDER BY updated_at DESC').all().map(hydrateWorkflow);
  }

  get(id) {
    const row = this.db.raw.prepare('SELECT * FROM workflows WHERE id = ?').get(id);
    return row ? hydrateWorkflow(row) : null;
  }

  save(payload) {
    const now = new Date().toISOString();
    const id = payload.id || `wf_${crypto.randomUUID().slice(0, 8)}`;
    const name = String(payload.name || '').trim() || '未命名工作流';
    const description = String(payload.description || '');
    const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    const edges = Array.isArray(payload.edges) ? payload.edges : [];

    validateDag(nodes, edges);

    this.db.raw.prepare(`
      INSERT INTO workflows (id, name, description, nodes_json, edges_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        nodes_json = excluded.nodes_json,
        edges_json = excluded.edges_json,
        updated_at = excluded.updated_at
    `).run(id, name, description, JSON.stringify(nodes), JSON.stringify(edges), now, now);

    this.logger?.info('workflow', `Saved workflow "${name}" (${nodes.length} nodes)`);
    return this.get(id);
  }

  delete(id) {
    this.db.raw.prepare('DELETE FROM workflows WHERE id = ?').run(id);
    return { deleted: true, id };
  }

  _renderPrompt(node, { input, parentsOf, byId, nodeOutputs }) {
    const parentIds = parentsOf.get(node.id) || [];
    const formattedParents = parentIds
      .filter((pid) => nodeOutputs.has(pid))
      .map((pid) => {
        const pNode = byId.get(pid);
        return `### [${pNode?.label || pid} (${pid})]\n${nodeOutputs.get(pid)}`;
      })
      .join('\n\n');

    let prevText;
    if (parentIds.length === 0) {
      prevText = String(input || '');
    } else if (parentIds.length === 1) {
      prevText = nodeOutputs.get(parentIds[0]) ?? '';
    } else {
      prevText = formattedParents;
    }

    let rendered = String(node.promptTemplate || '{{input}}')
      .replaceAll('{{input}}', capContext(input || ''))
      .replaceAll('{{prev}}', capContext(prevText))
      .replaceAll('{{parents}}', capContext(formattedParents));

    rendered = rendered.replace(/\{\{node\.([a-zA-Z0-9_.-]+)\}\}/g, (_match, refId) => {
      return capContext(nodeOutputs.has(refId) ? nodeOutputs.get(refId) : '');
    });

    return rendered;
  }

  async run(
    workflowId,
    { sessionId, input = '', maxConcurrency = 4, signal = null, onError = 'fail-fast' } = {}
  ) {
    const wf = this.get(workflowId);
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`);
    if (!wf.nodes.length) throw new Error('Workflow has no nodes');

    const { order, byId, parentsOf, childrenOf } = validateDag(wf.nodes, wf.edges);
    const session = sessionId
      ? this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId)
      : null;
    const workspacePath = session?.workspace_path || null;
    const concurrency = Math.max(1, Number(maxConcurrency) || 4);
    const errorMode = onError === 'continue' ? 'continue' : 'fail-fast';

    const remainingDeps = new Map(wf.nodes.map((n) => [n.id, (parentsOf.get(n.id) || []).length]));
    const nodeOutputs = new Map();
    const stepResultsById = new Map();
    const failedIds = new Set();
    const skippedIds = new Set();
    const readyQueue = wf.nodes.filter((n) => (remainingDeps.get(n.id) || 0) === 0).map((n) => n.id);

    let totalCostUsd = 0;
    let firstError = null;
    let aborted = false;

    this.logger?.info('workflow', `Starting workflow "${wf.name}" (${order.length} steps, concurrency=${concurrency})`, { sessionId });
    this.trajectory.append({
      sessionId,
      eventType: 'workflow_started',
      actor: 'workflow-engine',
      summary: `工作流「${wf.name}」开始执行（${order.length} 节点 · 并发 ${concurrency}）`,
      payload: { workflowId: wf.id, nodeCount: order.length, maxConcurrency: concurrency, onError: errorMode, input },
    });

    const markDescendantsSkipped = (startId) => {
      const stack = [...(childrenOf.get(startId) || [])];
      while (stack.length > 0) {
        const cid = stack.pop();
        if (skippedIds.has(cid) || stepResultsById.has(cid)) continue;
        skippedIds.add(cid);
        stack.push(...(childrenOf.get(cid) || []));
      }
    };

    const executeNode = async (node) => {
      if (signal?.aborted) {
        throw new Error('Workflow aborted by caller signal');
      }

      // Check budget before invoking node
      if (sessionId && this.budget && typeof this.budget.checkBudget === 'function') {
        const freshSession = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (freshSession) {
          const check = this.budget.checkBudget(freshSession, { id: node.modelId });
          if (!check.ok) {
            throw new Error(check.message || 'Budget exceeded');
          }
        }
      }

      const prompt = this._renderPrompt(node, { input, parentsOf, byId, nodeOutputs });
      const nodeStart = Date.now();

      this.trajectory.append({
        sessionId,
        eventType: 'workflow_node_started',
        modelId: node.modelId || null,
        actor: 'workflow-engine',
        summary: `节点「${node.label || node.id}」开始执行`,
        payload: { workflowId: wf.id, nodeId: node.id, label: node.label, modelId: node.modelId },
      });

      let result;
      if (node.type === 'bridge' || String(node.modelId || '').startsWith('bridge/')) {
        const bridgeId = node.bridgeId || resolveBridgeId(node.modelId);
        result = await this.agentBridge.invokeBridge({
          bridgeId,
          prompt,
          sandboxMode: node.sandboxMode || 'workspace-write',
          targetSubModel: node.targetSubModel || null,
          caller: `workflow:${wf.name}`,
          sessionId,
          workspacePath,
          signal,
        });
      } else {
        result = await this.coordinator.invokeSubagent({
          sessionId,
          role: node.role || (node.type === 'judge' ? 'judge' : 'coder'),
          modelId: node.modelId,
          prompt,
          sandboxMode: node.sandboxMode || 'workspace-write',
          workspacePath,
          signal,
        });
      }

      const costUsd = Number(result?.costUsd || 0);
      totalCostUsd += costUsd;
      const content = String(result?.content || '');
      const durationMs = Number(result?.durationMs ?? (Date.now() - nodeStart));

      nodeOutputs.set(node.id, content);
      const stepRecord = {
        nodeId: node.id,
        label: node.label,
        type: node.type,
        modelId: node.modelId || result?.modelId,
        mode: result?.mode,
        status: 'completed',
        durationMs,
        costUsd,
        content,
      };
      stepResultsById.set(node.id, stepRecord);

      this.trajectory.append({
        sessionId,
        eventType: 'workflow_node_completed',
        modelId: stepRecord.modelId || null,
        actor: 'workflow-engine',
        summary: `节点「${node.label || node.id}」完成（${durationMs}ms · $${costUsd.toFixed(5)}）`,
        payload: { workflowId: wf.id, nodeId: node.id, durationMs, costUsd },
      });
    };

    const inFlight = new Set();
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const schedule = () => {
      if (signal?.aborted && !aborted) {
        aborted = true;
        firstError = firstError || new Error('Workflow aborted');
      }

      while (!aborted && inFlight.size < concurrency && readyQueue.length > 0) {
        const nodeId = readyQueue.shift();
        if (skippedIds.has(nodeId) || stepResultsById.has(nodeId)) continue;
        const node = byId.get(nodeId);

        const task = executeNode(node)
          .then(() => {
            for (const childId of childrenOf.get(nodeId) || []) {
              const left = (remainingDeps.get(childId) || 0) - 1;
              remainingDeps.set(childId, left);
              if (left === 0 && !skippedIds.has(childId) && !aborted) {
                readyQueue.push(childId);
              }
            }
          })
          .catch((err) => {
            failedIds.add(nodeId);
            if (!firstError) firstError = err;
            stepResultsById.set(nodeId, {
              nodeId,
              label: node.label,
              type: node.type,
              modelId: node.modelId,
              status: 'failed',
              durationMs: 0,
              costUsd: 0,
              error: err.message,
              content: '',
            });
            this.trajectory.append({
              sessionId,
              eventType: 'workflow_node_failed',
              modelId: node.modelId || null,
              actor: 'workflow-engine',
              summary: `节点「${node.label || nodeId}」失败：${err.message}`,
              payload: { workflowId: wf.id, nodeId, error: err.message },
            });
            if (errorMode === 'fail-fast') {
              aborted = true;
            } else {
              markDescendantsSkipped(nodeId);
            }
          })
          .finally(() => {
            inFlight.delete(task);
            schedule();
          });

        inFlight.add(task);
      }

      if (inFlight.size === 0 && (aborted || readyQueue.length === 0)) {
        resolveDone();
      }
    };

    schedule();
    await donePromise;

    const stepResults = order
      .filter((n) => stepResultsById.has(n.id))
      .map((n) => stepResultsById.get(n.id));

    if (firstError && errorMode === 'fail-fast') {
      this.trajectory.append({
        sessionId,
        eventType: 'workflow_failed',
        actor: 'workflow-engine',
        summary: `工作流「${wf.name}」执行失败：${firstError.message}`,
        payload: { workflowId: wf.id, totalCostUsd: Number(totalCostUsd.toFixed(6)), error: firstError.message },
      });
      this.logger?.error('workflow', `Workflow "${wf.name}" failed: ${firstError.message}`, { sessionId });
      throw firstError;
    }

    const terminalNodes = order.filter((n) => (childrenOf.get(n.id) || []).length === 0 && nodeOutputs.has(n.id));
    const finalOutput = terminalNodes.length === 1
      ? nodeOutputs.get(terminalNodes[0].id)
      : terminalNodes.length > 1
        ? terminalNodes.map((n) => `### [${n.label || n.id}]\n${nodeOutputs.get(n.id)}`).join('\n\n')
        : (stepResults.length ? stepResults[stepResults.length - 1].content : '');

    if (failedIds.size > 0) {
      this.trajectory.append({
        sessionId,
        eventType: 'workflow_failed',
        actor: 'workflow-engine',
        summary: `工作流「${wf.name}」部分失败（${failedIds.size} 失败 · ${skippedIds.size} 跳过）`,
        payload: { workflowId: wf.id, failedIds: [...failedIds], skippedIds: [...skippedIds], totalCostUsd },
      });
    } else {
      this.trajectory.append({
        sessionId,
        eventType: 'workflow_completed',
        actor: 'workflow-engine',
        summary: `工作流「${wf.name}」完成（${stepResults.length} 节点 · $${totalCostUsd.toFixed(5)}）`,
        payload: { workflowId: wf.id, totalCostUsd },
      });
    }

    this.logger?.info('workflow', `Finished workflow "${wf.name}"`, {
      steps: stepResults.length,
      failed: failedIds.size,
      totalCostUsd,
    });

    return {
      workflowId: wf.id,
      workflowName: wf.name,
      sessionId,
      stepCount: stepResults.length,
      failedCount: failedIds.size,
      skippedCount: skippedIds.size,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      finalOutput,
      steps: stepResults,
    };
  }
}

function resolveBridgeId(modelId = '') {
  const m = String(modelId).toLowerCase();
  if (m.includes('antigravity')) return 'antigravity';
  if (m.includes('codex')) return 'codex';
  if (m.includes('claude')) return 'claude';
  if (m.includes('dsh') || m.includes('deepseek')) return 'deepseek-harness';
  if (m.includes('grok')) return 'grok-build';
  if (m.includes('gemini')) return 'gemini-cli';
  return 'ollama';
}

function hydrateWorkflow(r) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    nodes: parseJsonSafe(r.nodes_json, []),
    edges: parseJsonSafe(r.edges_json, []),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
