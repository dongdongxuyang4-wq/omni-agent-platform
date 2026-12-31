# OmniAgent Platform v7.0 Ω 架构设计文档

## 1. 五平台优势融合与缺点规避

| 平台 | 吸收的优点 | 规避的缺点 | 在本平台中的对应模块 |
| --- | --- | --- | --- |
| **OpenAI Codex CLI** | 三级沙盒（`read-only` / `workspace-write` / `full-access`）、精确 patch/diff、无头 CLI、分支工作区隔离 | 配置繁琐、纯终端缺乏可视化多智能体编排 | `src/core/sandbox.mjs`、`src/core/workspace.mjs`、`bin/omni.mjs`、`web/` |
| **Google Antigravity** | 可视化多智能体控制台、Artifact 审阅、工作区模式（`inherit` / `branch` / `share`）、定时任务、超长上下文 | 平台/IDE 绑定、过度保守弹窗打扰 | `web/`、`src/core/scheduler.mjs`、`src/core/sandbox.mjs`（Balanced 策略） |
| **Claude Code** | 深度架构推理与多文件重构、MCP 标准协议、Hooks 与 `CLAUDE.md` 规则注入 | Token 消耗快、上下文超 ~50% 性能衰减 | `src/core/budget.mjs`、`src/core/context.mjs`、`src/orchestration/mcp-client.mjs` |
| **DeepSeek Harness** | “一切皆插件”微内核、追加式统一轨迹（回放/分叉/Diff）、Prefix Cache 排序、跨 Agent 编排 | 预览版 API 易变、默认沙盒边界偏弱 | `src/core/kernel.mjs`、`src/core/trajectory.mjs`、`src/core/context.mjs` |
| **Grok Build** | Plan-First 审批、工作区检查点与瞬间回滚、并行多子智能体、统一配置导入 | 订阅/厂商锁定、配置格式碎片化 | `src/core/checkpoint.mjs`、`src/core/config-importer.mjs`、`src/orchestration/agent-engine.mjs` |

---

## 2. 系统分层与核心模块拓扑

```mermaid
flowchart TD
    UI["Web / 桌面指挥舱 (web/)"] --> HTTP["HTTP 网关 & 安全响应头 (src/server.mjs)"]
    CLI["无头 CLI: 15 子命令 (bin/omni.mjs)"] --> API["平台服务内核 (OmniKernel)"]
    EXT["外部 SDK / MCP 客户端"] --> HTTP

    HTTP --> AUTH["RBAC 鉴权与滑窗限流 (src/core/auth.mjs)"]
    AUTH --> ROUTES["核心路由 (src/api/routes.mjs)"]
    ROUTES --> RV7["v7.0 子路由 (src/api/routes-v7.mjs)"]
    ROUTES --> API
    RV7 --> V7["v7.0 子系统: Knowledge / Memory / Prompts / Observability / CodeIntel / Exporter"]

    API --> ORCH["编排层: AgentEngine / Coordinator / SwarmEngine / EvalEngine / Workflows"]
    API --> TOOLS["18 个原生 ReAct 工具 (src/orchestration/tools.mjs)"]
    API --> BRIDGE["跨订阅 CLI 桥接器 (src/orchestration/agent-bridge.mjs)"]
    API --> MCP["MCP stdio/HTTP 客户端 (src/orchestration/mcp-client.mjs)"]
    API --> SEC["沙盒与审批策略 (src/core/sandbox.mjs)"]

    ORCH --> ROUTER["三级模型路由器 (src/models/router.mjs)"]
    ORCH --> CTX["Prefix Cache 上下文管理器 (src/core/context.mjs)"]
    ORCH --> BUD["预算守卫 (src/core/budget.mjs)"]
    ROUTER --> ADAPT["四协议流式网关 & 熔断重试 (src/models/adapters.mjs)"]
    ADAPT --> BRIDGE

    API --> DB["SQLite v3 / FTS5 / SAVEPOINT (src/core/db.mjs)"]
    API --> TRAJ["轨迹时间轴 / 原子分叉 / Diff (src/core/trajectory.mjs)"]
    API --> CKPT["二进制安全检查点与回滚 (src/core/checkpoint.mjs)"]
    API --> WS["分支隔离与 Myers/LCS Diff (src/core/workspace.mjs)"]
    API --> VAULT["AES-256-GCM 密钥箱 (src/core/crypto.mjs)"]
    API --> WH["Webhook 加密 Secret 与 SSRF 防护 (src/core/webhook.mjs)"]
```

