# OmniAgent Platform v7.0 Ω — 演进路线图

## 总目标

将 OmniAgent Platform 打磨为生产级、零外部依赖的统一多模型 AI Agent 编排平台与 Windows 桌面软件：
- 完整融合 **Codex / Antigravity / Claude Code / DeepSeek Harness / Grok Build** 五大平台优势并规避各自缺陷；
- 支持 **跨厂商 API 与本机订阅制 CLI 双向互调**、并行多智能体 Swarm DAG、多模型评测竞技场、轨迹分叉实验；
- 构建 **SQLite FTS5 混合 RAG、跨会话长期记忆、Prompt Studio 版本工坊、OpenTelemetry 可观测追踪与纯 JS 代码依赖图谱**；
- 具备 **红队级安全边界**（沙盒真值校验、AES-256-GCM 密钥箱及 Webhook Secret 加密落盘、内建安全响应头、SSRF DNS 拦截、RBAC 最小权限、Windows `.cmd` 防注入）；
- 交付 **无黑框启动器 + 高清 `.ico` 图标 + Windows 桌面快捷方式**，双击即用。

---

## 历史里程碑（已完成）

- [x] **v1.0–v2.0 基础打磨（第 1–6 轮）**
  - [x] AES-256-GCM 密钥保险箱、零依赖 `.env` 加载、隔离工作区 Diff 引擎、SQLite 增量迁移
  - [x] OpenAI / Anthropic / Gemini 原生 Function Calling、多步 ReAct 循环、任务中止
  - [x] 跨订阅制 CLI 桥接器与 `OMNI_CALL_CHAIN` 环路保护、真实 MCP stdio 进程桥与反向 MCP 网关
  - [x] 双主题桌面 Web UI、Windows `.ico` 图标、`launch.ps1`/`OmniAgent.vbs`/`stop.ps1` 与桌面快捷方式
- [x] **v3.0–v5.0 体验与工程化**
  - [x] v3.0 / v3.5：极光毛玻璃 UI、原版 `ZipZipPipe` AI 娘立绘（Q 版/成年切换）、4 套编队预设、`@文件` 引用、悬浮小桌宠
  - [x] v4.0：群聊剧场、持久化 SSE 流式多轮直聊、SQLite 效能与省钱大盘、无明文密钥备份/恢复
  - [x] v4.5：可视化工作流画布、SHA-256 哈希多作用域 API Token + 滑窗 RPM 限流、SSE 实时日志查看器
  - [x] v5.0：Webhook 通知引擎、MIT LICENSE、`.gitignore`、`.env.example`、GitHub Actions CI、`examples/` SDK 示例、`desktop/publish-github.ps1`
- [x] **v6.0 Ω 编排、评测与红队安全升级**
  - [x] Swarm 多智能体并行 DAG 协同指挥板（4 套预设阵型、条件边、共享黑板与消息总线）
  - [x] Eval 多模型评测竞技场（3 套基准套件、9 类断言、LLM-as-a-Judge、`computeParetoFrontier()`）
  - [x] Trajectory 轨迹时间轴 / 原子分叉 / 会话血缘树 / Run Diff
  - [x] 全链路弹性网关（`ProviderCircuitBreaker` 熔断、AWS Full Jitter、`Retry-After`、严格本地隔离、四协议流式计费）
  - [x] 红队安全加固（Windows `.cmd` `shell: false`、环境变量脱敏、`realpathWithTail` 符号链接防逃逸、SSRF 全网段拦截、RBAC 矩阵、备份防原型污染）
  - [x] SQLite v2 迁移与嵌套 `SAVEPOINT`、二进制安全检查点、多 hunk Myers/LCS Diff、真并行菱形工作流
  - [x] 可配置 CORS 白名单（`OMNI_CORS_ORIGINS`）与静态资源 `X-Content-Type-Options: nosniff`

---

## v7.0 Ω 升级里程碑（已完成）

