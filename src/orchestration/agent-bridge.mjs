import { spawn, execFileSync } from 'node:child_process';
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
 *  - Supports custom executable paths & remote HTTP endpoints (e.g. `dsh web` at localhost:3080)
 *  - Call-chain loop guard (`OMNI_CALL_CHAIN`, `OMNI_CALL_DEPTH`, `maxDepth`) prevents infinite A -> B -> A recursion
 *  - Clean `AbortSignal` cancellation and timeout enforcement
 *  - One-click snippet generator so each platform can call back into OmniAgent via MCP or OpenAI-compatible API
 */
export const BRIDGE_DEFS = [
  {
    id: 'antigravity',
    name: 'Google Antigravity (agy)',
    modelId: 'bridge/antigravity-agy',
    binary: 'agy',
    buildArgs: (prompt) => ['--prompt', prompt],
    description: '调用本机已登录的 Antigravity 订阅制 Gemini 能力',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI (codex)',
    modelId: 'bridge/codex-cli',
    binary: 'codex',
    buildArgs: (prompt, opts) => [
      'exec',
      '--sandbox',
      opts.sandboxMode === 'read-only' ? 'read-only' : opts.sandboxMode === 'full-access' ? 'danger-full-access' : 'workspace-write',
      prompt,
    ],
    description: '复用 ChatGPT / Codex 订阅登录，执行精准编码与 diff',
  },
  {
    id: 'claude',
    name: 'Claude Code (claude)',
    modelId: 'bridge/claude-code',
    binary: 'claude',
    buildArgs: (prompt) => ['-p', prompt],
    description: '复用 Claude 订阅登录，执行深度架构推理与重构',
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness (dsh)',
    modelId: 'bridge/dsh-harness',
    binary: 'dsh',
    buildArgs: (prompt, opts) => [
      'run',
      ...(opts.targetSubModel ? ['--model', opts.targetSubModel] : []),
      prompt,
    ],
    httpFallback: 'http://127.0.0.1:3080',
    description: '调用 DeepSeek Harness 及其内部挂载的任意模型与插件',
  },
  {
    id: 'grok-build',
    name: 'Grok Build (grok)',
    modelId: 'bridge/grok-build',
    binary: 'grok',
    buildArgs: (prompt) => ['-p', prompt],
    description: '复用 SuperGrok 订阅登录，执行低延迟规划与审查',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI (gemini)',
    modelId: 'bridge/gemini-cli',
    binary: 'gemini',
    buildArgs: (prompt) => ['-p', prompt],
    description: '复用 Gemini CLI 账号，处理超长上下文分析',
  },
  {
    id: 'ollama',
    name: 'Ollama Local (ollama)',
    modelId: 'bridge/ollama-local',
    binary: 'ollama',
    buildArgs: (prompt, opts) => ['run', opts.targetSubModel || 'qwen3-coder:latest', prompt],
    httpFallback: 'http://127.0.0.1:11434/v1',
    description: '调用本机 Ollama 离线开源模型，零成本与高隐私',
  },
];

export class AgentBridgeService {
  constructor({ db, kernel, trajectory, defaultMaxDepth = 4 } = {}) {
    this.db = db;
    this.kernel = kernel;
    this.trajectory = trajectory;
    this.defaultMaxDepth = defaultMaxDepth;
    this.overrides = new Map(); // id -> { binaryPath, httpEndpoint, enabled }
    this._loadOverrides();
  }

  _loadOverrides() {
    if (!this.db) return;
    const saved = this.db.getSetting('bridge_overrides', {});
    if (saved && typeof saved === 'object') {
      for (const [id, cfg] of Object.entries(saved)) {
        this.overrides.set(id, cfg);
      }
    }
  }

  _saveOverrides() {
    if (!this.db) return;
    const obj = {};
    for (const [id, cfg] of this.overrides.entries()) obj[id] = cfg;
    this.db.setSetting('bridge_overrides', obj);
  }

  configureBridge(id, { binaryPath = null, httpEndpoint = null, enabled = true } = {}) {
    const def = BRIDGE_DEFS.find((b) => b.id === id);
    if (!def) throw new Error(`Unknown bridge id: ${id}`);
    const prev = this.overrides.get(id) || {};
    const next = {
      binaryPath: binaryPath !== null ? binaryPath : prev.binaryPath || null,
      httpEndpoint: httpEndpoint !== null ? httpEndpoint : prev.httpEndpoint || def.httpFallback || null,
      enabled: Boolean(enabled),
    };
    this.overrides.set(id, next);
    this._saveOverrides();
    return this.getBridgeStatus(id);
  }

