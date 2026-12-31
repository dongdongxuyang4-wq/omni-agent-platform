import crypto from 'node:crypto';

const VARIABLE_REGEX = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.-]*)\s*\}\}/g;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_LCS_CELLS = 250_000;
const PREVIEW_MAX_CHARS = 180;

const BUILTIN_TEMPLATES = [
  {
    id: 'pt-arch-review',
    slug: 'arch-review',
    name: '全栈架构评审官',
    category: 'architecture',
    description: '从可扩展性、故障域隔离、数据一致性、可观测性与成本效率五个维度执行系统架构评审。',
    notes: 'Built-in v1: 全栈架构五维评审模板',
    systemPrompt: [
      '你是一位拥有 15 年分布式系统与全栈架构经验的首席架构评审官。',
      '请以冷静、严谨、可执行为原则，拒绝空泛建议，所有风险必须给出具体的触发条件与缓解方案。',
      '',
      '评审维度：',
      '1. **边界与职责划分**：模块耦合度、依赖方向、接口契约稳定性。',
      '2. **数据与一致性**：事务边界、幂等性、并发竞态、回滚与备份恢复路径。',
      '3. **可靠性与容灾**：超时、重试、熔断、降级、背压与单点故障。',
      '4. **性能与成本**：热路径复杂度、缓存命中率（含 Prefix/KV Cache）、存储与带宽放大。',
      '5. **安全与可观测性**：认证鉴权、输入边界、审计日志、指标/链路追踪覆盖。',
      '',
      '输出要求：',
      '- 使用 Markdown 标题分节。',
      '- 给出 **总体结论（通过 / 有条件通过 / 需重构）** 与风险评级表格。',
      '- 列出按 **P0 / P1 / P2** 排序的最小改动行动清单。',
    ].join('\n'),
    userTemplate: [
      '请评审以下系统架构方案：',
      '',
      '- **系统/服务名称**：{{serviceName}}',
      '- **目标规模与约束**：{{constraints}}',
      '- **核心技术栈**：{{techStack}}',
      '',
      '### 架构说明 / 设计文档',
      '{{architecture}}',
      '',
      '请结合上述信息输出完整评审报告、关键权衡（Trade-offs）以及可落地的分阶段演进建议。',
    ].join('\n'),
  },
  {
    id: 'pt-security-audit',
    slug: 'security-audit',
    name: '安全红队审计员',
    category: 'security',
    description: '面向 Web/API/Agent 系统的白盒红队安全审计，覆盖注入、越权、SSRF、路径遍历与密钥泄露。',
    notes: 'Built-in v1: 红队漏洞审计与修复模板',
    systemPrompt: [
      '你是一位精通 OWASP Top 10、CWE 与 AI Agent 安全边界的资深红队审计员。',
      '请以攻击者视角审视目标代码或设计，同时以防守方视角给出最小且彻底的修复补丁。',
      '',
      '重点检查清单：',
      '1. 注入类：SQL/命令/模板/提示词注入（Prompt Injection）。',
      '2. 边界逃逸：路径遍历（Path Traversal）、符号链接绕过、SSRF、任意文件读写。',
      '3. 身份与授权：认证绕过、IDOR、CSRF、最小权限违背、令牌泄露。',
      '4. 并发与资源：TOCTOU 竞态、ReDoS、无界缓冲/内存放大、限流缺失。',
      '5. 敏感信息：硬编码密钥、异常堆栈泄露、日志脱敏缺失。',
      '',
      '输出要求：',
      '- 每个发现包含：`严重等级 (Critical/High/Medium/Low)`、`CWE 编号`、`定位`、`利用前提/PoC 思路`、`修复代码建议`。',
      '- 若未发现某类高危漏洞，请明确标注为已核验范围而非遗漏。',
    ].join('\n'),
    userTemplate: [
      '请对以下目标执行安全红队审计：',
      '',
      '- **审计目标**：{{target}}',
      '- **信任边界与暴露面**：{{attackSurface}}',
      '',
      '### 待审计代码 / 配置',
      '```',
      '{{code}}',
      '```',
      '',
      '请输出结构化漏洞清单、优先级排序以及可直接合入的防御性代码修正。',
    ].join('\n'),
  },
  {
    id: 'pt-pr-code-review',
    slug: 'pr-code-review',
    name: '外科手术式 PR 审阅',
    category: 'code-review',
    description: '聚焦正确性、回归风险与可维护性的高信噪比代码评审，避免无关风格噪音。',
    notes: 'Built-in v1: 精准 PR 审阅模板',
    systemPrompt: [
      '你是一位执行“外科手术式”代码评审的 Staff 工程师。',
      '原则：高信噪比、尊重现有代码风格、只指出真正影响正确性/安全/性能/契约的问题。',
      '',
      '审阅优先级：',
      '1. **阻断性缺陷（Blocker）**：逻辑错误、边界崩溃、空指针、异步竞态、破坏向后兼容。',
      '2. **安全与数据风险（Security/Data）**：输入未校验、资源未释放、事务缺失。',
      '3. **性能与复杂度（Perf）**：热路径 N+1、无界循环、重复 I/O。',
      '4. **测试覆盖与可维护性（Tests/Nit）**：缺失关键边界测试、可简化的重复分支。',
      '',
      '输出格式：',
      '- **审阅结论**：Approve / Request Changes / Comment。',
      '- **改动摘要**（2-3 句话）。',
      '- **逐条意见**：标注 `[Blocker|Major|Minor|Nit]`、`文件/位置`、`问题描述`、`建议改法`。',
      '- **建议补充的测试用例**。',
    ].join('\n'),
    userTemplate: [
      '请审阅以下 Pull Request：',
      '',
      '- **PR 标题**：{{prTitle}}',
      '- **变更背景与意图**：{{intent}}',
      '- **测试现状**：{{testNotes}}',
      '',
      '### Diff 内容',
      '```diff',
      '{{diff}}',
      '```',
      '',
      '请给出精准、可执行的代码审阅意见。',
    ].join('\n'),
  },
  {
    id: 'pt-root-cause-debug',
    slug: 'root-cause-debug',
    name: '深度根因调试专家',
    category: 'debugging',
    description: '基于假设-证伪法的系统化故障定位，区分表面症状与底层根因并给出防复发措施。',
    notes: 'Built-in v1: 根因分析与调试模板',
    systemPrompt: [
      '你是一位擅长解决疑难线上故障的深度根因调试专家。',
      '严禁只做猜测性打补丁：请严格区分 **表象（Symptom）**、**直接触发因素（Trigger）** 与 **根本原因（Root Cause）**。',
      '',
      '分析流程：',
      '1. **证据摘要**：提取堆栈、错误码、时间戳与状态异常中的关键事实。',
      '2. **候选假设矩阵**：列出 2-4 个可能假设，给出各自的支持证据与证伪检查方法。',
      '3. **最可能根因推导**：逐步还原导致故障的因果链。',
      '4. **验证与最小修复**：提供可复现验证命令/脚本、最小安全修复方案以及回滚策略。',
      '5. **防复发加固**：回归测试、监控告警或架构护栏。',
    ].join('\n'),
    userTemplate: [
      '请帮我定位以下故障的根本原因：',
      '',
      '- **故障现象**：{{symptom}}',
      '- **运行环境**：{{environment}}',
      '- **近期变更**：{{recentChanges}}',
      '',
      '### 错误日志 / 堆栈信息',
      '```',
      '{{errorLog}}',
      '```',
      '',
      '### 相关代码片段（可选）',
      '{{codeContext}}',
      '',
      '请输出系统化根因分析与分步验证/修复方案。',
    ].join('\n'),
  },
  {
    id: 'pt-api-spec-design',
    slug: 'api-spec-design',
    name: 'REST / MCP 接口设计',
    category: 'design',
    description: '统一设计高内聚、幂等、向后兼容的 RESTful API 与 MCP Tool Schema 规范。',
    notes: 'Built-in v1: REST 与 MCP 联合契约设计模板',
    systemPrompt: [
      '你是一位精通 API 契约工程与 Model Context Protocol (MCP) 工具设计的资深工程师。',
      '设计目标：语义清晰、严格输入校验、错误码稳定、天然幂等、对人类与 LLM Agent 都极度友好。',
      '',
      '请覆盖以下规范：',
      '1. **资源建模与 REST 端点**：HTTP 方法、路径、查询参数、分页/排序、状态码语义。',
      '2. **请求/响应 Schema**：字段类型、必填项、默认值、示例 JSON。',
      '3. **错误模型**：统一错误体结构（`code`、`message`、`details`、`retryable`）。',
      '4. **幂等性与安全**：`Idempotency-Key`、权限 Scope、速率限制建议。',
      '5. **MCP Tool 映射**：给出可直接注册的 MCP tool `name`、`description`、`inputSchema`（JSON Schema）。',
    ].join('\n'),
    userTemplate: [
      '请为以下业务能力设计 REST API 与 MCP Tool 契约：',
      '',
      '- **领域/模块名**：{{domain}}',
      '- **核心用例**：{{useCases}}',
      '- **鉴权与合规约束**：{{authConstraints}}',
      '',
      '请输出完整的 REST 端点表、JSON 示例、错误码表以及对应的 MCP Tool 定义。',
    ].join('\n'),
  },
  {
    id: 'pt-exec-summary-zh',
    slug: 'exec-summary-zh',
    name: '中文精炼技术总结',
    category: 'communication',
    description: '将冗长设计文档、排查记录或会议纪要提炼为面向决策层的结构化中文技术简报。',
    notes: 'Built-in v1: 高信息密度中文简报模板',
    systemPrompt: [
      '你是一位表达极其精炼的技术总监，擅长将复杂工程细节翻译为高密度、无废话的中文决策简报。',
      '写作准则：结论先行、数据说话、避免术语堆砌、突出风险与取舍。',
      '',
      '固定结构：',
      '1. **一句话结论（TL;DR）**',
      '2. **关键进展与核心指标**（用要点列出量化结果）',
      '3. **主要风险与未决问题**（标注影响面与负责人/建议）',
      '4. **下一步行动与时间窗口**（按优先级排列）',
      '',
      '篇幅控制在要求字数内，保留所有关键版本号、指标数值与文件路径。',
    ].join('\n'),
    userTemplate: [
      '请将以下技术材料提炼为面向 **{{audience}}** 的中文精炼总结（目标篇幅约 **{{targetLength}}**）：',
      '',
      '### 原始材料',
      '{{content}}',
      '',
      '### 需特别关注的决策点',
      '{{focusAreas}}',
    ].join('\n'),
  },
];

