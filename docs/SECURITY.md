# OmniAgent Platform v7.0 Ω 安全规范

本文档记录平台的威胁模型、已实现的纵深防御控制（对应具体模块）以及生产环境部署检查清单。

---

## 1. 威胁模型与信任边界

OmniAgent 同时连接本地文件系统、SQLite 密钥存储、FTS5 知识库索引、多厂商云端 API、本机订阅制 CLI 子进程与外部 Webhook，主要面对以下风险面：

- **不可信模型输出 / 工具参数**：提示词注入诱导模型调用 `read_file`、`write_file`、`run_shell` 等工具实施路径穿越、符号链接逃逸、设备名探测或高危命令执行。
- **跨 Agent / Swarm 权限提升**：父节点为 `read-only` 时，子智能体或外部桥接工具尝试请求 `workspace-write` / `full-access` 越权操作。
- **知识库索引与导出响应风险**：通过 `POST /api/v1/knowledge/index-workspace` 传入越界 `workspacePath` 读取敏感目录，或通过恶意报告标题注入 `Content-Disposition` 响应头 / 文件名路径字符。
- **子进程命令注入与密钥泄露**：在 Windows 上经 `cmd.exe` 执行 `.cmd`/`.bat` npm shim 造成参数注入，或子进程继承 `OMNI_MASTER_KEY` / `OPENAI_API_KEY` 等敏感环境变量。
- **出站 SSRF 与凭证外泄**：恶意的 Webhook URL、重定向或 DNS 重绑定访问 `127.0.0.1`、RFC1918 内网、云元数据服务 `169.254.169.254`；或导入配置时静默篡改已存密钥 Provider 的 `baseUrl` 将密钥外传。
- **本地存储与配置备份风险**：SQLite 中明文存储 API Key / Webhook HMAC Secret、篡改加密信封、备份 JSON 原型污染（`__proto__` / `constructor` / `prototype`）。
- **浏览器侧与外部 API 滥用**：点击劫持、MIME 嗅探、内联脚本注入、未授权访问、越权作用域调用、Token 暴破或高频调用耗尽上游额度。

```mermaid
flowchart LR
    UNTRUSTED["外部客户端 / 模型输出 / 导入配置"] -->|"边界 1: RBAC + 滑窗限流 + 安全响应头"| GW["HTTP / API / v7 子路由 / MCP 网关"]
    GW -->|"边界 2: 沙盒策略 + realpath 真值 + 审批状态机"| FS["工作区文件系统 & 知识库索引"]
    GW -->|"边界 3: shell:false + 白名单 env + 环路守卫"| CLI["本机订阅制 CLI 子进程"]
    GW -->|"边界 4: DNS 解析 + IP 黑名单 + redirect:error"| NET["外部 Webhook / 上游 API"]
    GW -->|"边界 5: AES-256-GCM 16-byte Tag + AAD"| DB["SQLite & .master.key"]
```

---

## 2. 沙盒隔离策略与路径边界 (`src/core/sandbox.mjs`)

### 2.1 三级沙盒模式与单调降权
| 模式 | 允许范围 |
| --- | --- |
| `read-only` | 仅允许只读勘探工具；阻断全部写入/执行工具（`write_file`、`edit_file`、`delete_file`、`apply_patch`、`run_shell`、`checkpoint_restore`、`checkpoint_create`）。调用外部桥接/MCP 工具时禁止提权且强制人工审批。 |
| `workspace-write` | 写入与文件操作严格限定在 `workspacePath` 根目录以内；高/中危 Shell 命令受审批策略约束。 |
| `full-access` | 允许完整工具能力并全量写入轨迹审计日志；`strict` / `balanced` 下仍对高/中危命令弹窗拦截。 |

- **Fail-Closed**：非法的 `sandboxMode` 或 `approvalPolicy` 直接拒绝执行。
- **单调降权 (`minSandboxMode`)**：子智能体、Swarm 节点等派生执行体的有效权限取 `min(parentMode, childMode)`，任何未知模式一律回退至 `read-only`。

### 2.2 路径真值检查与 Windows 专项防护 (`isPathInsideWorkspace`)
沙盒对参数对象中**全部**路径类字段执行统一校验（`path`、`filePath`、`targetPath`、`dir`、`cwd`、`source`、`destination`）：