---

## 3. v7.0 Ω 五大旗舰子系统与支撑模块

### 3.1 SQLite FTS5 混合 RAG 知识库 (`src/core/knowledge.mjs`)
- **存储结构**：`kb_documents`（文档元数据与 SHA-256 去重哈希）、`kb_chunks`（分块正文、标题上下文与 Token 估算）及 FTS5 虚表 `kb_chunks_fts`（`unicode61` 分词）。
- **自动索引同步**：通过 SQLite 触发器 `kb_chunks_ai`、`kb_chunks_ad`、`kb_chunks_au` 在插入/更新/删除时实时维护倒排索引；启动时自动探测 `hasFts5`，在无 FTS5 运行时平滑降级。
- **智能分块与混合排序**：针对 Markdown 标题层级与代码声明边界（`CODE_DECL_LINE_RE`）分块并跳过二进制/忽略目录；检索采用 **FTS5 BM25 + 中英 bigram 词法覆盖混合排序**，兼顾英文标识符与中文语义片段。
- **工作区索引边界**：`POST /api/v1/knowledge/index-workspace` 通过 `isPathInsideWorkspace()` 强制限制自定义 `workspacePath` 必须位于服务端配置工作区之内。

### 3.2 跨会话长期记忆引擎 (`src/core/memory.mjs`)
- **数据模型**：持久化于 `memories` 表及 `memories_fts` 虚表，覆盖 5 类标准记忆（`MEMORY_KINDS`: `preference` / `fact` / `decision` / `lesson` / `snippet`），含作用域（`scope`）、重要度（`importance`）、访问计数（`access_count`）与置顶（`pinned`）。
- **衰减加权召回与置顶注入**：结合相关性、重要度与 **30 天半衰期时间衰减**（`RECENCY_HALF_LIFE_DAYS = 30`）计算召回权重；置顶记忆支持优先注入系统上下文。
- **会话自动提炼**：`extractFromSession(sessionId)` 基于中英偏好/约束、安全发现、架构决策与根因教训正则规则，从历史会话自动提取并去重沉淀长期记忆。

### 3.3 Prompt Studio 版本工坊 & A/B 试跑 (`src/core/prompts.mjs`)
- **6 套内置专家模板**：`arch-review`（全栈架构评审官）、`security-audit`（安全红队审计员）、`pr-code-review`（外科手术式 PR 审阅）、`root-cause-debug`（深度根因调试专家）、`api-spec-design`（REST / MCP 接口设计）、`exec-summary-zh`（中文精炼技术总结），均受 `BUILTIN_PROTECTED` 保护（删除/篡改返回 `403`）。
- **版本化与严格渲染**：`prompt_templates` + `prompt_versions` 存储不可变版本快照与内容哈希；支持 `strict: true` 严格变量渲染（校验 `{{var}}`，缺失时携带 `missingVariables` 报错并拦截原型链危险键名）。
- **LCS Diff 与并发 A/B 对比**：`diffVersions()` 计算版本间行级 LCS 差异（内置 `MAX_LCS_CELLS = 250_000` 保护阈值）；`runAbTest()` 并发试跑同一提示词模板的两个版本，对比输出、耗时、Token 成本及可选评审打分。

