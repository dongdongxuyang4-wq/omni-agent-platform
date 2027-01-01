import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Cross-Subscription Agent-to-Agent Bridge.
 *
 * Solves the exact workflow users love:
 *   "While using my Antigravity-subscribed Gemini, call Codex;
 *    while using Codex, call DeepSeek Harness or Claude Code —
 *    reusing existing CLI/subscription logins without buying duplicate API keys!"
 *
 * Key safety features:
 *  - Auto-detects installed CLIs (`claude`, `codex`, `agy`, `dsh`, `grok`, `gemini`, `ollama`)
 *    via safe direct PATH scanning (no `where.exe` CWD hijack) with 30s status caching
 *  - Resolves Windows npm `.cmd`/`.bat` shims directly to `node.exe <script.js>` with `shell: false`
 *  - Scrubs child `process.env` to a strict safe allowlist (never leaks secrets/master keys)
 *  - Validates `binaryPath`, `httpEndpoint`, `targetSubModel`, `host`, `port`, and bridge IDs
 *  - Call-chain loop guard (`OMNI_CALL_CHAIN`, `OMNI_CALL_DEPTH`, `maxDepth`) prevents infinite A -> B -> A recursion
 *  - Clean process-tree termination on timeout or `AbortSignal` cancellation
 *  - One-click snippet generator so each platform can call back into OmniAgent via MCP or OpenAI-compatible API
 */
export const BRIDGE_DEFS = [
  {
    id: 'antigravity',
    name: 'Google Antigravity (agy / ConversationService)',
    modelId: 'bridge/antigravity-agy',
    aliases: ['antigravity', 'agy', 'gemini-agy'],
    binary: 'agy',
    buildArgs: (prompt) => ['--prompt', prompt],
    description: '调用本机 Antigravity ConversationService (Connect HTTP+JSON) 或 agy CLI 订阅制能力',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI (codex)',
    modelId: 'bridge/codex-cli',
    aliases: ['codex', 'codex-cli'],
    binary: 'codex',
    buildArgs: (prompt, opts) => [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color', 'never',
      '--sandbox',
      opts.sandboxMode === 'read-only' ? 'read-only' : opts.sandboxMode === 'full-access' ? 'danger-full-access' : 'workspace-write',
      ...(opts.workspacePath ? ['-C', path.resolve(opts.workspacePath)] : []),
      ...(opts.targetSubModel ? ['-m', opts.targetSubModel] : []),
      '--',
      prompt,
    ],
    description: '复用 ChatGPT / Codex 订阅登录，执行精准编码与 diff',
  },
  {
    id: 'claude',
    name: 'Claude Code (claude)',
    modelId: 'bridge/claude-code',
    aliases: ['claude', 'claude-code'],
    binary: 'claude',
    buildArgs: (prompt, opts) => [
      '-p',
      '--output-format', 'text',
      ...(opts.targetSubModel ? ['--model', opts.targetSubModel] : []),
      prompt,
    ],
    description: '复用 Claude 订阅登录，执行深度架构推理与重构',
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness (dsh)',
    modelId: 'bridge/dsh-harness',
    aliases: ['deepseek-harness', 'dsh', 'dsh-harness'],
    binary: 'dsh',
    buildArgs: (prompt, opts) => [
      'run',
      ...(opts.targetSubModel ? ['--model', opts.targetSubModel] : []),
      '--',
      prompt,
    ],
    httpFallback: 'http://127.0.0.1:3080',
    description: '调用 DeepSeek Harness 及其内部挂载的任意模型与插件',
  },
  {
    id: 'grok-build',
    name: 'Grok Build (grok)',
    modelId: 'bridge/grok-build',
    aliases: ['grok-build', 'grok'],
    binary: 'grok',
    buildArgs: (prompt) => ['-p', prompt],
    description: '复用 SuperGrok 订阅登录，执行低延迟规划与审查',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI (gemini)',
    modelId: 'bridge/gemini-cli',
    aliases: ['gemini-cli', 'gemini'],
    binary: 'gemini',
    buildArgs: (prompt) => ['-p', prompt],
    description: '复用 Gemini CLI 账号，处理超长上下文分析',
  },
  {
    id: 'ollama',
    name: 'Ollama Local (ollama)',
    modelId: 'bridge/ollama-local',
    aliases: ['ollama', 'ollama-local'],
    binary: 'ollama',
    buildArgs: (prompt, opts) => ['run', opts.targetSubModel || 'qwen3:14b', prompt],
    httpFallback: 'http://127.0.0.1:11434/v1',
    description: '优先通过 HTTP API 调用本机 Ollama 离线开源模型（无 ANSI 乱码），零成本高隐私',
  },
];