1. **基础拦截**：拒绝非字符串、空值与包含 `\0`（NUL 字节）的路径。
2. **Windows 专项拦截**：拦截 UNC 路径（`\\server\share`、`//server/share`）、驱动器相对路径（如 `C:foo`）以及保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`，含扩展名变体）。
3. **符号链接 / Junction 防逃逸 (`realpathWithTail`)**：向上查找最深已存在祖先节点并调用 `fs.realpathSync()`，再拼回尚不存在的尾部段，阻止通过目录符号链接/Junction 逃逸出工作区。
4. **相对路径判定**：Windows 下统一小写比较 `path.relative(realRoot, realTarget)`，任何 `..`、`..\` 或绝对路径结果一律拒绝。

### 2.3 v7.0 知识库索引边界守卫与导出文件名清洗 (`src/api/routes-v7.mjs`)
- **`POST /api/v1/knowledge/index-workspace` containment guard**：若请求体传入自定义 `workspacePath`，服务端先解析 `path.resolve(defaultWorkspace)` 与 `path.resolve(body.workspacePath)`，再调用 `isPathInsideWorkspace(resolvedDefault, requestedWorkspace)` 校验；越界请求直接返回 **`403 Forbidden`**（错误码 `workspace_forbidden`），防止任意本地目录被读取并写入 FTS5 索引。
- **`Content-Disposition` 导出文件名清洗 (`sanitizeDownloadFilename`)**：`src/api/routes-v7.mjs` 与 `src/core/exporter.mjs` 对所有下载文件名执行白名单替换（`[^a-zA-Z0-9._-]` → `_`，折叠连续下划线，剥离前导 `.`/`_`，最长截断 `120` 字符，兜底 `report.txt`），并统一附加 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`，消除响应头注入与路径遍历风险。
- **Prompt Studio 安全渲染**：`src/core/prompts.mjs` 对模板变量路径过滤 `__proto__` / `prototype` / `constructor`，内置模板受 `BUILTIN_PROTECTED`（`403`）保护；自包含 HTML 导出采用严格 HTML 转义、零 CDN 与零内联 JS。

### 2.4 审批策略与防重放
- **三种策略**：`strict`、`balanced`（默认）、`autopilot`（非 `full-access` 下高危命令仍会暂停审批）。
- **高危命令识别**：覆盖 `rm -rf`、`rmdir /s`、`Remove-Item -Recurse`、`git push --force`、`git reset --hard`、`drop/truncate table`、`format`、`curl | sh/bash/powershell`、`Invoke-WebRequest` / `iwr`、`node -e`、`python -c`、`powershell -enc`、`reg delete`、`sudo` 等。
- **状态机防重放**：`resolveApproval()` 通过 `WHERE id = ? AND status = 'pending'` 原子更新确保同一审批单无法被并发重复裁决。

---

## 3. 加密与密钥箱规范 (`src/core/crypto.mjs`)

| 项目 | 规范 |
| --- | --- |
| 算法 | `aes-256-gcm`（Node.js `node:crypto`） |
| 信封格式 | `enc:v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`（严格校验恰好 3 段） |
| IV 长度 | `12` 字节密码学随机值（每次加密重新生成） |
| Auth Tag | 强制 `authTagLength: 16`（128-bit 完整认证标签），解密显式校验长度并拒绝截断 Tag |
| AAD 支持 | `encrypt(plaintext, aad)` / `decrypt(stored, aad)` / `decryptStrict(stored, aad)` 均支持绑定附加认证数据 |
| 密钥派生 | `OMNI_MASTER_KEY` 为 64 位十六进制字符串时直接解码为 32 字节密钥；否则使用 `crypto.scryptSync(raw, 'omni-agent-vault-v1', 32, { N: 16384, r: 8, p: 1 })` 派生 |
| 密钥文件 | `<dataDir>/.master.key` 必须为合法 64 位十六进制字符串；首次生成使用 `flag: 'wx'`、`mode: 0o600` **原子排他创建** |
| **Webhook Secret 加密落盘（v7.0 已完成）** | `src/core/webhook.mjs` 复用 `SecretVault`，新增 Webhook 时以 AAD `webhook:${id}` 对 HMAC `secret` 执行 **AES-256-GCM 加密落盘**；启动及调用 `setVault()` 时自动执行 `migrateSecrets()` 将存量明文 Secret 就地加密迁移至 SQLite `settings.webhooks`，且对外列表接口仅返回 `hasSecret: boolean` |

