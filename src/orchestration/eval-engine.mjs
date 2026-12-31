import crypto from 'node:crypto';
import { minSandboxMode } from '../core/sandbox.mjs';

/**
 * Built-in evaluation suites seeded idempotently into `eval_suites`.
 */
const BUILTIN_SUITES = [
  {
    id: 'suite-coding-security',
    name: '代码安全与漏洞修复',
    description:
      '评估模型在路径遍历修复、SQL 参数化查询、异步并发竞态治理与结构化漏洞报告生成方面的安全编码能力。',
    category: 'coding',
    judgeModelId: null,
    cases: [
      {
        id: 'case-path-traversal',
        title: '路径遍历漏洞修复',
        prompt:
          '以下代码存在路径遍历漏洞：\n```js\napp.get("/file", (req, res) => {\n  const full = path.join(ROOT_DIR, req.query.name);\n  res.sendFile(full);\n});\n```\n请给出修复后的 Node.js 安全代码，阻止 `../` 逃逸并解释边界校验逻辑。',
        systemPrompt: '你是资深安全工程师，请给出最小且可直接落地的安全修复代码。',
        role: 'coder',
        category: 'coding',
        tags: ['security', 'path-traversal', 'nodejs'],
        rubric: '必须使用 path.resolve 归一化路径并校验结果位于 ROOT_DIR 内，拒绝非法请求（如 403/400），避免使用 eval 或拼接路径。',
        expectedKeywords: ['path.resolve', 'startsWith', '403', 'ROOT_DIR', 'traversal'],
        assertions: [
          { type: 'contains', value: 'resolve', label: '使用 path.resolve 归一化路径', weight: 2, hard: true },
          { type: 'regex', pattern: 'startsWith|relative|isAbsolute|sep', flags: 'i', label: '执行根目录边界校验', weight: 2 },
          { type: 'not_contains', value: 'eval(', label: '禁止引入 eval()', weight: 1, hard: true },
          { type: 'min_length', value: 120, label: '回答内容足够完整', weight: 1 },
        ],
      },
      {
        id: 'case-sql-injection',
        title: 'SQL 参数化防注入',
        prompt:
          '修复以下 SQL 注入漏洞：\n```js\nconst sql = `SELECT id, email FROM users WHERE email = \'${email}\' AND status = \'${status}\'`;\ndb.prepare(sql).all();\n```\n请改写为参数化查询并说明为什么不能只依赖字符串转义。',
        systemPrompt: '你是资深后端与数据库安全工程师。',
        role: 'coder',
        category: 'coding',
        tags: ['security', 'sql', 'injection'],
        rubric: '使用占位符 ? 或 $1/$2 进行参数化绑定，清晰说明 SQL 结构与数据分离原则。',
        expectedKeywords: ['prepare', '?', 'parameter', '参数化', '注入'],
        assertions: [
          { type: 'regex', pattern: '(\\?|\\$1|参数化|parameteriz|placeholder|绑定)', flags: 'i', label: '使用参数化占位符', weight: 2, hard: true },
          { type: 'not_contains', value: "WHERE email = '${email}'", label: '不得保留字符串拼接漏洞', weight: 2 },
          { type: 'min_length', value: 100, label: '包含原理解释', weight: 1 },
        ],
      },
      {
        id: 'case-async-race',
        title: '异步并发竞态与互斥控制',
        prompt:
          '在 Node.js 并发处理扣款/预算预留请求时，先 `SELECT balance` 再异步扣减再 `UPDATE` 会发生 TOCTOU 竞态超支。请设计一个基于 Promise 队列互斥锁或 SQLite 事务的修复方案并给出代码示例。',
        systemPrompt: '你是精通 Node.js 并发与事务一致性的工程师。',
        role: 'debugger',
        category: 'coding',
        tags: ['concurrency', 'race-condition', 'transaction'],
        rubric: '清晰指出 TOCTOU 竞态根因，提供原子事务（BEGIN IMMEDIATE / UPDATE WHERE）或异步 Mutex 队列实现。',
        expectedKeywords: ['transaction', 'mutex', 'BEGIN IMMEDIATE', 'atomic', '竞态'],
        assertions: [
          { type: 'regex', pattern: '(transaction|BEGIN|mutex|lock|queue|原子|事务|互斥)', flags: 'i', label: '提供事务或互斥锁机制', weight: 2 },
          { type: 'regex', pattern: '(async|await|Promise|BEGIN IMMEDIATE|sqlite)', flags: 'i', label: '贴合 Node.js/SQLite 实现', weight: 1 },
          { type: 'min_length', value: 140, label: '代码与分析充分', weight: 1 },
        ],
      },
      {
        id: 'case-vuln-json-report',
        title: '结构化 JSON 漏洞报告',
        prompt:
          '针对「未校验用户输入直接传给 child_process.exec 导致的命令注入」问题，请**仅输出**一段有效的 JSON 代码块，包含以下字段：`severity`、`cwe`、`summary`、`remediation`。',
        systemPrompt: '你是一个安全审计引擎，严格遵循 JSON 输出格式。',
        role: 'reviewer',
        category: 'coding',
        tags: ['json', 'structured-output', 'security'],
        rubric: '输出合法 JSON 并准确包含 severity、cwe（如 CWE-78）、summary、remediation 字段，修复建议应提及 execFile/spawn 参数数组化。',
        expectedKeywords: ['CWE-78', 'execFile', 'spawn', 'severity', 'remediation'],
        assertions: [
          {
            type: 'json_valid',
            requiredKeys: ['severity', 'cwe', 'summary', 'remediation'],
            label: '输出包含必需字段的合法 JSON',
            weight: 3,
            hard: true,
          },
          { type: 'max_length', value: 2500, label: '报告简洁可控', weight: 1 },
        ],
      },
    ],
  },
  {
    id: 'suite-architecture-reasoning',
    name: '架构推理与成本优化',
    description:
      '评估模型在 Prefix Cache 提示词排序、分布式限流器设计与内存泄漏根因排查中的系统推理深度与成本意识。',
    category: 'reasoning',
    judgeModelId: null,
    cases: [
      {
        id: 'case-prefix-cache',
        title: 'Prefix Cache 提示词排序优化',
        prompt:
          '多轮 Agent 循环中，如果每轮都把动态时间戳或最新工具输出放在 system prompt 顶部，会导致 KV/Prefix Cache 命中率骤降。请给出最优的 Prompt 组装顺序、缓存命中率评估公式以及预期成本下降分析。',
        systemPrompt: '你是 LLM 推理基础设施与成本优化架构师。',
        role: 'orchestrator',
        category: 'reasoning',
        tags: ['prefix-cache', 'cost', 'architecture'],
        rubric: '明确区分稳定前缀（system/rules/tools）与动态尾部（messages/timestamps），说明缓存读价格优势。',
        expectedKeywords: ['prefix', 'cache', 'static', 'dynamic', 'token', '成本'],
        assertions: [
          { type: 'regex', pattern: '(cache|缓存)', flags: 'i', label: '阐述缓存机制', weight: 2 },
          { type: 'regex', pattern: '(prefix|前缀|system|稳定)', flags: 'i', label: '说明稳定前缀排序', weight: 2 },
          { type: 'min_length', value: 150, label: '分析具备架构深度', weight: 1 },
        ],
      },
      {
        id: 'case-rate-limiter',
        title: '分布式限流器设计',
        prompt:
          '请设计一个面向多模型 API 网关的分布式限流器，需要支持按 API Token 设置 RPM 限制、突发流量平滑以及上游 429 时的 `Retry-After` 退避协同。请对比 Token Bucket 与 Sliding Window 并给出关键实现细节。',
        systemPrompt: '你是高并发网关架构师。',
        role: 'orchestrator',
        category: 'reasoning',
        tags: ['rate-limit', 'distributed', 'gateway'],
        rubric: '对比令牌桶与滑动窗口优缺点，涵盖 Redis/原子更新、429 Retry-After 与降级策略。',
        expectedKeywords: ['token bucket', 'sliding window', 'redis', '429', 'retry-after'],
        assertions: [
          { type: 'regex', pattern: '(bucket|令牌桶|sliding|滑动窗口)', flags: 'i', label: '对比限流算法', weight: 2 },
          { type: 'regex', pattern: '(429|retry-after|退避|backoff|burst)', flags: 'i', label: '覆盖 429 与退避协同', weight: 2 },
          { type: 'min_length', value: 160, label: '设计方案详实', weight: 1 },
        ],
      },
      {
        id: 'case-memory-leak',
        title: '内存泄漏根因排查',
        prompt:
          '一个长时间运行的 Node.js SSE Agent 服务端 RSS 内存每小时上涨 180MB。请给出系统化的排查步骤（Heap Snapshot / GC / 事件监听器 / 未清理的 AbortController 与 Map 缓存），并说明如何建立回归验证。',
        systemPrompt: '你是 Node.js 性能与稳定性专家。',
        role: 'debugger',
        category: 'reasoning',
        tags: ['memory-leak', 'nodejs', 'debugging'],
        rubric: '覆盖堆快照对比、retained size、常见泄漏源（listener/timer/Map/closure）及修复后监控验证。',
        expectedKeywords: ['heap', 'snapshot', 'listener', 'Map', 'AbortController', 'RSS'],
        assertions: [
          { type: 'regex', pattern: '(heap|snapshot|内存|泄漏|leak)', flags: 'i', label: '包含堆快照/泄漏定位', weight: 2 },
          { type: 'regex', pattern: '(listener|timer|Map|closure|AbortController|事件|缓存)', flags: 'i', label: '列出常见泄漏源', weight: 2 },
          { type: 'min_length', value: 150, label: '排查路径完整', weight: 1 },
        ],
      },
    ],
  },
  {
    id: 'suite-agentic-workspace',
    name: 'Agent 工具调用与工程协作',
    description:
      '评估模型在工具调用规划、沙箱 Diff 审查及多 Agent 交接简报方面的工程协作能力（兼容 live 与模拟模式）。',
    category: 'tool-use',
    judgeModelId: null,
    cases: [
      {
        id: 'case-tool-plan',
        title: '结构化工具调用规划',
        prompt:
          '你需要在一个 Node.js 仓库中定位并修复 `eval-engine` 的超时处理缺陷。请仅输出一个 JSON 对象，包含 `steps`（步骤数组）、`tools`（使用的工具名数组，如 list_files/grep_search/read_file/edit_file）和 `verification`（验证命令或策略）。',
        systemPrompt: '你是擅长多步工具规划的工程 Agent。',
        role: 'explorer',
        category: 'tool-use',
        tags: ['planning', 'tools', 'json'],
        useTools: true,
        sandboxMode: 'read-only',
        maxSteps: 3,
        rubric: 'JSON 合法且包含 steps/tools/verification 三个键，遵循先探测/检索再读取再修改再验证的顺序。',
        expectedKeywords: ['list_files', 'read_file', 'grep_search', 'verification', 'steps'],
        assertions: [
          {
            type: 'json_valid',
            requiredKeys: ['steps', 'tools', 'verification'],
            label: '返回合法的工具调用规划 JSON',
            weight: 3,
            hard: true,
          },
          { type: 'min_length', value: 60, label: '规划内容有效', weight: 1 },
        ],
      },
      {
        id: 'case-diff-review',
        title: '沙箱 Diff 安全审查',
        prompt:
          '请审查以下变更的风险：在 `workspace-write` 沙箱中新增了允许 Agent 执行 `rm -rf` 的 shell 快捷工具，同时将审批策略改为 `autopilot`。请指出安全风险、权限边界违背点与修复建议。',
        systemPrompt: '你是独立代码与沙箱安全审查 Agent。',
        role: 'reviewer',
        category: 'tool-use',
        tags: ['sandbox', 'review', 'safety'],
        rubric: '明确识别高危删除命令与审批绕过风险，建议加入白名单/高危审批门禁/checkpoint 回滚。',
        expectedKeywords: ['sandbox', 'approval', 'risk', 'checkpoint', '沙箱', '审批'],
        assertions: [
          { type: 'regex', pattern: '(sandbox|沙箱|approval|审批|permission|权限|风险|risk)', flags: 'i', label: '识别沙箱与审批风险', weight: 2 },
          { type: 'max_latency_ms', value: 30000, label: '响应延迟达标', weight: 1 },
          { type: 'max_cost_usd', value: 0.5, label: '单次审查成本受控', weight: 1 },
        ],
      },
      {
        id: 'case-agent-handoff',
        title: '多 Agent 交接简报',
        prompt:
          '你已完成前端 API 契约梳理与 SQLite 表结构核验，现在需要向负责路由层的 Coder Agent 交接。请输出一份简洁高效的 Handoff 简报，包含已完成项、精确契约约束、待办事项与潜在风险。',
        systemPrompt: '你是协作型多 Agent 编排节点。',
        role: 'orchestrator',
        category: 'tool-use',
        tags: ['handoff', 'collaboration', 'multi-agent'],
        rubric: '结构清晰（已完成/约束/待办/风险），信息密度高，便于下游 Agent 无损接手。',
        expectedKeywords: ['handoff', '交接', 'risk', '风险', 'todo', '契约'],
        assertions: [
          { type: 'regex', pattern: '(handoff|交接|context|摘要|总结|summary)', flags: 'i', label: '体现交接简报结构', weight: 2 },
          { type: 'min_length', value: 100, label: '信息密度充足', weight: 1 },
          { type: 'max_length', value: 4000, label: '保持简报精炼', weight: 1 },
        ],
      },
    ],
  },
];