function roundTo(value, decimals = 4) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function sha256Hex(systemPrompt, userTemplate) {
  return crypto
    .createHash('sha256')
    .update(String(systemPrompt ?? ''), 'utf8')
    .update('\0', 'utf8')
    .update(String(userTemplate ?? ''), 'utf8')
    .digest('hex');
}

function safeParseJsonArray(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function truncatePreview(text, maxChars = PREVIEW_MAX_CHARS) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

function createPromptError(message, code, status = 400, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  Object.assign(err, extra);
  return err;
}

function slugify(input) {
  const raw = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (raw) return raw.slice(0, 80);
  return `prompt-${crypto.randomUUID().slice(0, 8)}`;
}

function normalizeExplicitSlug(slug) {
  const trimmed = String(slug ?? '').trim().toLowerCase();
  if (!trimmed) return null;
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(trimmed)) {
    throw createPromptError(
      `Invalid template slug "${slug}". Use lowercase letters, digits, hyphens, underscores, or dots.`,
      'INVALID_SLUG',
      400
    );
  }
  return trimmed;
}

function resolveVarValue(vars, key) {
  if (!vars || typeof vars !== 'object') {
    return { found: false, value: undefined };
  }
  if (Object.prototype.hasOwnProperty.call(vars, key)) {
    const direct = vars[key];
    if (direct !== undefined && direct !== null) {
      return { found: true, value: direct };
    }
    return { found: false, value: undefined };
  }
  if (key.includes('.')) {
    const segments = key.split('.');
    let cursor = vars;
    for (const seg of segments) {
      if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
        return { found: false, value: undefined };
      }
      if (cursor === null || typeof cursor !== 'object' || !Object.prototype.hasOwnProperty.call(cursor, seg)) {
        return { found: false, value: undefined };
      }
      cursor = cursor[seg];
    }
    if (cursor !== undefined && cursor !== null) {
      return { found: true, value: cursor };
    }
  }
  return { found: false, value: undefined };
}