- [x] **SQLite FTS5 混合 RAG 知识库 (`src/core/knowledge.mjs`)**
  - [x] `kb_documents` / `kb_chunks` / `kb_chunks_fts`（Migration 3）与 `kb_chunks_ai`/`ad`/`au` 自动同步触发器
  - [x] Markdown 标题与代码声明智能分块、工作区增量索引、FTS5 BM25 + 中英 bigram 混合排序
  - [x] `POST /api/v1/knowledge/index-workspace` 强制 `isPathInsideWorkspace()` 沙盒边界校验
- [x] **跨会话长期记忆引擎 (`src/core/memory.mjs`)**
  - [x] 5 类记忆（`preference` / `fact` / `decision` / `lesson` / `snippet`）与 `memories` / `memories_fts`
  - [x] 30 天半衰期衰减加权召回、置顶记忆（Pin）优先注入与历史会话自动提炼（`extractFromSession`）
- [x] **Prompt Studio 版本工坊 & A/B 试跑 (`src/core/prompts.mjs`)**
  - [x] 6 套内置专家模板（`arch-review` / `security-audit` / `pr-code-review` / `root-cause-debug` / `api-spec-design` / `exec-summary-zh`）及 `BUILTIN_PROTECTED` 保护
  - [x] 不可变版本历史、严格变量渲染（缺失校验）、LCS Diff 与并发 A/B 对比试跑
- [x] **可观测 Trace 瀑布图、成本异常检测与 OTLP 导出 (`src/core/observability.mjs`)**
  - [x] `obs_spans` 链路存储与 `getTraceWaterfall()` 瀑布图视图
  - [x] `computePercentile()` 计算 p50 / p95 / p99 延迟分位
  - [x] 四类异常检测（`cost_spike` / `error_rate` / `latency` / `cache_drop`）与 `exportOtlpJson()` OpenTelemetry 标准导出
- [x] **纯 JS 代码依赖图谱与静态分析引擎 (`src/core/code-intel.mjs`)**
  - [x] 零依赖支持 JS/TS/Python 源码解析
  - [x] 迭代式 Tarjan 强连通分量循环依赖检测、复杂度热点排行与符号模糊检索
- [x] **战报导出、模块化路由、工具与 CLI 全面扩展**
  - [x] 自包含深色极光 HTML / Markdown / JSON 战报导出（`src/core/exporter.mjs`）及 `Content-Disposition` 文件名清洗
  - [x] 模块化 REST 子路由 `src/api/routes-v7.mjs` 与 RBAC 最小作用域规则
  - [x] 扩展至 **18 个原生 ReAct 工具**（新增 `knowledge_search` / `memory_recall` / `memory_save`）
  - [x] 扩展至 **15 个 CLI 子命令**（新增 `rag` / `memory` / `prompts` / `code-intel` / `traces`）
- [x] **安全加固项清零（详见 [`docs/SECURITY.md`](./SECURITY.md)）**
  - [x] **Webhook HMAC Secret AES-256-GCM 加密落盘 + 存量迁移**（AAD `webhook:${id}`，`migrateSecrets()` 启动自动迁移）
  - [x] **内建安全响应头**（`Content-Security-Policy`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`X-Content-Type-Options: nosniff`）
  - [x] **知识库工作区索引边界守卫 & 导出下载文件名清洗**

---

## 后续演进方向（v7.x）

- [ ] **评测自定义断言脚本沙盒**（基于隔离上下文安全执行用户自定义断言与趋势回归曲线）。
- [ ] **向量嵌入可选插件**（保持零核心依赖前提下，通过外部可选 Provider/MCP 扩展语义向量检索与 RRF 融合排序）。
- [ ] **跨平台打包**（补充 macOS / Linux 后台启停与桌面快捷方式脚本）。
- [ ] **OTLP 在线推送**（支持在严格 SSRF 防护下向外部 OpenTelemetry Collector 批量异步推送 Trace）。