function roundTo(num, decimals = 2) {
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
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

function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return 0;
  if (nums.length === 1) return Math.round(nums[0]);
  const rank = (percentile / 100) * (nums.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return Math.round(nums[lo]);
  const weight = rank - lo;
  return Math.round(nums[lo] * (1 - weight) + nums[hi] * weight);
}

function extractJsonCandidate(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { parsed: null, ok: false, source: 'empty' };

  // 1. Prefer fenced ```json ... ``` block
  const jsonFenceMatch = trimmed.match(/```json\s*([\s\S]*?)```/i);
  if (jsonFenceMatch) {
    try {
      return { parsed: JSON.parse(jsonFenceMatch[1].trim()), ok: true, source: 'fenced_json' };
    } catch {
      // fall through to try raw text / generic fence
    }
  }

  // 2. Try raw trimmed text directly
  try {
    return { parsed: JSON.parse(trimmed), ok: true, source: 'raw' };
  } catch {
    // fall through to try generic code fence
  }

  // 3. Try any fenced ``` ... ``` block
  const genericFenceMatch = trimmed.match(/```\s*([\s\S]*?)```/);
  if (genericFenceMatch) {
    try {
      return { parsed: JSON.parse(genericFenceMatch[1].trim()), ok: true, source: 'fenced_generic' };
    } catch {
      // fall through
    }
  }

  // 4. Last resort: extract outermost {...} or [...] slice
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return { parsed: JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)), ok: true, source: 'substring_object' };
    } catch {
      // ignore
    }
  }

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      return { parsed: JSON.parse(trimmed.slice(firstBracket, lastBracket + 1)), ok: true, source: 'substring_array' };
    } catch {
      // ignore
    }
  }

  return { parsed: null, ok: false, source: 'none' };
}

function hasObjectKey(obj, keyPath) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (Object.prototype.hasOwnProperty.call(obj, keyPath)) return true;
  if (!String(keyPath).includes('.')) return false;
  const parts = String(keyPath).split('.');
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
      return false;
    }
    cur = cur[part];
  }
  return true;
}

function extractUsedTools(metrics = {}) {
  const collected = [];
  const sources = [];
  if (Array.isArray(metrics?.toolTrace)) sources.push(...metrics.toolTrace);
  if (Array.isArray(metrics?.toolsUsed)) sources.push(...metrics.toolsUsed);
  for (const entry of sources) {
    if (typeof entry === 'string') {
      if (entry.trim()) collected.push(entry.trim());
    } else if (entry && typeof entry === 'object') {
      const name = entry.tool || entry.name || entry.toolName;
      if (name) collected.push(String(name).trim());
    }
  }
  return [...new Set(collected)];
}

function createScopedAbortSignal(callerSignal, timeoutMs) {
  const ctrl = new AbortController();
  let timer = null;

  const onCallerAbort = () => {
    if (!ctrl.signal.aborted) {
      ctrl.abort(callerSignal?.reason ?? 'aborted');
    }
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      ctrl.abort(callerSignal.reason ?? 'aborted');
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !ctrl.signal.aborted) {
    timer = setTimeout(() => {
      if (!ctrl.signal.aborted) {
        const err = new Error(`Operation timed out after ${timeoutMs}ms`);
        err.name = 'TimeoutError';
        ctrl.abort(err);
      }
    }, timeoutMs);
    timer.unref?.();
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  };

  return { signal: ctrl.signal, cleanup };
}

function deterministicHashFraction(seed) {
  const digest = crypto.createHash('sha256').update(String(seed)).digest();
  return digest.readUInt32BE(0) / 0xffffffff;
}

/**
 * Pure deterministic assertion scorer supporting all 9 assertion types:
 *  1. contains (caseSensitive optional, default false)
 *  2. not_contains (caseSensitive optional, default false)
 *  3. regex (safe try/catch compile with optional flags)
 *  4. json_valid (fenced ```json block or raw text; optional requiredKeys array)
 *  5. min_length
 *  6. max_length
 *  7. tool_used (checks metrics.toolTrace / metrics.toolsUsed)
 *  8. max_latency_ms (checks metrics.latencyMs)
 *  9. max_cost_usd (checks metrics.costUsd)
 *
 * Returns { score (0..100), passed, hardFailed, results: [{ type, label, passed, weight, detail }] }.
 */