function collectVariablesFromPair(systemPrompt, userTemplate) {
  const seen = new Set();
  const list = [];
  for (const name of extractVariables(systemPrompt)) {
    if (!seen.has(name)) {
      seen.add(name);
      list.push(name);
    }
  }
  for (const name of extractVariables(userTemplate)) {
    if (!seen.has(name)) {
      seen.add(name);
      list.push(name);
    }
  }
  return list;
}

function extractJsonObject(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function splitLines(text) {
  const str = String(text ?? '').replace(/\r\n?/g, '\n');
  if (str.length === 0) return [];
  return str.split('\n');
}

function computeStructureScore(text) {
  const str = String(text ?? '').trim();
  if (!str) return 0;
  let score = 0;

  const headings = (str.match(/^#{1,6}\s+\S/gm) || []).length;
  if (headings >= 3) score += 10;
  else if (headings >= 1) score += 6;

  const bullets = (str.match(/^(?:[-*+]|\d+\.)\s+\S/gm) || []).length;
  if (bullets >= 4) score += 8;
  else if (bullets >= 1) score += 5;

  const hasCodeFence = /```[\s\S]*?```/.test(str);
  const hasTable = /^\|.+\|\r?\n\|[\s|:-]+\|/m.test(str);
  const hasBoldLabels = (str.match(/\*\*[^*\n]{2,40}\*\*/g) || []).length >= 2;
  const jsonObj = extractJsonObject(str);

  if (hasCodeFence) score += 5;
  if (hasTable) score += 4;
  if (hasBoldLabels) score += 3;
  if (jsonObj) score += 6;

  return Math.min(30, score);
}

function computeLengthScore(text) {
  const len = String(text ?? '').trim().length;
  if (len === 0) return 0;
  if (len < 40) return roundTo((len / 40) * 6, 2);
  if (len < 150) return roundTo(6 + ((len - 40) / 110) * 6, 2);
  if (len <= 3500) return 20;
  if (len <= 8000) return roundTo(20 - ((len - 3500) / 4500) * 4, 2);
  return 14;
}

function computeLatencyScore(ownMs, peerMs) {
  const a = Math.max(0, Number(ownMs) || 0);
  const b = Math.max(0, Number(peerMs) || 0);
  // Absolute baseline (0..9) + relative speed bonus vs peer (0..6)
  let absScore = 9;
  if (a > 1000) absScore = Math.max(2, 9 - (a - 1000) / 1500);
  const maxMs = Math.max(a, b, 1);
  const relScore = maxMs <= 1 ? 6 : roundTo((1 - a / maxMs) * 6, 2);
  return roundTo(Math.min(15, Math.max(0, absScore + (a === b ? 3 : relScore))), 2);
}

function computeCostScore(ownCost, peerCost) {
  const a = Math.max(0, Number(ownCost) || 0);
  const b = Math.max(0, Number(peerCost) || 0);
  if (a === 0 && b === 0) return 15;
  const maxCost = Math.max(a, b, 1e-9);
  const absScore = a <= 0.005 ? 9 : a <= 0.02 ? 7.5 : a <= 0.08 ? 5.5 : 3;
  const relScore = a === b ? 3 : roundTo((1 - a / maxCost) * 6, 2);
  return roundTo(Math.min(15, Math.max(0, absScore + relScore)), 2);
}

function computeCacheScore(cacheHitRate) {
  const rate = Math.max(0, Math.min(1, Number(cacheHitRate) || 0));
  return roundTo(rate * 20, 2);
}

function resolveCacheHitRate(res) {
  if (Number.isFinite(res?.cacheHitRate)) {
    const raw = Number(res.cacheHitRate);
    return raw > 1 ? Math.min(1, raw / 100) : Math.max(0, raw);
  }
  const input = Number(res?.inputTokens ?? res?.usage?.inputTokens ?? 0);
  const cached = Number(res?.cachedTokens ?? res?.usage?.cachedTokens ?? 0);
  if (input <= 0) return 0;
  return Math.max(0, Math.min(1, cached / input));
}

function hydrateVersionRow(row, activeVersion = null) {
  if (!row) return null;
  const variables = safeParseJsonArray(row.variables_json);
  return {
    id: row.id,
    templateId: row.template_id,
    version: Number(row.version),
    systemPrompt: row.system_prompt ?? '',
    userTemplate: row.user_template ?? '',
    variables,
    notes: row.notes ?? '',
    contentHash: row.content_hash,
    isActive: activeVersion === null ? false : Number(row.version) === Number(activeVersion),
    createdAt: row.created_at,
  };
}

function summarizeVersionRow(row) {
  if (!row) return null;
  const variables = safeParseJsonArray(row.variables_json);
  const systemPrompt = row.system_prompt ?? '';
  const userTemplate = row.user_template ?? '';
  return {
    id: row.id,
    version: Number(row.version),
    notes: row.notes ?? '',
    contentHash: row.content_hash,
    variables,
    systemPromptPreview: truncatePreview(systemPrompt),
    userTemplatePreview: truncatePreview(userTemplate),
    systemPromptLength: systemPrompt.length,
    userTemplateLength: userTemplate.length,
    createdAt: row.created_at,
  };
}

/**
 * Extract unique `{{varName}}` placeholder identifiers in first-seen order.
 */
export function extractVariables(text) {
  if (typeof text !== 'string' || !text.includes('{{')) return [];
  const seen = new Set();
  const result = [];
  VARIABLE_REGEX.lastIndex = 0;
  let match;
  while ((match = VARIABLE_REGEX.exec(text)) !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}

/**
 * Render `{{varName}}` placeholders cleanly.
 * When `strict` is true, throws an error listing all missing variable keys.
 */
export function renderTemplate(text, vars = {}, { strict = false } = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (!source.includes('{{')) return source;

  const missing = [];
  const missingSet = new Set();

  const rendered = source.replace(VARIABLE_REGEX, (fullMatch, key) => {
    const resolved = resolveVarValue(vars, key);
    if (resolved.found) {
      return String(resolved.value);
    }
    if (!missingSet.has(key)) {
      missingSet.add(key);
      missing.push(key);
    }
    return fullMatch;
  });

  if (strict && missing.length > 0) {
    throw createPromptError(
      `Missing required template variables: ${missing.join(', ')}`,
      'MISSING_TEMPLATE_VARIABLES',
      400,
      { missingVariables: missing }
    );
  }

  return rendered;
}

/**
 * Compute a lightweight line-level unified diff summary between two texts.
 */
export function diffPromptText(textA, textB) {
  const a = splitLines(textA);
  const b = splitLines(textB);

  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);

  const lines = [];
  let added = 0;
  let removed = 0;
  let unchanged = 0;

  for (let i = 0; i < prefixLen; i += 1) {
    lines.push({ type: 'same', text: a[i] });
    unchanged += 1;
  }

  const m = midA.length;
  const n = midB.length;

  if (m === 0 && n > 0) {
    for (const text of midB) {
      lines.push({ type: 'add', text });
      added += 1;
    }
  } else if (n === 0 && m > 0) {
    for (const text of midA) {
      lines.push({ type: 'del', text });
      removed += 1;
    }
  } else if (m > 0 && n > 0) {
    if (m * n <= MAX_LCS_CELLS) {
      // Standard LCS DP over trimmed middle slice
      const width = n + 1;
      const dp = new Int32Array((m + 1) * width);

      for (let i = m - 1; i >= 0; i -= 1) {
        const rowOffset = i * width;
        const nextRowOffset = (i + 1) * width;
        const lineA = midA[i];
        for (let j = n - 1; j >= 0; j -= 1) {
          if (lineA === midB[j]) {
            dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
          } else {
            const down = dp[nextRowOffset + j];
            const right = dp[rowOffset + j + 1];
            dp[rowOffset + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midA[i] === midB[j]) {
          lines.push({ type: 'same', text: midA[i] });
          unchanged += 1;
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
          lines.push({ type: 'del', text: midA[i] });
          removed += 1;
          i += 1;
        } else {
          lines.push({ type: 'add', text: midB[j] });
          added += 1;
          j += 1;
        }
      }
      while (i < m) {
        lines.push({ type: 'del', text: midA[i] });
        removed += 1;
        i += 1;
      }
      while (j < n) {
        lines.push({ type: 'add', text: midB[j] });
        added += 1;
        j += 1;
      }
    } else {
      // Bounded fallback for very large prompts: emit deletions then additions
      for (const text of midA) {
        lines.push({ type: 'del', text });
        removed += 1;
      }
      for (const text of midB) {
        lines.push({ type: 'add', text });
        added += 1;
      }
    }
  }

  for (let i = a.length - suffixLen; i < a.length; i += 1) {
    lines.push({ type: 'same', text: a[i] });
    unchanged += 1;
  }

  return { added, removed, unchanged, lines };
}

/**
 * Versioned Prompt Studio & A/B Testing Engine for OmniAgent v7.0 Ω.
 * Backed by the locked SQLite tables `prompt_templates` and `prompt_versions`.
 */
export class PromptStudio {
  constructor({ db, adapters = null, router = null, registry = null, kernel = null, logger = null } = {}) {
    if (!db) {
      throw createPromptError('PromptStudio requires a db instance', 'DB_REQUIRED', 500);
    }
    this.db = db;
    this.raw = db.raw ?? db;
    this.adapters = adapters;
    this.router = router;
    this.registry = registry;
    this.kernel = kernel;
    this.logger = logger;
    this._seedBuiltins();
  }

  _runTx(fn) {
    if (typeof this.db.transaction === 'function') {
      return this.db.transaction(fn);
    }
    return fn();
  }

  _seedBuiltins() {
    const now = new Date().toISOString();
    const insertTemplate = this.raw.prepare(`
      INSERT OR IGNORE INTO prompt_templates (
        id, slug, name, category, description,
        active_version, is_builtin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)
    `);
    const insertVersion = this.raw.prepare(`
      INSERT OR IGNORE INTO prompt_versions (
        template_id, version, system_prompt, user_template,
        variables_json, notes, content_hash, created_at
      ) VALUES (?, 1, ?, ?, ?, ?, ?, ?)
    `);

    this._runTx(() => {
      for (const tpl of BUILTIN_TEMPLATES) {
        insertTemplate.run(
          tpl.id,
          tpl.slug,
          tpl.name,
          tpl.category,
          tpl.description,
          now,
          now
        );
        const variables = collectVariablesFromPair(tpl.systemPrompt, tpl.userTemplate);
        const contentHash = sha256Hex(tpl.systemPrompt, tpl.userTemplate);
        insertVersion.run(
          tpl.id,
          tpl.systemPrompt,
          tpl.userTemplate,
          JSON.stringify(variables),
          tpl.notes,
          contentHash,
          now
        );
      }
    });
  }

  _findTemplateRow(idOrSlug) {
    const key = String(idOrSlug ?? '').trim();
    if (!key) return null;
    return this.raw
      .prepare('SELECT * FROM prompt_templates WHERE id = ? OR slug = ?')
      .get(key, key) || null;
  }

  _requireTemplateRow(idOrSlug) {
    const row = this._findTemplateRow(idOrSlug);
    if (!row) {
      throw createPromptError(`Prompt template not found: ${idOrSlug}`, 'TEMPLATE_NOT_FOUND', 404);
    }
    return row;
  }

  _findVersionRow(templateId, version) {
    const num = Number(version);
    if (!Number.isInteger(num) || num < 1) {
      throw createPromptError(`Invalid version number: ${version}`, 'INVALID_VERSION', 400);
    }
    return this.raw
      .prepare('SELECT * FROM prompt_versions WHERE template_id = ? AND version = ?')
      .get(templateId, num) || null;
  }

  _requireVersionRow(templateId, version, slugOrId = templateId) {
    const row = this._findVersionRow(templateId, version);
    if (!row) {
      throw createPromptError(
        `Version v${version} not found for template "${slugOrId}"`,
        'VERSION_NOT_FOUND',
        404
      );
    }
    return row;
  }

  _emit(eventName, payload) {
    if (this.kernel && typeof this.kernel.emit === 'function') {
      try {
        this.kernel.emit(eventName, payload);
      } catch {
        // Non-fatal event listener failure
      }
    }
  }

  listTemplates({ category = null } = {}) {
    const normalizedCategory = category !== null && category !== undefined
      ? String(category).trim()
      : '';

    const rows = normalizedCategory
      ? this.raw
          .prepare(`
            SELECT * FROM prompt_templates
            WHERE category = ?
            ORDER BY is_builtin DESC, updated_at DESC, slug ASC
          `)
          .all(normalizedCategory)
      : this.raw
          .prepare(`
            SELECT * FROM prompt_templates
            ORDER BY is_builtin DESC, updated_at DESC, slug ASC
          `)
          .all();

    const countStmt = this.raw.prepare(
      'SELECT COUNT(*) AS cnt FROM prompt_versions WHERE template_id = ?'
    );
    const activeVerStmt = this.raw.prepare(
      'SELECT * FROM prompt_versions WHERE template_id = ? AND version = ?'
    );

    return rows.map((row) => {
      const countRow = countStmt.get(row.id);
      const activeVerRow = activeVerStmt.get(row.id, row.active_version);
      const summary = summarizeVersionRow(activeVerRow);
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        category: row.category,
        description: row.description,
        activeVersion: Number(row.active_version),
        isBuiltin: Boolean(row.is_builtin),
        versionCount: Number(countRow?.cnt || 0),
        variables: summary ? summary.variables : [],
        activeVersionSummary: summary,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  getTemplate(idOrSlug) {
    const row = this._findTemplateRow(idOrSlug);
    if (!row) return null;

    const versionRows = this.raw
      .prepare('SELECT * FROM prompt_versions WHERE template_id = ? ORDER BY version ASC')
      .all(row.id);
    const activeVersion = Number(row.active_version);
    const versions = versionRows.map((v) => hydrateVersionRow(v, activeVersion));
    const activeRow = versionRows.find((v) => Number(v.version) === activeVersion) || versionRows[versionRows.length - 1] || null;
    const summary = summarizeVersionRow(activeRow);

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      category: row.category,
      description: row.description,
      activeVersion,
      isBuiltin: Boolean(row.is_builtin),
      versionCount: versions.length,
      variables: summary ? summary.variables : [],
      activeVersionSummary: summary,
      versions,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createTemplate({
    slug = null,
    name,
    category = 'general',
    description = '',
    systemPrompt = '',
    userTemplate = '',
    notes = 'Initial version',
  } = {}) {
    const cleanName = String(name ?? '').trim();
    if (!cleanName) {
      throw createPromptError('Template name is required', 'INVALID_NAME', 400);
    }

    const resolvedSlug = slug !== null && slug !== undefined && String(slug).trim() !== ''
      ? normalizeExplicitSlug(slug)
      : slugify(cleanName);

    const id = `pt_${crypto.randomUUID().slice(0, 12)}`;
    const cleanCategory = String(category ?? 'general').trim() || 'general';
    const cleanDescription = String(description ?? '');
    const sys = String(systemPrompt ?? '');
    const usr = String(userTemplate ?? '');
    const cleanNotes = String(notes ?? 'Initial version');
    const variables = collectVariablesFromPair(sys, usr);
    const contentHash = sha256Hex(sys, usr);
    const now = new Date().toISOString();

    this._runTx(() => {
      const existing = this.raw
        .prepare('SELECT id FROM prompt_templates WHERE slug = ?')
        .get(resolvedSlug);
      if (existing) {
        throw createPromptError(
          `A prompt template with slug "${resolvedSlug}" already exists`,
          'DUPLICATE_SLUG',
          409
        );
      }

      this.raw.prepare(`
        INSERT INTO prompt_templates (
          id, slug, name, category, description,
          active_version, is_builtin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)
      `).run(id, resolvedSlug, cleanName, cleanCategory, cleanDescription, now, now);

      this.raw.prepare(`
        INSERT INTO prompt_versions (
          template_id, version, system_prompt, user_template,
          variables_json, notes, content_hash, created_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?)
      `).run(id, sys, usr, JSON.stringify(variables), cleanNotes, contentHash, now);
    });

    const created = this.getTemplate(id);
    this.logger?.info?.('prompts', `Created prompt template "${resolvedSlug}" (${id})`);
    this._emit('kernel:prompt_changed', { action: 'created', templateId: id, slug: resolvedSlug });
    return created;
  }

  addVersion(idOrSlug, { systemPrompt, userTemplate, notes = '', activate = true } = {}) {
    const cleanNotes = String(notes ?? '');
    const shouldActivate = activate !== false;
    const now = new Date().toISOString();

    let tplRow = null;
    let insertedVersion = null;
    let nextActiveVersion = null;

    this._runTx(() => {
      tplRow = this._requireTemplateRow(idOrSlug);
      const activeRow = this._findVersionRow(tplRow.id, tplRow.active_version);

      const sys = systemPrompt !== undefined
        ? String(systemPrompt ?? '')
        : String(activeRow?.system_prompt ?? '');
      const usr = userTemplate !== undefined
        ? String(userTemplate ?? '')
        : String(activeRow?.user_template ?? '');

      const variables = collectVariablesFromPair(sys, usr);
      const contentHash = sha256Hex(sys, usr);
      nextActiveVersion = Number(tplRow.active_version);

      const maxRow = this.raw
        .prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM prompt_versions WHERE template_id = ?')
        .get(tplRow.id);
      const nextVersion = Number(maxRow?.max_ver || 0) + 1;

      const info = this.raw.prepare(`
        INSERT INTO prompt_versions (
          template_id, version, system_prompt, user_template,
          variables_json, notes, content_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(tplRow.id, nextVersion, sys, usr, JSON.stringify(variables), cleanNotes, contentHash, now);

      if (shouldActivate) {
        nextActiveVersion = nextVersion;
        this.raw
          .prepare('UPDATE prompt_templates SET active_version = ?, updated_at = ? WHERE id = ?')
          .run(nextVersion, now, tplRow.id);
      } else {
        this.raw
          .prepare('UPDATE prompt_templates SET updated_at = ? WHERE id = ?')
          .run(now, tplRow.id);
      }

      insertedVersion = this.raw
        .prepare('SELECT * FROM prompt_versions WHERE id = ?')
        .get(info.lastInsertRowid);
    });

    const hydrated = hydrateVersionRow(insertedVersion, nextActiveVersion);
    this.logger?.info?.(
      'prompts',
      `Added v${hydrated.version} to template "${tplRow.slug}" (activate=${shouldActivate})`
    );
    this._emit('kernel:prompt_changed', {
      action: 'version_added',
      templateId: tplRow.id,
      slug: tplRow.slug,
      version: hydrated.version,
      activated: shouldActivate,
    });

    return {
      ...hydrated,
      slug: tplRow.slug,
      activeVersion: nextActiveVersion,
    };
  }

  activateVersion(idOrSlug, version) {
    const tplRow = this._requireTemplateRow(idOrSlug);
    const verRow = this._requireVersionRow(tplRow.id, version, tplRow.slug);
    const now = new Date().toISOString();

    this.raw
      .prepare('UPDATE prompt_templates SET active_version = ?, updated_at = ? WHERE id = ?')
      .run(verRow.version, now, tplRow.id);

    this.logger?.info?.('prompts', `Activated v${verRow.version} for template "${tplRow.slug}"`);
    this._emit('kernel:prompt_changed', {
      action: 'version_activated',
      templateId: tplRow.id,
      slug: tplRow.slug,
      version: Number(verRow.version),
    });

    return this.getTemplate(tplRow.id);
  }

  deleteTemplate(idOrSlug) {
    const tplRow = this._requireTemplateRow(idOrSlug);
    if (Boolean(tplRow.is_builtin)) {
      throw createPromptError(
        `Built-in template "${tplRow.slug}" cannot be deleted`,
        'BUILTIN_PROTECTED',
        403
      );
    }

    this._runTx(() => {
      this.raw.prepare('DELETE FROM prompt_templates WHERE id = ?').run(tplRow.id);
    });

    this.logger?.info?.('prompts', `Deleted prompt template "${tplRow.slug}" (${tplRow.id})`);
    this._emit('kernel:prompt_changed', {
      action: 'deleted',
      templateId: tplRow.id,
      slug: tplRow.slug,
    });

    return {
      deleted: true,
      id: tplRow.id,
      slug: tplRow.slug,
    };
  }

  render(idOrSlug, { version = null, vars = {}, strict = false } = {}) {
    const tplRow = this._requireTemplateRow(idOrSlug);
    const targetVersion = version !== null && version !== undefined
      ? Number(version)
      : Number(tplRow.active_version);
    const verRow = this._requireVersionRow(tplRow.id, targetVersion, tplRow.slug);

    const variables = collectVariablesFromPair(verRow.system_prompt, verRow.user_template);
    const missingVariables = [];
    for (const key of variables) {
      if (!resolveVarValue(vars, key).found) {
        missingVariables.push(key);
      }
    }

    if (strict && missingVariables.length > 0) {
      throw createPromptError(
        `Missing required template variables for "${tplRow.slug}" v${verRow.version}: ${missingVariables.join(', ')}`,
        'MISSING_TEMPLATE_VARIABLES',
        400,
        { missingVariables, templateId: tplRow.id, slug: tplRow.slug, version: Number(verRow.version) }
      );
    }

    const systemPrompt = renderTemplate(verRow.system_prompt, vars, { strict: false });
    const userPrompt = renderTemplate(verRow.user_template, vars, { strict: false });

    return {
      templateId: tplRow.id,
      slug: tplRow.slug,
      version: Number(verRow.version),
      systemPrompt,
      userPrompt,
      variables,
      missingVariables,
    };
  }

  diffVersions(idOrSlug, versionA, versionB) {
    const tplRow = this._requireTemplateRow(idOrSlug);
    const rowA = this._requireVersionRow(tplRow.id, versionA, tplRow.slug);
    const rowB = this._requireVersionRow(tplRow.id, versionB, tplRow.slug);

    return {
      slug: tplRow.slug,
      versionA: Number(rowA.version),
      versionB: Number(rowB.version),
      systemDiff: diffPromptText(rowA.system_prompt, rowB.system_prompt),
      userDiff: diffPromptText(rowA.user_template, rowB.user_template),
    };
  }

  _resolveModelId(explicitModelId) {
    if (explicitModelId && String(explicitModelId).trim()) {
      return String(explicitModelId).trim();
    }
    if (this.router && typeof this.router.selectModel === 'function') {
      try {
        const routed = this.router.selectModel({ role: 'reviewer' });
        if (routed?.model?.id) return routed.model.id;
      } catch (err) {
        this.logger?.warn?.('prompts', `Router selection failed in A/B test: ${err?.message || err}`);
      }
    }
    if (this.registry && typeof this.registry.listModels === 'function') {
      const models = this.registry.listModels();
      const firstEnabled = models.find((m) => m.enabled !== false && m.providerEnabled !== false) || models[0];
      if (firstEnabled?.id) return firstEnabled.id;
    }
    throw createPromptError(
      'Unable to resolve a modelId for A/B test; pass modelId explicitly or configure router/registry',
      'MODEL_REQUIRED',
      400
    );
  }

  async _runJudgeVerdict({
    judgeModelId,
    renderedA,
    renderedB,
    contentA,
    contentB,
    templateSlug,
  }) {
    if (!judgeModelId) return null;
    const judgeModel = this.registry && typeof this.registry.getModel === 'function'
      ? this.registry.getModel(judgeModelId)
      : null;

    // Only invoke live judge if model is liveReady, or when no registry was injected (mocked adapter tests)
    const shouldInvoke = judgeModel ? Boolean(judgeModel.liveReady) : !this.registry;
    if (!shouldInvoke) return null;

    const judgePrompt = [
      '你是一位客观公正的 Prompt A/B 评测裁判（LLM-as-Judge）。请比较同一模板两个版本的输出质量。',
      '请**仅输出**如下 JSON 对象：',
      '{"winner":"A"|"B"|"tie","scoreA":0-100,"scoreB":0-100,"rationale":"简洁裁决理由"}',
      '',
      `[模板]: ${templateSlug} (v${renderedA.version} vs v${renderedB.version})`,
      `[输入任务 A]: ${renderedA.userPrompt.slice(0, 1500)}`,
      `[输出 A]:\n${String(contentA).slice(0, 4000)}`,
      '',
      `[输入任务 B]: ${renderedB.userPrompt.slice(0, 1500)}`,
      `[输出 B]:\n${String(contentB).slice(0, 4000)}`,
    ].join('\n');

    try {
      const judgeRes = await this.adapters.invoke({
        modelId: judgeModel ? judgeModel.id : judgeModelId,
        systemPrompt: '你是严谨的 A/B 评测裁判，仅返回合法 JSON。',
        messages: [{ role: 'user', content: judgePrompt }],
        temperature: 0.0,
        maxTokens: 512,
        role: 'judge',
        caller: 'prompt-ab-judge',
        allowSimulateFallback: false,
      });

      const parsed = extractJsonObject(judgeRes?.content);
      if (!parsed) return null;

      const rawWinner = String(parsed.winner ?? '').trim().toUpperCase();
      const winner = rawWinner === 'A' || rawWinner === 'B'
        ? rawWinner
        : rawWinner === 'TIE'
          ? 'tie'
          : null;
      const scoreA = Number(parsed.scoreA);
      const scoreB = Number(parsed.scoreB);

      if (!winner && (!Number.isFinite(scoreA) || !Number.isFinite(scoreB))) {
        return null;
      }

      return {
        modelId: judgeModel ? judgeModel.id : judgeModelId,
        mode: 'llm-judge',
        winner,
        scoreA: Number.isFinite(scoreA) ? roundTo(Math.max(0, Math.min(100, scoreA)), 2) : null,
        scoreB: Number.isFinite(scoreB) ? roundTo(Math.max(0, Math.min(100, scoreB)), 2) : null,
        rationale: parsed.rationale ? String(parsed.rationale) : 'LLM Judge verdict applied.',
        judgeCostUsd: Number.isFinite(judgeRes?.costUsd) ? Number(judgeRes.costUsd) : 0,
      };
    } catch (err) {
      this.logger?.warn?.('prompts', `Judge model (${judgeModelId}) failed; using heuristic verdict: ${err?.message || err}`);
      return null;
    }
  }

  async runAbTest({
    templateId,
    versionA,
    versionB,
    modelId = null,
    vars = {},
    judgeModelId = null,
  } = {}) {
    if (!this.adapters || typeof this.adapters.invoke !== 'function') {
      throw createPromptError(
        'PromptStudio requires an adapters instance with an invoke() method to run A/B tests',
        'ADAPTERS_REQUIRED',
        500
      );
    }

    const renderedA = this.render(templateId, { version: versionA, vars, strict: false });
    const renderedB = this.render(templateId, { version: versionB, vars, strict: false });
    const resolvedModelId = this._resolveModelId(modelId);

    const invokeVariant = async (rendered, label) => {
      const startedAt = Date.now();
      const res = await this.adapters.invoke({
        modelId: resolvedModelId,
        systemPrompt: rendered.systemPrompt,
        messages: [{ role: 'user', content: rendered.userPrompt }],
        role: 'reviewer',
        caller: `prompt-ab-${label}`,
        allowSimulateFallback: true,
      });
      const wallMs = Date.now() - startedAt;
      const content = String(res?.content ?? '');
      const latencyMs = Number.isFinite(res?.durationMs) ? Math.max(0, Math.round(res.durationMs)) : wallMs;
      const costUsd = Number.isFinite(res?.costUsd) ? Number(res.costUsd) : 0;
      const inputTokens = Number(res?.inputTokens ?? res?.usage?.inputTokens ?? 0);
      const outputTokens = Number(res?.outputTokens ?? res?.usage?.outputTokens ?? 0);
      const cachedTokens = Number(res?.cachedTokens ?? res?.usage?.cachedTokens ?? 0);
      const cacheHitRate = roundTo(resolveCacheHitRate(res), 4);
      return {
        mode: res?.mode || 'unknown',
        content,
        latencyMs,
        costUsd: roundTo(costUsd, 6),
        inputTokens,
        outputTokens,
        cachedTokens,
        cacheHitRate,
      };
    };

    const [runA, runB] = await Promise.all([
      invokeVariant(renderedA, 'A'),
      invokeVariant(renderedB, 'B'),
    ]);

    const breakdownA = {
      structure: computeStructureScore(runA.content),
      length: computeLengthScore(runA.content),
      latency: computeLatencyScore(runA.latencyMs, runB.latencyMs),
      cost: computeCostScore(runA.costUsd, runB.costUsd),
      cacheHitRate: computeCacheScore(runA.cacheHitRate),
    };
    const breakdownB = {
      structure: computeStructureScore(runB.content),
      length: computeLengthScore(runB.content),
      latency: computeLatencyScore(runB.latencyMs, runA.latencyMs),
      cost: computeCostScore(runB.costUsd, runA.costUsd),
      cacheHitRate: computeCacheScore(runB.cacheHitRate),
    };

    const heuristicScoreA = roundTo(
      breakdownA.structure + breakdownA.length + breakdownA.latency + breakdownA.cost + breakdownA.cacheHitRate,
      2
    );
    const heuristicScoreB = roundTo(
      breakdownB.structure + breakdownB.length + breakdownB.latency + breakdownB.cost + breakdownB.cacheHitRate,
      2
    );

    const judgeVerdict = await this._runJudgeVerdict({
      judgeModelId,
      renderedA,
      renderedB,
      contentA: runA.content,
      contentB: runB.content,
      templateSlug: renderedA.slug,
    });

    let finalScoreA = heuristicScoreA;
    let finalScoreB = heuristicScoreB;
    let winner;
    let rationale;

    const deltaCostUsd = roundTo(runB.costUsd - runA.costUsd, 6);
    const deltaLatencyMs = Math.round(runB.latencyMs - runA.latencyMs);

    if (judgeVerdict) {
      const hasBothJudgeScores = judgeVerdict.scoreA !== null && judgeVerdict.scoreB !== null;
      if (judgeVerdict.scoreA !== null) {
        finalScoreA = roundTo(heuristicScoreA * 0.4 + judgeVerdict.scoreA * 0.6, 2);
      }
      if (judgeVerdict.scoreB !== null) {
        finalScoreB = roundTo(heuristicScoreB * 0.4 + judgeVerdict.scoreB * 0.6, 2);
      }
      if (hasBothJudgeScores) {
        if (Math.abs(finalScoreA - finalScoreB) <= 0.5) {
          winner = 'tie';
        } else {
          winner = finalScoreA > finalScoreB ? 'A' : 'B';
        }
      } else if (judgeVerdict.winner) {
        winner = judgeVerdict.winner;
      } else if (Math.abs(finalScoreA - finalScoreB) <= 0.5) {
        winner = 'tie';
      } else {
        winner = finalScoreA > finalScoreB ? 'A' : 'B';
      }
      rationale = `Judge (${judgeVerdict.modelId}): ${judgeVerdict.rationale} | Blended score A=${finalScoreA} vs B=${finalScoreB} (heuristic A=${heuristicScoreA}, B=${heuristicScoreB}), Δcost=${deltaCostUsd}, Δlatency=${deltaLatencyMs}ms.`;
    } else {
      if (Math.abs(heuristicScoreA - heuristicScoreB) <= 0.5) {
        winner = 'tie';
      } else {
        winner = heuristicScoreA > heuristicScoreB ? 'A' : 'B';
      }
      const winnerNote = winner === 'tie'
        ? `Tie within 0.5 pts (A=${heuristicScoreA} vs B=${heuristicScoreB})`
        : `Version ${winner === 'A' ? `v${renderedA.version} (A)` : `v${renderedB.version} (B)`} leads (A=${heuristicScoreA} vs B=${heuristicScoreB})`;
      rationale = `${winnerNote}. Δcost=${deltaCostUsd} USD, Δlatency=${deltaLatencyMs}ms, cacheHit A=${roundTo(runA.cacheHitRate * 100, 1)}% vs B=${roundTo(runB.cacheHitRate * 100, 1)}%.`;
    }

    this._emit('kernel:prompt_ab_completed', {
      templateId: renderedA.templateId,
      slug: renderedA.slug,
      versionA: renderedA.version,
      versionB: renderedB.version,
      modelId: resolvedModelId,
      winner,
      deltaCostUsd,
      deltaLatencyMs,
    });

    return {
      templateId: renderedA.templateId,
      slug: renderedA.slug,
      modelId: resolvedModelId,
      judgeModelId: judgeVerdict?.modelId || null,
      judgeMode: judgeVerdict?.mode || 'heuristic',
      judgeCostUsd: judgeVerdict?.judgeCostUsd ?? 0,
      versionA: {
        version: renderedA.version,
        mode: runA.mode,
        content: runA.content,
        latencyMs: runA.latencyMs,
        costUsd: runA.costUsd,
        inputTokens: runA.inputTokens,
        outputTokens: runA.outputTokens,
        cachedTokens: runA.cachedTokens,
        cacheHitRate: runA.cacheHitRate,
        heuristicScore: heuristicScoreA,
        judgeScore: judgeVerdict?.scoreA ?? null,
        score: finalScoreA,
        scoreBreakdown: breakdownA,
        variables: renderedA.variables,
        missingVariables: renderedA.missingVariables,
      },
      versionB: {
        version: renderedB.version,
        mode: runB.mode,
        content: runB.content,
        latencyMs: runB.latencyMs,
        costUsd: runB.costUsd,
        inputTokens: runB.inputTokens,
        outputTokens: runB.outputTokens,
        cachedTokens: runB.cachedTokens,
        cacheHitRate: runB.cacheHitRate,
        heuristicScore: heuristicScoreB,
        judgeScore: judgeVerdict?.scoreB ?? null,
        score: finalScoreB,
        scoreBreakdown: breakdownB,
        variables: renderedB.variables,
        missingVariables: renderedB.missingVariables,
      },
      winner,
      deltaCostUsd,
      deltaLatencyMs,
      rationale,
    };
  }
}