**Windows NTFS ACL 收紧建议**：

```powershell
icacls ".\data\.master.key" /inheritance:r /grant:r "$($env:USERNAME):(F)"
icacls ".\data" /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)(F)"
```

---

## 4. 鉴权、CORS、安全响应头与 RBAC 作用域矩阵

### 4.1 Token 管理与校验 (`src/core/auth.mjs`)
- 生成 `omni_sk_<random>` 高熵令牌，仅在创建响应中返回**一次明文**；SQLite `api_tokens` 表仅持久化 **SHA-256 哈希**与脱敏前缀。
- `OMNI_API_KEY` 通过 SHA-256 摘要 + `crypto.timingSafeEqual()` 常量时间比对。
- 支持启用/吊销、到期时间校验（最多 3650 天），吊销即刻清除限流窗口状态；空或未知 `requiredScope` 一律 Fail-Closed 返回 `403`。

### 4.2 RBAC 作用域矩阵 (`src/api/routes.mjs`)
有效作用域：`['chat', 'orchestrate', 'bridge', 'admin']`（`admin` 具备全量权限）：

| 路由前缀 | 所需最小作用域 |
| --- | --- |
| `/api/v1/health` | 免鉴权（仅返回版本与计数摘要，不含密钥/路径） |
| `/v1/*`（OpenAI 兼容网关） | `chat` |
| `/api/v1/workflows*`、`/api/v1/sessions*` | `orchestrate` |
| `/api/v1/bridges*` | `bridge` |
| `/api/v1/tokens*`、`/api/v1/system/*`、`/api/v1/providers*` | `admin` |
| `/api/v1/knowledge*`（v7.0） | 读及 `POST /search`、`/retrieve`：`chat`；写/索引/删除：`orchestrate` |
| `/api/v1/memories*`（v7.0） | 读及 `POST /recall`：`chat`；写/提炼/Pin/删除：`orchestrate` |
| `/api/v1/prompts*`（v7.0） | 读及 `POST /:id/render`：`chat`；创建/版本/激活/A-B/删除：`orchestrate` |
| `/api/v1/observability*`（v7.0） | 读及 `export-otlp`：`chat`；`POST /prune` 及其他写操作：`admin` |
| `/api/v1/code-intel*`、`/api/v1/exports*`（v7.0） | 读：`chat`；写：`admin` |
| 其他受保护 API | `chat` |

### 4.3 滑动窗口 RPM 速率限制
- 每个 API Token 按 60 秒滑动窗口计数，范围钳制在 `1–10000` RPM（默认 `60`），超限返回 `429 Too Many Requests`。

### 4.4 CORS、内建安全响应头（v7.0）与 XSS 防护 (`src/server.mjs`)
- **全局内建安全响应头**（所有 HTTP 响应默认附带）：
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: no-referrer`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
- **静态资源严格 CSP（`STATIC_CSP`）**：
  ```text
  default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'
  ```
- **CORS 白名单**：默认仅允许本机同源（`http://127.0.0.1:<port>` 与 `http://localhost:<port>`）及 `OMNI_CORS_ORIGINS` 显式配置的源（仅当 `OMNI_CORS_ORIGINS=*` 时才对 `/v1/*` 返回 `*`），并输出 `Vary: Origin`。
- **静态资源防穿越**：`path.resolve(WEB_DIR, '.' + relPath)` 校验前缀位于 `WEB_DIR` 内；扩展名缺失的静态请求返回 `404`。
- **前端 XSS 防护**：动态文本优先通过 `textContent` 写入；渲染模型 Markdown 与 Diff 前进行 HTML 转义与危险协议过滤。

---

## 5. 出站 SSRF 防护、跨订阅 CLI 桥接隔离与本地模型隔离

### 5.1 Webhook 出站 SSRF 防护 (`src/core/webhook.mjs`)
- **协议与语法限制**：仅允许 `http://` / `https://`，禁止内嵌凭证，禁止直接访问 `localhost` / `*.localhost`。
- **发送前 DNS 全量解析 (`validateOutboundUrl`)**：对 `dns.promises.lookup(hostname, { all: true })` 返回的**每一条** IPv4/IPv6 记录校验：拦截 loopback（`127.0.0.0/8` / `::1`）、unspecified（`0.0.0.0/8` / `::`）、RFC1918 内网、链路本地/云元数据（`169.254.0.0/16` / `fe80::/10`）、CGNAT（`100.64.0.0/10`）、保留段、组播、IPv6 ULA（`fc00::/7`）及展开后的 **IPv4 映射地址 `::ffff:a.b.c.d`**。
- **禁止重定向绕过**：`fetch(..., { redirect: 'error', signal: AbortSignal.timeout(5000) })`。
- **HMAC-SHA256 签名与加密存储**：签名头 `X-OmniAgent-Timestamp` + `X-OmniAgent-Signature-256: sha256=<hmac>`；**`secret` 已通过 `SecretVault` 使用 AES-256-GCM + AAD `webhook:${id}` 加密落盘并自动迁移存量明文密钥**。