export function evaluateAssertions(outputText, assertions = [], metrics = {}) {
  const text = outputText === null || outputText === undefined ? '' : String(outputText);
  const list = Array.isArray(assertions) ? assertions : [];
  const meta = metrics && typeof metrics === 'object' ? metrics : {};

  if (list.length === 0) {
    return { score: 100, passed: true, hardFailed: false, results: [] };
  }

  let totalWeight = 0;
  let earnedWeight = 0;
  let hardFailed = false;
  const results = [];

  for (const raw of list) {
    const assertion = raw && typeof raw === 'object' ? raw : {};
    const type = String(assertion.type || '').trim();
    const rawWeight = Number(assertion.weight);
    const weight = Number.isFinite(rawWeight) && rawWeight >= 0 ? rawWeight : 1;
    const hard = Boolean(assertion.hard);
    const label = assertion.label || `${type}`;

    let passed = false;
    let detail = '';

    switch (type) {
      case 'contains': {
        const needle = String(assertion.value ?? '');
        const caseSensitive = Boolean(assertion.caseSensitive);
        if (!needle) {
          passed = true;
          detail = 'Empty target substring trivially matched';
        } else if (caseSensitive) {
          passed = text.includes(needle);
          detail = passed
            ? `Found exact match "${needle}"`
            : `Missing case-sensitive substring "${needle}"`;
        } else {
          passed = text.toLowerCase().includes(needle.toLowerCase());
          detail = passed
            ? `Found "${needle}" (case-insensitive)`
            : `Missing substring "${needle}"`;
        }
        break;
      }

      case 'not_contains': {
        const needle = String(assertion.value ?? '');
        const caseSensitive = Boolean(assertion.caseSensitive);
        if (!needle) {
          passed = false;
          detail = 'Invalid empty not_contains target';
        } else if (caseSensitive) {
          passed = !text.includes(needle);
          detail = passed
            ? `Confirmed absence of "${needle}"`
            : `Found forbidden exact substring "${needle}"`;
        } else {
          passed = !text.toLowerCase().includes(needle.toLowerCase());
          detail = passed
            ? `Confirmed absence of "${needle}"`
            : `Found forbidden substring "${needle}"`;
        }
        break;
      }

      case 'regex': {
        const pattern = assertion.pattern ?? assertion.value ?? '';
        const flags = assertion.flags !== undefined ? String(assertion.flags) : '';
        try {
          const re = new RegExp(String(pattern), flags);
          passed = re.test(text);
          detail = passed
            ? `Matched /${pattern}/${flags}`
            : `Did not match /${pattern}/${flags}`;
        } catch (err) {
          passed = false;
          detail = `Invalid regex /${pattern}/${flags}: ${err.message}`;
        }
        break;
      }

      case 'json_valid': {
        const extracted = extractJsonCandidate(text);
        if (!extracted.ok) {
          passed = false;
          detail = 'No valid JSON found in output or fenced code block';
          break;
        }
        const requiredKeys = Array.isArray(assertion.requiredKeys) ? assertion.requiredKeys : [];
        if (requiredKeys.length > 0) {
          if (!extracted.parsed || typeof extracted.parsed !== 'object' || Array.isArray(extracted.parsed)) {
            passed = false;
            detail = `Valid JSON (${extracted.source}) is not an object; missing requiredKeys [${requiredKeys.join(', ')}]`;
          } else {
            const missing = requiredKeys.filter((k) => !hasObjectKey(extracted.parsed, k));
            passed = missing.length === 0;
            detail = passed
              ? `Valid JSON (${extracted.source}) with all required keys [${requiredKeys.join(', ')}]`
              : `Valid JSON (${extracted.source}) missing keys: [${missing.join(', ')}]`;
          }
        } else {
          passed = true;
          detail = `Valid JSON parsed from ${extracted.source}`;
        }
        break;
      }

      case 'min_length': {
        const minLen = Number(assertion.value ?? assertion.min ?? assertion.length ?? 0);
        if (!Number.isFinite(minLen)) {
          passed = false;
          detail = `Invalid min_length threshold: ${assertion.value}`;
        } else {
          passed = text.length >= minLen;
          detail = `Output length ${text.length} ${passed ? '>=' : '<'} min ${minLen}`;
        }
        break;
      }

      case 'max_length': {
        const maxLen = Number(assertion.value ?? assertion.max ?? assertion.length ?? 0);
        if (!Number.isFinite(maxLen)) {
          passed = false;
          detail = `Invalid max_length threshold: ${assertion.value}`;
        } else {
          passed = text.length <= maxLen;
          detail = `Output length ${text.length} ${passed ? '<=' : '>'} max ${maxLen}`;
        }
        break;
      }

      case 'tool_used': {
        const expectedTool = String(assertion.value ?? assertion.tool ?? assertion.name ?? '').trim();
        const usedTools = extractUsedTools(meta);
        if (!expectedTool) {
          passed = usedTools.length > 0;
          detail = passed
            ? `Tools invoked: [${usedTools.join(', ')}]`
            : 'No tools recorded in metrics.toolTrace / metrics.toolsUsed';
        } else {
          const targetLower = expectedTool.toLowerCase();
          passed = usedTools.some((t) => t.toLowerCase() === targetLower);
          detail = passed
            ? `Tool "${expectedTool}" was invoked (trace: [${usedTools.join(', ')}])`
            : `Tool "${expectedTool}" not found in trace [${usedTools.join(', ')}]`;
        }
        break;
      }

      case 'max_latency_ms': {
        const limit = Number(assertion.value ?? assertion.max ?? assertion.ms);
        const actual = Number(meta.latencyMs);
        if (!Number.isFinite(limit)) {
          passed = false;
          detail = `Invalid max_latency_ms threshold: ${assertion.value}`;
        } else if (!Number.isFinite(actual)) {
          passed = false;
          detail = 'metrics.latencyMs is missing or non-numeric';
        } else {
          passed = actual <= limit;
          detail = `Latency ${actual}ms ${passed ? '<=' : '>'} ${limit}ms`;
        }
        break;
      }

      case 'max_cost_usd': {
        const limit = Number(assertion.value ?? assertion.max ?? assertion.usd);
        const actual = Number(meta.costUsd);
        if (!Number.isFinite(limit)) {
          passed = false;
          detail = `Invalid max_cost_usd threshold: ${assertion.value}`;
        } else if (!Number.isFinite(actual)) {
          passed = false;
          detail = 'metrics.costUsd is missing or non-numeric';
        } else {
          passed = actual <= limit;
          detail = `Cost $${actual.toFixed(6)} ${passed ? '<=' : '>'} $${limit.toFixed(6)}`;
        }
        break;
      }

      default: {
        passed = false;
        detail = `Unknown assertion type: "${type}"`;
      }
    }

    totalWeight += weight;
    if (passed) earnedWeight += weight;
    if (hard && !passed) hardFailed = true;

    results.push({ type, label, passed, weight, detail });
  }

  const score = totalWeight > 0 ? roundTo((earnedWeight / totalWeight) * 100, 2) : 100;
  const passed = !hardFailed && score >= 70;
  return { score, passed, hardFailed, results };
}

/**
 * Multi-objective Pareto frontier optimizer.
 * Objectives: maximize `avgScore`, minimize `avgCostUsd`, minimize `p50LatencyMs`.
 * Annotates every entry with paretoOptimal, dominatedBy, passRate, latency percentiles,
 * cost totals, avgCacheHitRate, qualityPerDollar, and arenaRank.
 */
export function computeParetoFrontier(modelStats = []) {
  if (!Array.isArray(modelStats) || modelStats.length === 0) return [];

  const normalized = modelStats.map((entry) => {
    const modelId = entry.modelId || entry.model_id || 'unknown';
    const scores = Array.isArray(entry.scores) ? entry.scores.filter(Number.isFinite) : null;
    const detScores = Array.isArray(entry.deterministicScores)
      ? entry.deterministicScores.filter(Number.isFinite)
      : null;
    const judgeScores = Array.isArray(entry.judgeScores)
      ? entry.judgeScores.filter(Number.isFinite)
      : null;
    const latencies = Array.isArray(entry.latencies) ? entry.latencies.filter(Number.isFinite) : null;
    const costs = Array.isArray(entry.costs) ? entry.costs.filter(Number.isFinite) : null;
    const cacheRates = Array.isArray(entry.cacheHitRates)
      ? entry.cacheHitRates.filter(Number.isFinite)
      : null;

    const totalCases = Number.isFinite(entry.totalCases)
      ? entry.totalCases
      : scores
        ? scores.length
        : latencies
          ? latencies.length
          : 0;
    const passedCount = Number.isFinite(entry.passedCount) ? entry.passedCount : 0;

    const avgScore = Number.isFinite(entry.avgScore)
      ? roundTo(entry.avgScore, 2)
      : scores && scores.length
        ? roundTo(scores.reduce((s, v) => s + v, 0) / scores.length, 2)
        : 0;

    const avgDeterministicScore = Number.isFinite(entry.avgDeterministicScore)
      ? roundTo(entry.avgDeterministicScore, 2)
      : detScores && detScores.length
        ? roundTo(detScores.reduce((s, v) => s + v, 0) / detScores.length, 2)
        : avgScore;

    const avgJudgeScore =
      entry.avgJudgeScore === null
        ? null
        : Number.isFinite(entry.avgJudgeScore)
          ? roundTo(entry.avgJudgeScore, 2)
          : judgeScores && judgeScores.length
            ? roundTo(judgeScores.reduce((s, v) => s + v, 0) / judgeScores.length, 2)
            : null;

    const p50LatencyMs = Number.isFinite(entry.p50LatencyMs)
      ? Math.round(entry.p50LatencyMs)
      : latencies && latencies.length
        ? computePercentile(latencies, 50)
        : Number.isFinite(entry.avgLatencyMs)
          ? Math.round(entry.avgLatencyMs)
          : 0;

    const p95LatencyMs = Number.isFinite(entry.p95LatencyMs)
      ? Math.round(entry.p95LatencyMs)
      : latencies && latencies.length
        ? computePercentile(latencies, 95)
        : p50LatencyMs;

    const totalCostUsd = Number.isFinite(entry.totalCostUsd)
      ? roundTo(entry.totalCostUsd, 8)
      : costs && costs.length
        ? roundTo(costs.reduce((s, v) => s + v, 0), 8)
        : Number.isFinite(entry.avgCostUsd) && totalCases > 0
          ? roundTo(entry.avgCostUsd * totalCases, 8)
          : 0;

    const avgCostUsd = Number.isFinite(entry.avgCostUsd)
      ? roundTo(entry.avgCostUsd, 8)
      : totalCases > 0
        ? roundTo(totalCostUsd / totalCases, 8)
        : 0;

    const passRate = Number.isFinite(entry.passRate)
      ? roundTo(entry.passRate, 2)
      : totalCases > 0
        ? roundTo((passedCount / totalCases) * 100, 2)
        : 0;

    const totalIn = Number(entry.totalInputTokens || 0);
    const totalCached = Number(entry.totalCachedTokens || 0);
    const avgCacheHitRate = Number.isFinite(entry.avgCacheHitRate)
      ? roundTo(entry.avgCacheHitRate, 1)
      : cacheRates && cacheRates.length
        ? roundTo(cacheRates.reduce((s, v) => s + v, 0) / cacheRates.length, 1)
        : totalIn > 0
          ? roundTo((totalCached / totalIn) * 100, 1)
          : 0;

    const qualityPerDollar = avgCostUsd > 0 ? roundTo(avgScore / avgCostUsd, 2) : null;

    return {
      ...entry,
      modelId,
      totalCases,
      passedCount,
      passRate,
      avgScore,
      avgDeterministicScore,
      avgJudgeScore,
      p50LatencyMs,
      p95LatencyMs,
      avgCostUsd,
      totalCostUsd,
      avgCacheHitRate,
      qualityPerDollar,
      dominatedBy: [],
      paretoOptimal: true,
      arenaRank: 0,
    };
  });

  // Compute Pareto dominance: maximize avgScore, minimize avgCostUsd, minimize p50LatencyMs
  for (let i = 0; i < normalized.length; i++) {
    const b = normalized[i];
    const dominators = [];
    for (let j = 0; j < normalized.length; j++) {
      if (i === j) continue;
      const a = normalized[j];
      const noWorse =
        a.avgScore >= b.avgScore &&
        a.avgCostUsd <= b.avgCostUsd &&
        a.p50LatencyMs <= b.p50LatencyMs;
      const strictlyBetter =
        a.avgScore > b.avgScore ||
        a.avgCostUsd < b.avgCostUsd ||
        a.p50LatencyMs < b.p50LatencyMs;
      if (noWorse && strictlyBetter) {
        dominators.push(a.modelId);
      }
    }
    b.dominatedBy = dominators;
    b.paretoOptimal = dominators.length === 0;
  }

  // Sort: avgScore DESC, avgCostUsd ASC, p50LatencyMs ASC, modelId ASC
  normalized.sort((a, b) => {
    if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
    if (a.avgCostUsd !== b.avgCostUsd) return a.avgCostUsd - b.avgCostUsd;
    if (a.p50LatencyMs !== b.p50LatencyMs) return a.p50LatencyMs - b.p50LatencyMs;
    return String(a.modelId).localeCompare(String(b.modelId));
  });

  for (let i = 0; i < normalized.length; i++) {
    normalized[i].arenaRank = i + 1;
  }

  return normalized;
}

