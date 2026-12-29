# OmniAgent Platform v2.0 — 总目标与分轮次打磨路线图

## 总目标 (Master Goal)

将 OmniAgent Platform 从可运行原型**逐轮打磨成真正生产级、极致体验的 Windows 桌面 AI Agent API 平台软件**：
- 完整融合 **Codex / Antigravity / Claude Code / DeepSeek Harness / Grok Build** 五大平台优势并规避缺点；
- 支持 **跨厂商多模型真实 tool-calling 协同、互相调用、辩论裁决、实时交接**，并允许**显式指定每个子智能体的模型**；
- 具备 **真实加密存储、隔离工作区 Diff 审阅/应用、MCP stdio 进程桥、高质感桌面 UI**；
- 交付 **无黑框启动器 + 高清 `.ico` 图标 + Windows 桌面快捷方式 `OmniAgent.lnk`**，双击即用。

---

## 分轮次执行计划

- [x] **第 1 轮：安全加密与隔离工作区基础层**
  - [x] AES-256-GCM API Key 保险箱 (`src/core/crypto.mjs`)
  - [x] 零依赖 `.env` 自动加载器 (`src/core/env.mjs`)
  - [x] 真实 `branch` 隔离工作区与 Unified Diff 引擎 (`src/core/workspace.mjs`)
  - [x] SQLite 无损增量迁移（对话历史 `run_messages`、Diff、工具调用明细）
  - [x] `ModelRegistry` 接入加密存储与供应商连通性测速
- [x] **第 2 轮：真实多协议 Tool-Calling、ReAct 循环与跨订阅制 Agent 桥接互通**
  - [x] 跨订阅制 CLI / 本地 Agent 桥接器 (`src/orchestration/agent-bridge.mjs`)：支持探测并互调 Antigravity / Codex / Claude Code / DeepSeek Harness / Grok Build / Ollama，内置调用链防死循环 (`maxDepth` / `callChain`) 与一键导出各平台反向接入配置
  - [x] OpenAI / Anthropic / Gemini 原生 Function Calling 与 `AbortSignal` 适配
  - [x] 真实多步 ReAct 循环（读文件、搜代码、改文件、调子智能体、跨订阅 Agent 互调、计算真实 Diff）
  - [x] 无 Key 智能体验模式下也真实勘探工作区文件并记录工具调用轨迹
  - [x] 任务随时中止（`AbortController`）与隔离工作区 Diff 落盘
- [x] **第 3 轮：真实 MCP stdio 进程桥与网关 API 升级**
  - [x] MCP stdio JSON-RPC 2.0 真实子进程管理（`initialize` / `tools/list` / `tools/call` / 优雅关闭）
  - [x] 反向 MCP 网关 `/api/v1/mcp/gateway`（让 Codex / Claude / Antigravity 反向调用 OmniAgent）
  - [x] 新增跨订阅制桥接 API、反向配置导出 API、Provider 测速 API、Diff 应用/丢弃 API、任务中止 API、服务优雅退出 API
  - [x] `server.mjs` 自动加载 `.env` 与 AES-256-GCM 密钥保险箱，`/api/v1/models` 合并暴露 `bridge/*` 节点
- [x] **第 4 轮：极致桌面软件级 Web UI 精雕细琢**
  - [x] 深色 / 浅色双主题、精致排版、平滑微交互与 `Ctrl+K` 命令面板
  - [x] 全面移除原生 `prompt()`/`alert()`，替换为精致模态框
  - [x] 新增「跨订阅制 Agent 桥接互通」主视图 + 一键复制五大平台反向接入配置
  - [x] 安全 Markdown 渲染 + 逐行红绿 Diff 审阅器 + 交互式 SVG 多模型协同拓扑图
  - [x] 顶部会话设置、任务中止、Provider 测速、MCP 工具探测、左下角优雅退出按钮
- [x] **第 5 轮：Windows 桌面软件打包与桌面快捷方式**
  - [x] 使用 `System.Drawing` 生成高清多尺寸 `desktop/omniagent.ico`（21KB，含 16～256px）
  - [x] 编写静默后台启动器 `desktop/launch.ps1` + `desktop/OmniAgent.vbs` + 停止脚本 `desktop/stop.ps1`
  - [x] 以独立应用窗口（`msedge --app=...`，无浏览器地址栏/标签页）打开
  - [x] 在 `C:\Users\37516\Desktop\OmniAgent.lnk` 创建桌面快捷方式
- [x] **第 6 轮：全面自动化测试与真实浏览器视觉验收**
  - [x] 扩充单元测试与端到端集成测试（8/8 通过：加密、跨订阅桥接、环路拦截、反向 MCP、Diff 应用、ReAct 循环）
  - [x] 启动真实服务并使用浏览器子智能体逐页点击、截图验收并修复 4 项细节瑕疵
  - [x] 二次复验 4/4 PASS（侧边栏固定、2×2/4 列卡片、7 张桥接卡即开即现、无断词、Ollama 徽标对齐）
  - [x] 校验桌面快捷方式 `C:\Users\37516\Desktop\OmniAgent.lnk` 与高清图标 `omniagent.ico` 均有效可用
- [x] **v3.0–v5.0 进阶演进（已完成）**
  - [x] v3.0 / v3.5：极光毛玻璃 UI、原版 `ZipZipPipe` 8 位 AI 娘立绘（Q版/成年一键切换）、4 套预设阵型、工作区 `@文件` 引用弹窗、可拖动悬浮小桌宠
  - [x] v4.0：AI 娘群聊剧场（多回合圆桌 + 纪要落盘 + Web Speech 朗读）、持久化 SSE 流式多轮直聊、真实 SQLite 效能与省钱大盘、无明文密钥备份导出/恢复
  - [x] v4.5：可视化工作流画布、SHA-256 哈希签发多作用域 API Token + RPM 限流、SSE 实时日志查看器
  - [x] v5.0：Webhook 通知引擎（飞书/钉钉/企微/Slack/Discord）、MIT LICENSE、`.gitignore`、`.env.example`、GitHub Actions CI、`examples/` SDK 示例、`desktop/publish-github.ps1` 一键发布脚本