export function resolveBridgeDef(idOrModelId) {
  if (typeof idOrModelId !== 'string') return null;
  const raw = idOrModelId.trim().toLowerCase();
  if (!raw) return null;
  const stripped = raw.startsWith('bridge/') ? raw.slice('bridge/'.length) : raw;
  for (const def of BRIDGE_DEFS) {
    if (
      def.id.toLowerCase() === stripped ||
      def.modelId.toLowerCase() === raw ||
      def.modelId.toLowerCase() === `bridge/${stripped}` ||
      (Array.isArray(def.aliases) && def.aliases.includes(stripped))
    ) {
      return def;
    }
  }
  return null;
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
function stripAnsi(str) {
  return String(str || '').replace(ANSI_ESCAPE_RE, '').trim();
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BRIDGE_DEF_MAP = new Map(BRIDGE_DEFS.map((b) => [b.id, b]));
const KNOWN_BRIDGE_IDS = new Set(BRIDGE_DEFS.map((b) => b.id.toLowerCase()));

const SUB_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
const HOST_RE = /^[a-zA-Z0-9.-]+$|^\[[0-9a-fA-F:]+\]$/;
const UNSAFE_CMD_ARGS_RE = /[\r\n\0&|^%!<>()"`']/;
const CONTROL_OR_SHELL_PATH_RE = /[\x00-\x1f\x7f&|^%!<>()"`']/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const SAFE_ENV_KEYS_UPPER = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'WINDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'OLLAMA_HOST',
  'OLLAMA_MODELS',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

const STATUS_CACHE_TTL_MS = 30_000;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300_000;

export class AgentBridgeService {
  constructor({ db, kernel, trajectory, antigravity = null, defaultMaxDepth = 4 } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
    this.antigravity = antigravity;
    this.defaultMaxDepth = Math.max(1, Math.floor(Number(defaultMaxDepth) || 4));
    this.overrides = new Map(); // id -> { binaryPath, httpEndpoint, enabled }
    this._statusCache = new Map(); // id -> { status, expiresAt }
    this._defaultOllamaModel = 'qwen3:14b';
    this._loadOverrides();
  }

  setAntigravity(svc) {
    this.antigravity = svc;
    this.clearCache('antigravity');
  }

  async syncOllamaDefaultModel() {
    const override = this.overrides.get('ollama') || {};
    const endpoint = (override.httpEndpoint || 'http://127.0.0.1:11434/v1').replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
    try {
      const res = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      const data = await res.json();
      const first = data?.models?.[0]?.name;
      if (typeof first === 'string' && first.trim()) {
        this._defaultOllamaModel = first.trim();
        this.clearCache('ollama');
        return this._defaultOllamaModel;
      }
    } catch {
      // Ollama not reachable; keep default
    }
    return null;
  }

  _loadOverrides() {
    this.overrides.clear();
    this.clearCache();
    if (!this.db) return;
    const saved = this.db.getSetting('bridge_overrides', {});
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [id, cfg] of Object.entries(saved)) {
        if (FORBIDDEN_KEYS.has(id) || !BRIDGE_DEF_MAP.has(id)) continue;
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
        this.overrides.set(id, {
          binaryPath: typeof cfg.binaryPath === 'string' && cfg.binaryPath ? cfg.binaryPath : null,
          httpEndpoint: typeof cfg.httpEndpoint === 'string' && cfg.httpEndpoint ? cfg.httpEndpoint : null,
          enabled: cfg.enabled !== false,
        });
      }
    }
  }

  _saveOverrides() {
    if (!this.db) return;
    const obj = Object.create(null);
    for (const [id, cfg] of this.overrides.entries()) {
      if (FORBIDDEN_KEYS.has(id) || !BRIDGE_DEF_MAP.has(id)) continue;
      obj[id] = {
        binaryPath: cfg.binaryPath ?? null,
        httpEndpoint: cfg.httpEndpoint ?? null,
        enabled: cfg.enabled !== false,
      };
    }
    this.db.setSetting('bridge_overrides', obj);
  }

  clearCache(id = null) {
    if (id) {
      this._statusCache.delete(id);
    } else {
      this._statusCache.clear();
    }
  }

  configureBridge(id, { binaryPath = null, httpEndpoint = null, enabled = true } = {}) {
    if (typeof id !== 'string' || FORBIDDEN_KEYS.has(id) || !BRIDGE_DEF_MAP.has(id)) {
      throw new Error(`Unknown bridge id: ${id}`);
    }
    const def = BRIDGE_DEF_MAP.get(id);
    const prev = this.overrides.get(id) || {};

    let validatedBinaryPath = prev.binaryPath || null;
    if (binaryPath !== null && binaryPath !== undefined) {
      if (binaryPath === '') {
        validatedBinaryPath = null;
      } else {
        validatedBinaryPath = validateBridgeBinaryPath(binaryPath, def);
      }
    }

    let validatedHttpEndpoint = prev.httpEndpoint || def.httpFallback || null;
    if (httpEndpoint !== null && httpEndpoint !== undefined) {
      if (httpEndpoint === '') {
        validatedHttpEndpoint = def.httpFallback || null;
      } else {
        validatedHttpEndpoint = validateHttpEndpoint(httpEndpoint);
      }
    }

    const next = {
      binaryPath: validatedBinaryPath,
      httpEndpoint: validatedHttpEndpoint,
      enabled: Boolean(enabled),
    };
    this.overrides.set(id, next);
    this._saveOverrides();
    this.clearCache(id);
    return this.getBridgeStatus(id);
  }

  detectAll() {
    return BRIDGE_DEFS.map((def) => this.getBridgeStatus(def.id));
  }

  getBridgeStatus(id) {
    if (typeof id !== 'string' || FORBIDDEN_KEYS.has(id)) return null;
    const def = BRIDGE_DEF_MAP.get(id);
    if (!def) return null;

    const cached = this._statusCache.get(id);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.status };
    }

    const override = this.overrides.get(id) || {};
    const customPath = override.binaryPath;
    const foundPath = customPath || locateBinary(def.binary);
    const connectReady = id === 'antigravity' && Boolean(this.antigravity?.isConfigured?.());
    const cliInstalled = Boolean(foundPath);
    const installed = cliInstalled || connectReady;
    const mode = cliInstalled && connectReady
      ? 'cli+connect-ready'
      : connectReady
        ? 'connect-http-ready'
        : cliInstalled
          ? 'cli-ready'
          : override.httpEndpoint
            ? 'http-configured'
            : 'not-installed';
    const status = {
      id: def.id,
      name: def.name,
      modelId: def.modelId,
      binary: def.binary,
      description: def.description,
      installed,
      cliInstalled,
      connectReady,
      binaryPath: foundPath || null,
      httpEndpoint: override.httpEndpoint || def.httpFallback || null,
      enabled: override.enabled !== false,
      mode,
      ...(id === 'ollama' ? { defaultSubModel: this._defaultOllamaModel } : {}),
    };
    this._statusCache.set(id, {
      status,
      expiresAt: Date.now() + STATUS_CACHE_TTL_MS,
    });
    return { ...status };
  }

  /**
   * Invoke another subscription CLI / local agent with anti-loop call-chain protection.
   */
  async invokeBridge({
    bridgeId,
    prompt,
    workspacePath = process.cwd(),
    sandboxMode = 'workspace-write',
    targetSubModel = null,
    caller = 'omniagent',
    callChain = null,
    maxDepth = this.defaultMaxDepth,
    timeoutMs = 90_000,
    signal = null,
    sessionId = null,
    runId = null,
    allowSimulateFallback = true,
  }) {
    const status = this.getBridgeStatus(bridgeId);
    if (!status) throw new Error(`Unknown bridge agent: ${bridgeId}`);
    if (!status.enabled) throw new Error(`Bridge agent "${status.name}" is disabled.`);

    const promptStr = String(prompt ?? '');
    if (promptStr.includes('\0')) {
      throw new Error('Bridge prompt contains disallowed null byte.');
    }

    let validatedSubModel = null;
    if (targetSubModel !== null && targetSubModel !== undefined && targetSubModel !== '') {
      if (typeof targetSubModel !== 'string' || targetSubModel.startsWith('-') || !SUB_MODEL_RE.test(targetSubModel)) {
        throw new Error(`Invalid targetSubModel: ${String(targetSubModel).slice(0, 64)}`);
      }
      validatedSubModel = targetSubModel;
    }

    const safeMaxDepth = Math.min(
      this.defaultMaxDepth,
      Math.max(1, Math.floor(Number(maxDepth) || this.defaultMaxDepth))
    );
    const safeTimeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, Math.floor(Number(timeoutMs) || 90_000))
    );

    const def = BRIDGE_DEF_MAP.get(bridgeId);
    const envChain = process.env.OMNI_CALL_CHAIN
      ? process.env.OMNI_CALL_CHAIN.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const callerChain = Array.isArray(callChain)
      ? callChain.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const mergedSet = new Set([...envChain, ...callerChain]);
    const normalizedCaller = typeof caller === 'string' ? caller.trim().toLowerCase() : '';
    if (normalizedCaller && KNOWN_BRIDGE_IDS.has(normalizedCaller)) {
      mergedSet.add(normalizedCaller);
    }
    const activeChain = [...mergedSet];
    const depth = activeChain.length;

    // Anti-recursion / infinite loop protection (e.g. Antigravity -> Codex -> Antigravity)
    if (depth >= safeMaxDepth) {
      throw new Error(`Bridge call depth limit exceeded (${depth} >= ${safeMaxDepth}): chain=${activeChain.join(' -> ')} -> ${bridgeId}`);
    }
    if (activeChain.includes(bridgeId)) {
      throw new Error(`Circular bridge call blocked: ${activeChain.join(' -> ')} -> ${bridgeId}`);
    }

    const nextChain = [...activeChain, bridgeId];
    const startedAt = Date.now();

    if (this.trajectory && sessionId) {
      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'bridge_call_start',
        modelId: status.modelId,
        actor: caller,
        summary: `Bridge invoke ${caller} → ${status.name}${validatedSubModel ? ` (subModel=${validatedSubModel})` : ''} [chain: ${nextChain.join(' → ')}]`,
        payload: { bridgeId, targetSubModel: validatedSubModel, callChain: nextChain, sandboxMode, installed: status.installed },
      });
    }

    if (bridgeId === 'antigravity' && !status.cliInstalled && status.connectReady && this.antigravity) {
      try {
        const agRes = await this.antigravity.sendPrompt({
          prompt: promptStr,
          model: validatedSubModel || null,
          tags: ['omniagent', `caller:${caller}`],
          signal,
        });
        if (this.trajectory && sessionId) {
          this.trajectory.append({
            sessionId,
            runId,
            eventType: 'bridge_call_end',
            modelId: status.modelId,
            actor: status.name,
            summary: `Antigravity ConversationService created conversation ${agRes.conversationId || ''} in ${agRes.durationMs}ms`,
            payload: { bridgeId, mode: 'connect-http', conversationId: agRes.conversationId, callChain: nextChain },
          });
        }
        return {
          ok: true,
          mode: 'connect-http',
          bridgeId,
          modelId: status.modelId,
          name: status.name,
          conversationId: agRes.conversationId,
          runState: agRes.runState,
          callChain: nextChain,
          content: agRes.content,
          durationMs: agRes.durationMs,
        };
      } catch (err) {
        if (err.name === 'AbortError' || !allowSimulateFallback) throw err;
        const durationMs = Date.now() - startedAt;
        return {
          ok: false,
          mode: 'connect-error',
          bridgeId,
          modelId: status.modelId,
          name: status.name,
          callChain: nextChain,
          content: `[Antigravity ConversationService invocation failed: ${err.message}]`,
          error: err.message,
          durationMs,
        };
      }
    }

    if (bridgeId === 'ollama' && status.httpEndpoint) {
      const ollamaBase = status.httpEndpoint.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
      const ollamaModel = validatedSubModel || this._defaultOllamaModel || 'qwen3:14b';
      try {
        const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
        const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const httpRes = await fetch(`${ollamaBase}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: reqSignal,
          body: JSON.stringify({
            model: ollamaModel,
            stream: false,
            messages: [{ role: 'user', content: promptStr }],
          }),
        });
        if (httpRes.ok) {
          const data = await httpRes.json();
          const durationMs = Date.now() - startedAt;
          const content = stripAnsi(data?.message?.content || '');
          if (this.trajectory && sessionId) {
            this.trajectory.append({
              sessionId,
              runId,
              eventType: 'bridge_call_end',
              modelId: status.modelId,
              actor: status.name,
              summary: `Ollama HTTP (${ollamaModel}) finished in ${durationMs}ms`,
              payload: { bridgeId, mode: 'live-http', model: ollamaModel, callChain: nextChain, durationMs },
            });
          }
          return {
            ok: true,
            mode: 'live-http',
            bridgeId,
            modelId: status.modelId,
            name: status.name,
            subModel: ollamaModel,
            callChain: nextChain,
            content,
            durationMs,
          };
        }
      } catch (err) {
        if (err.name === 'AbortError' && signal?.aborted) throw err;
        // Fall through to CLI if HTTP API is unavailable
      }
    }

    if (status.cliInstalled && status.binaryPath) {
      const effectiveSubModel = bridgeId === 'ollama' ? (validatedSubModel || this._defaultOllamaModel || 'qwen3:14b') : validatedSubModel;
      const args = def.buildArgs(promptStr, { sandboxMode, targetSubModel: effectiveSubModel, workspacePath });
      try {
        const res = await runProcess(status.binaryPath, args, {
          cwd: path.resolve(workspacePath),
          timeoutMs: safeTimeoutMs,
          signal,
          env: buildSafeEnv({ nextChain, caller }),
        });
        const durationMs = Date.now() - startedAt;
        const output = stripAnsi(res.stdout || res.stderr || '');
        if (this.trajectory && sessionId) {
          this.trajectory.append({
            sessionId,
            runId,
            eventType: 'bridge_call_end',
            modelId: status.modelId,
            actor: status.name,
            summary: `${status.name} finished via CLI in ${durationMs}ms (exit=${res.exitCode}${res.signal ? `, signal=${res.signal}` : ''})`,
            payload: { bridgeId, exitCode: res.exitCode, signal: res.signal || null, durationMs, preview: output.slice(0, 400) },
          });
        }
        return {
          ok: res.exitCode === 0,
          mode: 'live-cli',
          bridgeId,
          modelId: status.modelId,
          name: status.name,
          binaryPath: status.binaryPath,
          callChain: nextChain,
          exitCode: res.exitCode,
          ...(res.signal ? { signal: res.signal } : {}),
          content: output || `(Process exited with code ${res.exitCode}${res.signal ? `, signal ${res.signal}` : ''})`,
          durationMs,
        };
      } catch (err) {
        if (err.name === 'AbortError' || !allowSimulateFallback) throw err;
        const durationMs = Date.now() - startedAt;
        return {
          ok: false,
          mode: 'cli-error',
          bridgeId,
          modelId: status.modelId,
          name: status.name,
          callChain: nextChain,
          content: `[${status.name} CLI invocation failed: ${err.message}]`,
          error: err.message,
          durationMs,
        };
      }
    }

    if (!allowSimulateFallback) {
      throw new Error(`CLI "${def.binary}" is not installed on this machine. Install it or configure a custom path in Bridge settings.`);
    }

    // Clear simulated bridge response so workflows can still be demonstrated end-to-end
    const durationMs = Date.now() - startedAt + 80;
    const content = [
      `[${status.name} | bridge-simulated | caller=${caller} | chain=${nextChain.join(' -> ')}]`,
      `> 本机暂未检测到 \`${def.binary}\` 可执行文件，当前以桥接演练模式返回。安装并登录 \`${def.binary}\`（或在「跨平台桥接」页面指定路径）后，将直接复用你的订阅制账号执行！`,
      validatedSubModel ? `**指定内部模型**: \`${validatedSubModel}\`` : null,
      `**沙盒级别**: \`${sandboxMode}\``,
      `**收到的协同任务**: ${promptStr.slice(0, 260)}`,
    ]
      .filter(Boolean)
      .join('\n');

    if (this.trajectory && sessionId) {
      this.trajectory.append({
        sessionId,
        runId,
        eventType: 'bridge_call_end',
        modelId: status.modelId,
        actor: status.name,
        summary: `${status.name} responded (bridge-simulated, ${durationMs}ms)`,
        payload: { bridgeId, mode: 'bridge-simulated', callChain: nextChain, targetSubModel: validatedSubModel },
      });
    }

    return {
      ok: true,
      mode: 'bridge-simulated',
      bridgeId,
      modelId: status.modelId,
      name: status.name,
      callChain: nextChain,
      content,
      durationMs,
    };
  }

  /**
   * Generate ready-to-paste configs so Antigravity / Codex / Claude Code /
   * DeepSeek Harness / Grok Build can call *back into* OmniAgent and invoke each other!
   */
  generateReverseConfigs({ host = '127.0.0.1', port = 3880 } = {}) {
    if (typeof host !== 'string' || !HOST_RE.test(host)) {
      throw new Error(`Invalid host for reverse configs: ${String(host).slice(0, 64)}`);
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`Invalid port for reverse configs: ${port}`);
    }
    const base = `http://${host}:${portNum}`;
    return {
      codexToml: `# ~/.codex/config.toml — 让 Codex 通过 OmniAgent 调用 DeepSeek Harness / Claude / Gemini / Grok
[model_providers.omniagent]
name = "OmniAgent Hub"
base_url = "${base}/v1"
wire_api = "chat"

# 或通过 REST 桥接调用 DeepSeek Harness 中的模型:
# curl -X POST ${base}/api/v1/bridges/deepseek-harness/invoke -H "Content-Type: application/json" -d '{"prompt":"审查此模块","targetSubModel":"deepseek-v4-reasoner"}'`,
      claudeMcpJson: JSON.stringify(
        {
          mcpServers: {
            omniagent: {
              url: `${base}/api/v1/mcp/gateway`,
              description: 'Call Codex, DeepSeek Harness, Grok Build, and Gemini via OmniAgent Hub',
            },
          },
        },
        null,
        2
      ),
      grokToml: `# ~/.grok/config.toml — 让 Grok Build 接入 OmniAgent 统一网关
base_url = "${base}/v1"
default_model = "xai/grok-4.7-build"
[fallback]
model = "deepseek/deepseek-v4"`,
      deepseekHarnessJson: JSON.stringify(
        {
          provider: 'omniagent-hub',
          baseUrl: `${base}/v1`,
          crossAgents: {
            codex: `${base}/api/v1/bridges/codex/invoke`,
            claude: `${base}/api/v1/bridges/claude/invoke`,
            antigravity: `${base}/api/v1/bridges/antigravity/invoke`,
            grok: `${base}/api/v1/bridges/grok-build/invoke`,
          },
        },
        null,
        2
      ),
      antigravityRule: `# 放入 Antigravity / GEMINI.md 规则，即可让订阅制 Gemini 通过 OmniAgent 调用 Codex / DeepSeek Harness
When a task benefits from Codex precision patching or DeepSeek Harness models:
- POST ${base}/api/v1/bridges/codex/invoke with {"prompt": "...", "sandboxMode": "workspace-write"}
- POST ${base}/api/v1/bridges/deepseek-harness/invoke with {"prompt": "...", "targetSubModel": "deepseek-v4-reasoner"}
# Antigravity ConversationService 反向接入接口:
- GET  ${base}/api/v1/antigravity/status?probe=1
- GET  ${base}/api/v1/antigravity/conversations
- POST ${base}/api/v1/antigravity/invoke with {"prompt": "...", "model": "flash"}`,
    };
  }
}