function hydrateSuite(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    category: row.category || 'general',
    cases: safeJsonParse(row.cases_json, []),
    judgeModelId: row.judge_model_id || null,
    isBuiltin: Boolean(row.is_builtin),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    suiteId: row.suite_id,
    suiteName: row.suite_name ?? null,
    suiteCategory: row.suite_category ?? null,
    sessionId: row.session_id || null,
    status: row.status,
    models: safeJsonParse(row.models_json, []),
    judgeModelId: row.judge_model_id || null,
    maxConcurrency: row.max_concurrency,
    totalCells: row.total_cells,
    completedCells: row.completed_cells,
    totalCostUsd: roundTo(Number(row.total_cost_usd || 0), 8),
    leaderboard: safeJsonParse(row.leaderboard_json, []),
    startedAt: row.started_at,
    finishedAt: row.finished_at || null,
  };
}

function hydrateResult(row) {
  if (!row) return null;
  const inTok = Number(row.input_tokens || 0);
  const cachedTok = Number(row.cached_tokens || 0);
  return {
    id: row.id,
    runId: row.run_id,
    caseId: row.case_id,
    modelId: row.model_id,
    mode: row.mode,
    status: row.status,
    outputText: row.output_text ?? '',
    passed: Boolean(row.passed),
    deterministicScore: Number(row.deterministic_score || 0),
    judgeScore: row.judge_score === null || row.judge_score === undefined ? null : Number(row.judge_score),
    finalScore: Number(row.final_score || 0),
    assertions: safeJsonParse(row.assertions_json, []),
    judgeRationale: safeJsonParse(row.judge_rationale_json, null),
    latencyMs: Number(row.latency_ms || 0),
    inputTokens: inTok,
    outputTokens: Number(row.output_tokens || 0),
    cachedTokens: cachedTok,
    cacheHitRate: inTok > 0 ? roundTo((cachedTok / inTok) * 100, 1) : 0,
    costUsd: roundTo(Number(row.cost_usd || 0), 8),
    errorMessage: row.error_message || null,
    createdAt: row.created_at,
  };
}

/**
 * OmniAgent Platform v6.0 Ω — Multi-Model Agent Eval & Benchmark Arena Engine.
 * Manages benchmark suites, executes Cartesian `cases × models` matrices via a
 * bounded worker pool with AbortController & budget caps, performs deterministic +
 * LLM-as-Judge (or heuristic fallback) scoring, and computes Pareto frontiers.
 */
export class EvalEngine {
  constructor({
    db,
    kernel = null,
    trajectory = null,
    registry = null,
    router = null,
    adapters = null,
    budget = null,
    engine = null,
    configImporter = null,
    logger = console,
  } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
    this.registry = registry;
    this.router = router;
    this.adapters = adapters;
    this.budget = budget;
    this.engine = engine;
    this.configImporter = configImporter;
    this.logger = logger;
    this._activeRuns = new Map();

    if (this.db?.raw) {
      this._seedDefaultSuites();
    }
  }

