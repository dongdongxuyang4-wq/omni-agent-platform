import crypto from 'node:crypto';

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
 * Visual Workflow Orchestration Engine for OmniAgent v4.5.
 * Persists custom node-and-edge pipelines in SQLite and executes them sequentially
 * (passing `{{input}}` and `{{prev}}` variables across API models and CLI bridges).
 */
export class WorkflowService {
  constructor({ db, coordinator, agentBridge, trajectory, logger }) {
    this.db = db;
    this.coordinator = coordinator;
    this.agentBridge = agentBridge;
    this.trajectory = trajectory;
    this.logger = logger;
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

  async run(workflowId, { sessionId, input = '' }) {
    const wf = this.get(workflowId);
    if (!wf) throw new Error(`Workflow not found: ${workflowId}`);
    if (!wf.nodes.length) throw new Error('Workflow has no nodes');

    const orderedNodes = topoSort(wf.nodes, wf.edges);
    const nodeOutputs = new Map();
    const stepResults = [];
    let prevText = String(input || '');
    let totalCostUsd = 0;

    this.logger?.info('workflow', `Starting workflow "${wf.name}" (${orderedNodes.length} steps)`, { sessionId });
    this.trajectory.append({
      sessionId,
      eventType: 'workflow_started',
      actor: 'workflow-engine',
      summary: `工作流「${wf.name}」开始执行（${orderedNodes.length} 节点）`,
      payload: { workflowId: wf.id, nodeCount: orderedNodes.length, input },
    });

    for (const node of orderedNodes) {
      const prompt = String(node.promptTemplate || '{{input}}')
        .replaceAll('{{input}}', String(input || ''))
        .replaceAll('{{prev}}', prevText.slice(0, 4000));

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
        });
        totalCostUsd += 0;
      } else {
        result = await this.coordinator.invokeSubagent({
          sessionId,
          role: node.role || (node.type === 'judge' ? 'judge' : 'coder'),
          modelId: node.modelId,
          prompt,
          sandboxMode: node.sandboxMode || 'workspace-write',
        });
        totalCostUsd += result.costUsd || 0;
      }

      const content = String(result.content || '');
      nodeOutputs.set(node.id, content);
      prevText = content;

      stepResults.push({
        nodeId: node.id,
        label: node.label,
        type: node.type,
        modelId: node.modelId || result.modelId,
        mode: result.mode,
        durationMs: result.durationMs || 0,
        costUsd: result.costUsd || 0,
        content,
      });
    }

    this.trajectory.append({
      sessionId,
      eventType: 'workflow_completed',
      actor: 'workflow-engine',
      summary: `工作流「${wf.name}」完成（${stepResults.length} 节点 · $${totalCostUsd.toFixed(5)}）`,
      payload: { workflowId: wf.id, totalCostUsd },
    });
    this.logger?.info('workflow', `Finished workflow "${wf.name}"`, { steps: stepResults.length, totalCostUsd });

    return {
      workflowId: wf.id,
      workflowName: wf.name,
      sessionId,
      stepCount: stepResults.length,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      finalOutput: prevText,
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

function topoSort(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges || []) {
    if (byId.has(e.from) && byId.has(e.to)) {
      adj.get(e.from).push(e.to);
      indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
    }
  }
  const queue = nodes.filter((n) => (indeg.get(n.id) || 0) === 0).map((n) => n.id);
  const out = [];
  while (queue.length) {
    const id = queue.shift();
    out.push(byId.get(id));
    for (const next of adj.get(id) || []) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  // Fallback if cycle exists: append remaining nodes in declared order
  if (out.length < nodes.length) {
    const seen = new Set(out.map((n) => n.id));
    for (const n of nodes) if (!seen.has(n.id)) out.push(n);
  }
  return out;
}

function hydrateWorkflow(r) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    nodes: JSON.parse(r.nodes_json || '[]'),
    edges: JSON.parse(r.edges_json || '[]'),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