function validateBridgeBinaryPath(binaryPath, def) {
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) {
    throw new Error('binaryPath must be a non-empty string.');
  }
  if (CONTROL_OR_SHELL_PATH_RE.test(binaryPath)) {
    throw new Error('binaryPath contains disallowed control or shell metacharacters.');
  }
  if (!path.isAbsolute(binaryPath)) {
    throw new Error('binaryPath must be an absolute path.');
  }
  let real;
  try {
    real = fs.realpathSync(binaryPath);
  } catch (err) {
    throw new Error(`binaryPath cannot be resolved: ${err.message}`);
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) {
    throw new Error('binaryPath must point to a regular file.');
  }
  const base = def.binary.toLowerCase();
  const allowlist = new Set([
    base,
    `${base}.exe`,
    `${base}.cmd`,
    `${base}.bat`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
  ]);
  const resolvedBase = path.basename(real).toLowerCase();
  if (!allowlist.has(resolvedBase)) {
    throw new Error(`binaryPath basename "${path.basename(real)}" does not match allowlist for bridge "${def.id}"`);
  }
  return real;
}

function validateHttpEndpoint(httpEndpoint) {
  if (typeof httpEndpoint !== 'string' || !httpEndpoint.trim()) {
    throw new Error('httpEndpoint must be a non-empty string.');
  }
  if (CONTROL_CHARS_RE.test(httpEndpoint)) {
    throw new Error('httpEndpoint contains disallowed control characters.');
  }
  let parsed;
  try {
    parsed = new URL(httpEndpoint);
  } catch {
    throw new Error(`Invalid httpEndpoint URL: ${httpEndpoint}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`httpEndpoint must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('httpEndpoint must not contain embedded credentials.');
  }
  return httpEndpoint;
}

function buildSafeEnv({ nextChain, caller }) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_ENV_KEYS_UPPER.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  env.OMNI_CALL_CHAIN = nextChain.join(',');
  env.OMNI_CALL_DEPTH = String(nextChain.length);
  env.OMNI_CALLER = String(caller);
  return env;
}