### 5.2 跨订阅 CLI 桥接隔离 (`src/orchestration/agent-bridge.mjs`)
- **安全探测**：直接扫描 `PATH` 查找可执行文件（附 30s 缓存），规避 Windows `where.exe` 工作目录劫持。
- **Windows `.cmd`/`.bat` 防注入**：`resolveNpmCmdShim()` 解析真实 JS 入口，改用 `process.execPath <script.js>` 并强制 **`shell: false`** 启动。
- **环境变量白名单脱敏 (`buildSafeEnv`)**：仅透传基础运行变量，**绝不透传** `OMNI_MASTER_KEY`、`OMNI_API_KEY` 或供应商 API Key。
- **防死循环递归守卫**：通过 `OMNI_CALL_CHAIN`、`OMNI_CALL_DEPTH` 与 `maxDepth` 拦截无限互调，超时/中止时终止整棵进程树。

### 5.3 本地模型故障转移隔离 (`src/models/adapters.mjs`)
当主模型属于 `tier === 'local'` 时，即使上游故障或熔断开启，自动降级链也**绝不将请求转发至云端模型**。

---

## 6. 备份导入/导出安全边界与生产部署检查清单

### 6.1 配置备份导入/导出 (`src/core/backup.mjs`)
- **导出绝不含明文密钥**：深层清洗匹配 `api_key`/`secret`/`token`/`password`/`authorization`/`cookie`/`private_key`/`client_secret` 的字段为空串；URL 内嵌凭证与敏感查询参数替换为 `[REDACTED]`。
- **导入防原型污染**：递归丢弃 `__proto__`、`constructor`、`prototype` 键，验证 `schemaVersion`（主版本范围 `1`–`6`）及各集合为数组。
- **桥接覆盖白名单与防已有 Key 外泄**：`bridgeOverrides` 仅允许白名单字段；若导入配置试图修改**已存有 API Key** 的 Provider 的 `baseUrl` 且未同时提供新密钥（或未显式 `allowUnsafe: true`），系统将跳过该变更并记录告警。

### 6.2 生产部署检查清单

- [ ] **绑定地址与 TLS**：仅监听 `127.0.0.1`（默认）；跨机访问请置于 TLS 反向代理之后，严禁明文暴露 `0.0.0.0:3880`。
- [ ] **强制鉴权**：设置强随机 `OMNI_API_KEY`（≥ 32 字节），开启 `enforce_api_auth`；为外部调用签发最小作用域、带过期时间与合理 RPM 的独立 Token。
- [ ] **主密钥保护**：设置 `OMNI_MASTER_KEY` 或对 `data/.master.key` 执行 NTFS `icacls` / POSIX `chmod 600` 权限锁定；切勿提交至 Git。
- [x] **CORS 白名单与内建安全响应头**：默认仅允许本机同源与 `OMNI_CORS_ORIGINS` 白名单；全局下发 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`，静态资源下发严格 `Content-Security-Policy`。
- [x] **Webhook Secret 加密落盘与存量迁移**：`SecretVault` 使用 AES-256-GCM + AAD `webhook:${id}` 加密存储并自动迁移存量明文 Secret。
- [x] **知识库索引与战报下载防护**：`POST /api/v1/knowledge/index-workspace` 强制 `isPathInsideWorkspace()` 校验，导出接口强制清洗 `Content-Disposition` 文件名。
- [ ] **沙盒默认值**：保持 `workspace-write` + `balanced`（高安全场景使用 `read-only` + `strict`）。
- [ ] **Webhook 安全**：所有出站 Webhook 使用 `https://` 并配置 HMAC `secret`。
- [ ] **运行时与补丁**：保持 Node.js `>= 22.5.0`，定期执行 `npm test` 回归验证。