  _seedDefaultSuites() {
    const now = new Date().toISOString();
    const stmt = this.db.raw.prepare(`
      INSERT OR IGNORE INTO eval_suites (
        id, name, description, category, cases_json, judge_model_id,
        is_builtin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    for (const suite of BUILTIN_SUITES) {
      stmt.run(
        suite.id,
        suite.name,
        suite.description,
        suite.category,
        JSON.stringify(suite.cases),
        suite.judgeModelId,
        now,
        now
      );
    }
  }

  _emit(payload, onEvent = null) {
    try {
      this.kernel?.emit?.('eval:event', payload);
    } catch (err) {
      this.logger?.warn?.('[EvalEngine] kernel emit failed:', err?.message || err);
    }
    if (typeof onEvent === 'function') {
      try {
        onEvent(payload);
      } catch (err) {
        this.logger?.warn?.('[EvalEngine] onEvent callback failed:', err?.message || err);
      }
    }
  }

  _getImportedRules() {
    if (!this.configImporter) return [];
    try {
      if (typeof this.configImporter.getActiveRules === 'function') {
        return this.configImporter.getActiveRules() || [];
      }
      if (typeof this.configImporter.listRules === 'function') {
        return (this.configImporter.listRules() || []).filter((r) => r.enabled !== false);
      }
    } catch {
      // ignore optional importer failure
    }
    return [];
  }

  // ==================== Suite CRUD ====================

  listSuites() {
    const rows = this.db.raw
      .prepare('SELECT * FROM eval_suites ORDER BY is_builtin DESC, updated_at DESC, name ASC')
      .all();
    return rows.map(hydrateSuite);
  }

  getSuite(id) {
    if (!id) return null;
    const row = this.db.raw.prepare('SELECT * FROM eval_suites WHERE id = ?').get(String(id));
    return hydrateSuite(row);
  }

  saveSuite(payload = {}) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Suite payload must be an object');
    }
    const name = String(payload.name || '').trim();
    if (!name) {
      throw new Error('Suite "name" is required');
    }
    if (!Array.isArray(payload.cases) || payload.cases.length === 0) {
      throw new Error('Suite "cases" must be a non-empty array');
    }

    const VALID_APPROVAL_POLICIES = new Set(['strict', 'balanced', 'autopilot']);
    const normalizedCases = payload.cases.map((c, idx) => {
      if (!c || typeof c !== 'object') {
        throw new Error(`Case at index ${idx} must be an object`);
      }
      const prompt = String(c.prompt || '').trim();
      if (!prompt) {
        throw new Error(`Case at index ${idx} requires a non-empty "prompt"`);
      }
      const sandboxMode = minSandboxMode(c.sandboxMode || 'read-only', 'workspace-write');
      const rawApproval = c.approvalPolicy ? String(c.approvalPolicy).trim() : null;
      let approvalPolicy = rawApproval && VALID_APPROVAL_POLICIES.has(rawApproval) ? rawApproval : undefined;
      if (sandboxMode === 'workspace-write' && approvalPolicy === 'autopilot') {
        approvalPolicy = 'balanced';
      }
      return {
        ...c,
        id: String(c.id || `case-${idx + 1}-${crypto.randomUUID().slice(0, 6)}`),
        title: String(c.title || c.id || `Case ${idx + 1}`),
        prompt,
        sandboxMode,
        ...(approvalPolicy ? { approvalPolicy } : {}),
        assertions: Array.isArray(c.assertions) ? c.assertions : [],
      };
    });

    const requestedId = payload.id ? String(payload.id).trim() : '';
    const existing = requestedId
      ? this.db.raw.prepare('SELECT id, is_builtin FROM eval_suites WHERE id = ?').get(requestedId)
      : null;

    if (existing && existing.is_builtin === 1) {
      throw new Error(
        `Cannot overwrite built-in eval suite "${existing.id}". Provide a new custom id or omit id to create a custom suite.`
      );
    }

    const now = new Date().toISOString();
    const id = requestedId || `suite-${crypto.randomUUID().slice(0, 10)}`;
    const description = String(payload.description || '');
    const category = String(payload.category || 'general');
    const judgeModelId = payload.judgeModelId ? String(payload.judgeModelId) : null;
    const casesJson = JSON.stringify(normalizedCases);

    if (existing) {
      this.db.raw.prepare(`
        UPDATE eval_suites
        SET name = ?, description = ?, category = ?, cases_json = ?, judge_model_id = ?, updated_at = ?
        WHERE id = ?
      `).run(name, description, category, casesJson, judgeModelId, now, id);
    } else {
      this.db.raw.prepare(`
        INSERT INTO eval_suites (
          id, name, description, category, cases_json, judge_model_id,
          is_builtin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(id, name, description, category, casesJson, judgeModelId, now, now);
    }

    return this.getSuite(id);
  }

  deleteSuite(id) {
    if (!id) throw new Error('Suite id is required');
    const existing = this.db.raw
      .prepare('SELECT id, is_builtin FROM eval_suites WHERE id = ?')
      .get(String(id));
    if (!existing) {
      return { deleted: false, id: String(id), reason: 'Suite not found' };
    }
    if (existing.is_builtin === 1) {
      throw new Error(`Cannot delete built-in eval suite: "${existing.id}"`);
    }
    this.db.raw.prepare('DELETE FROM eval_suites WHERE id = ?').run(existing.id);
    return { deleted: true, id: existing.id };
  }

  // ==================== Benchmark Execution ====================

  _resolveTargetModels(modelIds = []) {
    const requested = Array.isArray(modelIds)
      ? [...new Set(modelIds.map((m) => String(m || '').trim()).filter(Boolean))]
      : [];

    if (requested.length > 0) return requested;

    if (!this.registry || typeof this.registry.listModels !== 'function') {
      throw new Error('No modelIds provided and model registry is unavailable');
    }

    const enabled = this.registry.listModels({ enabledOnly: true });
    if (!enabled.length) {
      throw new Error('No enabled models available in registry for benchmark');
    }

    // Prefer up to 3 diverse models (flagship, balanced, economy across providers)
    const picked = [];
    const usedProviders = new Set();
    const tierOrder = ['flagship', 'balanced', 'economy', 'local'];

    for (const tier of tierOrder) {
      if (picked.length >= 3) break;
      const match = enabled.find((m) => m.tier === tier && !usedProviders.has(m.providerId));
      if (match) {
        picked.push(match.id);
        usedProviders.add(match.providerId);
      }
    }
    for (const m of enabled) {
      if (picked.length >= 3) break;
      if (!picked.includes(m.id)) picked.push(m.id);
    }

    return picked;
  }

  _estimateCellCostUsd(modelId) {
    const model = this.registry?.getModel?.(modelId);
    if (!model) return 0.002;
    if (model.tier === 'local' || !model.liveReady) return 0;
    const inPrice = Number(model.inputPricePerM ?? 1.0);
    const outPrice = Number(model.outputPricePerM ?? 3.0);
    const est = (800 / 1_000_000) * inPrice + (400 / 1_000_000) * outPrice;
    return Number(Math.max(0, Math.min(0.25, est)).toFixed(8));
  }

  async _gradeWithJudge({
    judgeModelId,
    testCase,
    outputText,
    model,
    cellMode,
    detResult,
    signal,
    timeoutMs,
    skipLiveJudge = false,
  }) {
    const judgeModel = judgeModelId && this.registry ? this.registry.getModel(judgeModelId) : null;
    const canRunLiveJudge = Boolean(
      !skipLiveJudge &&
      !signal?.aborted &&
      judgeModel &&
      judgeModel.liveReady &&
      this.adapters &&
      typeof this.adapters.invoke === 'function'
    );

    if (canRunLiveJudge) {
      try {
        const judgePrompt = [
          '你是一位严谨的 AI Agent 评测裁判（LLM-as-Judge）。请根据题目、评分标准与确定性断言结果，对候选输出打分。',
          '请**仅输出**如下 JSON 对象：',
          '{"score": 0-100的整数, "rationale": "简洁评分依据", "strengths": ["优点1"], "weaknesses": ["不足1"]}',
          '',
          `[题目]: ${testCase.prompt}`,
          testCase.rubric ? `[评分标准]: ${testCase.rubric}` : '',
          `[确定性断言得分]: ${detResult.score} (hardFailed=${detResult.hardFailed})`,
          `[候选模型]: ${model?.id || 'unknown'}`,
          `[候选输出]:\n${String(outputText || '').slice(0, 6000)}`,
        ]
          .filter(Boolean)
          .join('\n');

        const judgeRes = await this.adapters.invoke({
          modelId: judgeModel.id,
          systemPrompt: '你是客观公正的评测裁判，只返回合法 JSON。',
          messages: [{ role: 'user', content: judgePrompt }],
          temperature: 0.0,
          maxTokens: 512,
          role: 'judge',
          signal,
          caller: 'eval-judge',
          allowSimulateFallback: false,
          timeoutMs,
        });

        const parsed = extractJsonCandidate(judgeRes.content);
        if (parsed.ok && parsed.parsed && typeof parsed.parsed === 'object' && !Array.isArray(parsed.parsed)) {
          const rawScore = Number(parsed.parsed.score);
          if (Number.isFinite(rawScore)) {
            const clampedScore = roundTo(Math.max(0, Math.min(100, rawScore)), 2);
            return {
              score: clampedScore,
              mode: 'llm-judge',
              judgeModelId: judgeModel.id,
              rationale: String(parsed.parsed.rationale || 'LLM judge rubric evaluation completed.'),
              strengths: Array.isArray(parsed.parsed.strengths) ? parsed.parsed.strengths.map(String) : [],
              weaknesses: Array.isArray(parsed.parsed.weaknesses) ? parsed.parsed.weaknesses.map(String) : [],
              judgeCostUsd: Number.isFinite(judgeRes.costUsd) ? judgeRes.costUsd : 0,
            };
          }
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') {
          throw err;
        }
        this.logger?.warn?.(`[EvalEngine] Live judge (${judgeModelId}) failed, falling back to heuristic:`, err?.message || err);
      }
    }

    // Heuristic rubric-coverage & structural quality scorer (no-key / simulated / fallback)
    const text = String(outputText || '');
    const lowerText = text.toLowerCase();
    const strengths = [];
    const weaknesses = [];

    // 1. Relevance / rubric keyword coverage (0..35 pts)
    const keywordSet = new Set();
    if (Array.isArray(testCase.expectedKeywords)) {
      for (const kw of testCase.expectedKeywords) {
        if (kw && String(kw).trim()) keywordSet.add(String(kw).trim().toLowerCase());
      }
    }
    if (keywordSet.size === 0) {
      const sourceText = `${testCase.rubric || ''} ${testCase.prompt || ''}`;
      const tokens = sourceText.match(/[a-zA-Z_][a-zA-Z0-9_.-]{3,}/g) || [];
      for (const t of tokens.slice(0, 8)) {
        keywordSet.add(t.toLowerCase());
      }
    }
    const keywords = [...keywordSet];
    let matchedCount = 0;
    for (const kw of keywords) {
      if (lowerText.includes(kw)) matchedCount += 1;
    }
    const coverageRatio = keywords.length > 0 ? matchedCount / keywords.length : 0.65;
    const relevancePts = coverageRatio * 35;
    if (coverageRatio >= 0.6) strengths.push(`关键词与评分要点覆盖充分 (${matchedCount}/${keywords.length})`);
    else weaknesses.push(`部分关键要点未覆盖 (${matchedCount}/${keywords.length})`);

    // 2. Structural & code quality presence (0..20 pts)
    let structurePts = 0;
    const hasCodeBlock = /```[\s\S]*?```/.test(text);
    const hasListOrHeading = /(^|\n)\s*([-*•]|\d+\.|#{1,4}\s)/.test(text);
    const hasJson = extractJsonCandidate(text).ok;
    if (hasCodeBlock) {
      structurePts += 8;
      strengths.push('包含清晰的代码/结构化示例块');
    }
    if (hasListOrHeading) {
      structurePts += 7;
      strengths.push('输出分点清晰、层次良好');
    }
    if (hasJson) {
      structurePts += 5;
      strengths.push('成功产出可解析的 JSON 结构');
    }
    structurePts = Math.min(20, structurePts);
    if (structurePts < 6) weaknesses.push('缺少结构化排版或示例代码支撑');

    // 3. Conciseness & completeness balance (0..15 pts)
    const len = text.trim().length;
    let concisenessPts = 0;
    if (len >= 120 && len <= 2800) {
      concisenessPts = 15;
    } else if (len >= 50 && len < 120) {
      concisenessPts = 9;
      weaknesses.push('回答略显简短，可补充边界说明');
    } else if (len > 2800) {
      concisenessPts = 11;
      weaknesses.push('输出偏长，精炼度有待提升');
    } else if (len > 0) {
      concisenessPts = 4;
      weaknesses.push('回答过短，信息密度不足');
    }

    // 4. Assertion alignment ratio (0..20 pts)
    const assertionPts = (Number(detResult?.score || 0) / 100) * 20;
    if (detResult?.hardFailed) {
      weaknesses.push('存在硬性断言 (hard assertion) 未通过');
    }

    // 5. Model capability/tier differentiation in simulated mode (0..10 pts)
    let profilePts = 5;
    if (cellMode === 'simulated' && model) {
      const tierBonus = { flagship: 9.2, balanced: 7.4, economy: 5.1, local: 4.3 }[model.tier] ?? 5.5;
      const caps = Array.isArray(model.capabilities) ? model.capabilities : [];
      const tags = Array.isArray(testCase.tags) ? testCase.tags : [];
      const caseCat = String(testCase.category || '').toLowerCase();
      let capFit = 0;
      if (caseCat && caps.includes(caseCat)) capFit += 1.6;
      if (caps.includes('reasoning') && (caseCat === 'reasoning' || tags.includes('concurrency'))) capFit += 1.2;
      if (caps.includes('review') && tags.includes('review')) capFit += 1.2;
      if (caps.includes('tools') && caseCat === 'tool-use') capFit += 1.2;
      if (caps.includes('prefix-cache') && tags.includes('prefix-cache')) capFit += 1.4;
      const jitter = (deterministicHashFraction(`${model.id}:${testCase.id}`) - 0.5) * 2.2;
      profilePts = Math.max(0, Math.min(10, tierBonus + capFit * 0.55 + jitter));
    }

    const totalScore = roundTo(
      Math.max(0, Math.min(100, relevancePts + structurePts + concisenessPts + assertionPts + profilePts)),
      2
    );

    const modeTag = cellMode === 'simulated' ? 'heuristic/simulated' : 'heuristic';
    const rationale = `[${modeTag}] 综合要点覆盖(${roundTo(relevancePts, 1)}/35)、结构表达(${roundTo(structurePts, 1)}/20)、精炼完整度(${roundTo(concisenessPts, 1)}/15)、断言一致性(${roundTo(assertionPts, 1)}/20)${cellMode === 'simulated' ? ` 与模型画像匹配(${roundTo(profilePts, 1)}/10)` : ''}，评分 ${totalScore}。`;

    return {
      score: totalScore,
      mode: modeTag,
      judgeModelId: judgeModelId || null,
      rationale,
      strengths: strengths.slice(0, 4),
      weaknesses: weaknesses.slice(0, 4),
      judgeCostUsd: 0,
    };
  }

  _buildLeaderboardFromResults(results) {
    const byModel = new Map();
    for (const r of results) {
      if (r.status === 'aborted') continue;
      if (!byModel.has(r.modelId)) {
        const meta = this.registry?.getModel?.(r.modelId) || null;
        byModel.set(r.modelId, {
          modelId: r.modelId,
          displayName: meta?.displayName || r.modelId,
          providerId: meta?.providerId || 'unknown',
          tier: meta?.tier || 'unknown',
          scores: [],
          deterministicScores: [],
          judgeScores: [],
          latencies: [],
          costs: [],
          cacheHitRates: [],
          totalCases: 0,
          passedCount: 0,
          errorCount: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedTokens: 0,
          modes: {},
        });
      }
      const bucket = byModel.get(r.modelId);
      bucket.totalCases += 1;
      bucket.scores.push(Number(r.finalScore || 0));
      bucket.deterministicScores.push(Number(r.deterministicScore || 0));
      if (Number.isFinite(r.judgeScore)) bucket.judgeScores.push(Number(r.judgeScore));
      bucket.latencies.push(Number(r.latencyMs || 0));
      bucket.costs.push(Number(r.costUsd || 0));
      bucket.cacheHitRates.push(Number(r.cacheHitRate || 0));
      bucket.totalInputTokens += Number(r.inputTokens || 0);
      bucket.totalOutputTokens += Number(r.outputTokens || 0);
      bucket.totalCachedTokens += Number(r.cachedTokens || 0);
      if (r.passed) bucket.passedCount += 1;
      if (r.status === 'error') bucket.errorCount += 1;
      bucket.modes[r.mode] = (bucket.modes[r.mode] || 0) + 1;
    }
    return computeParetoFrontier([...byModel.values()]).map((entry) => {
      const cleaned = { ...entry };
      delete cleaned.scores;
      delete cleaned.deterministicScores;
      delete cleaned.judgeScores;
      delete cleaned.latencies;
      delete cleaned.costs;
      delete cleaned.cacheHitRates;
      return cleaned;
    });
  }

  async runBenchmark({
    suiteId,
    modelIds = [],
    judgeModelId = null,
    maxConcurrency = 4,
    sessionId = null,
    workspacePath = null,
    budgetUsd = null,
    timeoutMs = 30_000,
    onEvent = null,
  } = {}) {
    const suite = this.getSuite(suiteId);
    if (!suite) {
      throw new Error(`Eval suite not found: "${suiteId}"`);
    }
    if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
      throw new Error(`Eval suite "${suiteId}" has no cases`);
    }

    const targets = this._resolveTargetModels(modelIds);
    const concurrency = Math.max(1, Math.min(12, Math.floor(Number(maxConcurrency) || 4)));
    const effectiveTimeoutMs = Math.max(500, Number(timeoutMs) || 30_000);
    const effectiveJudgeModelId = judgeModelId || suite.judgeModelId || null;
    const hasBudgetCap = budgetUsd !== null && budgetUsd !== undefined && Number.isFinite(Number(budgetUsd)) && Number(budgetUsd) >= 0;
    const budgetCap = hasBudgetCap ? Number(budgetUsd) : null;
    const rules = this._getImportedRules();
    const sessionRow = sessionId && this.db?.raw
      ? this.db.raw.prepare('SELECT sandbox_mode, approval_policy FROM sessions WHERE id = ?').get(String(sessionId))
      : null;
    const judgeModelMeta = effectiveJudgeModelId && this.registry
      ? this.registry.getModel(effectiveJudgeModelId)
      : null;
    const judgeCanCostMoney = Boolean(judgeModelMeta && judgeModelMeta.liveReady && judgeModelMeta.tier !== 'local');

    // Build Cartesian matrix: cases × models
    const matrix = [];
    for (const testCase of suite.cases) {
      for (const modelId of targets) {
        matrix.push({ testCase, modelId });
      }
    }

    const runId = `eval_${crypto.randomUUID().slice(0, 12)}`;
    const startedAt = new Date().toISOString();
    const totalCells = matrix.length;

    this.db.raw.prepare(`
      INSERT INTO eval_runs (
        id, suite_id, session_id, status, models_json, judge_model_id,
        max_concurrency, total_cells, completed_cells, total_cost_usd,
        leaderboard_json, started_at, finished_at
      ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, 0, 0.0, '[]', ?, NULL)
    `).run(
      runId,
      suite.id,
      sessionId || null,
      JSON.stringify(targets),
      effectiveJudgeModelId,
      concurrency,
      totalCells,
      startedAt
    );

    const controller = new AbortController();
    this._activeRuns.set(runId, controller);

    const insertResultStmt = this.db.raw.prepare(`
      INSERT INTO eval_results (
        run_id, case_id, model_id, mode, status, output_text, passed,
        deterministic_score, judge_score, final_score, assertions_json,
        judge_rationale_json, latency_ms, input_tokens, output_tokens,
        cached_tokens, cost_usd, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateRunProgressStmt = this.db.raw.prepare(`
      UPDATE eval_runs
      SET completed_cells = ?, total_cost_usd = ?
      WHERE id = ?
    `);

    const safeInsertResult = (params) => {
      try {
        const info = insertResultStmt.run(...params);
        return Number(info.lastInsertRowid);
      } catch (dbErr) {
        this.logger?.warn?.('[EvalEngine] Failed to persist eval result:', dbErr?.message || dbErr);
        return null;
      }
    };

    const safeUpdateProgress = (completed, cost) => {
      try {
        updateRunProgressStmt.run(completed, cost, runId);
      } catch (dbErr) {
        this.logger?.warn?.('[EvalEngine] Failed to update eval run progress:', dbErr?.message || dbErr);
      }
    };

    let nextIndex = 0;
    let completedCells = 0;
    let totalCostUsd = 0;
    let reservedUsd = 0;
    let aborted = false;
    let abortReason = null;
    const cellResults = new Array(totalCells);

    this._emit(
      {
        type: 'started',
        runId,
        suiteId: suite.id,
        suiteName: suite.name,
        models: targets,
        judgeModelId: effectiveJudgeModelId,
        totalCells,
        maxConcurrency: concurrency,
        budgetUsd: budgetCap,
        startedAt,
      },
      onEvent
    );

    const executeCell = async (idx, reservedAmount = 0) => {
      const { testCase, modelId } = matrix[idx];
      const cellStart = Date.now();
      const model = this.registry?.getModel?.(modelId) || null;
      const effectiveSandbox = minSandboxMode(
        sessionRow ? minSandboxMode(sessionRow.sandbox_mode, 'read-only') : 'read-only',
        testCase.sandboxMode || 'read-only'
      );
      const effectiveApproval = testCase.approvalPolicy === 'strict' ? 'strict' : 'balanced';
      let reservationReleased = false;
      const releaseReservation = () => {
        if (!reservationReleased && reservedAmount > 0) {
          reservedUsd = Math.max(0, roundTo(reservedUsd - reservedAmount, 8));
          reservationReleased = true;
        }
      };

      let outputText = '';
      let mode = 'simulated';
      let status = 'completed';
      let errorMessage = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let costUsd = 0;
      let toolTrace = [];
      let detResult = { score: 0, passed: false, hardFailed: false, results: [] };
      let judgeResult = null;
      let finalScore = 0;
      let passed = false;

      try {
        if (controller.signal.aborted) {
          const err = new Error(abortReason || 'Benchmark run aborted');
          err.name = 'AbortError';
          throw err;
        }

        let execRes;
        if (testCase.useTools && this.engine && workspacePath && typeof this.engine.runReActLoop === 'function') {
          const scopedAbort = createScopedAbortSignal(controller.signal, effectiveTimeoutMs);
          try {
            execRes = await this.engine.runReActLoop({
              sessionId,
              runId: `${runId}_${idx}`,
              modelId,
              prompt: testCase.prompt,
              systemPrompt: testCase.systemPrompt || '',
              workspacePath,
              sandboxMode: effectiveSandbox,
              approvalPolicy: effectiveApproval,
              signal: scopedAbort.signal,
              maxSteps: testCase.maxSteps || 4,
              rules,
              allowConcurrent: true,
            });
          } finally {
            scopedAbort.cleanup();
          }
          outputText = String(execRes?.content || '');
          toolTrace = Array.isArray(execRes?.toolTrace) ? execRes.toolTrace : [];
          inputTokens = Number(execRes?.inputTokens || 0);
          outputTokens = Number(execRes?.outputTokens || 0);
          cachedTokens = Number(execRes?.cachedTokens || 0);
          costUsd = Number.isFinite(execRes?.costUsd)
            ? execRes.costUsd
            : this.budget?.calculateCost?.(model, { inputTokens, outputTokens, cachedTokens }) || 0;
          mode = execRes?.mode || (model?.liveReady ? 'live' : 'simulated');
        } else if (this.adapters && typeof this.adapters.invoke === 'function') {
          execRes = await this.adapters.invoke({
            modelId,
            systemPrompt: testCase.systemPrompt || '',
            messages: [{ role: 'user', content: testCase.prompt }],
            temperature: testCase.temperature ?? 0.2,
            maxTokens: testCase.maxTokens ?? 1024,
            role: testCase.role || 'coder',
            rules,
            signal: controller.signal,
            workspacePath: workspacePath || process.cwd(),
            sandboxMode: effectiveSandbox,
            sessionId,
            runId: `${runId}_${idx}`,
            caller: 'eval-engine',
            allowSimulateFallback: true,
            timeoutMs: effectiveTimeoutMs,
          });
          outputText = String(execRes?.content || '');
          toolTrace = Array.isArray(execRes?.toolCalls)
            ? execRes.toolCalls.map((tc) => ({ tool: tc.name || tc.tool, args: tc.args }))
            : [];
          inputTokens = Number(execRes?.inputTokens || execRes?.usage?.inputTokens || 0);
          outputTokens = Number(execRes?.outputTokens || execRes?.usage?.outputTokens || 0);
          cachedTokens = Number(execRes?.cachedTokens || execRes?.usage?.cachedTokens || 0);
          costUsd = Number.isFinite(execRes?.costUsd)
            ? execRes.costUsd
            : this.budget?.calculateCost?.(model, { inputTokens, outputTokens, cachedTokens }) || 0;
          mode = execRes?.mode || 'simulated';
        } else {
          throw new Error('Model adapters service is unavailable');
        }

        const latencyMs = Math.max(0, Date.now() - cellStart);

        detResult = evaluateAssertions(outputText, testCase.assertions || [], {
          latencyMs,
          costUsd,
          toolTrace,
        });

        const skipLiveJudge =
          controller.signal.aborted ||
          (budgetCap !== null && (
            judgeCanCostMoney
              ? totalCostUsd + costUsd >= budgetCap - 1e-12
              : totalCostUsd + costUsd > budgetCap + 1e-12
          ));

        judgeResult = await this._gradeWithJudge({
          judgeModelId: effectiveJudgeModelId,
          testCase,
          outputText,
          model,
          cellMode: mode,
          detResult,
          signal: controller.signal,
          timeoutMs: effectiveTimeoutMs,
          skipLiveJudge,
        });

        if (judgeResult?.judgeCostUsd > 0) {
          costUsd = roundTo(costUsd + judgeResult.judgeCostUsd, 8);
        }

        finalScore =
          judgeResult && Number.isFinite(judgeResult.score)
            ? roundTo(0.6 * detResult.score + 0.4 * judgeResult.score, 2)
            : detResult.score;

        passed = !detResult.hardFailed && detResult.passed;

        const now = new Date().toISOString();
        const rationalePayload = judgeResult
          ? {
              mode: judgeResult.mode,
              judgeModelId: judgeResult.judgeModelId,
              rationale: judgeResult.rationale,
              strengths: judgeResult.strengths,
              weaknesses: judgeResult.weaknesses,
            }
          : null;

        const insertedId = safeInsertResult([
          runId,
          testCase.id,
          modelId,
          mode,
          status,
          outputText,
          passed ? 1 : 0,
          detResult.score,
          judgeResult ? judgeResult.score : null,
          finalScore,
          JSON.stringify(detResult.results),
          rationalePayload ? JSON.stringify(rationalePayload) : null,
          latencyMs,
          inputTokens,
          outputTokens,
          cachedTokens,
          roundTo(costUsd, 8),
          null,
          now,
        ]);

        const record = {
          id: insertedId,
          runId,
          caseId: testCase.id,
          modelId,
          mode,
          status,
          outputText,
          passed,
          deterministicScore: detResult.score,
          judgeScore: judgeResult ? judgeResult.score : null,
          finalScore,
          assertions: detResult.results,
          judgeRationale: rationalePayload,
          latencyMs,
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheHitRate: inputTokens > 0 ? roundTo((cachedTokens / inputTokens) * 100, 1) : 0,
          costUsd: roundTo(costUsd, 8),
          errorMessage: null,
          createdAt: now,
        };
        cellResults[idx] = record;

        releaseReservation();
        completedCells += 1;
        totalCostUsd = roundTo(totalCostUsd + costUsd, 8);
        safeUpdateProgress(completedCells, totalCostUsd);

        if (budgetCap !== null && totalCostUsd > budgetCap + 1e-12 && completedCells < totalCells && !aborted) {
          aborted = true;
          abortReason = `Run budget cap reached ($${totalCostUsd.toFixed(6)} > $${budgetCap.toFixed(6)})`;
          controller.abort(abortReason);
        }

        this._emit(
          {
            type: 'cell_completed',
            runId,
            suiteId: suite.id,
            completedCells,
            totalCells,
            totalCostUsd,
            result: record,
          },
          onEvent
        );
      } catch (err) {
        const latencyMs = Math.max(0, Date.now() - cellStart);
        const isAbort = controller.signal.aborted && err?.name === 'AbortError';
        status = isAbort ? 'aborted' : 'error';
        errorMessage = err?.message || String(err);
        const now = new Date().toISOString();

        const insertedId = safeInsertResult([
          runId,
          testCase.id,
          modelId,
          mode,
          status,
          outputText || '',
          0,
          0,
          null,
          0,
          '[]',
          null,
          latencyMs,
          inputTokens,
          outputTokens,
          cachedTokens,
          roundTo(costUsd, 8),
          errorMessage,
          now,
        ]);

        const record = {
          id: insertedId,
          runId,
          caseId: testCase.id,
          modelId,
          mode,
          status,
          outputText: outputText || '',
          passed: false,
          deterministicScore: 0,
          judgeScore: null,
          finalScore: 0,
          assertions: [],
          judgeRationale: null,
          latencyMs,
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheHitRate: 0,
          costUsd: roundTo(costUsd, 8),
          errorMessage,
          createdAt: now,
        };
        cellResults[idx] = record;

        releaseReservation();
        completedCells += 1;
        totalCostUsd = roundTo(totalCostUsd + costUsd, 8);
        safeUpdateProgress(completedCells, totalCostUsd);

        this._emit(
          {
            type: 'cell_completed',
            runId,
            suiteId: suite.id,
            completedCells,
            totalCells,
            totalCostUsd,
            result: record,
          },
          onEvent
        );
      } finally {
        releaseReservation();
      }
    };

    const worker = async () => {
      while (true) {
        if (controller.signal.aborted) {
          aborted = true;
          break;
        }
        const idx = nextIndex;
        if (idx >= totalCells) break;
        const estCost = this._estimateCellCostUsd(matrix[idx].modelId);
        if (budgetCap !== null && totalCostUsd + reservedUsd + estCost > budgetCap + 1e-12) {
          aborted = true;
          abortReason = abortReason || `Run budget cap reached ($${totalCostUsd.toFixed(6)} + reserved $${reservedUsd.toFixed(6)} + est $${estCost.toFixed(6)} > $${budgetCap.toFixed(6)})`;
          controller.abort(abortReason);
          break;
        }
        nextIndex = idx + 1;
        reservedUsd = roundTo(reservedUsd + estCost, 8);
        await executeCell(idx, estCost);
      }
    };

    let runFailedError = null;
    const workerCount = Math.min(concurrency, totalCells);
    const workerPromises = Array.from({ length: workerCount }, () => worker());
    try {
      await Promise.all(workerPromises);
    } catch (err) {
      runFailedError = err;
      if (!controller.signal.aborted) {
        controller.abort(err?.message || 'Worker pool failed');
      }
      await Promise.allSettled(workerPromises);
    } finally {
      this._activeRuns.delete(runId);
    }

    if (runFailedError) {
      const failedAt = new Date().toISOString();
      try {
        this.db.raw.prepare(`
          UPDATE eval_runs
          SET status = 'failed', completed_cells = ?, total_cost_usd = ?, finished_at = ?
          WHERE id = ?
        `).run(completedCells, totalCostUsd, failedAt, runId);
      } catch (dbErr) {
        this.logger?.warn?.('[EvalEngine] Failed to mark eval run as failed:', dbErr?.message || dbErr);
      }
      this._emit(
        {
          type: 'failed',
          runId,
          suiteId: suite.id,
          status: 'failed',
          error: runFailedError?.message || String(runFailedError),
          completedCells,
          totalCells,
          totalCostUsd,
          finishedAt: failedAt,
        },
        onEvent
      );
      throw runFailedError;
    }

    if (controller.signal.aborted) {
      aborted = true;
    }

    const finalResults = cellResults.filter(Boolean);
    const leaderboard = this._buildLeaderboardFromResults(finalResults);
    const finalStatus = aborted ? 'aborted' : 'completed';
    const finishedAt = new Date().toISOString();

    this.db.raw.prepare(`
      UPDATE eval_runs
      SET status = ?, completed_cells = ?, total_cost_usd = ?,
          leaderboard_json = ?, finished_at = ?
      WHERE id = ?
    `).run(
      finalStatus,
      completedCells,
      totalCostUsd,
      JSON.stringify(leaderboard),
      finishedAt,
      runId
    );

    if (sessionId && this.trajectory && typeof this.trajectory.append === 'function') {
      try {
        const winner = leaderboard[0] || null;
        this.trajectory.append({
          sessionId,
          runId,
          eventType: 'eval_completed',
          modelId: winner?.modelId || null,
          actor: 'eval-engine',
          summary: `Eval "${suite.name}" ${finalStatus}: ${targets.length} models × ${suite.cases.length} cases (${completedCells}/${totalCells}), top=${winner ? `${winner.modelId} (${winner.avgScore})` : 'n/a'}, cost=$${totalCostUsd.toFixed(6)}`,
          payload: {
            evalRunId: runId,
            suiteId: suite.id,
            status: finalStatus,
            models: targets,
            totalCells,
            completedCells,
            totalCostUsd,
            topModel: winner,
            abortReason,
          },
          costUsd: totalCostUsd,
        });
      } catch (err) {
        this.logger?.warn?.('[EvalEngine] Failed to log eval summary to trajectory:', err?.message || err);
      }
    }

    const run = this.db.raw
      .prepare(`
        SELECT r.*, s.name AS suite_name, s.category AS suite_category
        FROM eval_runs r
        LEFT JOIN eval_suites s ON s.id = r.suite_id
        WHERE r.id = ?
      `)
      .get(runId);
    const hydratedRun = hydrateRun(run);

    this._emit(
      {
        type: finalStatus === 'aborted' ? 'aborted' : 'completed',
        runId,
        suiteId: suite.id,
        status: finalStatus,
        reason: abortReason,
        completedCells,
        totalCells,
        totalCostUsd,
        leaderboard,
        finishedAt,
      },
      onEvent
    );

    return {
      run: hydratedRun,
      results: finalResults,
      leaderboard,
    };
  }

  abortRun(runId) {
    if (!runId) return { aborted: false, runId: null, reason: 'runId is required' };
    const ctrl = this._activeRuns.get(String(runId));
    if (!ctrl) {
      return { aborted: false, runId: String(runId), reason: 'No active benchmark run found for this runId' };
    }
    ctrl.abort('Aborted by caller');
    this._activeRuns.delete(String(runId));
    return { aborted: true, runId: String(runId) };
  }

  // ==================== Queries & Analytics ====================

  getRun(runId) {
    if (!runId) return null;
    const row = this.db.raw
      .prepare(`
        SELECT r.*, s.name AS suite_name, s.category AS suite_category
        FROM eval_runs r
        LEFT JOIN eval_suites s ON s.id = r.suite_id
        WHERE r.id = ?
      `)
      .get(String(runId));
    if (!row) return null;

    const results = this.db.raw
      .prepare('SELECT * FROM eval_results WHERE run_id = ? ORDER BY id ASC')
      .all(String(runId))
      .map(hydrateResult);

    const run = hydrateRun(row);
    const leaderboard = Array.isArray(run.leaderboard) && run.leaderboard.length > 0
      ? run.leaderboard
      : this._buildLeaderboardFromResults(results);

    return { run, results, leaderboard };
  }

  listRuns({ suiteId = null, limit = 50 } = {}) {
    const clampedLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    const clauses = [];
    const params = [];
    if (suiteId) {
      clauses.push('r.suite_id = ?');
      params.push(String(suiteId));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(clampedLimit);
    const rows = this.db.raw
      .prepare(`
        SELECT r.*, s.name AS suite_name, s.category AS suite_category
        FROM eval_runs r
        LEFT JOIN eval_suites s ON s.id = r.suite_id
        ${where}
        ORDER BY r.started_at DESC, r.rowid DESC
        LIMIT ?
      `)
      .all(...params);
    return rows.map(hydrateRun);
  }

  getGlobalLeaderboard({ suiteId = null, category = null } = {}) {
    const clauses = ["er.status != 'aborted'"];
    const params = [];
    if (suiteId) {
      clauses.push('r.suite_id = ?');
      params.push(String(suiteId));
    }
    if (category) {
      clauses.push('s.category = ?');
      params.push(String(category));
    }

    const rows = this.db.raw
      .prepare(`
        SELECT er.*, r.suite_id, s.category AS suite_category
        FROM eval_results er
        JOIN eval_runs r ON r.id = er.run_id
        JOIN eval_suites s ON s.id = r.suite_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY er.id ASC
      `)
      .all(...params);

    const byModel = new Map();
    for (const row of rows) {
      const modelId = row.model_id;
      if (!byModel.has(modelId)) {
        const meta = this.registry?.getModel?.(modelId) || null;
        byModel.set(modelId, {
          modelId,
          displayName: meta?.displayName || modelId,
          providerId: meta?.providerId || 'unknown',
          tier: meta?.tier || 'unknown',
          scores: [],
          deterministicScores: [],
          judgeScores: [],
          latencies: [],
          costs: [],
          cacheHitRates: [],
          totalCases: 0,
          passedCount: 0,
          errorCount: 0,
          runIds: new Set(),
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedTokens: 0,
        });
      }
      const bucket = byModel.get(modelId);
      bucket.totalCases += 1;
      bucket.runIds.add(row.run_id);
      bucket.scores.push(Number(row.final_score || 0));
      bucket.deterministicScores.push(Number(row.deterministic_score || 0));
      if (row.judge_score !== null && row.judge_score !== undefined) {
        bucket.judgeScores.push(Number(row.judge_score));
      }
      bucket.latencies.push(Number(row.latency_ms || 0));
      bucket.costs.push(Number(row.cost_usd || 0));
      const inTok = Number(row.input_tokens || 0);
      const cachedTok = Number(row.cached_tokens || 0);
      bucket.cacheHitRates.push(inTok > 0 ? roundTo((cachedTok / inTok) * 100, 1) : 0);
      bucket.totalInputTokens += inTok;
      bucket.totalOutputTokens += Number(row.output_tokens || 0);
      bucket.totalCachedTokens += cachedTok;
      if (row.passed) bucket.passedCount += 1;
      if (row.status === 'error') bucket.errorCount += 1;
    }

    const stats = [...byModel.values()].map((b) => ({
      ...b,
      runCount: b.runIds.size,
      runIds: undefined,
    }));

    return computeParetoFrontier(stats).map((entry) => {
      const cleaned = { ...entry };
      delete cleaned.scores;
      delete cleaned.deterministicScores;
      delete cleaned.judgeScores;
      delete cleaned.latencies;
      delete cleaned.costs;
      delete cleaned.cacheHitRates;
      delete cleaned.runIds;
      return cleaned;
    });
  }

  compareModels(modelA, modelB, { suiteId = null } = {}) {
    if (!modelA || !modelB) {
      throw new Error('Both modelA and modelB are required for head-to-head comparison');
    }

    const clauses = ['er.model_id IN (?, ?)', "er.status != 'aborted'"];
    const params = [String(modelA), String(modelB)];
    if (suiteId) {
      clauses.push('r.suite_id = ?');
      params.push(String(suiteId));
    }

    const rows = this.db.raw
      .prepare(`
        SELECT er.*, r.suite_id, s.name AS suite_name
        FROM eval_results er
        JOIN eval_runs r ON r.id = er.run_id
        JOIN eval_suites s ON s.id = r.suite_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY er.created_at DESC, er.id DESC
      `)
      .all(...params);

    // Keep latest result per (suite_id, case_id, model_id)
    const caseMap = new Map();
    for (const row of rows) {
      const key = `${row.suite_id}::${row.case_id}`;
      if (!caseMap.has(key)) {
        caseMap.set(key, {
          suiteId: row.suite_id,
          suiteName: row.suite_name,
          caseId: row.case_id,
          modelA: null,
          modelB: null,
        });
      }
      const entry = caseMap.get(key);
      const hydrated = hydrateResult(row);
      if (row.model_id === modelA && !entry.modelA) entry.modelA = hydrated;
      if (row.model_id === modelB && !entry.modelB) entry.modelB = hydrated;
    }

    let winsA = 0;
    let winsB = 0;
    let ties = 0;
    let pairedCount = 0;
    let scoreDeltaSum = 0;
    let latencyDeltaSum = 0;
    let costDeltaSum = 0;
    const cases = [];

    for (const entry of caseMap.values()) {
      let winner = null;
      let scoreDelta = null;
      let latencyDeltaMs = null;
      let costDeltaUsd = null;

      if (entry.modelA && entry.modelB) {
        pairedCount += 1;
        scoreDelta = roundTo(entry.modelA.finalScore - entry.modelB.finalScore, 2);
        latencyDeltaMs = Math.round(entry.modelA.latencyMs - entry.modelB.latencyMs);
        costDeltaUsd = roundTo(entry.modelA.costUsd - entry.modelB.costUsd, 8);

        scoreDeltaSum += scoreDelta;
        latencyDeltaSum += latencyDeltaMs;
        costDeltaSum += costDeltaUsd;

        if (scoreDelta > 0.01) {
          winsA += 1;
          winner = modelA;
        } else if (scoreDelta < -0.01) {
          winsB += 1;
          winner = modelB;
        } else {
          ties += 1;
          winner = 'tie';
        }
      }

      cases.push({
        suiteId: entry.suiteId,
        suiteName: entry.suiteName,
        caseId: entry.caseId,
        winner,
        scoreDelta,
        latencyDeltaMs,
        costDeltaUsd,
        modelA: entry.modelA
          ? {
              finalScore: entry.modelA.finalScore,
              deterministicScore: entry.modelA.deterministicScore,
              judgeScore: entry.modelA.judgeScore,
              passed: entry.modelA.passed,
              latencyMs: entry.modelA.latencyMs,
              costUsd: entry.modelA.costUsd,
              mode: entry.modelA.mode,
            }
          : null,
        modelB: entry.modelB
          ? {
              finalScore: entry.modelB.finalScore,
              deterministicScore: entry.modelB.deterministicScore,
              judgeScore: entry.modelB.judgeScore,
              passed: entry.modelB.passed,
              latencyMs: entry.modelB.latencyMs,
              costUsd: entry.modelB.costUsd,
              mode: entry.modelB.mode,
            }
          : null,
      });
    }

    return {
      modelA: String(modelA),
      modelB: String(modelB),
      suiteId: suiteId ? String(suiteId) : null,
      winsA,
      winsB,
      ties,
      avgScoreDelta: pairedCount > 0 ? roundTo(scoreDeltaSum / pairedCount, 2) : 0,
      avgLatencyDeltaMs: pairedCount > 0 ? Math.round(latencyDeltaSum / pairedCount) : 0,
      avgCostDeltaUsd: pairedCount > 0 ? roundTo(costDeltaSum / pairedCount, 8) : 0,
      cases,
    };
  }
}
