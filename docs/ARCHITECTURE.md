# OmniAgent Platform 架构设计文档

## 1. 五平台优势融合与缺点规避

| 平台 | 吸收的优点 | 规避的缺点 | 在本平台中的对应模块 |
| --- | --- | --- | --- |
| **OpenAI Codex CLI** | 三级沙盒（`read-only` / `workspace-write` / `full-access`）、精确 patch/diff、无头 CLI、开源可扩展 | 配置繁琐、纯终端缺乏可视化多智能体编排 | `src/core/sandbox.mjs`、`bin/omni.mjs`、`web/` |
| **Google Antigravity** | 可视化多智能体控制台、Artifact 审阅报告、隔离工作区模式（`inherit` / `branch` / `share`）、定时任务、超长上下文 | 平台/IDE 绑定、过度保守弹窗打扰 | `web/`、`src/core/scheduler.mjs`、`src/core/sandbox.mjs`（Balanced 策略） |
| **Claude Code** | 深度架构推理与多文件重构、MCP 标准协议、Hooks 与 `CLAUDE.md` 规则注入 | Token 烧钱快、上下文超 ~50% 性能衰减 | `src/core/budget.mjs`、`src/core/context.mjs`、`src/orchestration/mcp-client.mjs` |
| **DeepSeek Harness** | “一切皆插件”微内核、追加式统一执行轨迹（搜索/回放/分叉）、Prefix Cache 极致前缀缓存、跨 Agent 编排 | 预览版 API 易变、默认沙盒边界偏弱 | `src/core/kernel.mjs`、`src/core/trajectory.mjs`、`src/core/context.mjs` |
| **Grok Build** | Plan-First 先规划后审批、工作区检查点与瞬间回滚、并行多子智能体、统一配置导入 | 订阅/厂商锁定、配置格式碎片化 | `src/core/checkpoint.mjs`、`src/core/config-importer.mjs`、`src/orchestration/agent-engine.mjs` |

## 2. 多模型协同与子智能体模型路由机制

1. **三级路由优先级 (`src/models/router.mjs`)**：
   - **显式指定最高优先**：调用方传入的 `modelId` / `subagentModels[role]` 永远优先执行。
   - **角色画像默认映射**：未显式指定时读取 `agent_profiles`（如 `explorer → gemini-flash`、`coder → codex-gpt-5`、`reviewer → grok-4.7-build`、`debugger → deepseek-v4-reasoner`）。
   - **策略自动优选**：支持 `quality` / `balanced` / `cost` / `fast` / `local`。
2. **五种内置跨模型协同原语 (`src/orchestration/coordinator.mjs`)**：
   - `invoke_subagent`：拉起绑定特定模型、沙盒、工作区模式的子智能体。
   - `call_model`：任意模型直接点对点调用另一厂商模型进行咨询或评审。
   - `parallel_fanout`：多模型并发执行并聚合结果与成本。
   - `debate_synthesize`：多模型独立提案 + 指定 Judge 模型综合裁决。
   - `handoff_agent`：保留压缩上下文，运行时热切换主控模型。

## 3. 前缀缓存排序与防上下文衰减

`src/core/context.mjs` 强制采用如下 Prompt 分段顺序：
1. **Immutable Stable Prefix**：系统指令 → 导入的统一规则（`CLAUDE.md`/`AGENTS.md`/`GEMINI.md`）→ 注册工具清单（最大化缓存命中）。
2. **Semi-Stable Memory Block**：历史自动压缩摘要。
3. **Dynamic Conversation Tail**：近期活跃消息。

当上下文估算占用超过阈值（默认 `48%`），自动触发结构化摘要压缩并记录 `context_compacted` 轨迹事件，避免模型在长对话中发生中段遗忘。