/**
 * Scan PATH directories directly (never invoking `where.exe` from CWD to prevent hijack).
 */
function locateBinary(binName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter);
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [`${binName}.exe`, `${binName}.cmd`, `${binName}.bat`, binName]
    : [binName];

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || dir === '.' || dir === './' || dir === '.\\' || !path.isAbsolute(dir)) {
      continue;
    }
    for (const candidateName of candidates) {
      const fullPath = path.join(dir, candidateName);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        if (!isWin) {
          fs.accessSync(fullPath, fs.constants.X_OK);
        }
        return fullPath;
      } catch {
        // Ignore missing/unreadable entries
      }
    }
  }

  // Windows well-known user/Store locations (safe fs-only checks, no CWD lookup)
  if (isWin) {
    const extraCandidates = [];
    const appData = process.env.APPDATA || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';

    if (binName === 'codex') {
      // 1. Explicit CODEX_CLI_PATH environment variable
      if (process.env.CODEX_CLI_PATH && path.isAbsolute(process.env.CODEX_CLI_PATH)) {
        extraCandidates.push(process.env.CODEX_CLI_PATH);
      }
      // 2. Microsoft Store Codex Desktop path recorded in ~/.codex/config.toml (avoids WindowsApps scandir EPERM)
      const userProfile = process.env.USERPROFILE || '';
      if (userProfile) {
        try {
          const cfgPath = path.join(userProfile, '.codex', 'config.toml');
          if (fs.existsSync(cfgPath)) {
            const cfgText = fs.readFileSync(cfgPath, 'utf8');
            const m = cfgText.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+?codex\.exe)['"]/i);
            if (m && path.isAbsolute(m[1])) extraCandidates.push(m[1]);
          }
        } catch {
          // Ignore unreadable config.toml
        }
      }
      // 3. Standard npm global shim
      if (appData) extraCandidates.push(path.join(appData, 'npm', 'codex.cmd'));
      // 4. Last-resort WindowsApps scan (may EPERM on some Windows builds)
      try {
        const winApps = path.join(progFiles, 'WindowsApps');
        if (fs.existsSync(winApps)) {
          const entries = fs.readdirSync(winApps).filter((d) => /^OpenAI\.Codex_/i.test(d)).sort().reverse();
          for (const d of entries) {
            extraCandidates.push(path.join(winApps, d, 'app', 'resources', 'codex.exe'));
          }
        }
      } catch {
        // WindowsApps directory listing may be restricted on some machines
      }
    } else if (binName === 'ollama' && localAppData) {
      extraCandidates.push(path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'));
    } else if (binName === 'claude' && appData) {
      extraCandidates.push(path.join(appData, 'npm', 'claude.cmd'));
    } else if (binName === 'agy') {
      if (process.env.AGY_CLI_PATH && path.isAbsolute(process.env.AGY_CLI_PATH)) {
        extraCandidates.push(process.env.AGY_CLI_PATH);
      }
      if (appData) extraCandidates.push(path.join(appData, 'npm', 'agy.cmd'));
      if (localAppData) extraCandidates.push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
    }

    for (const candidate of extraCandidates) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Ignore missing/unreadable candidates
      }
    }
  }

  return null;
}