### 3.4 可观测 Trace 瀑布图、成本异常检测与 OTLP 导出 (`src/core/observability.mjs`)
- **统一 Span 模型**：`obs_spans` 表记录 `http` / `model` / `tool` / `swarm` / `eval` / `workflow` / `rag` 等 Span 的父子层级、模型/供应商、耗时、缓存与思考 Token 及成本。
- **分位统计与瀑布图**：`computePercentile()` 实现 R-7 线性插值计算 **p50 / p95 / p99** 延迟分位；`getTraceWaterfall(traceId)` 输出完整调用树时序数据。
- **四类异常检测 (`detectAnomalies`)**：按时间窗口自动识别 `cost_spike`（成本尖峰）、`error_rate`（错误率飙升）、`latency`（延迟退化）与 `cache_drop`（Prefix Cache 命中率骤降）。
- **OpenTelemetry OTLP/JSON 导出**：`exportOtlpJson()` 将内部 Span 转换为标准 32 位十六进制 `traceId`、16 位 `spanId`、纳秒时间戳与映射后的 `OTLP_SPAN_KIND`；支持 `pruneOldSpans(maxDays)` 清理过期数据。

### 3.5 纯 JS 代码依赖图谱与静态分析引擎 (`src/core/code-intel.mjs`)
- **零依赖多语言分析**：支持 `.mjs` / `.js` / `.cjs` / `.ts` / `.tsx` / `.jsx` / `.py`（跳过二进制与忽略目录，单文件上限 `512KB`）。
- **Tarjan 循环依赖检测**：通过迭代式 Tarjan 强连通分量算法（`findStronglyConnectedComponents` / `detectCycles`）精准识别模块环路（上限 `50` 环、深度 `12`）。
- **复杂度热点与符号检索**：结合圈复杂度、代码行数、入度/出度计算 `hotspotScore` 排行（Top `25`）；提供 `searchSymbols()` 模糊检索函数/类/导出/路由符号与 `getFileSummary()` 单文件画像。

### 3.6 自包含战报导出 (`src/core/exporter.mjs`) 与模块化子路由 (`src/api/routes-v7.mjs`)
- **多格式导出**：`exportSwarmReport`、`exportEvalReport`、`exportSessionReport`、`exportCodeIntelReport` 均支持 **Markdown**、**自包含深色极光可打印 HTML**（零 CDN、零内联 JS）及 **结构化 JSON**。
- **安全下载响应**：`sendExportDownload()` 对 `Content-Disposition` 文件名执行 `sanitizeDownloadFilename()` 白名单清洗，并附带 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。
- **模块化 REST 子路由 (`src/api/routes-v7.mjs`)**：统一承接 6 组前缀：`/api/v1/knowledge/*`、`/api/v1/memories/*`、`/api/v1/prompts/*`、`/api/v1/observability/*`、`/api/v1/code-intel/*`、`/api/v1/exports/*`，RBAC 最小作用域映射集中维护于 `src/api/routes.mjs`。

---

## 4. 18 个原生 ReAct 工具 (`src/orchestration/tools.mjs`)

| 类别 | 工具清单 |
| --- | --- |
| **文件与检索 (5)** | `list_files`、`read_file`、`write_file`、`edit_file`、`grep_search` |
| **执行与检查点 (3)** | `run_shell`、`checkpoint_create`、`checkpoint_restore` |
| **跨模型编排 (5)** | `invoke_subagent`、`call_model`、`parallel_fanout`、`debate_synthesize`、`handoff_agent` |
| **外部桥接 (2)** | `mcp_call`、`call_bridge` |
| **知识与长期记忆 (3, v7.0 新增)** | `knowledge_search`、`memory_recall`、`memory_save` |

---

## 5. Swarm 并行 DAG、Eval 评测与 Trajectory 轨迹

### 5.1 Swarm 多智能体协同 (`src/orchestration/swarm-engine.mjs`)
- **4 套内置预设阵型**：`full-stack-architecture`、`security-red-team`、`deep-code-refactor`、`research-synthesis`。
- **调度语义**：拓扑分层真并行，支持条件边 `all_deps_ok` / `any_dep_ok` / `always`、默认并发 `3`、单节点超时 `120s`、重试 `1` 次与 `AbortSignal` 级联中止。
- **权限与共享状态**：`minSandboxMode(parentMode, childMode)` 确保权限单调收紧；状态持久化至 `swarm_runs`、`swarm_nodes`、`swarm_messages`。

