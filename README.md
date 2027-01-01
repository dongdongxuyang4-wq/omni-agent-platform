# OmniAgent Platform v7.0 Ω

> **统一多模型 AI Agent 编排平台 & Windows 桌面协同指挥舱**  
> 融合 **OpenAI Codex CLI**、**Google Antigravity**、**Claude Code**、**DeepSeek Harness (`dsh`)**、**Grok Build** 五大平台核心优势，规避各自短板；支持 **API 模型与本机订阅制 CLI 双向互调**、并行多智能体 Swarm DAG、多模型评测竞技场、轨迹时间轴与原子分叉，并全面引入 **SQLite FTS5 混合 RAG、跨会话长期记忆、Prompt Studio 工坊、OpenTelemetry 可观测追踪与纯 JS 代码依赖图谱**，内置 AI 娘二创协同小队 UI。

- **零外部依赖**：基于 Node.js `22.5+` 原生 `http`、`fetch`、`node:sqlite` (`DatabaseSync`)、`node:crypto`、`node:dns`、`node:net` 与 `node:test`。
- **桌面软件体验**：附带高清多尺寸图标（`desktop/omniagent.ico`）、静默后台启动器与 Windows 桌面快捷方式。
- **文档索引**：[架构设计](./docs/ARCHITECTURE.md) · [安全规范](./docs/SECURITY.md) · [演进路线图](./docs/ROADMAP.md) · [SDK 示例](./examples/)

---

## 核心特性一览（v7.0 Ω）

### v7.0 Ω 五大旗舰子系统与工程增强

| 子系统 / 模块 | 能力说明 |
| --- | --- |
| **SQLite FTS5 混合 RAG 知识库** (`src/core/knowledge.mjs`) | 基于 `kb_documents` / `kb_chunks` / `kb_chunks_fts`（附 `ai`/`ad`/`au` 自动同步触发器）；支持 Markdown 标题与代码声明智能分块、工作区增量索引、**FTS5 BM25 + 中英 bigram 混合排序**，并在缺少 FTS5 时平滑降级 |
| **跨会话长期记忆引擎** (`src/core/memory.mjs`) | 支持 5 类记忆（`preference` / `fact` / `decision` / `lesson` / `snippet`）；**时间衰减加权召回**（30 天半衰期）+ **置顶（Pin）记忆优先注入** + **从历史会话自动提炼**偏好/安全发现/架构决策/根因教训 |
| **Prompt Studio 版本工坊 & A/B 试跑** (`src/core/prompts.mjs`) | 内置 6 套专家模板（`arch-review` / `security-audit` / `pr-code-review` / `root-cause-debug` / `api-spec-design` / `exec-summary-zh`）；支持不可变版本历史、内置保护、**严格变量渲染**（缺失校验）、**LCS Diff** 与 **并发 A/B 对比试跑** |
| **可观测 Trace 瀑布图、异常检测与 OTLP 导出** (`src/core/observability.mjs`) | 记录 `obs_spans` 链路与耗时/Token/成本指标；内置 **p50 / p95 / p99** 延迟分位计算（R-7 线性插值）、四类异常检测（`cost_spike` / `error_rate` / `latency` / `cache_drop`）与 **OpenTelemetry OTLP/JSON** 标准导出 |
| **纯 JS 代码依赖图谱与静态分析引擎** (`src/core/code-intel.mjs`) | 支持 `.mjs`/`.js`/`.cjs`/`.ts`/`.tsx`/`.jsx`/`.py`；零依赖解析导入图、**Tarjan 强连通分量循环依赖检测**、复杂度与耦合度热点排行（`hotspots`）、符号模糊检索（`searchSymbols`） |
| **战报导出、模块化路由与原生工具扩充** | **自包含 HTML / Markdown / JSON 战报导出**（`src/core/exporter.mjs`，零 CDN / 零内联 JS）；模块化子路由 `src/api/routes-v7.mjs`；**18 个原生 ReAct 工具**（新增 `knowledge_search` / `memory_recall` / `memory_save`）；**18 个 CLI 子命令**（新增 `antigravity` / `mcp` / `security` / `rag` / `memory` / `prompts` / `code-intel` / `traces`） |
| **Google Antigravity 完整接口与 14 工具 MCP** (`src/orchestration/antigravity-client.mjs`, `bin/omni-mcp.mjs`) | 直连文档化 `product.v1.ConversationService`（Connect HTTP+JSON，`lsAddress` loopback SSRF 校验 + CSRF Token Vault 加密与脱敏）；提供 `/api/v1/antigravity/*` 全量 REST API、Web UI 会话面板、独立 stdio MCP 服务（`omni-mcp`，在线 HTTP / 离线进程内双模式，**HTTP 与 stdio 14 工具完全对齐**）、`google/gemini-4-{neon,carbon,hydrogen}` 模型条目；Ollama 桥接优先走 HTTP `/api/chat`（自动同步 `/api/tags` 与真实 `liveReady` 状态） |