/**
 * Inspect a Windows npm `.cmd`/`.bat` shim to locate its underlying `.js`/`.mjs`/`.cjs` entrypoint
 * so we can invoke `process.execPath` directly with `shell: false`.
 */
function resolveNpmCmdShim(cmdPath) {
  let content;
  try {
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(cmdPath);
  const patterns = [
    /"(?:%~dp0|%dp0%)[\\/]([^"]+\.(?:js|mjs|cjs))"/gi,
    /"\$basedir[\\/]([^"]+\.(?:js|mjs|cjs))"/gi,
    /(?:%~dp0|%dp0%)[\\/]([^\s"']+\.(?:js|mjs|cjs))/gi,
    /\$basedir[\\/]([^\s"']+\.(?:js|mjs|cjs))/gi,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(content)) !== null) {
      const rel = match[1].replace(/[\\/]+/g, path.sep);
      const resolved = path.resolve(dir, rel);
      try {
        if (fs.statSync(resolved).isFile()) {
          return resolved;
        }
      } catch {
        // Continue checking other matches
      }
    }
  }
  return null;
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      killer.unref();
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  const escalate = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  }, 2000);
  escalate.unref?.();
}

function runProcess(exe, args, { cwd, timeoutMs, signal, env }) {
  if (signal?.aborted) {
    const err = new Error('Bridge invocation aborted by user');
    err.name = 'AbortError';
    return Promise.reject(err);
  }

  let spawnExe = exe;
  let spawnArgs = args;
  let useShell = false;

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
    const jsEntry = resolveNpmCmdShim(exe);
    if (jsEntry) {
      spawnExe = process.execPath;
      spawnArgs = [jsEntry, ...args];
      useShell = false;
    } else {
      for (const arg of args) {
        if (UNSAFE_CMD_ARGS_RE.test(String(arg))) {
          return Promise.reject(
            new Error('Refusing to pass untrusted shell metacharacters through unresolved Windows .cmd/.bat shim.')
          );
        }
      }
      useShell = true;
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn(spawnExe, spawnArgs, {
      cwd,
      env,
      shell: useShell,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let finished = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        cleanup();
        killProcessTree(child);
        reject(new Error(`Bridge process timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (!finished) {
        finished = true;
        cleanup();
        killProcessTree(child);
        const err = new Error('Bridge invocation aborted by user');
        err.name = 'AbortError';
        reject(err);
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (d) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      const remaining = MAX_STDOUT_BYTES - stdoutBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    child.stderr?.on('data', (d) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code, termSignal) => {
      if (finished) return;
      finished = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        exitCode: code === null ? 128 : code,
        signal: termSignal || null,
        stdout,
        stderr,
      });
    });
  });
}
