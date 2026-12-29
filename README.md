# OmniAgent Platform v5.0 Ω

> **统一多模型 AI Agent API 平台 & Windows 桌面协同指挥舱**  
> 集结 **OpenAI Codex CLI**、**Google Antigravity**、**Claude Code**、**DeepSeek Harness (`dsh`)**、**Grok Build** 五大平台核心优点，规避各自缺点；支持 **API 模型与本机订阅制 CLI 双向互调**、显式指定每个子智能体模型，并内置原版中文互联网 **AI 娘二创协同小队 UI**（`ZipZipPipe`《大AI和小AI们》立绘，Q 版 / 成年一键切换）。

- **零外部依赖**：基于 Node.js `22.5+` 原生 `http`、`fetch`、`node:sqlite` (`DatabaseSync`)、`node:crypto` 与 `node:test`。
- **桌面软件体验**：附带高清多尺寸图标（`desktop/omniagent.ico`）、无黑框后台启动器与 Windows 桌面快捷方式。

---

## 核心特性一览

| 模块 | 能力说明 |
| --- | --- |
| **五平台优势融合** | Codex 三级沙盒 + Branch Diff · Antigravity 控制台/Artifact/定时任务 · Claude Code MCP + Hooks + 规则注入 · DeepSeek Harness 微内核插件 + 统一轨迹回放/分叉 + Prefix Cache 排序 · Grok Build Plan-First 审批 + 检查点一键回滚 + 统一配置导入 |
| **跨订阅制 Agent 桥接** | 自动探测本机 `claude` / `ollama` / `codex` / `agy` / `dsh` / `grok` / `gemini`；支持嵌套指定内部模型（如 DSH 中的 `deepseek-v4-reasoner`）、**`OMNI_CALL_CHAIN` 防死循环递归保护**，以及一键生成五平台反向接入配置 |
| **多模型协同原语** | `invoke_subagent` · `call_model` · `parallel_fanout` · `debate_synthesize` · `handoff_agent` · `call_bridge` · 真实多步 ReAct 循环 |
| **AI 娘协同指挥舱 UI** | 极光毛玻璃双主题 · 4 槽位编队与 4 套预设阵型（省钱/旗舰/桥接/离线）· **Q版/成年立绘一键切换** · 群聊剧场（多回合圆桌 + 纪要落盘 + Web Speech 语音朗读）· 悬浮可拖动小桌宠 |
| **可视化工作流画布** | 持久化节点流水线（API / CLI Bridge / Judge），支持 `{{input}}` / `{{prev}}` 变量传递与预置模板 |
| **双协议 API 网关** | OpenAI 兼容 (`/v1/models`, `/v1/chat/completions` 含 SSE 流式) + 反向 MCP JSON-RPC 2.0 网关 (`/api/v1/mcp/gateway`) + 持久化多轮流式直聊 (`/api/v1/sessions/:id/chat-stream`) |
| **安全与运维** | **AES-256-GCM** API Key 加密保险箱 · **SHA-256** 哈希签发多作用域 API Token + 滑动窗口 RPM 限流 · **SSE 实时日志查看器** · **真实 SQLite 效能与省钱大盘** · **无明文密钥配置备份/恢复** · **Webhook 通知**（飞书/钉钉/企微/Slack/Discord） |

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

## 发布到 GitHub（保护本地密钥不上传）

项目已内置 `.gitignore`（严格排除 `data/`、`.env`、`.master.key`、`*.sqlite`、`*.log`）与 GitHub Actions CI 工作流 `.github/workflows/ci.yml`。在本机一键安装 Git/GitHub CLI 并推送仓库：

```powershell
powershell -ExecutionPolicy Bypass -File desktop/publish-github.ps1 -RepoName omni-agent-platform
```

（添加 `-Public` 可创建公开仓库，默认创建私有仓库 `--private`。）

---

## CLI 无头模式 (`omni`)

```bash
node bin/omni.mjs models
node bin/omni.mjs run --root anthropic/claude-opus-4.7 --explorer google/gemini-flash --coder openai/codex-gpt-5 --reviewer xai/grok-4.7-build --plan-first "设计并审查高并发限流器"
node bin/omni.mjs debate --judge google/gemini-pro "SQLite 还是 Postgres 更适合作为本地轨迹存储？"
node bin/omni.mjs import ./your-project
```

更多 SDK 示例见 [`examples/`](./examples)，架构设计见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

---

## 致谢与版权声明

- 平台代码遵循 [MIT License](./LICENSE)。
- `web/avatars/` 中的 AI 娘立绘来自开源社区归档 [`shuaizenge/ai-girls`](https://github.com/shuaizenge/ai-girls)（原作者：**ZipZipPipe**，Pixiv / Bilibili），遵循 **CC BY-NC-SA 4.0（署名-非商业性使用-相同方式共享）**。