### 5.2 Eval 多模型评测竞技场 (`src/orchestration/eval-engine.mjs`)
- **3 套内置基准套件**：`suite-coding-security`、`suite-architecture-reasoning`、`suite-agentic-workspace`。
- **9 类确定性断言**：`contains`、`not_contains`、`regex`、`json_valid`、`min_length`、`max_length`、`tool_used`、`max_latency_ms`、`max_cost_usd`。
- **排名与对比**：并发矩阵评测 + LLM-as-a-Judge（离线启发式兜底）+ `computeParetoFrontier()` 多目标帕累托前沿 + Head-to-Head 对比。

### 5.3 Trajectory 时间轴、原子分叉与 Diff (`src/core/trajectory.mjs`)
- 追加式事件流写入 `trajectory_events`，支持 `getTimeline()` / `getReplayBundle()` / `forkSession()`（原子事务分叉并热切换模型）/ `getLineage()` / `diffSessions()`。

---

## 6. 多模型路由、全链路弹性与前缀缓存

- **三级路由 (`src/models/router.mjs`)**：显式指定 > 角色画像默认映射 > 策略自动优选（`quality` / `balanced` / `cost` / `fast` / `local`）。
- **四协议弹性网关 (`src/models/adapters.mjs`)**：`ProviderError` 结构化错误、三态 `ProviderCircuitBreaker` 熔断器、AWS Full Jitter 退避重试与 `parseRetryAfterMs()` 多格式限流解析、跨供应商降级链、**严格本地隔离**（`tier === 'local'` 绝不降级云端）与 `parseSseStream()` 真实 Token 级流式解析；支持 OpenAI / Anthropic / Gemini / DeepSeek 精准缓存与思考 Token 计费。
- **Prefix Cache 上下文排序 (`src/core/context.mjs`)**：按「不可变稳定前缀 → 半稳定摘要块 → 动态对话尾部」拼装，超阈值（默认 `48%`）自动压缩并记录 `context_compacted`。

---

## 7. 存储、检查点、Diff 与真并行工作流

| 模块 | 关键机制 |
| --- | --- |
| **SQLite v3 (`src/core/db.mjs`)** | 基于 `node:sqlite` (`DatabaseSync`)，开启 `WAL`、`foreign_keys = ON`、`busy_timeout = 5000`；内建 `schema_migrations` 增量迁移框架（Migration 1 基线索引，Migration 2 Swarm/Eval 表族，Migration 3 v7.0 知识库/记忆/Prompt/Observability 表族与 FTS5 触发器）；支持**嵌套 `SAVEPOINT` 事务**，共管理 **32 张持久化表**（30 张基表 + 2 张 FTS5 虚表） |
| **二进制安全检查点 (`src/core/checkpoint.mjs`)** | 跳过符号链接与忽略目录，自动探测前 `8KB` NUL 字节并以 `base64` 存储二进制文件；`restore()` 支持 `dryRun` 并清理检查点之后新增的残留文件 |
| **隔离工作区与 Diff (`src/core/workspace.mjs`)** | `branch` 模式复制隔离工作区并追踪文件哈希基线；内置多 hunk **Myers / LCS Unified Diff** 引擎 |
| **真并行菱形 DAG 工作流 (`src/core/workflows.mjs`)** | Kahn 算法校验环路与非法边；按 `maxConcurrency`（默认 `4`）真并行调度菱形分支并聚合多父节点输出 |

---

## 8. CLI 子命令总览 (`bin/omni.mjs`)

- **v7.0 新增 (5)**：`rag`、`memory`、`prompts`、`code-intel`、`traces`。
- **v6.0 新增 (6)**：`serve`、`swarm`、`eval`、`doctor`、`diff`、`bridges`。
- **原有保留 (4)**：`models`、`run`、`debate`、`import`。

安全设计细节、响应头策略、加密迁移与生产部署规范请参见 [`docs/SECURITY.md`](./SECURITY.md)。
