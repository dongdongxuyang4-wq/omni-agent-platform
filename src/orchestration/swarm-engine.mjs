import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { minSandboxMode } from '../core/sandbox.mjs';

const VALID_CONDITIONS = new Set(['all_deps_ok', 'any_dep_ok', 'always']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'aborted', 'skipped']);
const MAX_DIRECTIVES_PER_NODE = 20;
const DEFAULT_NODE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_MAX_CONCURRENCY = 3;
const DEFAULT_BUDGET_USD = 2.0;

/**
 * Safely serialize arbitrary JS values without throwing on BigInt, Error, or circular references.
 */
function safeJsonStringify(value, fallback = '{}') {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (val instanceof Error) {
        return { name: val.name, message: val.message, code: val.code || undefined };
      }
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    return fallback;
  }
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function truncateText(text, maxChars = 4000) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  const marker = '\n...[truncated]';
  return str.slice(0, Math.max(0, maxChars - marker.length)) + marker;
}

function makeAbortError(message = 'Operation aborted', reason = 'aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.abortReason = reason;
  return err;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function isBudgetError(err) {
  return Boolean(err && (err.code === 'BUDGET_EXCEEDED' || /budget exceeded|insufficient budget/i.test(String(err.message || ''))));
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(makeAbortError('Retry backoff aborted', signal.reason || 'aborted'));
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError('Retry backoff aborted', signal.reason || 'aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function awaitWithAbort(promise, signal, message = 'Operation aborted') {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(makeAbortError(message, signal.reason || 'aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(message, signal.reason || 'aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function normalizeCondition(raw, fallback = 'all_deps_ok') {
  if (typeof raw === 'string' && VALID_CONDITIONS.has(raw)) return raw;
  return fallback;
}

function cloneJson(value) {
  return safeJsonParse(safeJsonStringify(value, 'null'), value);
}

/**
 * Built-in multi-agent swarm DAG presets.
 */
export const SWARM_PRESETS = [
  {
    id: 'full-stack-architecture',
    name: '全栈架构评审团 (Full-Stack Architecture Review)',
    description: '仓库勘探 → 并行架构/安全/性能三方会审 → 终审判决与行动路线图。',
    strategy: 'balanced',
    nodes: [
      {
        id: 'explorer',
        label: '仓库勘探员',
        role: 'explorer',
        strategy: 'fast',
        sandboxMode: 'read-only',
        deps: [],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'google/gemini-flash',
        prompt: '扫描工作区结构、入口文件、核心模块依赖与潜在热点，输出精炼的代码库地图供并行专家会审。',
      },
      {
        id: 'architect',
        label: '首席架构师',
        role: 'orchestrator',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['explorer'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'anthropic/claude-opus-4.7',
        prompt: '基于勘探报告，评估系统分层、模块耦合度、扩展瓶颈与接口契约，提出架构演进建议。',
      },
      {
        id: 'security',
        label: '安全审计师',
        role: 'reviewer',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['explorer'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'xai/grok-4.7-build',
        prompt: '基于勘探报告，排查注入、越权、路径穿越、密钥泄漏、SSRF 与错误处理缺陷，按严重度列出风险。',
      },
      {
        id: 'perf',
        label: '性能诊断师',
        role: 'debugger',
        strategy: 'balanced',
        sandboxMode: 'read-only',
        deps: ['explorer'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'deepseek/deepseek-v4-reasoner',
        prompt: '基于勘探报告，分析 I/O、数据库查询、并发竞争、内存占用与缓存命中率，给出可量化优化点。',
      },
      {
        id: 'synthesizer',
        label: '终审判决长',
        role: 'judge',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['architect', 'security', 'perf'],
        condition: 'any_dep_ok',
        maxRetries: 1,
        allowTools: false,
        preferredModelId: 'anthropic/claude-opus-4.7',
        prompt: '综合架构、安全、性能三份并行评审意见与黑板记录，裁决优先级并输出 P0/P1/P2 可执行落地计划。',
      },
    ],
    edges: [
      { from: 'explorer', to: 'architect', condition: 'all_deps_ok' },
      { from: 'explorer', to: 'security', condition: 'all_deps_ok' },
      { from: 'explorer', to: 'perf', condition: 'all_deps_ok' },
      { from: 'architect', to: 'synthesizer', condition: 'any_dep_ok' },
      { from: 'security', to: 'synthesizer', condition: 'any_dep_ok' },
      { from: 'perf', to: 'synthesizer', condition: 'any_dep_ok' },
    ],
  },
  {
    id: 'security-red-team',
    name: '安全红队攻防 (Security Red Team)',
    description: '攻击面侦察 → 并行漏洞猎手与密码学审计 → 蓝队加固方案 → CISO 汇报。',
    strategy: 'quality',
    nodes: [
      {
        id: 'recon',
        label: '攻击面侦察',
        role: 'explorer',
        strategy: 'fast',
        sandboxMode: 'read-only',
        deps: [],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'google/gemini-flash',
        prompt: '梳理所有外部入口、鉴权链路、命令执行点、文件读写路径与第三方协议边界。',
      },
      {
        id: 'exploit-hunter',
        label: '漏洞猎手 (Red)',
        role: 'debugger',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['recon'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'xai/grok-4.7-build',
        prompt: '以攻击者视角尝试构建利用链：路径逃逸、命令注入、原型污染、XSS、CSRF 与权限绕过。',
      },
      {
        id: 'crypto-auditor',
        label: '密码与凭证审计',
        role: 'reviewer',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['recon'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'deepseek/deepseek-v4-reasoner',
        prompt: '审查密钥存储、加密算法、哈希/盐值、Token 生命周期、HMAC 校验与敏感日志脱敏情况。',
      },
      {
        id: 'defender-mitigator',
        label: '蓝队加固工程师',
        role: 'coder',
        strategy: 'balanced',
        sandboxMode: 'read-only',
        deps: ['exploit-hunter', 'crypto-auditor'],
        condition: 'any_dep_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'openai/codex-gpt-5',
        prompt: '针对红队与密码学审计发现的每项风险，设计最小侵入的防御补丁、输入校验与回归测试策略。',
      },
      {
        id: 'ciso-report',
        label: 'CISO 风险报告',
        role: 'judge',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['defender-mitigator'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: false,
        preferredModelId: 'anthropic/claude-opus-4.7',
        prompt: '整合红蓝对抗全过程，输出风险矩阵（CVSS 评级倾向）、阻断发布项、修复 SLA 与安全基线清单。',
      },
    ],
    edges: [
      { from: 'recon', to: 'exploit-hunter', condition: 'all_deps_ok' },
      { from: 'recon', to: 'crypto-auditor', condition: 'all_deps_ok' },
      { from: 'exploit-hunter', to: 'defender-mitigator', condition: 'any_dep_ok' },
      { from: 'crypto-auditor', to: 'defender-mitigator', condition: 'any_dep_ok' },
      { from: 'defender-mitigator', to: 'ciso-report', condition: 'all_deps_ok' },
    ],
  },
  {
    id: 'deep-code-refactor',
    name: '深度代码重构小队 (Deep Code Refactor)',
    description: '依赖测绘 → 并行死代码清理与模块化规划 → 测试护栏设计 → 重构施工蓝图。',
    strategy: 'balanced',
    nodes: [
      {
        id: 'mapper',
        label: '依赖测绘员',
        role: 'explorer',
        strategy: 'fast',
        sandboxMode: 'read-only',
        deps: [],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'google/gemini-flash',
        prompt: '绘制核心文件职责、导入导出关系、超大文件与重复逻辑分布图。',
      },
      {
        id: 'deadcode-finder',
        label: '死代码与冗余扫描',
        role: 'reviewer',
        strategy: 'cost',
        sandboxMode: 'read-only',
        deps: ['mapper'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'deepseek/deepseek-v4',
        prompt: '识别未使用的导出、冗余分支、过时兼容代码、重复工具函数与高圈复杂度区域。',
      },
      {
        id: 'modularity-planner',
        label: '模块化拆解师',
        role: 'orchestrator',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['mapper'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'anthropic/claude-sonnet-4.6',
        prompt: '规划清晰的模块边界、依赖反转与向后兼容门面，降低变更半径。',
      },
      {
        id: 'test-strategist',
        label: '测试护栏设计师',
        role: 'coder',
        strategy: 'balanced',
        sandboxMode: 'read-only',
        deps: ['deadcode-finder', 'modularity-planner'],
        condition: 'any_dep_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'openai/codex-gpt-5',
        prompt: '设计重构前的特征测试、契约测试与分阶段回归验证矩阵，确保零行为回退。',
      },
      {
        id: 'refactor-blueprint',
        label: '重构施工总控',
        role: 'judge',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['deadcode-finder', 'modularity-planner', 'test-strategist'],
        condition: 'any_dep_ok',
        maxRetries: 1,
        allowTools: false,
        preferredModelId: 'anthropic/claude-opus-4.7',
        prompt: '汇总死代码清理、模块拆分与测试策略，输出分批可回滚的 PR 序列与验收标准。',
      },
    ],
    edges: [
      { from: 'mapper', to: 'deadcode-finder', condition: 'all_deps_ok' },
      { from: 'mapper', to: 'modularity-planner', condition: 'all_deps_ok' },
      { from: 'deadcode-finder', to: 'test-strategist', condition: 'any_dep_ok' },
      { from: 'modularity-planner', to: 'test-strategist', condition: 'any_dep_ok' },
      { from: 'deadcode-finder', to: 'refactor-blueprint', condition: 'any_dep_ok' },
      { from: 'modularity-planner', to: 'refactor-blueprint', condition: 'any_dep_ok' },
      { from: 'test-strategist', to: 'refactor-blueprint', condition: 'any_dep_ok' },
    ],
  },
  {
    id: 'research-synthesis',
    name: '深度调研圆桌 (Research Synthesis Roundtable)',
    description: '问题界定 → DeepSeek 推理分析 / Gemini 长文调研 / Grok 逆向反驳 → 终审总编综合。',
    strategy: 'quality',
    nodes: [
      {
        id: 'scoper',
        label: '议题界定官',
        role: 'explorer',
        strategy: 'fast',
        sandboxMode: 'read-only',
        deps: [],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'google/gemini-flash',
        prompt: '明确调研边界、核心假设、关键评价维度与需要查证的关键事实。',
      },
      {
        id: 'deepseek-analyst',
        label: 'DeepSeek 推理分析',
        role: 'debugger',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['scoper'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'deepseek/deepseek-v4-reasoner',
        prompt: '运用严谨的第一性原理推理分析方案权衡、成本结构、隐含前提与边界条件。',
      },
      {
        id: 'gemini-researcher',
        label: 'Gemini 广度调研',
        role: 'explorer',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['scoper'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'google/gemini-pro',
        prompt: '进行全面广度梳理，对比主流实践、生态兼容性、可维护性与长期演进趋势。',
      },
      {
        id: 'grok-contrarian',
        label: 'Grok 逆向反方',
        role: 'reviewer',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['scoper'],
        condition: 'all_deps_ok',
        maxRetries: 1,
        allowTools: true,
        preferredModelId: 'xai/grok-4.7-build',
        prompt: '扮演苛刻的反方辩手，指出主流观点的盲区、失败案例、过度设计风险与更激进的替代路径。',
      },
      {
        id: 'synthesis-editor',
        label: '终审圆桌总编',
        role: 'judge',
        strategy: 'quality',
        sandboxMode: 'read-only',
        deps: ['deepseek-analyst', 'gemini-researcher', 'grok-contrarian'],
        condition: 'any_dep_ok',
        maxRetries: 1,
        allowTools: false,
        preferredModelId: 'anthropic/claude-opus-4.7',
        prompt: '主持三方辩论收敛，保留关键分歧点，给出带置信度与行动建议的最终调研报告。',
      },
    ],
    edges: [
      { from: 'scoper', to: 'deepseek-analyst', condition: 'all_deps_ok' },
      { from: 'scoper', to: 'gemini-researcher', condition: 'all_deps_ok' },
      { from: 'scoper', to: 'grok-contrarian', condition: 'all_deps_ok' },
      { from: 'deepseek-analyst', to: 'synthesis-editor', condition: 'any_dep_ok' },
      { from: 'gemini-researcher', to: 'synthesis-editor', condition: 'any_dep_ok' },
      { from: 'grok-contrarian', to: 'synthesis-editor', condition: 'any_dep_ok' },
    ],
  },
];

/**
 * Validate a Swarm DAG accepting either node.deps / node.dependsOn arrays
 * or explicit edges ([{ from, to, condition }]).
 * Uses Kahn's algorithm to detect cycles and compute topological levels.
 */
export function validateDag(nodes, edges = []) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error('Swarm DAG must contain a non-empty nodes array');
  }
  if (!Array.isArray(edges)) {
    throw new Error('Swarm DAG edges must be an array');
  }

  const nodeMap = new Map();
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) {
      throw new Error('Each swarm node must have a non-empty string id');
    }
    const id = node.id.trim();
    if (nodeMap.has(id)) {
      throw new Error(`Duplicate swarm node id: ${id}`);
    }
    nodeMap.set(id, { ...node, id });
  }

  const edgeMap = new Map(); // "from->to" => { from, to, condition }
  const addEdge = (from, to, condition = null) => {
    if (typeof from !== 'string' || !from.trim() || typeof to !== 'string' || !to.trim()) {
      throw new Error('Each edge must specify valid string from and to node ids');
    }
    const f = from.trim();
    const t = to.trim();
    if (!nodeMap.has(f)) {
      throw new Error(`Edge references unknown source node: ${f}`);
    }
    if (!nodeMap.has(t)) {
      throw new Error(`Edge references unknown target node: ${t}`);
    }
    if (f === t) {
      throw new Error(`Self-loop detected on node: ${f}`);
    }
    const key = `${f}->${t}`;
    const existing = edgeMap.get(key);
    if (existing) {
      if (condition && VALID_CONDITIONS.has(condition)) {
        existing.condition = condition;
      }
      return;
    }
    const targetCond = normalizeCondition(nodeMap.get(t)?.condition, 'all_deps_ok');
    edgeMap.set(key, {
      from: f,
      to: t,
      condition: normalizeCondition(condition, targetCond),
    });
  };

  // Ingest node.deps / node.dependsOn
  for (const node of nodeMap.values()) {
    const rawDeps = Array.isArray(node.deps)
      ? node.deps
      : (Array.isArray(node.dependsOn) ? node.dependsOn : []);
    for (const dep of rawDeps) {
      if (typeof dep === 'string') {
        addEdge(dep, node.id, null);
      } else if (dep && typeof dep === 'object') {
        addEdge(dep.from || dep.id, node.id, dep.condition || null);
      } else {
        throw new Error(`Invalid dependency entry on node "${node.id}"`);
      }
    }
  }

  // Ingest explicit edges
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') {
      throw new Error('Each edge must be an object with from and to properties');
    }
    addEdge(edge.from, edge.to, edge.condition || null);
  }

  const normalizedEdges = Array.from(edgeMap.values());
  const depsMap = new Map();
  const dependentsMap = new Map();
  const inDegree = new Map();

  for (const id of nodeMap.keys()) {
    depsMap.set(id, []);
    dependentsMap.set(id, []);
    inDegree.set(id, 0);
  }

  for (const edge of normalizedEdges) {
    depsMap.get(edge.to).push(edge.from);
    dependentsMap.get(edge.from).push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) || 0) + 1);
  }

  // Kahn's algorithm grouped by topological depth levels
  let currentLevel = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) currentLevel.push(id);
  }

  const levels = [];
  const topoOrder = [];

  while (currentLevel.length > 0) {
    levels.push([...currentLevel]);
    const nextLevel = [];
    for (const id of currentLevel) {
      topoOrder.push(id);
      for (const childId of dependentsMap.get(id)) {
        const nextDeg = (inDegree.get(childId) || 0) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) {
          nextLevel.push(childId);
        }
      }
    }
    currentLevel = nextLevel;
  }

  if (topoOrder.length !== nodeMap.size) {
    const visited = new Set(topoOrder);
    const cycleNodes = Array.from(nodeMap.keys()).filter((id) => !visited.has(id));
    throw new Error(`Swarm DAG contains a cycle involving nodes: ${cycleNodes.join(', ')}`);
  }

  return {
    nodeMap,
    depsMap,
    dependentsMap,
    levels,
    topoOrder,
    edges: normalizedEdges,
  };
}

/**
 * Versioned shared KV store + artifact manifest persisted to SQLite.
 */
export class SwarmBlackboard {
  constructor({
    db = null,
    kernel = null,
    swarmId,
    sessionId = null,
    initialData = null,
    initialArtifacts = null,
    onEvent = null,
  } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.swarmId = swarmId;
    this.sessionId = sessionId;
    this._onEvent = onEvent;
    this.entries = new Map();
    this.artifacts = [];

    if (initialData && typeof initialData === 'object') {
      const source = initialData.entries && typeof initialData.entries === 'object' && !Array.isArray(initialData.entries)
        ? initialData.entries
        : initialData;
      for (const [key, entry] of Object.entries(source)) {
        if (entry && typeof entry === 'object' && 'value' in entry && 'version' in entry) {
          this.entries.set(key, {
            key,
            value: entry.value,
            version: Number(entry.version) || 1,
            author: entry.author || 'system',
            updatedAt: entry.updatedAt || new Date().toISOString(),
          });
        } else {
          this.entries.set(key, {
            key,
            value: entry,
            version: 1,
            author: 'system',
            updatedAt: new Date().toISOString(),
          });
        }
      }
    }

    if (Array.isArray(initialArtifacts)) {
      this.artifacts = initialArtifacts.map((a) => ({ ...a }));
    }
  }

  _emit(event) {
    const payload = {
      swarmId: this.swarmId,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      ...event,
    };
    this.kernel?.emit('swarm:event', payload);
    if (typeof this._onEvent === 'function') {
      try {
        this._onEvent(payload);
      } catch {
        // Ignore observer callback errors
      }
    }
  }

  _persistBlackboard() {
    if (!this.db?.raw || !this.swarmId) return;
    try {
      this.db.raw
        .prepare('UPDATE swarm_runs SET blackboard_json = ? WHERE id = ?')
        .run(safeJsonStringify(this.snapshot(), '{}'), this.swarmId);
    } catch {
      // Resilient when running without persisted swarm_runs row
    }
  }

  _persistArtifacts() {
    if (!this.db?.raw || !this.swarmId) return;
    try {
      this.db.raw
        .prepare('UPDATE swarm_runs SET artifacts_json = ? WHERE id = ?')
        .run(safeJsonStringify(this.artifacts, '[]'), this.swarmId);
    } catch {
      // Resilient when running without persisted swarm_runs row
    }
  }

  set(key, value, { author = 'system', expectedVersion = null } = {}) {
    if (typeof key !== 'string' || !key.trim()) {
      throw new Error('Blackboard key must be a non-empty string');
    }
    const cleanKey = key.trim();
    const existing = this.entries.get(cleanKey);
    const currentVersion = existing ? existing.version : 0;

    if (expectedVersion !== null && expectedVersion !== undefined && currentVersion !== Number(expectedVersion)) {
      const err = new Error(
        `Blackboard version conflict for "${cleanKey}": expected v${expectedVersion}, actual v${currentVersion}`
      );
      err.code = 'BLACKBOARD_VERSION_CONFLICT';
      err.key = cleanKey;
      err.expectedVersion = Number(expectedVersion);
      err.actualVersion = currentVersion;
      throw err;
    }

    const record = {
      key: cleanKey,
      value,
      version: currentVersion + 1,
      author: String(author || 'system'),
      updatedAt: new Date().toISOString(),
    };

    this.entries.set(cleanKey, record);
    this._persistBlackboard();
    this._emit({
      type: 'blackboard',
      key: record.key,
      value: record.value,
      version: record.version,
      author: record.author,
      updatedAt: record.updatedAt,
    });
    return { ...record };
  }

  get(key, fallback = undefined) {
    if (!this.entries.has(key)) return fallback;
    return this.entries.get(key).value;
  }

  getEntry(key) {
    const entry = this.entries.get(key);
    return entry ? { ...entry } : null;
  }

  snapshot() {
    const out = {};
    for (const [k, v] of this.entries.entries()) {
      out[k] = {
        key: v.key,
        value: v.value,
        version: v.version,
        author: v.author,
        updatedAt: v.updatedAt,
      };
    }
    return out;
  }

  toContextPrompt(keys = null, maxChars = 4000) {
    let entries;
    if (Array.isArray(keys) && keys.length > 0) {
      entries = keys.map((k) => this.entries.get(k)).filter(Boolean);
    } else {
      entries = Array.from(this.entries.values());
    }
    if (entries.length === 0) return '';

    const lines = ['### Shared Blackboard'];
    let used = lines[0].length;
    for (const entry of entries) {
      const valStr = typeof entry.value === 'string'
        ? entry.value
        : safeJsonStringify(entry.value, String(entry.value));
      const compactVal = valStr.length > 900 ? valStr.slice(0, 897) + '...' : valStr;
      const line = `- **${entry.key}** (v${entry.version} · ${entry.author}): ${compactVal}`;
      if (used + line.length + 1 > maxChars) {
        lines.push('- ...[additional blackboard entries truncated]');
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }

  putArtifact({ title, kind = 'markdown', content, author = 'system', nodeId = null, modelId = null }) {
    const now = new Date().toISOString();
    const id = `art_${crypto.randomUUID().slice(0, 12)}`;
    const record = {
      id,
      sessionId: this.sessionId,
      swarmId: this.swarmId,
      nodeId: nodeId || null,
      title: String(title || 'Swarm Artifact'),
      kind: String(kind || 'markdown'),
      content: String(content ?? ''),
      author: String(author || 'system'),
      createdByModel: modelId || author || null,
      createdAt: now,
    };

    this.artifacts.push(record);
    this._persistArtifacts();

    // Also persist into shared artifacts table when present and sessionId exists
    if (this.db?.raw && this.sessionId) {
      try {
        this.db.raw.prepare(`
          INSERT INTO artifacts (id, session_id, title, kind, content, created_by_model, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.id,
          this.sessionId,
          record.title,
          record.kind,
          record.content,
          record.createdByModel,
          record.createdAt
        );
      } catch {
        // Ignore if artifacts table or foreign key session does not exist
      }
    }

    this._emit({
      type: 'artifact',
      artifact: record,
    });
    return { ...record };
  }

  listArtifacts() {
    return this.artifacts.map((a) => ({ ...a }));
  }
}

/**
 * Inter-agent pub/sub & direct message bus persisted in `swarm_messages`.
 */
export class SwarmMessageBus {
  constructor({ db = null, kernel = null, swarmId, sessionId = null, onEvent = null } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.swarmId = swarmId;
    this.sessionId = sessionId;
    this._onEvent = onEvent;
    this._memory = [];
    this._memSeq = 0;
  }

  _emit(event) {
    const payload = {
      swarmId: this.swarmId,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      ...event,
    };
    this.kernel?.emit('swarm:event', payload);
    if (typeof this._onEvent === 'function') {
      try {
        this._onEvent(payload);
      } catch {
        // Ignore observer callback errors
      }
    }
  }

  publish({ fromNode, toNode = '*', topic = 'finding', payload = {} }) {
    const now = new Date().toISOString();
    const sender = String(fromNode || 'system');
    const recipient = toNode === null || toNode === undefined || toNode === '' ? '*' : String(toNode);
    const cleanTopic = String(topic || 'finding');
    const serialized = safeJsonStringify(payload ?? {}, '{}');
    const normalizedPayload = safeJsonParse(serialized, {});

    let id = null;
    if (this.db?.raw && this.swarmId) {
      try {
        const info = this.db.raw.prepare(`
          INSERT INTO swarm_messages (swarm_id, from_node, to_node, topic, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(this.swarmId, sender, recipient, cleanTopic, serialized, now);
        id = Number(info.lastInsertRowid);
      } catch {
        // Fall through to in-memory record
      }
    }

    if (id === null) {
      this._memSeq += 1;
      id = this._memSeq;
      this._memory.push({
        id,
        swarmId: this.swarmId,
        fromNode: sender,
        toNode: recipient,
        topic: cleanTopic,
        payload: normalizedPayload,
        createdAt: now,
      });
    }

    const message = {
      id,
      swarmId: this.swarmId,
      fromNode: sender,
      toNode: recipient,
      topic: cleanTopic,
      payload: normalizedPayload,
      createdAt: now,
    };

    this._emit({
      type: 'message',
      message,
    });
    return message;
  }

  inbox(nodeId, { sinceId = 0, topics = null } = {}) {
    const minId = Number(sinceId) || 0;
    const topicSet = Array.isArray(topics) && topics.length > 0 ? new Set(topics) : null;

    let rows;
    if (this.db?.raw && this.swarmId) {
      try {
        rows = this.db.raw
          .prepare(`
            SELECT * FROM swarm_messages
            WHERE swarm_id = ?
              AND id > ?
              AND (to_node = ? OR to_node = '*' OR to_node IS NULL)
              AND from_node != ?
            ORDER BY id ASC
          `)
          .all(this.swarmId, minId, nodeId, nodeId)
          .map(hydrateMessage);
      } catch {
        rows = this._memory.filter(
          (m) => m.id > minId && (m.toNode === nodeId || m.toNode === '*' || !m.toNode) && m.fromNode !== nodeId
        );
      }
    } else {
      rows = this._memory.filter(
        (m) => m.id > minId && (m.toNode === nodeId || m.toNode === '*' || !m.toNode) && m.fromNode !== nodeId
      );
    }

    if (topicSet) {
      return rows.filter((m) => topicSet.has(m.topic));
    }
    return rows;
  }

  formatInboxForPrompt(nodeId, maxChars = 2500) {
    const msgs = this.inbox(nodeId);
    if (msgs.length === 0) return '';
    const lines = [`### Inbox Messages for \`${nodeId}\``];
    let used = lines[0].length;
    for (const m of msgs) {
      const body = typeof m.payload === 'string'
        ? m.payload
        : (m.payload?.summary || m.payload?.text || m.payload?.message || safeJsonStringify(m.payload, '{}'));
      const compactBody = String(body).length > 420 ? String(body).slice(0, 417) + '...' : String(body);
      const line = `- [#${m.id} · ${m.topic}] \`${m.fromNode}\` → \`${m.toNode}\`: ${compactBody}`;
      if (used + line.length + 1 > maxChars) {
        lines.push('- ...[older/additional messages truncated]');
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }

  history(limit = 200) {
    const cap = Math.max(1, Math.min(Number(limit) || 200, 2000));
    if (this.db?.raw && this.swarmId) {
      try {
        const rows = this.db.raw
          .prepare(`
            SELECT * FROM (
              SELECT * FROM swarm_messages WHERE swarm_id = ? ORDER BY id DESC LIMIT ?
            ) ORDER BY id ASC
          `)
          .all(this.swarmId, cap);
        return rows.map(hydrateMessage);
      } catch {
        return this._memory.slice(-cap);
      }
    }
    return this._memory.slice(-cap);
  }
}

function hydrateMessage(r) {
  return {
    id: Number(r.id),
    swarmId: r.swarm_id,
    fromNode: r.from_node,
    toNode: r.to_node || '*',
    topic: r.topic || 'finding',
    payload: safeJsonParse(r.payload_json, {}),
    createdAt: r.created_at,
  };
}

function hydrateNode(r) {
  return {
    swarmId: r.swarm_id,
    id: r.id,
    label: r.label,
    role: r.role,
    modelId: r.model_id,
    strategy: r.strategy,
    sandboxMode: r.sandbox_mode,
    deps: safeJsonParse(r.deps_json, []),
    status: r.status,
    attempts: Number(r.attempts || 0),
    maxRetries: Number(r.max_retries ?? DEFAULT_MAX_RETRIES),
    inputTokens: Number(r.input_tokens || 0),
    outputTokens: Number(r.output_tokens || 0),
    cachedTokens: Number(r.cached_tokens || 0),
    costUsd: Number(r.cost_usd || 0),
    durationMs: Number(r.duration_ms || 0),
    outputText: r.output_text ?? null,
    errorMessage: r.error_message ?? null,
    startedAt: r.started_at ?? null,
    finishedAt: r.finished_at ?? null,
  };
}

function hydrateSwarmRun(r) {
  return {
    id: r.id,
    sessionId: r.session_id,
    name: r.name,
    goal: r.goal,
    presetId: r.preset_id ?? null,
    status: r.status,
    dag: safeJsonParse(r.dag_json, {}),
    maxConcurrency: Number(r.max_concurrency || DEFAULT_MAX_CONCURRENCY),
    budgetUsd: Number(r.budget_usd ?? DEFAULT_BUDGET_USD),
    spentUsd: Number(r.spent_usd || 0),
    blackboard: safeJsonParse(r.blackboard_json, {}),
    artifacts: safeJsonParse(r.artifacts_json, []),
    summary: r.summary ?? null,
    errorMessage: r.error_message ?? null,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? null,
  };
}

/**
 * Parse optional `[BB_SET key=...]value[/BB_SET]` and `[MSG to=... topic=...]body[/MSG]`
 * directives from model output into Blackboard & MessageBus updates.
 */
function parseAndApplyDirectives(text, { nodeId, blackboard, bus }) {
  const source = String(text || '');
  if (!source) return { bbUpdates: 0, msgPublished: 0 };

  let bbUpdates = 0;
  let msgPublished = 0;
  let total = 0;

  // Strip fenced ```...``` code blocks before parsing directives so examples are not executed.
  let working = source.replace(/```[\s\S]*?```/g, '\n');

  // Block form: [BB_SET key=foo]value[/BB_SET] — strip ALL matched spans before single-line pass.
  const bbBlockRe = /\[BB_SET\s+key=["']?([a-zA-Z0-9_.:-]+)["']?\s*\]([\s\S]*?)\[\/BB_SET\]/gi;
  working = working.replace(bbBlockRe, (_full, rawKey, rawContent) => {
    if (total < MAX_DIRECTIVES_PER_NODE) {
      const key = String(rawKey || '').trim();
      if (key && !key.toLowerCase().startsWith('swarm.')) {
        const rawVal = String(rawContent || '').trim();
        const parsedVal = safeJsonParse(rawVal, rawVal);
        try {
          blackboard.set(key, parsedVal, { author: nodeId });
          bbUpdates += 1;
          total += 1;
        } catch {
          // Ignore invalid directive
        }
      }
    }
    return '\n';
  });

  // Block form: [MSG to=target topic=finding]body[/MSG] — strip ALL matched spans before single-line pass.
  const msgBlockRe = /\[MSG\s+to=["']?([a-zA-Z0-9_.*-]+)["']?(?:\s+topic=["']?([a-zA-Z0-9_.:-]+)["']?)?\s*\]([\s\S]*?)\[\/MSG\]/gi;
  working = working.replace(msgBlockRe, (_full, rawTo, rawTopic, rawContent) => {
    if (total < MAX_DIRECTIVES_PER_NODE) {
      const toNode = String(rawTo || '').trim();
      const topic = String(rawTopic || 'finding').trim();
      const rawBody = String(rawContent || '').trim();
      const parsedBody = safeJsonParse(rawBody, { summary: rawBody });
      try {
        bus.publish({ fromNode: nodeId, toNode, topic, payload: parsedBody });
        msgPublished += 1;
        total += 1;
      } catch {
        // Ignore invalid directive
      }
    }
    return '\n';
  });

  // Single-line form: [BB_SET key=foo] value (block spans already stripped above).
  const bbLineRe = /^\[BB_SET\s+key=["']?([a-zA-Z0-9_.:-]+)["']?\s*\](?!.*\[\/BB_SET\])\s*(.+)$/gim;
  let match;
  while ((match = bbLineRe.exec(working)) !== null && total < MAX_DIRECTIVES_PER_NODE) {
    const key = match[1].trim();
    if (!key || key.toLowerCase().startsWith('swarm.')) continue;
    const rawVal = match[2].trim();
    const parsedVal = safeJsonParse(rawVal, rawVal);
    try {
      blackboard.set(key, parsedVal, { author: nodeId });
      bbUpdates += 1;
      total += 1;
    } catch {
      // Ignore invalid directive
    }
  }

  // Single-line form: [MSG to=target topic=finding] body (block spans already stripped above).
  const msgLineRe = /^\[MSG\s+to=["']?([a-zA-Z0-9_.*-]+)["']?(?:\s+topic=["']?([a-zA-Z0-9_.:-]+)["']?)?\s*\](?!.*\[\/MSG\])\s*(.+)$/gim;
  while ((match = msgLineRe.exec(working)) !== null && total < MAX_DIRECTIVES_PER_NODE) {
    const toNode = match[1].trim();
    const topic = (match[2] || 'finding').trim();
    const rawBody = match[3].trim();
    const parsedBody = safeJsonParse(rawBody, { summary: rawBody });
    try {
      bus.publish({ fromNode: nodeId, toNode, topic, payload: parsedBody });
      msgPublished += 1;
      total += 1;
    } catch {
      // Ignore invalid directive
    }
  }

  return { bbUpdates, msgPublished };
}

function extractSearchKeywords(goal, role) {
  const roleDefaults = {
    explorer: ['export', 'class', 'create'],
    orchestrator: ['constructor', 'service', 'route'],
    reviewer: ['eval', 'exec', 'auth', 'token', 'password', 'path'],
    debugger: ['catch', 'timeout', 'retry', 'sql', 'async'],
    coder: ['function', 'export', 'test'],
    judge: ['export', 'summary'],
  };
  const stopWords = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'review', 'code', 'plan']);
  const tokens = String(goal || '')
    .toLowerCase()
    .match(/[a-z][a-z0-9_-]{3,}/g) || [];
  const unique = [];
  for (const t of tokens) {
    if (!stopWords.has(t) && !unique.includes(t)) unique.push(t);
    if (unique.length >= 2) break;
  }
  const fallback = roleDefaults[role] || ['export'];
  for (const f of fallback) {
    if (!unique.includes(f)) unique.push(f);
    if (unique.length >= 3) break;
  }
  return unique.slice(0, 3);
}

/**
 * Multi-Agent Swarm & Parallel DAG Engine (OmniAgent v6.0 Ω).
 */
export class SwarmEngine {
  constructor({
    db = null,
    kernel = null,
    trajectory = null,
    budget = null,
    registry = null,
    router = null,
    adapters = null,
    engine = null,
    tools = null,
    configImporter = null,
    logger = null,
  } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
    this.budget = budget;
    this.registry = registry;
    this.router = router;
    this.adapters = adapters;
    this.engine = engine;
    this.tools = tools;
    this.configImporter = configImporter;
    this.logger = logger;
    this._active = new Map(); // swarmId => { controller, nodeControllers, sessionId, onEvent }
  }

  getPresets() {
    return cloneJson(SWARM_PRESETS);
  }

  _findPreset(presetId) {
    if (!presetId) return null;
    return SWARM_PRESETS.find((p) => p.id === presetId) || null;
  }

  _resolveModelId(node, { strategy = 'balanced', modelOverrides = {} } = {}) {
    if (modelOverrides && modelOverrides[node.id]) {
      return String(modelOverrides[node.id]);
    }
    if (node.modelId) {
      return String(node.modelId);
    }

    const nodeStrategy = node.strategy || strategy || 'balanced';
    const preferred = node.preferredModelId || null;

    if (this.router && typeof this.router.selectModel === 'function') {
      try {
        if (preferred && this.registry?.getModel) {
          const m = this.registry.getModel(preferred);
          if (m && m.enabled && m.providerEnabled !== false) {
            return m.id;
          }
        }
        const picked = this.router.selectModel({
          role: node.role || 'coder',
          strategy: nodeStrategy,
        });
        if (picked?.model?.id) return picked.model.id;
      } catch {
        // Fallback below
      }
    }

    if (preferred) return preferred;
    return 'deepseek/deepseek-v4';
  }

  _estimateNodeCostUsd(modelId) {
    const model = this.registry?.getModel?.(modelId);
    if (!model) return 0.002;
    if (model.tier === 'local') return 0;
    const inPrice = Number(model.inputPricePerM ?? 1.0);
    const outPrice = Number(model.outputPricePerM ?? 3.0);
    const est = (1200 / 1_000_000) * inPrice + (500 / 1_000_000) * outPrice;
    return Number(Math.min(0.25, Math.max(0.0001, est)).toFixed(6));
  }

  _isModelLiveReady(modelId) {
    if (!this.registry) return Boolean(this.adapters?.invoke);
    if (String(modelId || '').startsWith('bridge/')) return Boolean(this.adapters?.invoke);
    const model = this.registry.getModel?.(modelId);
    if (!model) return false;
    return Boolean(model.liveReady);
  }

  _emitEvent(swarmId, sessionId, event, onEvent = null) {
    const payload = {
      swarmId,
      sessionId,
      timestamp: new Date().toISOString(),
      ...event,
    };
    this.kernel?.emit('swarm:event', payload);
    if (typeof onEvent === 'function') {
      try {
        onEvent(payload);
      } catch {
        // Never break swarm scheduling due to subscriber errors
      }
    }
  }

  _ensureSession({ sessionId = null, name = null, goal = '', workspacePath = null } = {}) {
    const resolvedWs = path.resolve(workspacePath || process.cwd());
    if (sessionId) {
      if (this.db?.raw) {
        const row = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (!row) throw new Error(`Session not found: ${sessionId}`);
        return row;
      }
      return {
        id: sessionId,
        workspace_path: resolvedWs,
        sandbox_mode: 'read-only',
        approval_policy: 'balanced',
        budget_usd: DEFAULT_BUDGET_USD,
      };
    }

    const title = name ? `Swarm: ${name}` : `Swarm: ${String(goal || 'Untitled').slice(0, 48)}`;
    if (this.engine && typeof this.engine.createSession === 'function') {
      const created = this.engine.createSession({
        title,
        sandboxMode: 'read-only',
        workspacePath: resolvedWs,
      });
      if (this.db?.raw) {
        return this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(created.id);
      }
      return {
        id: created.id,
        workspace_path: resolvedWs,
        sandbox_mode: 'read-only',
        approval_policy: 'balanced',
        budget_usd: created.budgetUsd ?? DEFAULT_BUDGET_USD,
      };
    }

    const id = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    if (this.db?.raw) {
      const rootModelId = this.router?.selectModel?.({ role: 'orchestrator' })?.model?.id || 'anthropic/claude-opus-4.7';
      this.db.raw.prepare(`
        INSERT INTO sessions (
          id, title, status, root_model_id, sandbox_mode, workspace_mode,
          workspace_path, approval_policy, plan_first, plan_status, budget_usd,
          created_at, updated_at
        ) VALUES (?, ?, 'idle', ?, 'read-only', 'inherit', ?, 'balanced', 0, 'none', ?, ?, ?)
      `).run(id, title, rootModelId, resolvedWs, DEFAULT_BUDGET_USD, now, now);
      return this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    }

    return {
      id,
      workspace_path: resolvedWs,
      sandbox_mode: 'read-only',
      approval_policy: 'balanced',
      budget_usd: DEFAULT_BUDGET_USD,
    };
  }

  _persistNodeRow(swarmId, nodeState) {
    if (!this.db?.raw) return;
    this.db.raw.prepare(`
      INSERT INTO swarm_nodes (
        swarm_id, id, label, role, model_id, strategy, sandbox_mode, deps_json,
        status, attempts, max_retries, input_tokens, output_tokens, cached_tokens,
        cost_usd, duration_ms, output_text, error_message, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(swarm_id, id) DO UPDATE SET
        model_id = excluded.model_id,
        strategy = excluded.strategy,
        sandbox_mode = excluded.sandbox_mode,
        deps_json = excluded.deps_json,
        status = excluded.status,
        attempts = excluded.attempts,
        max_retries = excluded.max_retries,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cached_tokens = excluded.cached_tokens,
        cost_usd = excluded.cost_usd,
        duration_ms = excluded.duration_ms,
        output_text = excluded.output_text,
        error_message = excluded.error_message,
        started_at = excluded.started_at,
        finished_at = excluded.finished_at
    `).run(
      swarmId,
      nodeState.id,
      nodeState.label,
      nodeState.role,
      nodeState.modelId,
      nodeState.strategy,
      nodeState.sandboxMode,
      safeJsonStringify(nodeState.deps, '[]'),
      nodeState.status,
      nodeState.attempts,
      nodeState.maxRetries,
      nodeState.inputTokens,
      nodeState.outputTokens,
      nodeState.cachedTokens,
      nodeState.costUsd,
      nodeState.durationMs,
      nodeState.outputText,
      nodeState.errorMessage,
      nodeState.startedAt,
      nodeState.finishedAt
    );
  }

  _safePersistNodeRow(swarmId, nodeState) {
    try {
      this._persistNodeRow(swarmId, nodeState);
    } catch (err) {
      this.logger?.warn?.(
        'swarm',
        `Failed to persist node "${nodeState?.id}" for swarm "${swarmId}": ${err?.message || err}`
      );
    }
  }

  _updateSwarmRun(swarmId, patch) {
    if (!this.db?.raw) return;
    const fields = [];
    const params = [];
    const colMap = {
      status: 'status',
      spentUsd: 'spent_usd',
      summary: 'summary',
      errorMessage: 'error_message',
      finishedAt: 'finished_at',
      blackboardJson: 'blackboard_json',
      artifactsJson: 'artifacts_json',
    };
    for (const [k, col] of Object.entries(colMap)) {
      if (patch[k] !== undefined) {
        fields.push(`${col} = ?`);
        params.push(patch[k]);
      }
    }
    if (fields.length === 0) return;
    params.push(swarmId);
    this.db.raw.prepare(`UPDATE swarm_runs SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  }

  /**
   * Plan a swarm DAG from a preset or custom nodes/edges without executing it.
   */
  planSwarm({
    goal = '',
    presetId = 'full-stack-architecture',
    strategy = 'balanced',
    modelOverrides = {},
    nodes = null,
    edges = null,
    name = null,
  } = {}) {
    const preset = (!nodes || nodes.length === 0) ? this._findPreset(presetId) : null;
    if ((!nodes || nodes.length === 0) && !preset) {
      throw new Error(`Unknown swarm preset: ${presetId}`);
    }

    const rawNodes = cloneJson(nodes && nodes.length > 0 ? nodes : preset.nodes);
    const rawEdges = cloneJson(edges !== null && edges !== undefined ? edges : (preset?.edges || []));
    const dag = validateDag(rawNodes, rawEdges);

    const plannedNodes = dag.topoOrder.map((id) => {
      const n = dag.nodeMap.get(id);
      const modelId = this._resolveModelId(n, { strategy, modelOverrides });
      const resolvedModel = this.registry?.getModel?.(modelId);
      return {
        id: n.id,
        label: n.label || n.id,
        role: n.role || 'worker',
        strategy: n.strategy || strategy,
        sandboxMode: n.sandboxMode || 'read-only',
        deps: dag.depsMap.get(n.id) || [],
        condition: normalizeCondition(n.condition, 'all_deps_ok'),
        maxRetries: Number.isInteger(n.maxRetries) ? Math.max(0, n.maxRetries) : DEFAULT_MAX_RETRIES,
        timeoutMs: Number(n.timeoutMs) > 0 ? Number(n.timeoutMs) : DEFAULT_NODE_TIMEOUT_MS,
        allowTools: n.allowTools !== false,
        prompt: n.prompt || '',
        modelId,
        modelDisplayName: resolvedModel?.displayName || modelId,
        liveReady: this._isModelLiveReady(modelId),
      };
    });

    return {
      name: name || preset?.name || 'Custom Swarm DAG',
      presetId: preset?.id || (nodes ? null : presetId),
      goal: String(goal || ''),
      nodes: plannedNodes,
      edges: dag.edges,
      levels: dag.levels,
      topoOrder: dag.topoOrder,
    };
  }

  /**
   * Perform genuine read-only workspace grounding via the ToolRegistry.
   */
  async _groundWorkspace({ workspacePath, sessionId, runId, modelId, goal, role, approvalPolicy, signal }) {
    const empty = { exists: false, rootEntries: [], subEntries: {}, keywordHits: [], sampleFile: null };
    if (!workspacePath || !fs.existsSync(workspacePath)) return empty;

    const result = { exists: true, rootEntries: [], subEntries: {}, keywordHits: [], sampleFile: null };
    const execCtx = {
      kernel: this.kernel || { runHook: async () => ({ blocked: false, results: [] }) },
      sessionId,
      runId,
      modelId,
      workspacePath,
      sandboxMode: 'read-only',
      approvalPolicy: approvalPolicy || 'balanced',
      signal,
    };

    try {
      if (this.tools && typeof this.tools.execute === 'function') {
        const listRes = await this.tools.execute('list_files', { dir: '.' }, execCtx);
        if (Array.isArray(listRes?.entries)) {
          result.rootEntries = listRes.entries.slice(0, 30);
          // Inspect up to 2 key subdirectories like src / tests
          const keyDirs = listRes.entries
            .filter((e) => e.type === 'dir' && ['src', 'lib', 'tests', 'app', 'public'].includes(e.name))
            .slice(0, 2);
          for (const d of keyDirs) {
            const subRes = await this.tools.execute('list_files', { dir: d.name }, execCtx);
            if (Array.isArray(subRes?.entries)) {
              result.subEntries[d.name] = subRes.entries.slice(0, 20);
            }
          }
        }

        const keywords = extractSearchKeywords(goal, role);
        for (const kw of keywords) {
          if (signal?.aborted) break;
          const grepRes = await this.tools.execute('grep_search', { query: kw }, execCtx);
          if (Array.isArray(grepRes?.matches) && grepRes.matches.length > 0) {
            result.keywordHits.push({
              query: kw,
              count: grepRes.matches.length,
              samples: grepRes.matches.slice(0, 5),
            });
          }
        }

        // Read a representative file (package.json or README.md or first code file)
        const candidateNames = ['package.json', 'README.md'];
        let chosenPath = result.rootEntries.find((e) => e.type === 'file' && candidateNames.includes(e.name))?.name || null;
        if (!chosenPath && result.keywordHits.length > 0 && result.keywordHits[0].samples[0]?.file) {
          chosenPath = result.keywordHits[0].samples[0].file;
        }
        if (chosenPath && !signal?.aborted) {
          const readRes = await this.tools.execute('read_file', { path: chosenPath }, execCtx);
          if (readRes?.content && !readRes.error && !readRes.blocked) {
            result.sampleFile = {
              path: chosenPath,
              size: readRes.size || readRes.content.length,
              excerpt: readRes.content.slice(0, 600),
            };
          }
        }
      } else {
        // Lightweight direct fs fallback when tools registry is omitted
        const entries = fs.readdirSync(workspacePath, { withFileTypes: true }).slice(0, 30);
        result.rootEntries = entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' }));
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
    }

    return result;
  }

  _formatGroundingMarkdown(grounding) {
    if (!grounding?.exists) return '';
    const lines = ['#### Workspace Grounding (Read-Only)'];
    if (grounding.rootEntries.length > 0) {
      const formatted = grounding.rootEntries
        .slice(0, 20)
        .map((e) => `${e.type === 'dir' ? '[D]' : '[F]'} \`${e.name}\``)
        .join(', ');
      lines.push(`- **Root entries (${grounding.rootEntries.length})**: ${formatted}`);
    }
    for (const [dir, entries] of Object.entries(grounding.subEntries || {})) {
      lines.push(`- **\`${dir}/\` (${entries.length})**: ${entries.slice(0, 12).map((e) => `\`${e.name}\``).join(', ')}`);
    }
    if (grounding.keywordHits.length > 0) {
      const hitSummary = grounding.keywordHits
        .map((h) => `\`${h.query}\` (${h.count} hits: ${h.samples.slice(0, 3).map((s) => `${s.file}:${s.line}`).join(', ')})`)
        .join('; ');
      lines.push(`- **Keyword hits**: ${hitSummary}`);
    }
    if (grounding.sampleFile) {
      lines.push(`- **Inspected file**: \`${grounding.sampleFile.path}\` (${grounding.sampleFile.size} bytes)`);
    }
    return lines.join('\n');
  }

  _buildSimulatedRoleAnalysis({ node, goal, grounding, upstreamOutputs, blackboard, bus, deps }) {
    const fileList = grounding?.rootEntries?.slice(0, 12).map((e) => `${e.type === 'dir' ? '📁' : '📄'} ${e.name}`).join(', ') || '（无本地工作区挂载）';
    const subCount = Object.values(grounding?.subEntries || {}).reduce((acc, arr) => acc + arr.length, 0);
    const hitItems = grounding?.keywordHits?.flatMap((h) => h.samples.slice(0, 3).map((s) => `- \`${s.file}:${s.line}\` — ${s.preview.slice(0, 90)}`)) || [];

    const roleTitleMap = {
      explorer: '仓库侦察与拓扑映射',
      orchestrator: '架构设计评审与演进建议',
      reviewer: '风险审计与缺陷排查',
      debugger: '根因分析与性能瓶颈诊断',
      coder: '工程实现与测试加固方案',
      judge: '终审判决与优先级收敛',
    };
    const sectionTitle = roleTitleMap[node.role] || '专项协同分析';

    const sections = [
      `## [${node.label}] ${sectionTitle}`,
      `> 模式: Workspace-Grounded Analysis (No-Key Simulated) · 模型: \`${node.modelId}\` · 沙箱: \`${node.sandboxMode}\``,
      '',
      `**任务目标**: ${goal}`,
      '',
      '### 1. 工作区实测观测',
      `- 根目录条目 (${grounding?.rootEntries?.length || 0} 项): ${fileList}`,
    ];

    if (subCount > 0) {
      const subDetails = Object.entries(grounding.subEntries)
        .map(([dir, list]) => `\`${dir}/\` (${list.length} 项: ${list.slice(0, 6).map((x) => x.name).join(', ')})`)
        .join('；');
      sections.push(`- 关键子目录: ${subDetails}`);
    }

    if (grounding?.sampleFile) {
      sections.push(`- 采样读取: \`${grounding.sampleFile.path}\` (${grounding.sampleFile.size} bytes)`);
    }

    if (hitItems.length > 0) {
      sections.push('', '### 2. 关键词检索命中', ...hitItems.slice(0, 8));
    }

    // Role-specific structured findings
    sections.push('', '### 3. 核心结论与建议');
    if (node.role === 'explorer') {
      sections.push(
        `- 已识别仓库核心结构（顶层 ${grounding?.rootEntries?.length || 0} 项，子目录采样 ${subCount} 项），为下游并行专家建立统一上下文。`,
        `- 建议下游节点重点核查命中文件${grounding?.keywordHits?.[0]?.samples?.[0]?.file ? ` \`${grounding.keywordHits[0].samples[0].file}\`` : ''} 的职责边界与异常处理。`
      );
      blackboard.set(`grounding.${node.id}`, {
        rootCount: grounding?.rootEntries?.length || 0,
        subCount,
        keyFiles: (grounding?.rootEntries || []).slice(0, 10).map((e) => e.name),
        keywordMatches: (grounding?.keywordHits || []).map((h) => ({ query: h.query, count: h.count })),
      }, { author: node.id });
    } else if (node.role === 'reviewer') {
      const hitFile = grounding?.keywordHits?.[0]?.samples?.[0]?.file || '核心入口模块';
      sections.push(
        `- **[安全/质量]** 重点复核 \`${hitFile}\` 中的边界输入校验、异常兜底与权限收口。`,
        `- **[兼容性]** 确保跨模块变更保持向后兼容，避免破坏已有导出签名与测试契约。`
      );
      blackboard.set(`finding.${node.id}`, {
        role: 'reviewer',
        focus: hitFile,
        severity: 'medium',
        checks: ['input-validation', 'sandbox-clamp', 'backward-compat'],
      }, { author: node.id });
    } else if (node.role === 'debugger') {
      const hitCount = (grounding?.keywordHits || []).reduce((s, h) => s + h.count, 0);
      sections.push(
        `- **[性能/稳定性]** 检索到 ${hitCount} 处相关实现点，建议关注并发竞争、超时取消与重试退避路径。`,
        `- **[可观测性]** 确保异常路径写入结构化状态与耗时/成本指标，避免静默失败。`
      );
      blackboard.set(`finding.${node.id}`, {
        role: 'debugger',
        hitCount,
        recommendations: ['abort-propagation', 'bounded-concurrency', 'latency-tracking'],
      }, { author: node.id });
    } else if (node.role === 'coder') {
      sections.push(
        `- **[最小变更策略]** 优先沿用现有模块接口与零依赖 Node 内置能力，避免引入额外运行时负担。`,
        `- **[验证护栏]** 对核心分支执行语法校验（\`node --check\`）与内存 SQLite 隔离冒烟测试。`
      );
      blackboard.set(`plan.${node.id}`, {
        role: 'coder',
        strategy: 'minimal-surgical-diff',
        verification: ['node --check', 'in-memory-sqlite-smoke'],
      }, { author: node.id });
    } else if (node.role === 'judge') {
      const upstreamNames = deps.filter((d) => upstreamOutputs.has(d));
      sections.push(
        `- 已整合 **${upstreamNames.length}** 个上游节点报告：${upstreamNames.map((id) => `\`${id}\``).join(', ') || '（无）'}。`,
        `- **P0（立即执行）**: 固化架构边界、沙箱权限收口与异常取消/重试链路。`,
        `- **P1（迭代加固）**: 完善黑板状态追踪、并发指标与可观测事件流。`,
        `- **P2（持续演进）**: 建立回归评测基准并持续追踪模型成本/延迟比。`
      );
      blackboard.set('swarm.verdict', {
        synthesizedBy: node.id,
        upstreamCount: upstreamNames.length,
        priorities: ['P0: Safety & Boundaries', 'P1: Observability & Reliability', 'P2: Evaluation & Cost'],
      }, { author: node.id });
    } else {
      sections.push(
        `- 已围绕「${goal}」完成结构化拆解，并写入共享黑板供协作节点读取。`,
        `- 建议将高内聚模块与状态持久化解耦，确保失败节点可单独重试与恢复。`
      );
      blackboard.set(`finding.${node.id}`, {
        role: node.role,
        summary: `Completed analysis for ${node.label}`,
        rootEntries: grounding?.rootEntries?.length || 0,
      }, { author: node.id });
    }

    // Publish a real finding message onto the SwarmMessageBus
    const firstHit = grounding?.keywordHits?.[0]?.samples?.[0];
    bus.publish({
      fromNode: node.id,
      toNode: '*',
      topic: node.role === 'judge' ? 'verdict' : 'finding',
      payload: {
        label: node.label,
        role: node.role,
        summary: firstHit
          ? `${node.label} inspected ${firstHit.file}:${firstHit.line} (${grounding.rootEntries.length} root entries)`
          : `${node.label} completed role analysis (${grounding?.rootEntries?.length || 0} root entries)`,
        upstreamCount: deps.filter((d) => upstreamOutputs.has(d)).length,
      },
    });

    if (upstreamOutputs.size > 0 && deps.length > 0) {
      sections.push('', '### 4. 引用的上游结论');
      for (const depId of deps) {
        if (!upstreamOutputs.has(depId)) continue;
        const snippet = String(upstreamOutputs.get(depId) || '').replace(/\s+/g, ' ').slice(0, 180);
        sections.push(`- **\`${depId}\`**: ${snippet}${snippet.length >= 180 ? '...' : ''}`);
      }
    }

    return sections.join('\n');
  }

  _buildNodePrompt({ node, goal, deps, upstreamOutputs, blackboard, bus, grounding }) {
    const parts = [
      `# Swarm Task`,
      `**Global Goal**: ${goal}`,
      `**Your Role**: ${node.label} (\`${node.id}\` · role=${node.role})`,
    ];

    if (node.prompt) {
      parts.push('', `## Node Instructions`, node.prompt);
    }

    if (this.configImporter?.listRules) {
      try {
        const rules = this.configImporter.listRules().filter((r) => r.enabled).slice(0, 3);
        if (rules.length > 0) {
          parts.push('', '## Project Rules');
          for (const r of rules) {
            parts.push(`- (${r.sourceType}) ${String(r.content || '').slice(0, 400)}`);
          }
        }
      } catch {
        // Ignore rule loading errors
      }
    }

    const bbText = blackboard.toContextPrompt(null, 3500);
    if (bbText) parts.push('', bbText);

    const inboxText = bus.formatInboxForPrompt(node.id, 2000);
    if (inboxText) parts.push('', inboxText);

    if (deps.length > 0) {
      const upstreamBlocks = [];
      for (const depId of deps) {
        if (!upstreamOutputs.has(depId)) continue;
        upstreamBlocks.push(`#### Upstream \`${depId}\`\n${truncateText(upstreamOutputs.get(depId), 2000)}`);
      }
      if (upstreamBlocks.length > 0) {
        parts.push('', '## Upstream Node Outputs', ...upstreamBlocks);
      }
    }

    const groundMd = this._formatGroundingMarkdown(grounding);
    if (groundMd) {
      parts.push('', groundMd);
    }

    parts.push(
      '',
      '## Coordination Protocol',
      'You may optionally emit directives in your output to coordinate with peer agents:',
      '- `[BB_SET key=finding.topic]compact value or JSON[/BB_SET]`',
      '- `[MSG to=* topic=finding]short cross-agent note[/MSG]`'
    );

    return parts.join('\n');
  }

  _buildSwarmSummary({ name, goal, status, nodes, blackboard, messages, spentUsd, durationMs }) {
    const counts = { completed: 0, failed: 0, aborted: 0, skipped: 0 };
    for (const n of nodes) {
      if (n.status in counts) counts[n.status] += 1;
    }

    const lines = [
      `# Swarm Report: ${name}`,
      `- **Status**: \`${status}\``,
      `- **Goal**: ${goal}`,
      `- **Nodes**: ${counts.completed} completed · ${counts.failed} failed · ${counts.aborted} aborted · ${counts.skipped} skipped (total ${nodes.length})`,
      `- **Spend**: $${Number(spentUsd || 0).toFixed(6)} · **Duration**: ${durationMs}ms`,
      `- **Blackboard Keys**: ${Object.keys(blackboard || {}).length} · **Messages**: ${messages.length}`,
      '',
      '## Node Results',
    ];

    for (const n of nodes) {
      lines.push(`### ${n.label} (\`${n.id}\`) — \`${n.status}\``);
      if (n.outputText) {
        lines.push(truncateText(n.outputText, 1200));
      } else if (n.errorMessage) {
        lines.push(`> Error: ${n.errorMessage}`);
      } else {
        lines.push('> (No output)');
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  _evaluateNodeReadiness({ node, deps, incomingEdges, nodeStates }) {
    if (deps.length === 0) return 'ready';

    // Wait until all dependencies reach a terminal state for 'any_dep_ok' / 'always',
    // or bail out immediately to 'skipped' for 'all_deps_ok' when any dep fails/aborts/skips.
    const depStatuses = deps.map((depId) => ({
      depId,
      status: nodeStates.get(depId)?.status || 'queued',
      edgeCondition: incomingEdges.get(`${depId}->${node.id}`) || node.condition || 'all_deps_ok',
    }));

    const effectiveCondition = normalizeCondition(node.condition, 'all_deps_ok');
    const allEdgesAlways = depStatuses.every((d) => d.edgeCondition === 'always');
    const anyEdgeAnyOk = depStatuses.some((d) => d.edgeCondition === 'any_dep_ok');

    if (effectiveCondition === 'always' || allEdgesAlways) {
      const allDone = depStatuses.every((d) => TERMINAL_STATUSES.has(d.status));
      return allDone ? 'ready' : 'waiting';
    }

    if (effectiveCondition === 'any_dep_ok' || anyEdgeAnyOk) {
      const allDone = depStatuses.every((d) => TERMINAL_STATUSES.has(d.status));
      if (!allDone) return 'waiting';
      const anyOk = depStatuses.some((d) => d.status === 'completed');
      return anyOk ? 'ready' : 'skip';
    }

    // Default: all_deps_ok
    const anyFailed = depStatuses.some((d) =>
      d.status === 'failed' || d.status === 'aborted' || d.status === 'skipped'
    );
    if (anyFailed) return 'skip';
    const allOk = depStatuses.every((d) => d.status === 'completed');
    return allOk ? 'ready' : 'waiting';
  }

  async _executeNodeWithRetries({
    swarmId,
    sessionId,
    nodeState,
    goal,
    deps,
    dag,
    nodeStates,
    blackboard,
    bus,
    workspacePath,
    sessionSandboxMode,
    approvalPolicy,
    useReAct,
    budgetState,
    groundingCache = null,
    swarmController,
    activeEntry,
    onEvent,
  }) {
    const maxRetries = Math.max(0, Number(nodeState.maxRetries ?? DEFAULT_MAX_RETRIES));
    const maxAttempts = 1 + maxRetries;
    const timeoutMs = Number(nodeState.timeoutMs) > 0 ? Number(nodeState.timeoutMs) : DEFAULT_NODE_TIMEOUT_MS;
    const effectiveSandbox = minSandboxMode(sessionSandboxMode || 'read-only', nodeState.sandboxMode || 'read-only');

    const upstreamOutputs = new Map();
    for (const depId of deps) {
      const depState = nodeStates.get(depId);
      if (depState && depState.status === 'completed' && depState.outputText !== null) {
        upstreamOutputs.set(depId, depState.outputText);
      }
    }

    let lastError = null;
    let totalIn = nodeState.inputTokens || 0;
    let totalOut = nodeState.outputTokens || 0;
    let totalCached = nodeState.cachedTokens || 0;
    let totalCost = nodeState.costUsd || 0;
    const nodeStartMs = Date.now();

    nodeState.status = 'running';
    nodeState.startedAt = new Date().toISOString();
    nodeState.errorMessage = null;
    this._safePersistNodeRow(swarmId, nodeState);

    this._emitEvent(swarmId, sessionId, {
      type: 'node_started',
      nodeId: nodeState.id,
      label: nodeState.label,
      role: nodeState.role,
      modelId: nodeState.modelId,
      sandboxMode: effectiveSandbox,
    }, onEvent);

    // Persistent per-node AbortController registered across attempts and retry backoff.
    // Strictly for run/node cancellation (never aborted by per-attempt adapter timeouts).
    const nodeController = new AbortController();
    activeEntry.nodeControllers.set(nodeState.id, nodeController);
    const onSwarmAbort = () => {
      if (!nodeController.signal.aborted) {
        nodeController.abort('swarm_aborted');
      }
    };
    if (swarmController.signal.aborted) {
      onSwarmAbort();
    } else {
      swarmController.signal.addEventListener('abort', onSwarmAbort, { once: true });
    }

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (swarmController.signal.aborted || nodeController.signal.aborted) {
          const reason = swarmController.signal.aborted
            ? (swarmController.signal.reason || 'swarm_aborted')
            : (nodeController.signal.reason || 'node_aborted');
          lastError = makeAbortError(
            swarmController.signal.aborted ? 'Swarm aborted' : `Node "${nodeState.id}" aborted`,
            reason
          );
          break;
        }

        nodeState.attempts = attempt;
        this._safePersistNodeRow(swarmId, nodeState);

        if (attempt > 1) {
          const backoffMs = Math.min(4000, 200 * Math.pow(2, attempt - 2));
          this._emitEvent(swarmId, sessionId, {
            type: 'node_retrying',
            nodeId: nodeState.id,
            attempt,
            maxAttempts,
            backoffMs,
            previousError: lastError?.message || null,
          }, onEvent);
          try {
            await sleepAbortable(backoffMs, nodeController.signal);
          } catch (abortErr) {
            lastError = abortErr;
            break;
          }
        }

        // Atomic budget reservation (local swarm cap + global BudgetManager)
        const estimateUsd = this._estimateNodeCostUsd(nodeState.modelId);
        let reservationId = null;
        let reservedLocal = 0;
        let reactTimedOut = false;
        let reactController = null;
        let reactTimeoutTimer = null;
        let onNodeAbortForReact = null;

        try {
          if (budgetState.spentUsd + budgetState.reservedUsd + estimateUsd > budgetState.budgetUsd + 1e-12) {
            const err = new Error(
              `Swarm budget exceeded: spent $${budgetState.spentUsd.toFixed(4)} + reserved $${budgetState.reservedUsd.toFixed(4)} + est $${estimateUsd.toFixed(4)} > cap $${budgetState.budgetUsd.toFixed(2)}`
            );
            err.code = 'BUDGET_EXCEEDED';
            throw err;
          }

          if (this.budget && typeof this.budget.reserve === 'function') {
            const res = this.budget.reserve(sessionId, estimateUsd);
            if (res && res.ok === false) {
              const err = new Error(res.reason || 'Session budget exceeded');
              err.code = 'BUDGET_EXCEEDED';
              throw err;
            }
            reservationId = res?.reservationId || null;
          }

          reservedLocal = estimateUsd;
          budgetState.reservedUsd += reservedLocal;

          if (nodeController.signal.aborted) {
            throw makeAbortError(
              swarmController.signal.aborted
                ? `Swarm aborted`
                : `Node "${nodeState.id}" aborted`,
              nodeController.signal.reason || 'node_aborted'
            );
          }

          const liveReady = this._isModelLiveReady(nodeState.modelId);
          const shouldGround = Boolean(workspacePath) && (!liveReady || nodeState.role === 'explorer' || nodeState.allowTools);
          let grounding = { exists: false, rootEntries: [], subEntries: {}, keywordHits: [], sampleFile: null };

          if (shouldGround) {
            if (groundingCache) {
              const rootKeywords = extractSearchKeywords(goal, 'explorer');
              const cacheKey = `${path.resolve(workspacePath)}::${rootKeywords.join(',')}`;
              let cachedPromise = groundingCache.get(cacheKey);
              if (!cachedPromise) {
                cachedPromise = this._groundWorkspace({
                  workspacePath,
                  sessionId,
                  runId: `${swarmId}:grounding`,
                  modelId: nodeState.modelId,
                  goal,
                  role: 'explorer',
                  approvalPolicy,
                  signal: swarmController.signal,
                }).catch((err) => {
                  groundingCache.delete(cacheKey);
                  throw err;
                });
                groundingCache.set(cacheKey, cachedPromise);
              }
              grounding = await awaitWithAbort(
                cachedPromise,
                nodeController.signal,
                `Node "${nodeState.id}" aborted`
              );
            } else {
              grounding = await this._groundWorkspace({
                workspacePath,
                sessionId,
                runId: `${swarmId}:${nodeState.id}`,
                modelId: nodeState.modelId,
                goal,
                role: nodeState.role,
                approvalPolicy,
                signal: nodeController.signal,
              });
            }
          }

          const prompt = this._buildNodePrompt({
            node: nodeState,
            goal,
            deps,
            upstreamOutputs,
            blackboard,
            bus,
            grounding,
          });

          let outputText = '';
          let attemptIn = 0;
          let attemptOut = 0;
          let attemptCached = 0;
          let attemptCost = 0;
          let usedReAct = false;

          if (useReAct && nodeState.allowTools && liveReady && this.engine && typeof this.engine.runReActLoop === 'function') {
            usedReAct = true;
            // Dedicated wall-clock AbortController for ReAct so timeout does not poison persistent nodeController.
            reactController = new AbortController();
            onNodeAbortForReact = () => {
              if (!reactController.signal.aborted) {
                reactController.abort(nodeController.signal.reason || 'node_aborted');
              }
            };
            if (nodeController.signal.aborted) {
              onNodeAbortForReact();
            } else {
              nodeController.signal.addEventListener('abort', onNodeAbortForReact, { once: true });
            }
            reactTimeoutTimer = setTimeout(() => {
              if (!reactController.signal.aborted) {
                reactTimedOut = true;
                reactController.abort('timeout');
              }
            }, timeoutMs);
            reactTimeoutTimer.unref?.();

            const reactRes = await this.engine.runReActLoop({
              sessionId,
              runId: `${swarmId}:${nodeState.id}`,
              modelId: nodeState.modelId,
              prompt,
              systemPrompt: `You are swarm agent "${nodeState.label}" (role: ${nodeState.role}) in a collaborative DAG.`,
              workspacePath,
              sandboxMode: effectiveSandbox,
              approvalPolicy: approvalPolicy || 'balanced',
              signal: reactController.signal,
              maxSteps: 4,
              allowConcurrent: true,
            });
            outputText = String(reactRes?.content || '');
            attemptIn = Number(reactRes?.inputTokens || 0);
            attemptOut = Number(reactRes?.outputTokens || 0);
            attemptCached = Number(reactRes?.cachedTokens || 0);
            attemptCost = Number(reactRes?.costUsd || 0);

            if (reactRes?.blocked || reactRes?.awaitingApproval) {
              totalIn += attemptIn;
              totalOut += attemptOut;
              totalCached += attemptCached;
              totalCost += attemptCost;
              budgetState.spentUsd += attemptCost;

              const statusMsg = reactRes.awaitingApproval
                ? `Node paused awaiting approval${reactRes.approval?.id ? ` (${reactRes.approval.id})` : ''}`
                : `Node blocked by policy: ${reactRes.reason || 'policy'}`;

              nodeState.status = 'failed';
              nodeState.outputText = outputText || null;
              nodeState.errorMessage = statusMsg;
              nodeState.inputTokens = totalIn;
              nodeState.outputTokens = totalOut;
              nodeState.cachedTokens = totalCached;
              nodeState.costUsd = Number(totalCost.toFixed(6));
              nodeState.durationMs = Date.now() - nodeStartMs;
              nodeState.finishedAt = new Date().toISOString();

              this._safePersistNodeRow(swarmId, nodeState);
              this._updateSwarmRun(swarmId, { spentUsd: Number(budgetState.spentUsd.toFixed(6)) });

              this._emitEvent(swarmId, sessionId, {
                type: 'node_failed',
                nodeId: nodeState.id,
                status: 'failed',
                blocked: Boolean(reactRes.blocked),
                awaitingApproval: Boolean(reactRes.awaitingApproval),
                approval: reactRes.approval || null,
                error: statusMsg,
                attempts: nodeState.attempts,
              }, onEvent);

              return {
                ok: false,
                blocked: Boolean(reactRes.blocked),
                awaitingApproval: Boolean(reactRes.awaitingApproval),
                error: new Error(statusMsg),
                nodeState,
              };
            }
          } else if (this.adapters && typeof this.adapters.invoke === 'function') {
            const invokeRes = await this.adapters.invoke({
              modelId: nodeState.modelId,
              systemPrompt: `You are swarm agent "${nodeState.label}" (role: ${nodeState.role}) collaborating via a shared blackboard and message bus.`,
              messages: [{ role: 'user', content: prompt }],
              role: nodeState.role,
              signal: nodeController.signal,
              timeoutMs,
              workspacePath,
              sandboxMode: effectiveSandbox,
              sessionId,
              runId: `${swarmId}:${nodeState.id}`,
              caller: `swarm:${swarmId}`,
            });

            if (nodeController.signal.aborted) {
              throw makeAbortError(
                swarmController.signal.aborted
                  ? 'Swarm aborted'
                  : `Node "${nodeState.id}" aborted`,
                nodeController.signal.reason || 'node_aborted'
              );
            }

            attemptIn = Number(invokeRes?.inputTokens || 0);
            attemptOut = Number(invokeRes?.outputTokens || 0);
            attemptCached = Number(invokeRes?.cachedTokens || 0);
            attemptCost = Number(invokeRes?.costUsd || 0);

            if (invokeRes?.mode === 'simulated' && grounding.exists) {
              outputText = this._buildSimulatedRoleAnalysis({
                node: nodeState,
                goal,
                grounding,
                upstreamOutputs,
                blackboard,
                bus,
                deps,
              });
            } else {
              outputText = String(invokeRes?.content || '');
            }
          } else {
            // Pure workspace-grounded execution when no adapter service is provided
            outputText = this._buildSimulatedRoleAnalysis({
              node: nodeState,
              goal,
              grounding,
              upstreamOutputs,
              blackboard,
              bus,
              deps,
            });
            attemptIn = Math.ceil(prompt.length / 4);
            attemptOut = Math.ceil(outputText.length / 4);
            attemptCost = 0;
          }

          // For non-ReAct execution, commit attemptCost to trajectory BEFORE finally calls budget.settle()
          // so subsequent waves observe committed session spend immediately without double-charging.
          if (!usedReAct && sessionId && attemptCost > 0 && this.trajectory && typeof this.trajectory.append === 'function') {
            try {
              this.trajectory.append({
                sessionId,
                runId: `${swarmId}:${nodeState.id}`,
                eventType: 'swarm_node_completed',
                modelId: nodeState.modelId,
                actor: 'swarm-engine',
                summary: `Swarm node「${nodeState.label}」(${nodeState.id}) attempt #${attempt}: $${attemptCost.toFixed(6)}`,
                payload: {
                  swarmId,
                  nodeId: nodeState.id,
                  label: nodeState.label,
                  role: nodeState.role,
                  attempt,
                },
                inputTokens: attemptIn,
                outputTokens: attemptOut,
                cachedTokens: attemptCached,
                costUsd: attemptCost,
              });
            } catch {
              // Ignore trajectory write error in degraded setups
            }
          }

          // Parse optional [BB_SET ...] & [MSG ...] directives from model output
          parseAndApplyDirectives(outputText, {
            nodeId: nodeState.id,
            blackboard,
            bus,
          });

          totalIn += attemptIn;
          totalOut += attemptOut;
          totalCached += attemptCached;
          totalCost += attemptCost;
          budgetState.spentUsd += attemptCost;

          nodeState.status = 'completed';
          nodeState.outputText = outputText;
          nodeState.errorMessage = null;
          nodeState.inputTokens = totalIn;
          nodeState.outputTokens = totalOut;
          nodeState.cachedTokens = totalCached;
          nodeState.costUsd = Number(totalCost.toFixed(6));
          nodeState.durationMs = Date.now() - nodeStartMs;
          nodeState.finishedAt = new Date().toISOString();

          this._safePersistNodeRow(swarmId, nodeState);
          this._updateSwarmRun(swarmId, { spentUsd: Number(budgetState.spentUsd.toFixed(6)) });

          if (nodeState.role === 'judge') {
            blackboard.putArtifact({
              title: `${nodeState.label} — Swarm Verdict`,
              kind: 'markdown',
              content: outputText,
              author: nodeState.id,
              nodeId: nodeState.id,
              modelId: nodeState.modelId,
            });
          }

          this._emitEvent(swarmId, sessionId, {
            type: 'node_completed',
            nodeId: nodeState.id,
            label: nodeState.label,
            modelId: nodeState.modelId,
            attempts: nodeState.attempts,
            durationMs: nodeState.durationMs,
            costUsd: nodeState.costUsd,
            inputTokens: nodeState.inputTokens,
            outputTokens: nodeState.outputTokens,
            outputPreview: outputText.slice(0, 240),
          }, onEvent);

          return { ok: true, nodeState };
        } catch (err) {
          lastError = err;

          // Classify abort origin cleanly (timeout vs user/swarm cancellation)
          const wasTimeout = Boolean(reactTimedOut || err?.isTimeout || err?.name === 'TimeoutError');
          const wasSwarmAbort = swarmController.signal.aborted;
          const wasNodeAbort = nodeController.signal.aborted && !wasSwarmAbort;
          const budgetBreach = isBudgetError(err);

          if (wasSwarmAbort || wasNodeAbort || (isAbortError(err) && !wasTimeout)) {
            nodeState.status = 'aborted';
            nodeState.errorMessage = wasSwarmAbort
              ? 'Aborted because swarm was cancelled'
              : (err?.message || 'Node aborted by user');
            nodeState.durationMs = Date.now() - nodeStartMs;
            nodeState.finishedAt = new Date().toISOString();
            this._safePersistNodeRow(swarmId, nodeState);
            this._emitEvent(swarmId, sessionId, {
              type: 'node_failed',
              nodeId: nodeState.id,
              status: 'aborted',
              error: nodeState.errorMessage,
              attempts: nodeState.attempts,
            }, onEvent);
            return { ok: false, aborted: true, error: err, nodeState };
          }

          if (budgetBreach) {
            nodeState.status = 'failed';
            nodeState.errorMessage = err.message;
            nodeState.durationMs = Date.now() - nodeStartMs;
            nodeState.finishedAt = new Date().toISOString();
            this._safePersistNodeRow(swarmId, nodeState);
            this._emitEvent(swarmId, sessionId, {
              type: 'node_failed',
              nodeId: nodeState.id,
              status: 'failed',
              error: err.message,
              code: 'BUDGET_EXCEEDED',
              attempts: nodeState.attempts,
            }, onEvent);
            return { ok: false, budgetExceeded: true, error: err, nodeState };
          }

          // Timeout or transient error — retry if attempts remain
          if (attempt < maxAttempts) {
            continue;
          }
        } finally {
          if (reactTimeoutTimer !== null) {
            clearTimeout(reactTimeoutTimer);
          }
          if (onNodeAbortForReact) {
            nodeController.signal.removeEventListener('abort', onNodeAbortForReact);
          }
          if (reservedLocal > 0) {
            budgetState.reservedUsd = Math.max(0, Number((budgetState.reservedUsd - reservedLocal).toFixed(8)));
          }
          if (reservationId && this.budget && typeof this.budget.settle === 'function') {
            this.budget.settle(reservationId);
          }
        }
      }
    } finally {
      swarmController.signal.removeEventListener('abort', onSwarmAbort);
      activeEntry.nodeControllers.delete(nodeState.id);
    }

    // Exhausted all retry attempts or exited on swarm/node abort
    if (swarmController.signal.aborted || nodeController.signal.aborted) {
      nodeState.status = 'aborted';
      nodeState.errorMessage = lastError?.message || (swarmController.signal.aborted ? 'Swarm aborted' : 'Node aborted by user');
    } else {
      nodeState.status = 'failed';
      nodeState.errorMessage = lastError?.message || 'Node failed after retries';
    }
    nodeState.durationMs = Date.now() - nodeStartMs;
    nodeState.finishedAt = new Date().toISOString();
    this._safePersistNodeRow(swarmId, nodeState);

    this._emitEvent(swarmId, sessionId, {
      type: 'node_failed',
      nodeId: nodeState.id,
      status: nodeState.status,
      error: nodeState.errorMessage,
      attempts: nodeState.attempts,
    }, onEvent);

    return { ok: false, aborted: nodeState.status === 'aborted', error: lastError, nodeState };
  }

  async _runScheduler({
    swarmId,
    sessionId,
    name,
    goal,
    dag,
    nodeStates,
    blackboard,
    bus,
    maxConcurrency,
    budgetUsd,
    initialSpentUsd = 0,
    failFast = false,
    workspacePath,
    sessionSandboxMode,
    approvalPolicy,
    useReAct = false,
    onEvent = null,
    startedAtMs = Date.now(),
  }) {
    const swarmController = new AbortController();
    const activeEntry = {
      controller: swarmController,
      nodeControllers: new Map(),
      sessionId,
      onEvent,
    };
    this._active.set(swarmId, activeEntry);

    const budgetState = {
      budgetUsd: Number.isFinite(Number(budgetUsd)) && Number(budgetUsd) >= 0 ? Number(budgetUsd) : DEFAULT_BUDGET_USD,
      spentUsd: Number(initialSpentUsd || 0),
      reservedUsd: 0,
    };

    const incomingEdges = new Map();
    for (const e of dag.edges) {
      incomingEdges.set(`${e.from}->${e.to}`, e.condition || 'all_deps_ok');
    }

    const concurrency = Math.max(1, Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY);
    const inFlight = new Map(); // nodeId => Promise
    const groundingCache = new Map(); // `${workspace}::${rootKeywords}` => Promise<grounding>
    let firstError = null;
    let failFastTriggered = false;

    const markSkipped = (nodeState, reason) => {
      nodeState.status = 'skipped';
      nodeState.errorMessage = reason;
      nodeState.finishedAt = new Date().toISOString();
      this._safePersistNodeRow(swarmId, nodeState);
      this._emitEvent(swarmId, sessionId, {
        type: 'node_skipped',
        nodeId: nodeState.id,
        label: nodeState.label,
        reason,
      }, onEvent);
    };

    try {
      while (true) {
        if (swarmController.signal.aborted) {
          for (const ns of nodeStates.values()) {
            if (ns.status === 'queued') {
              markSkipped(ns, 'Skipped because swarm was aborted');
            }
          }
          if (inFlight.size === 0) break;
          await Promise.race(inFlight.values());
          continue;
        }

        // Propagate skips for any queued node whose dependencies failed under its condition
        let propagated = true;
        while (propagated) {
          propagated = false;
          for (const id of dag.topoOrder) {
            const ns = nodeStates.get(id);
            if (ns.status !== 'queued') continue;
            const deps = dag.depsMap.get(id) || [];
            const readiness = this._evaluateNodeReadiness({ node: ns, deps, incomingEdges, nodeStates });
            if (readiness === 'skip') {
              markSkipped(ns, 'Upstream dependency did not succeed');
              propagated = true;
            }
          }
        }

        // Launch eligible ready nodes up to maxConcurrency
        if (!failFastTriggered) {
          for (const id of dag.topoOrder) {
            if (inFlight.size >= concurrency) break;
            if (swarmController.signal.aborted) break;
            const ns = nodeStates.get(id);
            if (ns.status !== 'queued') continue;
            const deps = dag.depsMap.get(id) || [];
            const readiness = this._evaluateNodeReadiness({ node: ns, deps, incomingEdges, nodeStates });
            if (readiness !== 'ready') continue;

            const promise = this._executeNodeWithRetries({
              swarmId,
              sessionId,
              nodeState: ns,
              goal,
              deps,
              dag,
              nodeStates,
              blackboard,
              bus,
              workspacePath,
              sessionSandboxMode,
              approvalPolicy,
              useReAct,
              budgetState,
              groundingCache,
              swarmController,
              activeEntry,
              onEvent,
            })
              .then((outcome) => {
                if (!outcome.ok && !outcome.aborted) {
                  if (!firstError) firstError = outcome.error;
                  if (failFast && !failFastTriggered) {
                    failFastTriggered = true;
                    swarmController.abort('fail_fast');
                  }
                }
              })
              .catch((err) => {
                if (!firstError) firstError = err;
                if (!swarmController.signal.aborted) {
                  swarmController.abort('internal_error');
                }
              })
              .finally(() => {
                inFlight.delete(id);
              });

            inFlight.set(id, promise);
          }
        }

        if (inFlight.size === 0) break;
        await Promise.race(inFlight.values());
      }
    } finally {
      if (inFlight.size > 0) {
        if (!swarmController.signal.aborted) {
          swarmController.abort('internal_error');
        }
        await Promise.allSettled(inFlight.values());
      }
      this._active.delete(swarmId);
    }

    const orderedNodes = dag.topoOrder.map((id) => nodeStates.get(id));
    const failedCount = orderedNodes.filter((n) => n.status === 'failed').length;
    const abortedCount = orderedNodes.filter((n) => n.status === 'aborted').length;
    const completedCount = orderedNodes.filter((n) => n.status === 'completed').length;

    let finalStatus = 'completed';
    if (swarmController.signal.aborted && !failFastTriggered) {
      finalStatus = 'aborted';
    } else if (abortedCount > 0 && completedCount === 0 && failedCount === 0) {
      finalStatus = 'aborted';
    } else if (failedCount > 0 && completedCount === 0) {
      finalStatus = 'failed';
    } else if (failedCount > 0 || abortedCount > 0) {
      finalStatus = failFast ? 'failed' : 'partial';
    }

    const durationMs = Date.now() - startedAtMs;
    const bbSnapshot = blackboard.snapshot();
    const messages = bus.history(500);
    const artifacts = blackboard.listArtifacts();
    const summary = this._buildSwarmSummary({
      name,
      goal,
      status: finalStatus,
      nodes: orderedNodes,
      blackboard: bbSnapshot,
      messages,
      spentUsd: budgetState.spentUsd,
      durationMs,
    });
    const finishedAt = new Date().toISOString();

    this._updateSwarmRun(swarmId, {
      status: finalStatus,
      spentUsd: Number(budgetState.spentUsd.toFixed(6)),
      summary,
      errorMessage: firstError?.message || null,
      finishedAt,
      blackboardJson: safeJsonStringify(bbSnapshot, '{}'),
      artifactsJson: safeJsonStringify(artifacts, '[]'),
    });

    if (this.trajectory && typeof this.trajectory.append === 'function') {
      try {
        this.trajectory.append({
          sessionId,
          eventType: finalStatus === 'aborted' ? 'swarm_aborted' : 'swarm_completed',
          actor: 'swarm-engine',
          summary: `Swarm「${name}」${finalStatus}（${completedCount}/${orderedNodes.length} 完成 · $${budgetState.spentUsd.toFixed(5)} · ${durationMs}ms）`,
          payload: {
            swarmId,
            status: finalStatus,
            completedCount,
            failedCount,
            abortedCount,
            spentUsd: Number(budgetState.spentUsd.toFixed(6)),
            durationMs,
          },
          // Per-node spend is already committed via swarm_node_completed / react_step events.
          costUsd: 0,
        });
      } catch {
        // Ignore trajectory write error in degraded setups
      }
    }

    this._emitEvent(swarmId, sessionId, {
      type: finalStatus === 'aborted' ? 'aborted' : 'completed',
      status: finalStatus,
      spentUsd: Number(budgetState.spentUsd.toFixed(6)),
      durationMs,
      completedCount,
      failedCount,
      abortedCount,
      summary,
    }, onEvent);

    const hydratedSwarm = this.db?.raw
      ? (() => {
          const r = this.db.raw.prepare('SELECT * FROM swarm_runs WHERE id = ?').get(swarmId);
          return r ? hydrateSwarmRun(r) : null;
        })()
      : null;

    const swarm = hydratedSwarm || {
      id: swarmId,
      sessionId,
      name,
      goal,
      status: finalStatus,
      dag: { levels: dag.levels, topoOrder: dag.topoOrder, edges: dag.edges },
      maxConcurrency: concurrency,
      budgetUsd: budgetState.budgetUsd,
      spentUsd: Number(budgetState.spentUsd.toFixed(6)),
      blackboard: bbSnapshot,
      artifacts,
      summary,
      errorMessage: firstError?.message || null,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt,
    };

    return {
      swarm,
      nodes: orderedNodes.map((n) => ({ ...n })),
      blackboard: bbSnapshot,
      messages,
      artifacts,
    };
  }

  /**
   * Launch and execute a multi-agent DAG swarm.
   */
  async runSwarm({
    sessionId = null,
    presetId = null,
    name = null,
    goal,
    nodes = null,
    edges = null,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    budgetUsd = DEFAULT_BUDGET_USD,
    failFast = false,
    strategy = 'balanced',
    workspacePath = null,
    modelOverrides = {},
    useReAct = false,
    onEvent = null,
  } = {}) {
    if (!goal || !String(goal).trim()) {
      throw new Error('Swarm goal must be a non-empty string');
    }

    const effectivePresetId = (!nodes || nodes.length === 0) ? (presetId || 'full-stack-architecture') : presetId;
    const plan = this.planSwarm({
      goal,
      presetId: effectivePresetId,
      strategy,
      modelOverrides,
      nodes,
      edges,
      name,
    });

    const dag = validateDag(plan.nodes, plan.edges);
    const sessionRow = this._ensureSession({
      sessionId,
      name: plan.name,
      goal,
      workspacePath,
    });
    const resolvedSessionId = sessionRow.id;
    const resolvedWorkspace = path.resolve(workspacePath || sessionRow.workspace_path || process.cwd());
    const sessionSandboxMode = sessionRow.sandbox_mode || 'read-only';
    const approvalPolicy = sessionRow.approval_policy || 'balanced';

    const swarmId = `swarm_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const startedAtMs = Date.now();
    const dagMeta = {
      nodes: plan.nodes,
      edges: plan.edges,
      levels: plan.levels,
      topoOrder: plan.topoOrder,
    };

    if (this.db?.raw) {
      this.db.raw.prepare(`
        INSERT INTO swarm_runs (
          id, session_id, name, goal, preset_id, status, dag_json,
          max_concurrency, budget_usd, spent_usd, blackboard_json, artifacts_json, started_at
        ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, 0.0, '{}', '[]', ?)
      `).run(
        swarmId,
        resolvedSessionId,
        plan.name,
        String(goal),
        plan.presetId,
        safeJsonStringify(dagMeta, '{}'),
        Math.max(1, Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY),
        Number.isFinite(Number(budgetUsd)) && Number(budgetUsd) >= 0 ? Number(budgetUsd) : DEFAULT_BUDGET_USD,
        now
      );
    }

    const nodeStates = new Map();
    for (const n of plan.nodes) {
      const state = {
        swarmId,
        id: n.id,
        label: n.label,
        role: n.role,
        modelId: n.modelId,
        strategy: n.strategy,
        sandboxMode: minSandboxMode(sessionSandboxMode, n.sandboxMode || 'read-only'),
        deps: n.deps,
        condition: n.condition,
        maxRetries: n.maxRetries,
        timeoutMs: n.timeoutMs,
        allowTools: n.allowTools,
        prompt: n.prompt,
        status: 'queued',
        attempts: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        durationMs: 0,
        outputText: null,
        errorMessage: null,
        startedAt: null,
        finishedAt: null,
      };
      nodeStates.set(n.id, state);
      this._persistNodeRow(swarmId, state);
    }

    const blackboard = new SwarmBlackboard({
      db: this.db,
      kernel: this.kernel,
      swarmId,
      sessionId: resolvedSessionId,
      onEvent,
    });
    const bus = new SwarmMessageBus({
      db: this.db,
      kernel: this.kernel,
      swarmId,
      sessionId: resolvedSessionId,
      onEvent,
    });

    blackboard.set('swarm.meta', {
      name: plan.name,
      goal: String(goal),
      nodeCount: plan.nodes.length,
      levels: plan.levels,
    }, { author: 'swarm-engine' });

    if (this.trajectory && typeof this.trajectory.append === 'function') {
      try {
        this.trajectory.append({
          sessionId: resolvedSessionId,
          eventType: 'swarm_started',
          actor: 'swarm-engine',
          summary: `Swarm「${plan.name}」启动（${plan.nodes.length} 节点 · 并发 ${maxConcurrency}）`,
          payload: {
            swarmId,
            presetId: plan.presetId,
            goal: String(goal),
            nodeCount: plan.nodes.length,
            levels: plan.levels,
            maxConcurrency,
            budgetUsd,
          },
        });
      } catch {
        // Ignore trajectory write error
      }
    }

    this._emitEvent(swarmId, resolvedSessionId, {
      type: 'started',
      name: plan.name,
      presetId: plan.presetId,
      goal: String(goal),
      nodes: plan.nodes.map((n) => ({
        id: n.id,
        label: n.label,
        role: n.role,
        modelId: n.modelId,
        deps: n.deps,
        status: 'queued',
      })),
      levels: plan.levels,
      edges: plan.edges,
    }, onEvent);

    this.logger?.info?.('swarm', `Starting swarm "${plan.name}" (${swarmId}, ${plan.nodes.length} nodes, concurrency=${maxConcurrency})`);

    return this._runScheduler({
      swarmId,
      sessionId: resolvedSessionId,
      name: plan.name,
      goal: String(goal),
      dag,
      nodeStates,
      blackboard,
      bus,
      maxConcurrency,
      budgetUsd,
      initialSpentUsd: 0,
      failFast,
      workspacePath: resolvedWorkspace,
      sessionSandboxMode,
      approvalPolicy,
      useReAct,
      onEvent,
      startedAtMs,
    });
  }

  /**
   * Abort an active swarm and all of its currently running nodes.
   */
  abortSwarm(swarmId) {
    const entry = this._active.get(swarmId);
    if (!entry) {
      return { aborted: false, swarmId, reason: 'No active swarm with this id' };
    }
    entry.controller.abort('swarm_aborted');
    for (const nc of entry.nodeControllers.values()) {
      try {
        nc.abort('swarm_aborted');
      } catch {
        // ignore
      }
    }
    this._updateSwarmRun(swarmId, { status: 'aborted' });
    this._emitEvent(swarmId, entry.sessionId, {
      type: 'aborted',
      reason: 'Aborted by caller',
    }, entry.onEvent);
    return { aborted: true, swarmId };
  }

  /**
   * Abort a single running node inside an active swarm.
   */
  abortNode(swarmId, nodeId) {
    const entry = this._active.get(swarmId);
    if (!entry) {
      return { aborted: false, swarmId, nodeId, reason: 'No active swarm with this id' };
    }
    const nc = entry.nodeControllers.get(nodeId);
    if (!nc) {
      return { aborted: false, swarmId, nodeId, reason: `Node "${nodeId}" is not currently running` };
    }
    nc.abort('node_aborted');
    return { aborted: true, swarmId, nodeId };
  }

  /**
   * Reload a persisted swarm, retry a failed/aborted node (optionally with a new model),
   * and resume any eligible downstream skipped/failed/aborted nodes.
   */
  async retryNode(swarmId, nodeId, { modelId = null, onEvent = null } = {}) {
    if (!this.db?.raw) {
      throw new Error('Database is required to retry persisted swarm nodes');
    }
    if (this._active.has(swarmId)) {
      throw new Error(`Swarm "${swarmId}" is currently running; abort or wait before retrying`);
    }

    const row = this.db.raw.prepare('SELECT * FROM swarm_runs WHERE id = ?').get(swarmId);
    if (!row) throw new Error(`Swarm not found: ${swarmId}`);

    const swarm = hydrateSwarmRun(row);
    const dbNodes = this.db.raw
      .prepare('SELECT * FROM swarm_nodes WHERE swarm_id = ?')
      .all(swarmId)
      .map(hydrateNode);

    const dagMetaNodes = Array.isArray(swarm.dag?.nodes) && swarm.dag.nodes.length > 0
      ? swarm.dag.nodes
      : dbNodes.map((n) => ({
          id: n.id,
          label: n.label,
          role: n.role,
          strategy: n.strategy,
          sandboxMode: n.sandboxMode,
          deps: n.deps,
          maxRetries: n.maxRetries,
        }));
    const dagMetaEdges = Array.isArray(swarm.dag?.edges) ? swarm.dag.edges : [];
    const dag = validateDag(dagMetaNodes, dagMetaEdges);

    if (!dag.nodeMap.has(nodeId)) {
      throw new Error(`Node "${nodeId}" not found in swarm "${swarmId}"`);
    }

    const sessionRow = this.db.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(swarm.sessionId);
    const workspacePath = sessionRow?.workspace_path || process.cwd();
    const sessionSandboxMode = sessionRow?.sandbox_mode || 'read-only';
    const approvalPolicy = sessionRow?.approval_policy || 'balanced';

    const dbNodeMap = new Map(dbNodes.map((n) => [n.id, n]));
    const nodeStates = new Map();

    // Determine downstream nodes eligible to resume
    const downstreamSet = new Set();
    const queue = [...(dag.dependentsMap.get(nodeId) || [])];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (downstreamSet.has(cur)) continue;
      downstreamSet.add(cur);
      for (const next of dag.dependentsMap.get(cur) || []) {
        queue.push(next);
      }
    }

    for (const id of dag.topoOrder) {
      const meta = dag.nodeMap.get(id);
      const persisted = dbNodeMap.get(id);
      const state = {
        swarmId,
        id,
        label: persisted?.label || meta.label || id,
        role: persisted?.role || meta.role || 'worker',
        modelId: persisted?.modelId || meta.modelId || this._resolveModelId(meta),
        strategy: persisted?.strategy || meta.strategy || 'balanced',
        sandboxMode: minSandboxMode(sessionSandboxMode, persisted?.sandboxMode || meta.sandboxMode || 'read-only'),
        deps: dag.depsMap.get(id) || [],
        condition: normalizeCondition(meta.condition, 'all_deps_ok'),
        maxRetries: persisted?.maxRetries ?? meta.maxRetries ?? DEFAULT_MAX_RETRIES,
        timeoutMs: Number(meta.timeoutMs) > 0 ? Number(meta.timeoutMs) : DEFAULT_NODE_TIMEOUT_MS,
        allowTools: meta.allowTools !== false,
        prompt: meta.prompt || '',
        status: persisted?.status || 'queued',
        attempts: persisted?.attempts || 0,
        inputTokens: persisted?.inputTokens || 0,
        outputTokens: persisted?.outputTokens || 0,
        cachedTokens: persisted?.cachedTokens || 0,
        costUsd: persisted?.costUsd || 0,
        durationMs: persisted?.durationMs || 0,
        outputText: persisted?.outputText ?? null,
        errorMessage: persisted?.errorMessage ?? null,
        startedAt: persisted?.startedAt ?? null,
        finishedAt: persisted?.finishedAt ?? null,
      };

      if (id === nodeId) {
        if (modelId) state.modelId = String(modelId);
        state.status = 'queued';
        state.errorMessage = null;
        state.outputText = null;
        state.attempts = 0;
        this._persistNodeRow(swarmId, state);
      } else if (state.status === 'running') {
        state.status = 'aborted';
        state.errorMessage = state.errorMessage || 'Aborted stale running node during retry';
        state.finishedAt = state.finishedAt || new Date().toISOString();
        this._persistNodeRow(swarmId, state);
      } else if (downstreamSet.has(id) && ['skipped', 'failed', 'aborted'].includes(state.status)) {
        state.status = 'queued';
        state.errorMessage = null;
        this._persistNodeRow(swarmId, state);
      }

      nodeStates.set(id, state);
    }

    const blackboard = new SwarmBlackboard({
      db: this.db,
      kernel: this.kernel,
      swarmId,
      sessionId: swarm.sessionId,
      initialData: swarm.blackboard,
      initialArtifacts: swarm.artifacts,
      onEvent,
    });
    const bus = new SwarmMessageBus({
      db: this.db,
      kernel: this.kernel,
      swarmId,
      sessionId: swarm.sessionId,
      onEvent,
    });

    this._updateSwarmRun(swarmId, { status: 'running', errorMessage: null });

    return this._runScheduler({
      swarmId,
      sessionId: swarm.sessionId,
      name: swarm.name,
      goal: swarm.goal,
      dag,
      nodeStates,
      blackboard,
      bus,
      maxConcurrency: swarm.maxConcurrency,
      budgetUsd: swarm.budgetUsd,
      initialSpentUsd: swarm.spentUsd,
      failFast: false,
      workspacePath,
      sessionSandboxMode,
      approvalPolicy,
      useReAct: false,
      onEvent,
      startedAtMs: Date.now(),
    });
  }

  getSwarm(swarmId) {
    if (!this.db?.raw) return null;
    const row = this.db.raw.prepare('SELECT * FROM swarm_runs WHERE id = ?').get(swarmId);
    if (!row) return null;
    const swarm = hydrateSwarmRun(row);
    const nodes = this.db.raw
      .prepare('SELECT * FROM swarm_nodes WHERE swarm_id = ?')
      .all(swarmId)
      .map(hydrateNode);
    const messages = this.getMessages(swarmId, { limit: 500 });
    return {
      swarm,
      nodes,
      blackboard: swarm.blackboard,
      messages,
      artifacts: swarm.artifacts,
    };
  }

  listSwarms({ sessionId = null, limit = 50 } = {}) {
    if (!this.db?.raw) return [];
    const cap = Math.max(1, Math.min(Number(limit) || 50, 200));
    const rows = sessionId
      ? this.db.raw
          .prepare('SELECT * FROM swarm_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT ?')
          .all(sessionId, cap)
      : this.db.raw
          .prepare('SELECT * FROM swarm_runs ORDER BY started_at DESC LIMIT ?')
          .all(cap);

    const countStmt = this.db.raw.prepare(`
      SELECT status, COUNT(*) AS cnt FROM swarm_nodes WHERE swarm_id = ? GROUP BY status
    `);

    return rows.map((r) => {
      const swarm = hydrateSwarmRun(r);
      const countRows = countStmt.all(r.id);
      const nodeCounts = { total: 0, queued: 0, running: 0, completed: 0, failed: 0, aborted: 0, skipped: 0 };
      for (const c of countRows) {
        const cnt = Number(c.cnt || 0);
        nodeCounts.total += cnt;
        if (c.status in nodeCounts) nodeCounts[c.status] = cnt;
      }
      return {
        ...swarm,
        nodeCounts,
        active: this._active.has(r.id),
      };
    });
  }

  getBlackboard(swarmId) {
    if (!this.db?.raw) return null;
    const row = this.db.raw
      .prepare('SELECT blackboard_json, artifacts_json FROM swarm_runs WHERE id = ?')
      .get(swarmId);
    if (!row) return null;
    return {
      blackboard: safeJsonParse(row.blackboard_json, {}),
      artifacts: safeJsonParse(row.artifacts_json, []),
    };
  }

  getMessages(swarmId, { limit = 200 } = {}) {
    if (!this.db?.raw) return [];
    const cap = Math.max(1, Math.min(Number(limit) || 200, 2000));
    const rows = this.db.raw
      .prepare(`
        SELECT * FROM (
          SELECT * FROM swarm_messages WHERE swarm_id = ? ORDER BY id DESC LIMIT ?
        ) ORDER BY id ASC
      `)
      .all(swarmId, cap);
    return rows.map(hydrateMessage);
  }
}