### v6.0 核心编排与底座能力（全量保留）

| 模块 | 能力说明 |
| --- | --- |
| **Swarm 多智能体并行 DAG 协同指挥板** | 内置 4 套预设阵型（全栈架构评审团 / 安全红队攻防 / 深度代码重构小队 / 深度调研圆桌）；拓扑并行调度与条件依赖（`all_deps_ok` / `any_dep_ok` / `always`）、版本化共享黑板、跨 Agent 消息总线、单节点重试/超时/中止 |
| **Eval 多模型评测竞技场** | 内置 3 套基准套件；9 类确定性断言、并发矩阵评测、LLM-as-a-Judge 与启发式兜底、多目标 **Pareto 前沿排名**、Head-to-Head 对比 |
| **Trajectory 时间轴 / 原子分叉 / Run Diff** | 追加式统一执行轨迹，支持时间轴回放、任意步骤原子分叉并热切换模型、血缘树追踪，以及定量成本 / 耗时 / 模型差异分析 |
| **全链路弹性与流式网关** | 三态 `ProviderCircuitBreaker` 熔断器、AWS Full Jitter 退避重试与多头 `Retry-After` 解析、跨供应商自动降级链、**严格本地隔离**（本地模型绝不降级至云端）、真实 Token 级 SSE 流式，四协议适配与精准缓存/思考 Token 计费 |
| **红队级安全加固** | 详见 [`docs/SECURITY.md`](./docs/SECURITY.md)：**Webhook HMAC Secret AES-256-GCM 加密落盘与存量迁移**、**内建安全响应头**（`CSP` / `X-Frame-Options: DENY` / `Referrer-Policy` / `Permissions-Policy` / `nosniff`）、`index-workspace` 沙盒边界校验、导出文件名清洗、Windows `.cmd` 防注入、SSRF DNS 拦截、RBAC 作用域矩阵 |
| **核心存储与跨订阅桥接** | SQLite v3 迁移框架（`schema_migrations`，32 张表含 2 张 FTS5 虚表）与嵌套 `SAVEPOINT` 事务、二进制安全检查点、多 hunk Myers/LCS Unified Diff、本机 `claude`/`codex`/`agy`/`dsh`/`grok`/`gemini`/`ollama` 双向桥接、反向 MCP 网关与 OpenAI 兼容网关 |
| **桌面指挥舱 UI 与运维** | 极光毛玻璃双主题 · AI 娘立绘 Q 版 / 成年一键切换 · 群聊剧场 · 悬浮小桌宠 · SHA-256 哈希 API Token · SSE 实时日志 · SQLite 效能大盘 · 无明文密钥备份/恢复 · 多平台 Webhook 通知 |

---

## 快速启动

```bash
# 1. 启动平台（默认 http://127.0.0.1:3880）
npm start

# 2. 运行全部自动化测试
npm test

# 3. 安装 Windows 桌面快捷方式（双击桌面 OmniAgent 图标即开独立窗口）
powershell -ExecutionPolicy Bypass -File desktop/install-shortcut.ps1

# 4. 优雅停止后台服务
powershell -ExecutionPolicy Bypass -File desktop/stop.ps1
```

---

## CLI 无头模式 (`omni`)

v7.0 Ω 在 `bin/omni.mjs` 收敛了 **18 个功能子命令**（另含 `help`）：