  detectAll() {
    return BRIDGE_DEFS.map((def) => this.getBridgeStatus(def.id));
  }

  getBridgeStatus(id) {
    const def = BRIDGE_DEFS.find((b) => b.id === id);
    if (!def) return null;
    const override = this.overrides.get(id) || {};
    const customPath = override.binaryPath;
    const foundPath = customPath || locateBinary(def.binary);
    return {
      id: def.id,
      name: def.name,
      modelId: def.modelId,
      binary: def.binary,
      description: def.description,
      installed: Boolean(foundPath),
      binaryPath: foundPath || null,
      httpEndpoint: override.httpEndpoint || def.httpFallback || null,
      enabled: override.enabled !== false,
      mode: foundPath ? 'cli-ready' : override.httpEndpoint ? 'http-configured' : 'not-installed',
    };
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

    const def = BRIDGE_DEFS.find((b) => b.id === bridgeId);
    const envChain = process.env.OMNI_CALL_CHAIN
      ? process.env.OMNI_CALL_CHAIN.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const activeChain = Array.isArray(callChain) ? [...callChain] : envChain;
    const depth = activeChain.length;

    // Anti-recursion / infinite loop protection (e.g. Antigravity -> Codex -> Antigravity)
    if (depth >= maxDepth) {
      throw new Error(`Bridge call depth limit exceeded (${depth} >= ${maxDepth}): chain=${activeChain.join(' -> ')} -> ${bridgeId}`);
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
        summary: `Bridge invoke ${caller} → ${status.name}${targetSubModel ? ` (subModel=${targetSubModel})` : ''} [chain: ${nextChain.join(' → ')}]`,
        payload: { bridgeId, targetSubModel, callChain: nextChain, sandboxMode, installed: status.installed },
      });
    }

    if (status.installed && status.binaryPath) {
      const args = def.buildArgs(prompt, { sandboxMode, targetSubModel, workspacePath });
      try {
        const res = await runProcess(status.binaryPath, args, {
          cwd: path.resolve(workspacePath),
          timeoutMs,
          signal,
          env: {
            ...process.env,
            OMNI_CALL_CHAIN: nextChain.join(','),
            OMNI_CALL_DEPTH: String(nextChain.length),
            OMNI_CALLER: caller,
          },
        });
        const durationMs = Date.now() - startedAt;
        const output = (res.stdout || res.stderr || '').trim();
        if (this.trajectory && sessionId) {
          this.trajectory.append({
            sessionId,
            runId,
            eventType: 'bridge_call_end',
            modelId: status.modelId,
            actor: status.name,
            summary: `${status.name} finished via CLI in ${durationMs}ms (exit=${res.exitCode})`,
            payload: { bridgeId, exitCode: res.exitCode, durationMs, preview: output.slice(0, 400) },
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
          content: output || `(Process exited with code ${res.exitCode})`,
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
      targetSubModel ? `**指定内部模型**: \`${targetSubModel}\`` : null,
      `**沙盒级别**: \`${sandboxMode}\``,
      `**收到的协同任务**: ${String(prompt).slice(0, 260)}`,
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
        payload: { bridgeId, mode: 'bridge-simulated', callChain: nextChain, targetSubModel },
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
    const base = `http://${host}:${port}`;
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
- POST ${base}/api/v1/bridges/deepseek-harness/invoke with {"prompt": "...", "targetSubModel": "deepseek-v4-reasoner"}`,
    };
  }
}

function locateBinary(binName) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const out = execFileSync(cmd, [binName], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

function runProcess(exe, args, { cwd, timeoutMs, signal, env }) {
  return new Promise((resolve, reject) => {
    const isScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
    const child = spawn(exe, args, {
      cwd,
      env,
      shell: isScript,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill('SIGTERM');
        reject(new Error(`Bridge process timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const onAbort = () => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        child.kill('SIGTERM');
        const err = new Error('Bridge invocation aborted by user');
        err.name = 'AbortError';
        reject(err);
      }
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (d) => {
      if (stdout.length < 256 * 1024) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d.toString('utf8');
    });

    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ exitCode: code ?? 0, stdout, stderr });
    });
  });
}