| 子命令 | 说明 |
| --- | --- |
| `serve` | 启动 HTTP 服务、Web UI、OpenAI 兼容网关与反向 MCP 中心 |
| `swarm` | 加载预设阵型或自定义 DAG，运行多智能体并行协同任务 |
| `eval` | 执行内置/自定义基准套件并发矩阵评测，输出 Pareto 排名与对比结果 |
| `doctor` | 诊断 Node 版本、数据库迁移、密钥箱状态、本机桥接 CLI 与供应商连通性 |
| `security` | 运行实时安全态势审计与工作区密钥扫描（支持 `--json` / `--markdown` / `--root`） |
| `antigravity` | Google Antigravity `ConversationService` 管理：`status [--probe]` / `list` / `get` / `create` / `update` / `delete` / `send` |
| `mcp` | 启动独立 stdio MCP 服务 (`mcp stdio`) 或查看 14 个工具清单 (`mcp tools`) |
| `diff` | 对比两次会话/运行的轨迹、模型切换、成本与耗时差异 |
| `bridges` | 探测本机订阅制 CLI 桥接状态并导出反向接入配置 |
| `models` | 列出已注册模型与 LIVE/SIM 状态 |
| `run` | 执行单次或编排式多智能体任务（支持 `--root` / `--explorer` / `--coder` / `--reviewer` / `--sandbox` / `--plan-first`） |
| `debate` | 多模型独立提案并由指定 `--judge` 模型综合裁决 |
| `import` | 从目录导入 `CLAUDE.md`、`AGENTS.md`、`GEMINI.md`、`.mcp.json` 等统一规则配置 |
| `rag` *(v7.0)* | 混合 RAG 知识库：`rag index [dir] [--collection=workspace]` / `rag search "<query>" [--topK=6]` / `rag stats` |
| `memory` *(v7.0)* | 跨会话长期记忆：`memory list [--kind=]` / `memory add --title --content [--pin]` / `memory recall "<query>"` / `memory extract <sessionId>` |
| `prompts` *(v7.0)* | Prompt Studio：`prompts list` / `prompts render <slug> [--version=1]` / `prompts ab <slug> --versionA=1 --versionB=2` |
| `code-intel` *(v7.0)* | 代码静态分析：`code-intel scan [dir] [--markdown]` / `hotspots [dir]` / `cycles [dir]` / `symbols "<query>" [dir]` |
| `traces` *(v7.0)* | 可观测追踪：`traces list [--limit=20]` / `metrics [--hours=24]` / `anomalies [--hours=24]` / `otlp [--traceId=]` |

```bash
# v7.0 Ω 常用命令示例
node bin/omni.mjs rag index . --collection=workspace
node bin/omni.mjs rag search "circuit breaker" --topK=6
node bin/omni.mjs memory add --title="零依赖原则" --content="仅使用 Node.js 内置模块" --kind=preference --pin
node bin/omni.mjs prompts render arch-review --version=1
node bin/omni.mjs code-intel hotspots .
node bin/omni.mjs code-intel cycles .
node bin/omni.mjs traces metrics --hours=24
node bin/omni.mjs traces otlp
```

> 说明：完整参数与子命令帮助请以 `node bin/omni.mjs --help` 输出为准。

---

## 发布到 GitHub（保护本地密钥不上传）

项目已内置 `.gitignore`（排除 `data/`、`.env`、`.master.key`、`*.sqlite`、`*.log`）与 GitHub Actions CI 工作流 `.github/workflows/ci.yml`。在本机一键推送仓库：

```powershell
powershell -ExecutionPolicy Bypass -File desktop/publish-github.ps1 -RepoName omni-agent-platform
```

添加 `-Public` 可创建公开仓库，默认创建私有仓库 `--private`。

---

## 致谢与版权声明

- 平台代码遵循 [MIT License](./LICENSE)。
- `web/avatars/` 中的 AI 娘立绘来自开源社区归档 [`shuaizenge/ai-girls`](https://github.com/shuaizenge/ai-girls)（原作者：**ZipZipPipe**，Pixiv / Bilibili），遵循 **CC BY-NC-SA 4.0（署名-非商业性使用-相同方式共享）**。
