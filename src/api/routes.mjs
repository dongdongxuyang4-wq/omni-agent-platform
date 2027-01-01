import crypto from 'node:crypto';
import path from 'node:path';
import { PLATFORM_VERSION } from '../core/version.mjs';
import { registerCustomDeclarativePlugin } from '../plugins/loader.mjs';
import { exportPlatformConfig, importPlatformConfig } from '../core/backup.mjs';
import { validateOutboundUrl } from '../core/webhook.mjs';
import { isPathInsideWorkspace } from '../core/sandbox.mjs';
import { HttpError, sendJson, sendOpenAiError, readJsonBody, safeDecodeParam, openSseStream, parseBoundedInt } from './http-utils.mjs';
import { handleV7Routes } from './routes-v7.mjs';

const MAX_SSE_STREAMS = 100;
const PROXY_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
  'via',
];
const SECRET_QUERY_PARAM_RE = /(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret|signature|sig|key)/i;
const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|passwd|pwd|credential|authorization|cookie|private[_-]?key)/i;

const PLATFORM_MATRIX = [
  {
    platform: 'OpenAI Codex CLI',
    strengthsAdopted: ['3-tier sandbox (read-only / workspace-write / full-access)', 'Granular patch/diff precision', 'Scriptable headless CLI', 'Branch-isolated workspace Diff & Apply'],
    weaknessesAvoided: ['Heavy manual configuration overhead', 'Terminal-only with no visual multi-agent board'],
  },
  {
    platform: 'Google Antigravity',
    strengthsAdopted: ['Visual multi-agent control plane & task board', 'Dedicated artifact review pane', 'Isolated workspace modes (inherit / branch / share)', 'Background scheduled automations', '1M+ long-context routing'],
    weaknessesAvoided: ['Platform/IDE lock-in', 'Over-conservative approval prompt fatigue (solved via Balanced Policy)'],
  },
  {
    platform: 'Claude Code',
    strengthsAdopted: ['Deep architectural reasoning & multi-file refactor loop', 'Real MCP stdio/HTTP tool bridge & lifecycle hooks', 'Rules/Skills injection (CLAUDE.md)', 'Non-interactive scripting API'],
    weaknessesAvoided: ['Rapid token/plan burn (solved via budget guardrails & tiered sub-agent routing)', 'Reasoning degradation >50% context (solved via auto-compaction & handoff)'],
  },
  {
    platform: 'DeepSeek Harness (dsh)',
    strengthsAdopted: ['"Everything is a Plugin" micro-kernel (hot-swappable hooks)', 'Append-only unified trajectory log with fork & replay', 'Prefix-cache-aware prompt ordering (90–98% cache hits)', 'Cross-agent orchestration & nested sub-model routing'],
    weaknessesAvoided: ['Unstable developer-preview APIs', 'Weak default production sandbox boundary (enforced by Codex-style policy engine)'],
  },
  {
    platform: 'Grok Build',
    strengthsAdopted: ['Plan-First approval workflow (inspect → propose → approve → execute)', 'Workspace checkpointing & instant rewind/rollback', 'Parallel multi-subagent fan-out', 'One-click unified config importer (CLAUDE.md / AGENTS.md / GEMINI.md / .mcp.json / grok config.toml)'],
    weaknessesAvoided: ['Subscription/vendor lock-in', 'Ecosystem fragmentation across tool config formats'],
  },
  {
    platform: 'Cross-Subscription Bridge (OmniAgent 独创)',
    strengthsAdopted: ['复用本机已登录的订阅制 CLI（Antigravity / Codex / Claude / DeepSeek Harness / Grok / Ollama）', '任意平台通过反向 MCP 网关互相调用（如 Gemini → Codex → DSH）', '内置调用链防死循环保护 (OMNI_CALL_CHAIN / maxDepth)', 'AES-256-GCM 密钥保险箱保护全部 API Key'],
    weaknessesAvoided: ['重复购买多份 API Key', '各订阅制工具彼此孤立无法协同'],
  },
];

function flattenMessageContent(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (part.type === 'text' && typeof part.text === 'string') return part.text;
          if (part.type === 'input_text' && typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function normalizeOpenAiMessages(rawMessages, fallbackPrompt = '') {
  const list = Array.isArray(rawMessages) && rawMessages.length > 0
    ? rawMessages
    : [{ role: 'user', content: String(fallbackPrompt || '') }];

  const systemParts = [];
  const conversation = [];

  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'user').toLowerCase();
    const content = flattenMessageContent(m.content);
    if (role === 'system' || role === 'developer') {
      if (content) systemParts.push(content);
    } else {
      const normalized = { ...m, role, content };
      conversation.push(normalized);
    }
  }

  return {
    systemPrompt: systemParts.join('\n\n'),
    messages: conversation,
  };
}

function formatOpenAiToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return undefined;
  return toolCalls.map((tc, index) => ({
    index,
    id: tc.id || `call_${crypto.randomUUID().slice(0, 8)}`,
    type: 'function',
    function: {
      name: tc.name || tc.function?.name || '',
      arguments: typeof tc.args === 'string'
        ? tc.args
        : JSON.stringify(tc.args ?? tc.function?.arguments ?? {}),
    },
  }));
}

function isSafeBranchDir(candidatePath) {
  if (!candidatePath) return false;
  const resolved = path.resolve(candidatePath);
  const parentName = path.basename(path.dirname(resolved));
  return parentName === 'omni-agent-branches' || resolved.includes(`${path.sep}omni-agent-branches${path.sep}`);
}

function hasScope(authResult, scope) {
  const scopes = Array.isArray(authResult?.scopes) ? authResult.scopes : [];
  return scopes.includes('admin') || scopes.includes(scope);
}

function isBridgeModelId(modelId) {
  if (typeof modelId !== 'string') return false;
  return modelId.trim().toLowerCase().startsWith('bridge/');
}

function assertBridgeModelsAuthorized(authResult, modelIds) {
  const list = Array.isArray(modelIds) ? modelIds : [modelIds];
  for (const raw of list) {
    if (!raw || typeof raw !== 'string') continue;
    if (isBridgeModelId(raw) && !hasScope(authResult, 'bridge')) {
      throw new HttpError(403, `Insufficient scope: bridge model "${raw}" requires "bridge" scope`, {
        code: 'insufficient_scope',
      });
    }
  }
}

function resolveAuthorizedWorkspace(authResult, requestedPath, defaultWorkspace, fallbackWorkspace = null) {
  const serverRoot = path.resolve(defaultWorkspace || process.cwd());
  if (requestedPath === undefined || requestedPath === null || requestedPath === '') {
    return fallbackWorkspace ? path.resolve(fallbackWorkspace) : serverRoot;
  }
  if (typeof requestedPath !== 'string' || !requestedPath.trim() || requestedPath.includes('\0')) {
    throw new HttpError(400, 'Invalid workspacePath', { code: 'invalid_workspace' });
  }
  const resolved = path.resolve(serverRoot, requestedPath);
  if (!hasScope(authResult, 'admin') && !isPathInsideWorkspace(serverRoot, resolved)) {
    throw new HttpError(403, 'Custom workspacePath must reside inside the configured server workspace', {
      code: 'workspace_forbidden',
    });
  }
  return resolved;
}

function assertSandboxAllowed(authResult, sandboxMode) {
  if (!sandboxMode) return;
  if (String(sandboxMode).trim().toLowerCase() === 'full-access' && !hasScope(authResult, 'admin')) {
    throw new HttpError(403, 'Insufficient scope: sandboxMode "full-access" requires "admin" scope', {
      code: 'sandbox_forbidden',
    });
  }
}

function redactUrlSecrets(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (parsed.username) parsed.username = '***';
  if (parsed.password) parsed.password = '***';
  for (const key of [...parsed.searchParams.keys()]) {
    if (SECRET_QUERY_PARAM_RE.test(key)) {
      parsed.searchParams.set(key, '[REDACTED]');
    }
  }
  return parsed.toString();
}

function redactMcpServer(srv, isAdmin) {
  if (!srv || typeof srv !== 'object') return srv;
  const rawEnv = srv.env && typeof srv.env === 'object' && !Array.isArray(srv.env) ? srv.env : {};
  const envKeys = Object.keys(rawEnv);
  const env = isAdmin ? Object.fromEntries(envKeys.map((k) => [k, '[REDACTED]'])) : {};
  const endpoint = String(srv.transport || '').toLowerCase() === 'http' ? redactUrlSecrets(srv.endpoint) : srv.endpoint;
  return {
    ...srv,
    endpoint,
    env,
    envKeys,
  };
}

function scrubSecretKeys(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => scrubSecretKeys(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = v === '' || v === null || v === undefined ? v : '[REDACTED]';
    } else {
      out[k] = scrubSecretKeys(v, depth + 1);
    }
  }
  return out;
}

export function resolveRequiredScope(method, pathname) {
  const m = String(method || 'GET').toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD';

  // Admin-only control plane namespaces (always require admin)
  if (
    pathname.startsWith('/api/v1/tokens') ||
    pathname.startsWith('/api/v1/system/') ||
    pathname.startsWith('/api/v1/providers') ||
    pathname.startsWith('/api/v1/diagnostics') ||
    pathname.startsWith('/api/v1/approvals') ||
    pathname.startsWith('/api/v1/logs') ||
    pathname.startsWith('/api/v1/tools/execute') ||
    pathname.startsWith('/api/v1/import') ||
    pathname === '/api/v1/security' ||
    pathname.startsWith('/api/v1/security/')
  ) {
    return 'admin';
  }

  // Bridges: PATCH is admin, invoke & read are bridge
  if (/^\/api\/v1\/bridges\/[^/]+$/.test(pathname) && m === 'PATCH') return 'admin';
  if (pathname.startsWith('/api/v1/bridges')) return 'bridge';

  // Google Antigravity ConversationService API
  if (pathname === '/api/v1/antigravity/status' && isRead) return 'chat';
  if (pathname === '/api/v1/antigravity/config') return 'admin';
  if (/^\/api\/v1\/antigravity\/conversations\/[^/]+$/.test(pathname) && m === 'DELETE') return 'admin';
  if (pathname.startsWith('/api/v1/antigravity')) return 'bridge';

  // Privileged resources: read is chat, mutating is admin
  if (
    pathname.startsWith('/api/v1/mcp/gateway')
  ) {
    return 'chat'; // Fine-grained 'bridge' check applied inside handler for omni_invoke_bridge
  }
  if (
    pathname.startsWith('/api/v1/mcp') ||
    pathname.startsWith('/api/v1/webhooks') ||
    pathname.startsWith('/api/v1/plugins') ||
    pathname.startsWith('/api/v1/models') ||
    pathname.startsWith('/api/v1/profiles') ||
    pathname.startsWith('/api/v1/rules') ||
    pathname.startsWith('/api/v1/schedules') ||
    pathname.startsWith('/api/v1/tools')
  ) {
    return isRead ? 'chat' : 'admin';
  }

  // Orchestration routes
  if (pathname.startsWith('/api/v1/swarms')) return 'orchestrate';
  if (pathname.startsWith('/api/v1/workflows')) return 'orchestrate';
  if (pathname.startsWith('/api/v1/evals')) {
    if (
      isRead &&
      (
        pathname === '/api/v1/evals/suites' ||
        pathname === '/api/v1/evals/runs' ||
        /^\/api\/v1\/evals\/runs\/[^/]+$/.test(pathname) ||
        pathname === '/api/v1/evals/leaderboard' ||
        pathname === '/api/v1/evals/compare'
      )
    ) {
      return 'chat';
    }
    return 'orchestrate';
  }

  // Sessions routes
  if (pathname.startsWith('/api/v1/sessions')) {
    if (isRead && /^\/api\/v1\/sessions\/[^/]+\/(messages|lineage|timeline|trajectory|checkpoints)$/.test(pathname)) {
      return 'chat';
    }
    if (m === 'POST' && /^\/api\/v1\/sessions\/[^/]+\/chat-stream$/.test(pathname)) {
      return 'chat';
    }
    if (isRead && (pathname === '/api/v1/sessions' || /^\/api\/v1\/sessions\/[^/]+$/.test(pathname))) {
      return 'chat';
    }
    return 'orchestrate';
  }

  // v7.0 Ω routes
  if (pathname === '/api/v1/knowledge' || pathname.startsWith('/api/v1/knowledge/')) {
    if (isRead || (m === 'POST' && (pathname === '/api/v1/knowledge/search' || pathname === '/api/v1/knowledge/retrieve'))) {
      return 'chat';
    }
    return 'orchestrate';
  }
  if (pathname === '/api/v1/memories' || pathname.startsWith('/api/v1/memories/')) {
    if (isRead || (m === 'POST' && pathname === '/api/v1/memories/recall')) {
      return 'chat';
    }
    return 'orchestrate';
  }
  if (pathname === '/api/v1/prompts' || pathname.startsWith('/api/v1/prompts/')) {
    if (isRead || (m === 'POST' && /^\/api\/v1\/prompts\/[^/]+\/render$/.test(pathname))) {
      return 'chat';
    }
    return 'orchestrate';
  }
  if (pathname === '/api/v1/observability' || pathname.startsWith('/api/v1/observability/')) {
    if (m === 'POST' && pathname === '/api/v1/observability/prune') return 'admin';
    return isRead ? 'chat' : 'admin';
  }
  if (pathname === '/api/v1/code-intel' || pathname.startsWith('/api/v1/code-intel/')) {
    return isRead ? 'chat' : 'admin';
  }
  if (pathname === '/api/v1/exports' || pathname.startsWith('/api/v1/exports/')) {
    if (isRead && pathname.startsWith('/api/v1/exports/swarm/')) return 'orchestrate';
    return isRead ? 'chat' : 'admin';
  }

  // OpenAI-compatible gateway & read-only/chat routes
  if (pathname.startsWith('/v1/')) return 'chat';
  if (pathname === '/api/v1/trajectories/diff' && m === 'POST') return 'chat';
  if (pathname === '/api/v1/router/select' && m === 'POST') return 'chat';
  if (
    isRead &&
    (
      pathname === '/api/v1/health' ||
      pathname === '/api/v1/matrix' ||
      pathname === '/api/v1/analytics' ||
      pathname === '/api/v1/stream'
    )
  ) {
    return 'chat';
  }

  // Deny-by-default: any unknown or mutating route requires admin
  return 'admin';
}

export function createApiHandler(services) {
  const {
    db,
    vault,
    kernel,
    trajectory,
    sandbox,
    checkpoints,
    workspaceManager,
    circuitBreaker,
    registry,
    analytics,
    router,
    adapters,
    coordinator,
    workflows,
    webhooks,
    agentBridge,
    antigravity,
    engine,
    swarmEngine,
    evalEngine,
    mcp,
    tools,
    configImporter,
    scheduler,
    logger,
    tokenService,
    activeSseStreams,
    requestShutdown,
  } = services;

  return async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const isOpenAiRoute = pathname.startsWith('/v1/');

    // API Token auth enforcement
    const authHeader = req.headers.authorization || '';
    const headerKey = req.headers['x-api-key'] || '';
    const presentedToken = authHeader.replace(/^Bearer\s+/i, '').trim() || String(headerKey).trim();
    const hasForwarded = PROXY_HEADERS.some((h) => Boolean(req.headers[h]));
    const isDirectLocal = ['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress || '');
    const isLocalHost = isDirectLocal && !hasForwarded;
    const exempt = method === 'GET' && pathname === '/api/v1/health';
    const serverWorkspace = services.workspacePath || process.cwd();

    const assertSseCapacity = () => {
      if (activeSseStreams && activeSseStreams.size >= MAX_SSE_STREAMS) {
        throw new HttpError(503, `Too many active SSE streams (max ${MAX_SSE_STREAMS})`, {
          code: 'sse_limit_exceeded',
        });
      }
    };

    let authResult = { ok: true, kind: 'local-dev', scopes: ['admin', 'orchestrate', 'bridge', 'chat'] };
    const hasEnvKey = Boolean((process.env.OMNI_API_KEY || '').trim());

    if (!exempt && tokenService) {
      const enforced = tokenService.isEnforced();
      const isDummyLocalToken = !hasEnvKey && !enforced && isLocalHost && presentedToken && !presentedToken.startsWith('omni_sk_');
      const mustVerify = !isDummyLocalToken && (Boolean(presentedToken) || hasEnvKey || (enforced && !isLocalHost));

      if (mustVerify) {
        const check = tokenService.verify(presentedToken, resolveRequiredScope(method, pathname));
        if (!check.ok) {
          if (isOpenAiRoute) {
            const errType = check.status === 401
              ? 'authentication_error'
              : check.status === 429
                ? 'rate_limit_error'
                : 'permission_error';
            sendOpenAiError(res, check.status, check.error, errType, check.status === 429 ? 'rate_limit_exceeded' : null);
          } else {
            sendJson(res, check.status, { error: check.error });
          }
          return true;
        }
        authResult = check;
      }
    }

    if (
      logger &&
      pathname !== '/api/v1/logs' &&
      pathname !== '/api/v1/logs/stream' &&
      pathname !== '/api/v1/health' &&
      pathname !== '/api/v1/diagnostics/health'
    ) {
      logger.info('http', `${method} ${pathname}`);
    }

    try {
      // --- Health & Matrix & System ---
      if (pathname === '/api/v1/health' && method === 'GET') {
        const models = registry.listModels();
        const plugins = kernel.listPlugins();
        const bridges = agentBridge ? agentBridge.detectAll() : [];
        const agStatus = antigravity ? await antigravity.getStatus({ probe: false }) : null;
        sendJson(res, 200, {
          ok: true,
          platform: 'OmniAgent Platform',
          version: PLATFORM_VERSION,
          hasFts5: Boolean(services.db.hasFts5),
          nodeVersion: process.version,
          pid: process.pid,
          antigravity: agStatus
            ? { configured: agStatus.configured, transport: agStatus.transport, lsAddress: agStatus.lsAddress, cliInstalled: agStatus.cliInstalled }
            : { configured: false, transport: 'none', lsAddress: null, cliInstalled: false },
          counts: {
            providers: registry.listProviders().length,
            models: models.length,
            liveReadyModels: models.filter((m) => m.liveReady).length,
            bridgesInstalled: bridges.filter((b) => b.installed).length,
            bridgesTotal: bridges.length,
            sessions: engine.listSessions().length,
            pluginsActive: plugins.filter((p) => p.enabled).length,
            mcpServers: mcp.list().length,
            pendingApprovals: sandbox.listApprovals({ status: 'pending' }).length,
          },
          timestamp: new Date().toISOString(),
        });
        return true;
      }

      // --- v6.0 Diagnostics & Circuit Breakers ---
      if (pathname === '/api/v1/diagnostics/health' && method === 'GET') {
        const mem = process.memoryUsage();
        const sessionRuns = engine.activeControllers?.size || 0;
        const swarmRuns = swarmEngine?._active?.size || 0;
        const evalRuns = evalEngine?._activeRuns?.size || 0;
        sendJson(res, 200, {
          ok: true,
          version: PLATFORM_VERSION,
          uptimeSec: Number(process.uptime().toFixed(2)),
          memoryMb: {
            rss: Number((mem.rss / 1048576).toFixed(2)),
            heapUsed: Number((mem.heapUsed / 1048576).toFixed(2)),
            heapTotal: Number((mem.heapTotal / 1048576).toFixed(2)),
          },
          activeSseStreams: activeSseStreams ? activeSseStreams.size : 0,
          activeRuns: {
            sessions: sessionRuns,
            swarms: swarmRuns,
            evals: evalRuns,
            total: sessionRuns + swarmRuns + evalRuns,
          },
          circuits: circuitBreaker ? circuitBreaker.getSnapshot() : { policy: {}, targets: {} },
        });
        return true;
      }

      if (pathname === '/api/v1/diagnostics/circuits' && method === 'GET') {
        sendJson(res, 200, {
          circuits: circuitBreaker ? circuitBreaker.getSnapshot() : { policy: {}, targets: {} },
        });
        return true;
      }

      const cbResetMatch = pathname.match(/^\/api\/v1\/diagnostics\/circuits\/([^/]+)\/reset$/);
      if (cbResetMatch && method === 'POST') {
        const targetId = safeDecodeParam(cbResetMatch[1]);
        if (!circuitBreaker) throw new HttpError(503, 'Circuit breaker service unavailable');
        circuitBreaker.reset(targetId);
        const snap = circuitBreaker.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          circuit: {
            targetId,
            ...(snap.targets?.[targetId] || { state: 'CLOSED', recentFailures: 0, consecutiveTrips: 0, remainingCooldownMs: 0 }),
          },
        });
        return true;
      }

      const cbTripMatch = pathname.match(/^\/api\/v1\/diagnostics\/circuits\/([^/]+)\/trip$/);
      if (cbTripMatch && method === 'POST') {
        const targetId = safeDecodeParam(cbTripMatch[1]);
        const body = await readJsonBody(req);
        if (!circuitBreaker) throw new HttpError(503, 'Circuit breaker service unavailable');
        circuitBreaker.trip(targetId, String(body.reason || 'manual'));
        const snap = circuitBreaker.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          circuit: {
            targetId,
            ...(snap.targets?.[targetId] || { state: 'OPEN' }),
          },
        });
        return true;
      }

      if (pathname === '/api/v1/diagnostics/doctor' && method === 'POST') {
        const checks = [];
        // 1. Node.js version check
        const [maj, min] = process.versions.node.split('.').map(Number);
        const nodeOk = maj > 22 || (maj === 22 && min >= 5);
        checks.push({
          id: 'node_version',
          name: 'Node.js Runtime',
          status: nodeOk ? 'pass' : 'fail',
          detail: `v${process.versions.node} (requires >= 22.5.0)`,
        });

        // 2. SQLite database check
        try {
          db.raw.prepare('SELECT 1 AS ok').get();
          const tables = db.raw.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'").get();
          checks.push({
            id: 'database',
            name: 'SQLite Database',
            status: 'pass',
            detail: `Connected (${tables?.cnt || 0} tables, path: ${db.path})`,
          });
        } catch (err) {
          checks.push({
            id: 'database',
            name: 'SQLite Database',
            status: 'fail',
            detail: err.message,
          });
        }

        // 3. Secret Vault round-trip check
        try {
          const probe = 'omni-doctor-probe';
          const enc = vault.encrypt(probe);
          const dec = vault.decrypt(enc);
          checks.push({
            id: 'secret_vault',
            name: 'AES-256-GCM Secret Vault',
            status: dec === probe && vault.isEncrypted(enc) ? 'pass' : 'fail',
            detail: dec === probe ? 'Encrypt/decrypt round-trip OK' : 'Round-trip mismatch',
          });
        } catch (err) {
          checks.push({
            id: 'secret_vault',
            name: 'AES-256-GCM Secret Vault',
            status: 'fail',
            detail: err.message,
          });
        }

        // 4. Models registry check
        const allModels = registry.listModels();
        const liveModels = allModels.filter((m) => m.liveReady);
        checks.push({
          id: 'models_registry',
          name: 'Models Registry',
          status: allModels.length > 0 ? 'pass' : 'warn',
          detail: `${allModels.length} models (${liveModels.length} live-ready)`,
        });

        // 5. CLI Bridges check
        const bridges = agentBridge ? agentBridge.detectAll() : [];
        const installedBridges = bridges.filter((b) => b.installed);
        checks.push({
          id: 'cli_bridges',
          name: 'Subscription CLI Bridges',
          status: 'pass',
          detail: `${installedBridges.length}/${bridges.length} installed [${installedBridges.map((b) => b.id).join(', ') || 'none'}]`,
        });

        // 6. Circuit breakers check
        const cbSnap = circuitBreaker ? circuitBreaker.getSnapshot() : { targets: {} };
        const openTargets = Object.entries(cbSnap.targets || {})
          .filter(([, v]) => v.state === 'OPEN')
          .map(([k]) => k);
        checks.push({
          id: 'circuit_breakers',
          name: 'Provider Circuit Breakers',
          status: openTargets.length === 0 ? 'pass' : 'warn',
          detail: openTargets.length === 0
            ? 'All circuits healthy (CLOSED)'
            : `OPEN circuits: ${openTargets.join(', ')}`,
        });

        // 7. MCP servers check
        const mcpServers = mcp.list();
        checks.push({
          id: 'mcp_servers',
          name: 'MCP Servers',
          status: 'pass',
          detail: `${mcpServers.filter((s) => s.enabled).length}/${mcpServers.length} enabled`,
        });

        sendJson(res, 200, {
          ok: checks.every((c) => c.status !== 'fail'),
          checks,
        });
        return true;
      }

      // --- v6.0 Swarm Engine API ---
      if (pathname === '/api/v1/swarms/presets' && method === 'GET') {
        sendJson(res, 200, { presets: swarmEngine.getPresets() });
        return true;
      }

      if (pathname === '/api/v1/swarms' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || null;
        const limit = parseBoundedInt(url.searchParams.get('limit'), 50, 1, 500);
        sendJson(res, 200, { swarms: swarmEngine.listSwarms({ sessionId, limit }) });
        return true;
      }

      if (pathname === '/api/v1/swarms' && method === 'POST') {
        const body = await readJsonBody(req);
        const safeWorkspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace, null);
        assertSandboxAllowed(authResult, body.sandboxMode);
        const presetNodes = body.presetId
          ? (swarmEngine.getPresets?.()?.find((p) => p.id === body.presetId)?.nodes || [])
          : [];
        assertBridgeModelsAuthorized(authResult, [
          ...Object.values(body.modelOverrides || {}),
          ...(Array.isArray(body.nodes) ? body.nodes.map((n) => n?.modelId) : []),
          ...presetNodes.map((n) => n?.modelId),
        ]);
        const runParams = {
          sessionId: body.sessionId || null,
          presetId: body.presetId || null,
          name: body.name || null,
          goal: body.goal,
          nodes: body.nodes || null,
          edges: body.edges || null,
          maxConcurrency: body.maxConcurrency,
          budgetUsd: body.budgetUsd,
          modelOverrides: body.modelOverrides || {},
          strategy: body.strategy || 'balanced',
          workspacePath: body.workspacePath ? safeWorkspacePath : null,
          useReAct: Boolean(body.useReAct),
          failFast: Boolean(body.failFast),
        };

        if (body.async) {
          let startedId = null;
          const startedPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(null), 1000);
            timer.unref?.();
            swarmEngine
              .runSwarm({
                ...runParams,
                onEvent: (ev) => {
                  if (!startedId && ev?.swarmId) {
                    startedId = ev.swarmId;
                    clearTimeout(timer);
                    resolve(ev.swarmId);
                  }
                },
              })
              .then((finalRes) => {
                if (!startedId && finalRes?.swarm?.id) {
                  startedId = finalRes.swarm.id;
                  clearTimeout(timer);
                  resolve(startedId);
                }
              })
              .catch((err) => {
                clearTimeout(timer);
                if (!startedId) reject(err);
                else logger?.error('swarm', `Async swarm ${startedId} failed: ${err?.message || err}`);
              });
          });
          const swarmId = await startedPromise;
          if (!swarmId) throw new HttpError(500, 'Failed to launch async swarm');
          sendJson(res, 202, swarmEngine.getSwarm(swarmId));
          return true;
        }

        const result = await swarmEngine.runSwarm(runParams);
        sendJson(res, 200, result);
        return true;
      }

      const swarmNodeAbortMatch = pathname.match(/^\/api\/v1\/swarms\/([^/]+)\/nodes\/([^/]+)\/abort$/);
      if (swarmNodeAbortMatch && method === 'POST') {
        const swarmId = safeDecodeParam(swarmNodeAbortMatch[1]);
        const nodeId = safeDecodeParam(swarmNodeAbortMatch[2]);
        const abortRes = swarmEngine.abortNode(swarmId, nodeId);
        sendJson(res, 200, { ok: true, swarmId, nodeId, ...abortRes });
        return true;
      }

      const swarmNodeRetryMatch = pathname.match(/^\/api\/v1\/swarms\/([^/]+)\/nodes\/([^/]+)\/retry$/);
      if (swarmNodeRetryMatch && method === 'POST') {
        const swarmId = safeDecodeParam(swarmNodeRetryMatch[1]);
        const nodeId = safeDecodeParam(swarmNodeRetryMatch[2]);
        const body = await readJsonBody(req);
        const result = await swarmEngine.retryNode(swarmId, nodeId, { modelId: body.modelId || null });
        sendJson(res, 200, result);
        return true;
      }

      const swarmAbortMatch = pathname.match(/^\/api\/v1\/swarms\/([^/]+)\/abort$/);
      if (swarmAbortMatch && method === 'POST') {
        const swarmId = safeDecodeParam(swarmAbortMatch[1]);
        const abortRes = swarmEngine.abortSwarm(swarmId);
        sendJson(res, 200, { ok: true, swarmId, ...abortRes });
        return true;
      }

      const swarmBbMatch = pathname.match(/^\/api\/v1\/swarms\/([^/]+)\/blackboard$/);
      if (swarmBbMatch && method === 'GET') {
        const swarmId = safeDecodeParam(swarmBbMatch[1]);
        const bb = swarmEngine.getBlackboard(swarmId);
        if (!bb) throw new HttpError(404, `Swarm not found: ${swarmId}`);
        sendJson(res, 200, bb);
        return true;
      }

      const swarmMsgsMatch = pathname.match(/^\/api\/v1\/swarms\/([^/]+)\/messages$/);
      if (swarmMsgsMatch && method === 'GET') {
        const swarmId = safeDecodeParam(swarmMsgsMatch[1]);
        const limit = parseBoundedInt(url.searchParams.get('limit'), 200, 1, 1000);
        sendJson(res, 200, { messages: swarmEngine.getMessages(swarmId, { limit }) });
        return true;
      }

      const swarmGetMatch = pathname.match(/^\/api\/v1\/swarms\/([^/]+)$/);
      if (swarmGetMatch && method === 'GET') {
        const swarmId = safeDecodeParam(swarmGetMatch[1]);
        const detail = swarmEngine.getSwarm(swarmId);
        if (!detail) throw new HttpError(404, `Swarm not found: ${swarmId}`);
        sendJson(res, 200, detail);
        return true;
      }

      // --- v6.0 Eval Arena API ---
      if (pathname === '/api/v1/evals/suites' && method === 'GET') {
        sendJson(res, 200, { suites: evalEngine.listSuites() });
        return true;
      }
      if (pathname === '/api/v1/evals/suites' && method === 'POST') {
        const body = await readJsonBody(req);
        const safeSuiteBody = { ...body };
        assertSandboxAllowed(authResult, body.sandboxMode);
        if (body.workspacePath !== undefined && body.workspacePath !== null && body.workspacePath !== '') {
          safeSuiteBody.workspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace);
        }
        if (Array.isArray(body.cases)) {
          safeSuiteBody.cases = body.cases.map((c) => {
            if (!c || typeof c !== 'object') return c;
            assertSandboxAllowed(authResult, c.sandboxMode);
            if (c.workspacePath !== undefined && c.workspacePath !== null && c.workspacePath !== '') {
              return { ...c, workspacePath: resolveAuthorizedWorkspace(authResult, c.workspacePath, serverWorkspace) };
            }
            return c;
          });
        }
        sendJson(res, 201, { suite: evalEngine.saveSuite(safeSuiteBody) });
        return true;
      }
      const evalSuiteDelMatch = pathname.match(/^\/api\/v1\/evals\/suites\/([^/]+)$/);
      if (evalSuiteDelMatch && method === 'DELETE') {
        const suiteId = safeDecodeParam(evalSuiteDelMatch[1]);
        const result = evalEngine.deleteSuite(suiteId);
        if (!result.deleted) throw new HttpError(404, result.reason || `Suite not found: ${suiteId}`);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (pathname === '/api/v1/evals/runs' && method === 'GET') {
        const suiteId = url.searchParams.get('suiteId') || null;
        const limit = parseBoundedInt(url.searchParams.get('limit'), 50, 1, 500);
        sendJson(res, 200, { runs: evalEngine.listRuns({ suiteId, limit }) });
        return true;
      }
      if (pathname === '/api/v1/evals/runs' && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [
          ...(Array.isArray(body.modelIds) ? body.modelIds : []),
          body.judgeModelId,
        ]);
        assertSandboxAllowed(authResult, body.sandboxMode);
        const safeWorkspacePath = body.workspacePath !== undefined && body.workspacePath !== null && body.workspacePath !== ''
          ? resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace)
          : null;
        const runParams = {
          suiteId: body.suiteId,
          modelIds: body.modelIds,
          judgeModelId: body.judgeModelId || null,
          maxConcurrency: body.maxConcurrency,
          sessionId: body.sessionId || null,
          budgetUsd: body.budgetUsd,
          workspacePath: safeWorkspacePath,
          timeoutMs: body.timeoutMs,
        };

        if (body.async) {
          let startedId = null;
          const startedPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(null), 1000);
            timer.unref?.();
            evalEngine
              .runBenchmark({
                ...runParams,
                onEvent: (ev) => {
                  if (!startedId && ev?.runId) {
                    startedId = ev.runId;
                    clearTimeout(timer);
                    resolve(ev.runId);
                  }
                },
              })
              .then((finalRes) => {
                if (!startedId && finalRes?.run?.id) {
                  startedId = finalRes.run.id;
                  clearTimeout(timer);
                  resolve(startedId);
                }
              })
              .catch((err) => {
                clearTimeout(timer);
                if (!startedId) reject(err);
                else logger?.error('eval', `Async eval run ${startedId} failed: ${err?.message || err}`);
              });
          });
          const runId = await startedPromise;
          if (!runId) throw new HttpError(500, 'Failed to launch async eval run');
          sendJson(res, 202, evalEngine.getRun(runId));
          return true;
        }

        const result = await evalEngine.runBenchmark(runParams);
        sendJson(res, 200, result);
        return true;
      }

      const evalAbortMatch = pathname.match(/^\/api\/v1\/evals\/runs\/([^/]+)\/abort$/);
      if (evalAbortMatch && method === 'POST') {
        const runId = safeDecodeParam(evalAbortMatch[1]);
        const abortRes = evalEngine.abortRun(runId);
        sendJson(res, 200, { ok: true, runId, ...abortRes });
        return true;
      }

      const evalRunGetMatch = pathname.match(/^\/api\/v1\/evals\/runs\/([^/]+)$/);
      if (evalRunGetMatch && method === 'GET') {
        const runId = safeDecodeParam(evalRunGetMatch[1]);
        const detail = evalEngine.getRun(runId);
        if (!detail) throw new HttpError(404, `Eval run not found: ${runId}`);
        sendJson(res, 200, detail);
        return true;
      }

      if (pathname === '/api/v1/evals/leaderboard' && method === 'GET') {
        const suiteId = url.searchParams.get('suiteId') || null;
        const category = url.searchParams.get('category') || null;
        sendJson(res, 200, { leaderboard: evalEngine.getGlobalLeaderboard({ suiteId, category }) });
        return true;
      }

      if (pathname === '/api/v1/evals/compare' && method === 'GET') {
        const modelA = url.searchParams.get('modelA');
        const modelB = url.searchParams.get('modelB');
        const suiteId = url.searchParams.get('suiteId') || null;
        if (!modelA || !modelB) {
          throw new HttpError(400, 'modelA and modelB query parameters are required');
        }
        sendJson(res, 200, { comparison: evalEngine.compareModels(modelA, modelB, { suiteId }) });
        return true;
      }

      // --- v6.0 Trajectory Diff ---
      if (pathname === '/api/v1/trajectories/diff' && method === 'POST') {
        const body = await readJsonBody(req);
        const { leftSessionId, rightSessionId } = body;
        if (!leftSessionId || !rightSessionId) {
          throw new HttpError(400, 'leftSessionId and rightSessionId are required');
        }
        sendJson(res, 200, { diff: trajectory.diffSessions(leftSessionId, rightSessionId) });
        return true;
      }

      // --- v5.0 Webhook Notifications API ---
      if (pathname === '/api/v1/webhooks' && method === 'GET') {
        sendJson(res, 200, { webhooks: webhooks.list() });
        return true;
      }
      if (pathname === '/api/v1/webhooks' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, { webhook: webhooks.add(body) });
        return true;
      }
      const whTestMatch = pathname.match(/^\/api\/v1\/webhooks\/([^/]+)\/test$/);
      if (whTestMatch && method === 'POST') {
        const whId = safeDecodeParam(whTestMatch[1]);
        const target = webhooks.list().find((w) => w.id === whId);
        if (!target) throw new HttpError(404, 'Webhook not found');
        const result = await webhooks.testOne(whId);
        sendJson(res, 200, { ok: Boolean(result.ok), result });
        return true;
      }
      const whMatch = pathname.match(/^\/api\/v1\/webhooks\/([^/]+)$/);
      if (whMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { webhook: webhooks.toggle(safeDecodeParam(whMatch[1]), body.enabled) });
        return true;
      }
      if (whMatch && method === 'DELETE') {
        sendJson(res, 200, webhooks.remove(safeDecodeParam(whMatch[1])));
        return true;
      }

      // --- v4.5 Visual Workflows API ---
      if (pathname === '/api/v1/workflows' && method === 'GET') {
        sendJson(res, 200, { workflows: workflows.list() });
        return true;
      }
      if (pathname === '/api/v1/workflows' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, { workflow: workflows.save(body) });
        return true;
      }
      const wfRunMatch = pathname.match(/^\/api\/v1\/workflows\/([^/]+)\/run$/);
      if (wfRunMatch && method === 'POST') {
        const wfId = safeDecodeParam(wfRunMatch[1]);
        const body = await readJsonBody(req);
        const wf = workflows.get(wfId);
        if (wf && Array.isArray(wf.nodes)) {
          for (const node of wf.nodes) {
            if (!node || typeof node !== 'object') continue;
            if (node.modelId) assertBridgeModelsAuthorized(authResult, [node.modelId]);
            if ((String(node.type || '').toLowerCase() === 'bridge' || node.bridgeId) && !hasScope(authResult, 'bridge')) {
              throw new HttpError(403, `Insufficient scope: workflow bridge node "${node.id || node.bridgeId}" requires "bridge" scope`, {
                code: 'insufficient_scope',
              });
            }
          }
        }
        let sessId = body.sessionId;
        if (!sessId) {
          sessId = engine.createSession({ title: `Workflow: ${wfId}` }).id;
        }
        sendJson(res, 200, await workflows.run(wfId, { sessionId: sessId, input: body.input || '' }));
        return true;
      }
      const wfMatch = pathname.match(/^\/api\/v1\/workflows\/([^/]+)$/);
      if (wfMatch && method === 'DELETE') {
        sendJson(res, 200, workflows.delete(safeDecodeParam(wfMatch[1])));
        return true;
      }

      // --- v4.5 API Token Permission Management ---
      if (pathname === '/api/v1/tokens' && method === 'GET') {
        sendJson(res, 200, { enforced: tokenService.isEnforced(), tokens: tokenService.list() });
        return true;
      }
      if (pathname === '/api/v1/tokens' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, tokenService.create(body));
        return true;
      }
      if (pathname === '/api/v1/tokens/policy' && method === 'PATCH') {
        const body = await readJsonBody(req);
        sendJson(res, 200, tokenService.setEnforced(body.enforced));
        return true;
      }
      const tokMatch = pathname.match(/^\/api\/v1\/tokens\/([^/]+)$/);
      if (tokMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { token: tokenService.toggle(safeDecodeParam(tokMatch[1]), body.enabled) });
        return true;
      }
      if (tokMatch && method === 'DELETE') {
        sendJson(res, 200, tokenService.delete(safeDecodeParam(tokMatch[1])));
        return true;
      }

      // --- v4.5 Live Logs Viewer & SSE Stream ---
      if (pathname === '/api/v1/logs' && method === 'GET') {
        sendJson(res, 200, {
          logs: logger.query({
            level: url.searchParams.get('level'),
            search: url.searchParams.get('search'),
            limit: parseBoundedInt(url.searchParams.get('limit'), 200, 1, 500),
            sinceId: parseBoundedInt(url.searchParams.get('sinceId'), 0, 0, Number.MAX_SAFE_INTEGER),
          }),
        });
        return true;
      }
      if (pathname === '/api/v1/logs/export' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end(logger.exportText());
        return true;
      }
      if (pathname === '/api/v1/logs' && method === 'DELETE') {
        sendJson(res, 200, logger.clear());
        return true;
      }
      if (pathname === '/api/v1/logs/stream' && method === 'GET') {
        assertSseCapacity();
        const onEntry = (entry) => sse.send('log', entry);
        const sse = openSseStream(req, res, {
          registry: activeSseStreams,
          onClose: () => {
            logger.off('entry', onEntry);
          },
        });
        if (sse.isClosed()) return true;
        sse.send('ready', { ok: true, version: PLATFORM_VERSION });
        logger.on('entry', onEntry);
        return true;
      }

      // --- v4.0 Analytics & Backup Export/Import ---
      if (pathname === '/api/v1/analytics' && method === 'GET') {
        sendJson(res, 200, analytics.getSummary());
        return true;
      }
      if (pathname === '/api/v1/system/export' && method === 'GET') {
        sendJson(res, 200, exportPlatformConfig({ db, kernel, registry, mcp, configImporter, scheduler }));
        return true;
      }
      if (pathname === '/api/v1/system/import' && method === 'POST') {
        const body = await readJsonBody(req, { maxBytes: 10 * 1024 * 1024 });
        sendJson(
          res,
          200,
          importPlatformConfig(
            body,
            { db, kernel, registry, mcp, configImporter, scheduler, agentBridge },
            { allowUnsafe: Boolean(body.allowUnsafe) }
          )
        );
        return true;
      }

      if (pathname === '/api/v1/system/shutdown' && method === 'POST') {
        sendJson(res, 200, { ok: true, message: 'OmniAgent Platform is shutting down gracefully...' });
        if (typeof requestShutdown === 'function') {
          setTimeout(() => requestShutdown(), 150).unref?.();
        }
        return true;
      }

      if (pathname === '/api/v1/matrix' && method === 'GET') {
        sendJson(res, 200, { matrix: PLATFORM_MATRIX });
        return true;
      }

      // --- SSE Live Stream ---
      if (pathname === '/api/v1/stream' && method === 'GET') {
        assertSseCapacity();
        const onTraj = (ev) => sse.send('trajectory', ev);
        const onPlugin = (ev) => sse.send('plugin', ev);
        const onApproval = (ev) => sse.send('approval', ev);
        const onSwarm = (ev) => sse.send('swarm', ev);
        const onEval = (ev) => sse.send('eval', ev);

        const sse = openSseStream(req, res, {
          registry: activeSseStreams,
          onClose: () => {
            kernel.off('trajectory:event', onTraj);
            kernel.off('kernel:plugin_changed', onPlugin);
            kernel.off('approval:created', onApproval);
            kernel.off('approval:resolved', onApproval);
            kernel.off('swarm:event', onSwarm);
            kernel.off('eval:event', onEval);
          },
        });
        if (sse.isClosed()) return true;

        sse.send('connected', { ok: true, version: PLATFORM_VERSION, time: new Date().toISOString() });
        kernel.on('trajectory:event', onTraj);
        kernel.on('kernel:plugin_changed', onPlugin);
        kernel.on('approval:created', onApproval);
        kernel.on('approval:resolved', onApproval);
        kernel.on('swarm:event', onSwarm);
        kernel.on('eval:event', onEval);
        return true;
      }

      // --- Cross-Subscription CLI / Agent Bridge API ---
      if (pathname === '/api/v1/bridges' && method === 'GET') {
        sendJson(res, 200, { bridges: agentBridge.detectAll() });
        return true;
      }
      if (pathname === '/api/v1/bridges/reverse-configs' && method === 'GET') {
        const host = url.searchParams.get('host') || '127.0.0.1';
        const defaultPort = parseBoundedInt(process.env.PORT, 3880, 1, 65535);
        const port = parseBoundedInt(url.searchParams.get('port'), defaultPort, 1, 65535);
        sendJson(res, 200, { configs: agentBridge.generateReverseConfigs({ host, port }) });
        return true;
      }
      const bridgeInvokeMatch = pathname.match(/^\/api\/v1\/bridges\/([^/]+)\/invoke$/);
      if (bridgeInvokeMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const bridgeId = safeDecodeParam(bridgeInvokeMatch[1]);
        const safeWorkspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace, serverWorkspace);
        assertSandboxAllowed(authResult, body.sandboxMode || 'workspace-write');
        const result = await agentBridge.invokeBridge({
          bridgeId,
          prompt: body.prompt || '',
          workspacePath: safeWorkspacePath,
          sandboxMode: body.sandboxMode || 'workspace-write',
          targetSubModel: body.targetSubModel || null,
          caller: body.caller || 'omni-api',
          callChain: body.callChain || null,
          sessionId: body.sessionId || null,
        });
        sendJson(res, 200, result);
        return true;
      }
      const bridgePatchMatch = pathname.match(/^\/api\/v1\/bridges\/([^/]+)$/);
      if (bridgePatchMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const bridge = agentBridge.configureBridge(safeDecodeParam(bridgePatchMatch[1]), body);
        sendJson(res, 200, { bridge });
        return true;
      }

      // --- Google Antigravity ConversationService API (/api/v1/antigravity/*) ---
      if (pathname === '/api/v1/antigravity/status' && method === 'GET') {
        if (!antigravity) throw new HttpError(503, 'AntigravityService is unavailable');
        const probe = url.searchParams.get('probe') === '1' || url.searchParams.get('probe') === 'true';
        const status = await antigravity.getStatus({ probe });
        sendJson(res, 200, { antigravity: status });
        return true;
      }
      if (pathname === '/api/v1/antigravity/config' && method === 'PATCH') {
        if (!antigravity) throw new HttpError(503, 'AntigravityService is unavailable');
        const body = await readJsonBody(req);
        const status = await antigravity.configure(body);
        sendJson(res, 200, { antigravity: status });
        return true;
      }
      if (pathname === '/api/v1/antigravity/conversations' && method === 'GET') {
        if (!antigravity) throw new HttpError(503, 'AntigravityService is unavailable');
        const tagsRaw = url.searchParams.get('tags');
        const tags = tagsRaw ? tagsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
        const result = await antigravity.listConversations({
          pageSize: parseBoundedInt(url.searchParams.get('pageSize'), 20, 1, 100),
          pageToken: url.searchParams.get('pageToken') || '',
          projectId: url.searchParams.get('projectId') || null,
          parentConversationId: url.searchParams.has('parentConversationId') ? url.searchParams.get('parentConversationId') : undefined,
          tags,
          includeArchived: url.searchParams.get('includeArchived') === '1' || url.searchParams.get('includeArchived') === 'true',
        });
        sendJson(res, 200, result);
        return true;
      }
      if (pathname === '/api/v1/antigravity/conversations' && method === 'POST') {
        if (!antigravity) throw new HttpError(503, 'AntigravityService is unavailable');
        const body = await readJsonBody(req);
        const result = await antigravity.createConversation({
          title: body.title || '',
          model: body.model || null,
          tags: Array.isArray(body.tags) ? body.tags : null,
          prompt: body.prompt ?? null,
          projectId: body.projectId ?? null,
          environmentId: body.environmentId ?? null,
        });
        sendJson(res, 201, result);
        return true;
      }
      if (pathname === '/api/v1/antigravity/invoke' && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
          throw new HttpError(400, 'prompt string is required');
        }
        const safeWorkspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace, serverWorkspace);
        assertSandboxAllowed(authResult, body.sandboxMode || 'workspace-write');
        const result = await agentBridge.invokeBridge({
          bridgeId: 'antigravity',
          prompt: body.prompt,
          workspacePath: safeWorkspacePath,
          sandboxMode: body.sandboxMode || 'workspace-write',
          targetSubModel: body.model || body.targetSubModel || null,
          caller: body.caller || 'omni-api',
          callChain: body.callChain || null,
          sessionId: body.sessionId || null,
        });
        sendJson(res, 200, result);
        return true;
      }
      const agConvMatch = pathname.match(/^\/api\/v1\/antigravity\/conversations\/([^/]+)$/);
      if (agConvMatch) {
        if (!antigravity) throw new HttpError(503, 'AntigravityService is unavailable');
        const convId = safeDecodeParam(agConvMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, await antigravity.getConversation(convId));
          return true;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const annotations = body.annotations && typeof body.annotations === 'object' ? body.annotations : body;
          sendJson(res, 200, await antigravity.updateConversation(convId, annotations));
          return true;
        }
        if (method === 'DELETE') {
          sendJson(res, 200, await antigravity.deleteConversation(convId));
          return true;
        }
      }

      // --- OpenAI-compatible Gateway (/v1/models, /v1/models/:model, /v1/chat/completions) ---
      if (pathname === '/v1/models' && method === 'GET') {
        const apiModels = registry.listModels({ enabledOnly: true }).map((m) => ({
          id: m.id,
          object: 'model',
          created: 1735689600,
          owned_by: m.providerId,
          metadata: {
            displayName: m.displayName,
            tier: m.tier,
            contextWindow: m.contextWindow,
            capabilities: m.capabilities,
            liveReady: m.liveReady,
            kind: 'api',
          },
        }));
        const bridgeModels = (agentBridge ? agentBridge.detectAll() : [])
          .filter((b) => b.enabled !== false)
          .map((b) => ({
            id: b.modelId,
            object: 'model',
            created: 1735689600,
            owned_by: 'cli-bridge',
            metadata: {
              displayName: `${b.name} (Bridge)`,
              tier: 'subscription',
              installed: b.installed,
              kind: 'bridge',
            },
          }));
        sendJson(res, 200, { object: 'list', data: [...apiModels, ...bridgeModels] });
        return true;
      }

      if (pathname.startsWith('/v1/models/') && method === 'GET') {
        const rawModelId = safeDecodeParam(pathname.slice('/v1/models/'.length));
        const apiModel = registry.getModel(rawModelId);
        if (apiModel && apiModel.enabled !== false) {
          sendJson(res, 200, {
            id: apiModel.id,
            object: 'model',
            created: 1735689600,
            owned_by: apiModel.providerId,
            metadata: {
              displayName: apiModel.displayName,
              tier: apiModel.tier,
              contextWindow: apiModel.contextWindow,
              capabilities: apiModel.capabilities,
              liveReady: apiModel.liveReady,
              kind: 'api',
            },
          });
          return true;
        }
        const bridgeModel = (agentBridge ? agentBridge.detectAll() : [])
          .find((b) => b.enabled !== false && (b.modelId === rawModelId || b.id === rawModelId));
        if (bridgeModel) {
          sendJson(res, 200, {
            id: bridgeModel.modelId,
            object: 'model',
            created: 1735689600,
            owned_by: 'cli-bridge',
            metadata: {
              displayName: `${bridgeModel.name} (Bridge)`,
              tier: 'subscription',
              installed: bridgeModel.installed,
              kind: 'bridge',
            },
          });
          return true;
        }
        sendOpenAiError(res, 404, `The model '${rawModelId}' does not exist`, 'invalid_request_error', 'model_not_found');
        return true;
      }

      if (pathname === '/v1/chat/completions' && method === 'POST') {
        const body = await readJsonBody(req);
        const requestedModel = body.model || 'deepseek/deepseek-v4';
        assertBridgeModelsAuthorized(authResult, [requestedModel]);
        const { systemPrompt, messages } = normalizeOpenAiMessages(body.messages, body.prompt);
        const rules = configImporter.listRules();
        const maxTokens = parseBoundedInt(body.max_completion_tokens ?? body.max_tokens, 2048, 1, 128000);
        const toolsParam = Array.isArray(body.tools) ? body.tools : [];
        const includeUsage = Boolean(body.stream_options?.include_usage);

        if (body.stream) {
          assertSseCapacity();
          const id = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
          const created = Math.floor(Date.now() / 1000);
          const ac = new AbortController();
          let sentRole = false;
          let sentToolCall = false;
          let resolvedModelId = requestedModel;

          const sse = openSseStream(req, res, {
            registry: activeSseStreams,
            onClose: () => {
              if (!ac.signal.aborted) ac.abort();
            },
          });
          if (sse.isClosed()) return true;

          try {
            const resCall = await adapters.invokeStream({
              modelId: requestedModel,
              systemPrompt,
              messages,
              temperature: body.temperature ?? 0.2,
              maxTokens,
              tools: toolsParam,
              rules,
              signal: ac.signal,
              onDelta: (ev) => {
                if (sse.isClosed()) return;
                if (ev.type === 'text' && ev.delta) {
                  const delta = sentRole ? { content: ev.delta } : { role: 'assistant', content: ev.delta };
                  sentRole = true;
                  sse.send(null, {
                    id,
                    object: 'chat.completion.chunk',
                    created,
                    model: resolvedModelId,
                    choices: [{ index: 0, delta, finish_reason: null }],
                  });
                } else if (ev.type === 'tool_call' && ev.toolCall) {
                  sentToolCall = true;
                  const formatted = formatOpenAiToolCalls([ev.toolCall]);
                  const delta = sentRole
                    ? { tool_calls: formatted }
                    : { role: 'assistant', tool_calls: formatted };
                  sentRole = true;
                  sse.send(null, {
                    id,
                    object: 'chat.completion.chunk',
                    created,
                    model: resolvedModelId,
                    choices: [{ index: 0, delta, finish_reason: null }],
                  });
                }
              },
            });

            resolvedModelId = resCall.modelId || resolvedModelId;
            if (!sse.isClosed()) {
              const finishReason = sentToolCall || resCall.toolCalls?.length ? 'tool_calls' : 'stop';
              sse.send(null, {
                id,
                object: 'chat.completion.chunk',
                created,
                model: resolvedModelId,
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              });
              if (includeUsage) {
                sse.send(null, {
                  id,
                  object: 'chat.completion.chunk',
                  created,
                  model: resolvedModelId,
                  choices: [],
                  usage: {
                    prompt_tokens: resCall.inputTokens || 0,
                    completion_tokens: resCall.outputTokens || 0,
                    total_tokens: (resCall.inputTokens || 0) + (resCall.outputTokens || 0),
                    prompt_tokens_details: { cached_tokens: resCall.cachedTokens || 0 },
                  },
                });
              }
              sse.sendRaw('data: [DONE]\n\n');
            }
          } catch (err) {
            if (!sse.isClosed() && err?.name !== 'AbortError') {
              sse.send(null, {
                error: {
                  message: err?.message || 'Streaming error',
                  type: 'server_error',
                  param: null,
                  code: err?.code || null,
                },
              });
              sse.sendRaw('data: [DONE]\n\n');
            }
          } finally {
            sse.close();
          }
          return true;
        }

        const resCall = await adapters.invoke({
          modelId: requestedModel,
          systemPrompt,
          messages,
          temperature: body.temperature ?? 0.2,
          maxTokens,
          tools: toolsParam,
          rules,
        });

        const formattedToolCalls = formatOpenAiToolCalls(resCall.toolCalls);
        const assistantMessage = {
          role: 'assistant',
          content: resCall.content ?? (formattedToolCalls ? null : ''),
          ...(formattedToolCalls ? { tool_calls: formattedToolCalls } : {}),
        };

        sendJson(res, 200, {
          id: `chatcmpl-${crypto.randomUUID().slice(0, 12)}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: resCall.modelId,
          choices: [
            {
              index: 0,
              message: assistantMessage,
              finish_reason: formattedToolCalls ? 'tool_calls' : 'stop',
            },
          ],
          usage: {
            prompt_tokens: resCall.inputTokens,
            completion_tokens: resCall.outputTokens,
            total_tokens: resCall.inputTokens + resCall.outputTokens,
            prompt_tokens_details: { cached_tokens: resCall.cachedTokens },
          },
          omni_meta: {
            mode: resCall.mode,
            cacheHitRate: resCall.cacheHitRate,
            costUsd: resCall.costUsd,
            durationMs: resCall.durationMs,
          },
        });
        return true;
      }

      // --- Reverse MCP JSON-RPC 2.0 Gateway ---
      if (pathname === '/api/v1/mcp/gateway' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req, { allowEmpty: false });
        } catch (err) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: err.message || 'Parse error' },
          });
          return true;
        }

        if (!body || typeof body !== 'object' || typeof body.method !== 'string' || !body.method.trim()) {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: body?.id ?? null,
            error: { code: -32600, message: 'Invalid Request: missing JSON-RPC method' },
          });
          return true;
        }

        const hasId = Object.prototype.hasOwnProperty.call(body, 'id') && body.id !== undefined;
        const rpcId = hasId ? body.id : null;
        const rpcMethod = body.method.trim();

        // JSON-RPC notifications (no id / notifications/*) return 202 empty
        if (rpcMethod.startsWith('notifications/') || (!hasId && rpcMethod === 'initialized')) {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(202);
            res.end();
          }
          return true;
        }

        if (rpcMethod === 'ping') {
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: {} });
          return true;
        }

        if (rpcMethod === 'initialize') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'omniagent-hub', version: PLATFORM_VERSION },
            },
          });
          return true;
        }

        if (rpcMethod === 'tools/list') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              tools: [
                {
                  name: 'omni_invoke_bridge',
                  description: 'Call another subscription CLI agent (codex, claude, antigravity, deepseek-harness, grok-build, ollama) with anti-loop safety.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      bridgeId: { type: 'string' },
                      prompt: { type: 'string' },
                      targetSubModel: { type: 'string' },
                      caller: { type: 'string' },
                      callChain: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['bridgeId', 'prompt'],
                  },
                },
                {
                  name: 'omni_call_model',
                  description: 'Directly invoke any registered API model, local Ollama model, or bridge model via OmniAgent Hub.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      modelId: { type: 'string', description: 'Model ID (alias: model).' },
                      model: { type: 'string', description: 'Optional alias for modelId.' },
                      prompt: { type: 'string' },
                      systemPrompt: { type: 'string' },
                      temperature: { type: 'number' },
                      maxTokens: { type: 'integer' },
                    },
                    required: ['prompt'],
                  },
                },
                {
                  name: 'omni_list_models',
                  description: 'List all API models and local subscription bridges available in OmniAgent.',
                  inputSchema: { type: 'object', properties: {} },
                },
                {
                  name: 'omni_debate',
                  description: 'Run a multi-model debate across distinct AI models and synthesize a consensus verdict via a Judge model.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      question: { type: 'string', description: 'Technical question, architecture choice, or code review topic.' },
                      models: { type: 'array', items: { type: 'string' }, description: 'Optional list of participating model IDs.' },
                      judgeModelId: { type: 'string', description: 'Optional Judge model ID to synthesize consensus.' },
                    },
                    required: ['question'],
                  },
                },
                {
                  name: 'omni_swarm',
                  description: 'Launch a parallel multi-agent DAG swarm (e.g. full-stack-architecture, security-audit, bug-triage) to assist with complex tasks.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      goal: { type: 'string', description: 'High-level goal for the multi-agent swarm.' },
                      presetId: { type: 'string', description: 'Swarm preset ID (defaults to first available preset).' },
                      budgetUsd: { type: 'number', description: 'Max USD budget cap.' },
                    },
                    required: ['goal'],
                  },
                },
                {
                  name: 'omni_memory_save',
                  description: 'Save a durable cross-agent long-term memory (project rule, architectural decision, user preference) shared across Codex, Claude, Gemini, and OmniAgent.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      title: { type: 'string' },
                      content: { type: 'string' },
                      kind: { type: 'string', enum: ['preference', 'fact', 'decision', 'lesson', 'snippet'], description: 'Memory kind.' },
                      scope: { type: 'string', description: 'Optional project or global scope.' },
                      tags: { type: 'array', items: { type: 'string' } },
                      pin: { type: 'boolean' },
                    },
                    required: ['title', 'content'],
                  },
                },
                {
                  name: 'omni_memory_recall',
                  description: 'Recall relevant cross-agent long-term memories using hybrid FTS5 + pinned search.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      query: { type: 'string' },
                      scope: { type: 'string' },
                      topK: { type: 'integer' },
                    },
                    required: ['query'],
                  },
                },
                {
                  name: 'omni_rag_index',
                  description: 'Index the configured server workspace directory into OmniAgent hybrid FTS5 + CJK Knowledge Base.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      workspacePath: { type: 'string', description: 'Optional path inside server workspace.' },
                      collection: { type: 'string', description: 'Collection name (defaults to workspace).' },
                      maxFiles: { type: 'integer' },
                    },
                  },
                },
                {
                  name: 'omni_rag_search',
                  description: 'Search OmniAgent hybrid FTS5 + CJK Knowledge Base for indexed documentation or codebase snippets.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      query: { type: 'string' },
                      collection: { type: 'string' },
                      topK: { type: 'integer' },
                    },
                    required: ['query'],
                  },
                },
                {
                  name: 'omni_code_intel',
                  description: 'Run static code intelligence on the workspace: scan overview, complexity hotspots, circular dependency cycles, or symbol search.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      action: { type: 'string', enum: ['scan', 'hotspots', 'cycles', 'symbols'] },
                      query: { type: 'string', description: 'Symbol search query (when action=symbols).' },
                      limit: { type: 'integer' },
                    },
                  },
                },
                {
                  name: 'omni_security_audit',
                  description: 'Run OmniAgent live security posture audit and workspace secret scanner (requires admin scope).',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      includeTests: { type: 'boolean' },
                    },
                  },
                },
                {
                  name: 'omni_antigravity_status',
                  description: 'Check Google Antigravity ConversationService (Connect HTTP+JSON) and agy CLI status.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      probe: { type: 'boolean', description: 'Perform a live read-only ListConversations health probe.' },
                    },
                  },
                },
                {
                  name: 'omni_antigravity_conversations',
                  description: 'Manage local Google Antigravity conversations (list, get, create, update, delete) via documented ConversationService.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'delete'] },
                      conversationId: { type: 'string' },
                      title: { type: 'string' },
                      model: { type: 'string' },
                      prompt: { type: 'string' },
                      tags: { type: 'array', items: { type: 'string' } },
                      annotations: { type: 'object' },
                      pageSize: { type: 'integer' },
                      includeArchived: { type: 'boolean' },
                    },
                    required: ['action'],
                  },
                },
                {
                  name: 'omni_antigravity_send',
                  description: 'Submit a task prompt to Google Antigravity via ConversationService (or agy CLI fallback) with anti-loop safety.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      prompt: { type: 'string' },
                      title: { type: 'string' },
                      model: { type: 'string' },
                      caller: { type: 'string' },
                      callChain: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['prompt'],
                  },
                },
              ],
            },
          });
          return true;
        }

        if (rpcMethod === 'tools/call') {
          const params = body.params;
          if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32602, message: 'Invalid params: tools/call requires params.name' },
            });
            return true;
          }
          const toolName = params.name;
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

          if (toolName === 'omni_invoke_bridge') {
            const scopes = authResult?.scopes || [];
            if (!scopes.includes('admin') && !scopes.includes('bridge')) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32003, message: 'Insufficient scope: omni_invoke_bridge requires "bridge"' },
              });
              return true;
            }
            if (!args.bridgeId || typeof args.bridgeId !== 'string' || typeof args.prompt !== 'string') {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32602, message: 'Invalid params: bridgeId and prompt strings are required' },
              });
              return true;
            }
          }

          if (toolName === 'omni_call_model') {
            const effectiveModelId = typeof args.modelId === 'string' && args.modelId.trim()
              ? args.modelId.trim()
              : (typeof args.model === 'string' && args.model.trim() ? args.model.trim() : '');
            if (!effectiveModelId || typeof args.prompt !== 'string') {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32602, message: 'Invalid params: modelId (or model) and prompt strings are required' },
              });
              return true;
            }
            if (isBridgeModelId(effectiveModelId) && !hasScope(authResult, 'bridge')) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32003, message: 'Insufficient scope: bridge model requires "bridge"' },
              });
              return true;
            }
          }

          try {
            let output;
            if (toolName === 'omni_invoke_bridge') {
              assertSandboxAllowed(authResult, args.sandboxMode || 'workspace-write');
              const safeBridgeWs = resolveAuthorizedWorkspace(authResult, args.workspacePath, serverWorkspace, serverWorkspace);
              output = await agentBridge.invokeBridge({
                bridgeId: args.bridgeId,
                prompt: args.prompt,
                targetSubModel: args.targetSubModel || null,
                caller: args.caller || 'omni-mcp-gateway',
                callChain: Array.isArray(args.callChain) ? args.callChain : null,
                sandboxMode: args.sandboxMode || 'workspace-write',
                workspacePath: safeBridgeWs,
              });
            } else if (toolName === 'omni_call_model') {
              const effectiveModelId = (typeof args.modelId === 'string' && args.modelId.trim() ? args.modelId : args.model).trim();
              output = await adapters.invoke({
                modelId: effectiveModelId,
                systemPrompt: typeof args.systemPrompt === 'string' ? args.systemPrompt : '',
                messages: [{ role: 'user', content: args.prompt }],
                temperature: Number.isFinite(Number(args.temperature)) ? Number(args.temperature) : 0.2,
                maxTokens: parseBoundedInt(args.maxTokens, 2048, 1, 128000),
                rules: configImporter.listRules(),
              });
            } else if (toolName === 'omni_list_models') {
              output = { apiModels: registry.listModels(), bridges: agentBridge.detectAll() };
            } else if (toolName === 'omni_debate') {
              if (!hasScope(authResult, 'orchestrate')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_debate requires "orchestrate"' } });
                return true;
              }
              if (typeof args.question !== 'string' || !args.question.trim()) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid params: question string is required' } });
                return true;
              }
              const sess = engine.createSession({ title: `MCP Debate: ${args.question.slice(0, 40)}`, rootModelId: args.judgeModelId || 'google/gemini-pro' });
              output = await coordinator.debateSynthesize({
                sessionId: sess.id,
                question: args.question,
                models: Array.isArray(args.models) ? args.models : undefined,
                judgeModelId: args.judgeModelId || 'google/gemini-pro',
              });
            } else if (toolName === 'omni_swarm') {
              if (!hasScope(authResult, 'orchestrate')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_swarm requires "orchestrate"' } });
                return true;
              }
              if (typeof args.goal !== 'string' || !args.goal.trim()) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid params: goal string is required' } });
                return true;
              }
              if (!swarmEngine) throw new Error('SwarmEngine is unavailable');
              const presets = swarmEngine.getPresets?.() || [];
              const chosen = presets.find((p) => p.id === args.presetId) || presets[0];
              if (!chosen) throw new Error('No swarm preset available');
              const sess = engine.createSession({ title: `MCP Swarm: ${args.goal.slice(0, 40)}` });
              output = await swarmEngine.runSwarm({
                sessionId: sess.id,
                goal: args.goal,
                presetId: chosen.id,
                nodes: chosen.nodes,
                budgetUsd: Number.isFinite(Number(args.budgetUsd)) ? Number(args.budgetUsd) : 2.0,
              });
            } else if (toolName === 'omni_memory_save') {
              if (!hasScope(authResult, 'orchestrate')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_memory_save requires "orchestrate"' } });
                return true;
              }
              if (typeof args.title !== 'string' || !args.title.trim() || typeof args.content !== 'string' || !args.content.trim()) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid params: non-empty title and content strings are required' } });
                return true;
              }
              if (!services.memory) throw new Error('MemoryService is unavailable');
              output = services.memory.remember({
                title: args.title,
                content: args.content,
                kind: args.kind || 'fact',
                scope: args.scope || 'global',
                tags: Array.isArray(args.tags) ? args.tags : [],
                pinned: Boolean(args.pin),
              });
            } else if (toolName === 'omni_memory_recall') {
              if (!services.memory) throw new Error('MemoryService is unavailable');
              output = services.memory.recall(args.query ?? '', {
                scope: args.scope ?? null,
                topK: args.topK ?? 6,
                includePinned: true,
              });
            } else if (toolName === 'omni_rag_index') {
              if (!hasScope(authResult, 'orchestrate')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_rag_index requires "orchestrate"' } });
                return true;
              }
              if (!services.knowledge) throw new Error('KnowledgeBase is unavailable');
              const safeRagWs = resolveAuthorizedWorkspace(authResult, args.workspacePath, serverWorkspace, serverWorkspace);
              output = services.knowledge.indexWorkspace({
                workspacePath: safeRagWs,
                collection: args.collection || 'workspace',
                maxFiles: parseBoundedInt(args.maxFiles, 200, 1, 500),
              });
            } else if (toolName === 'omni_rag_search') {
              if (!services.knowledge) throw new Error('KnowledgeBase is unavailable');
              output = services.knowledge.search(args.query ?? '', {
                collection: args.collection ?? null,
                topK: args.topK ?? 6,
              });
            } else if (toolName === 'omni_code_intel') {
              if (!services.codeIntel) throw new Error('CodeIntelService is unavailable');
              const action = String(args.action || 'scan').toLowerCase();
              if (action === 'symbols') {
                output = { symbols: services.codeIntel.searchSymbols(args.query || '', { workspacePath: serverWorkspace, limit: args.limit || 25 }) };
              } else {
                const scan = services.codeIntel.scan({ workspacePath: serverWorkspace });
                if (action === 'hotspots') output = { hotspots: scan.hotspots, stats: scan.stats };
                else if (action === 'cycles') output = { cycles: scan.cycles, stats: scan.stats };
                else output = { stats: scan.stats, hotspots: scan.hotspots?.slice(0, 10), cycles: scan.cycles };
              }
            } else if (toolName === 'omni_security_audit') {
              if (!hasScope(authResult, 'admin')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_security_audit requires "admin"' } });
                return true;
              }
              if (!services.securityAudit) throw new Error('SecurityAuditService is unavailable');
              output = services.securityAudit.runFullAudit({
                workspacePath: serverWorkspace,
                includeTests: Boolean(args.includeTests),
              });
            } else if (toolName === 'omni_antigravity_status') {
              if (!antigravity) throw new Error('AntigravityService is unavailable');
              output = await antigravity.getStatus({ probe: Boolean(args.probe) });
            } else if (toolName === 'omni_antigravity_conversations') {
              if (!hasScope(authResult, 'bridge')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_antigravity_conversations requires "bridge"' } });
                return true;
              }
              if (!antigravity) throw new Error('AntigravityService is unavailable');
              const action = String(args.action || 'list').toLowerCase();
              if (action === 'list') {
                output = await antigravity.listConversations({
                  pageSize: args.pageSize || 20,
                  tags: Array.isArray(args.tags) ? args.tags : null,
                  includeArchived: Boolean(args.includeArchived),
                });
              } else if (action === 'get') {
                output = await antigravity.getConversation(args.conversationId);
              } else if (action === 'create') {
                output = await antigravity.createConversation({
                  title: args.title || '',
                  model: args.model || null,
                  tags: Array.isArray(args.tags) ? args.tags : null,
                  prompt: args.prompt ?? null,
                });
              } else if (action === 'update') {
                output = await antigravity.updateConversation(args.conversationId, args.annotations || {});
              } else if (action === 'delete') {
                if (!hasScope(authResult, 'admin')) {
                  sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: deleting Antigravity conversations requires "admin"' } });
                  return true;
                }
                output = await antigravity.deleteConversation(args.conversationId);
              } else {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: `Invalid action: ${action}` } });
                return true;
              }
            } else if (toolName === 'omni_antigravity_send') {
              if (!hasScope(authResult, 'bridge')) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: 'Insufficient scope: omni_antigravity_send requires "bridge"' } });
                return true;
              }
              if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
                sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid params: prompt string is required' } });
                return true;
              }
              output = await agentBridge.invokeBridge({
                bridgeId: 'antigravity',
                prompt: args.prompt,
                targetSubModel: args.model || null,
                caller: args.caller || 'omni-mcp-gateway',
                callChain: Array.isArray(args.callChain) ? args.callChain : null,
                workspacePath: serverWorkspace,
              });
            } else {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32601, message: `Unknown tool: ${toolName}` },
              });
              return true;
            }
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              result: { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] },
            });
          } catch (toolErr) {
            if (toolErr instanceof HttpError && toolErr.status === 403) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32003, message: toolErr.message },
              });
              return true;
            }
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              result: { content: [{ type: 'text', text: String(toolErr?.message || toolErr) }], isError: true },
            });
          }
          return true;
        }

        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `Unsupported MCP method: ${rpcMethod}` },
        });
        return true;
      }

      // --- Providers & Models & Role Profiles ---
      if (pathname === '/api/v1/providers' && method === 'GET') {
        sendJson(res, 200, { providers: registry.listProviders() });
        return true;
      }
      if (pathname === '/api/v1/providers' && method === 'POST') {
        const body = await readJsonBody(req);
        const targetId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : null;
        const existingRow = targetId
          ? db.raw.prepare('SELECT id, base_url, api_key_value FROM providers WHERE id = ?').get(targetId)
          : null;
        if (body.baseUrl !== undefined && body.baseUrl !== null && String(body.baseUrl).trim() !== '') {
          const allowLocalhost = String(targetId || '').toLowerCase() === 'ollama' || Boolean(body.allowLocalhost);
          const safeBaseUrl = await validateOutboundUrl(body.baseUrl, { allowLocalhost });
          const hasStoredKey = Boolean(existingRow?.api_key_value && String(existingRow.api_key_value).trim());
          const urlChanged = existingRow && String(existingRow.base_url || '').trim().replace(/\/+$/, '') !== safeBaseUrl.trim().replace(/\/+$/, '');
          const supplyingNewKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
          if (hasStoredKey && urlChanged && !supplyingNewKey) {
            throw new HttpError(400, 'Cannot change baseUrl on a provider with a stored API key without supplying a new apiKey', {
              code: 'base_url_key_exfil_guard',
            });
          }
          body.baseUrl = safeBaseUrl;
        }
        sendJson(res, 201, { provider: registry.upsertProvider(body) });
        return true;
      }
      const provTestMatch = pathname.match(/^\/api\/v1\/providers\/([^/]+)\/test$/);
      if (provTestMatch && method === 'POST') {
        const result = await registry.testProvider(safeDecodeParam(provTestMatch[1]));
        sendJson(res, 200, result);
        return true;
      }
      const provMatch = pathname.match(/^\/api\/v1\/providers\/([^/]+)$/);
      if (provMatch && method === 'PATCH') {
        const provId = safeDecodeParam(provMatch[1]);
        const body = await readJsonBody(req);
        const existingRow = db.raw.prepare('SELECT id, base_url, api_key_value FROM providers WHERE id = ?').get(provId);
        if (body.baseUrl !== undefined && body.baseUrl !== null && String(body.baseUrl).trim() !== '') {
          const allowLocalhost = provId.toLowerCase() === 'ollama' || Boolean(body.allowLocalhost);
          const safeBaseUrl = await validateOutboundUrl(body.baseUrl, { allowLocalhost });
          const hasStoredKey = Boolean(existingRow?.api_key_value && String(existingRow.api_key_value).trim());
          const urlChanged = existingRow && String(existingRow.base_url || '').trim().replace(/\/+$/, '') !== safeBaseUrl.trim().replace(/\/+$/, '');
          const supplyingNewKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
          if (hasStoredKey && urlChanged && !supplyingNewKey) {
            throw new HttpError(400, 'Cannot change baseUrl on a provider with a stored API key without supplying a new apiKey', {
              code: 'base_url_key_exfil_guard',
            });
          }
          body.baseUrl = safeBaseUrl;
        }
        sendJson(res, 200, { provider: registry.upsertProvider({ ...body, id: provId }) });
        return true;
      }

      if (pathname === '/api/v1/models' && method === 'GET') {
        if (url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true') {
          await registry.syncOllamaModels?.({ force: true });
          await agentBridge?.syncOllamaDefaultModel?.();
        }
        const includeBridges = url.searchParams.get('includeBridges') !== 'false';
        const models = registry.listModels();
        if (includeBridges && agentBridge) {
          for (const b of agentBridge.detectAll()) {
            models.push({
              id: b.modelId,
              providerId: 'cli-bridge',
              providerName: 'Subscription CLI Bridge',
              providerKind: 'cli-bridge',
              displayName: `${b.name}`,
              modelName: b.binary,
              tier: 'subscription',
              contextWindow: 200000,
              inputPricePerM: 0,
              outputPricePerM: 0,
              cacheReadPricePerM: 0,
              capabilities: ['bridge', 'subscription', b.installed ? 'cli-ready' : 'not-installed'],
              strengths: b.description,
              latencyMs: 600,
              enabled: b.enabled,
              liveReady: b.installed,
              isBridge: true,
              installed: b.installed,
            });
          }
        }
        sendJson(res, 200, { models });
        return true;
      }
      if (pathname === '/api/v1/models' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, { model: registry.upsertModel(body) });
        return true;
      }
      if (pathname === '/api/v1/router/select' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, router.selectModel(body));
        return true;
      }

      if (pathname === '/api/v1/profiles' && method === 'GET') {
        sendJson(res, 200, { profiles: registry.listProfiles() });
        return true;
      }
      const profileMatch = pathname.match(/^\/api\/v1\/profiles\/([^/]+)$/);
      if (profileMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { profile: registry.updateProfile(safeDecodeParam(profileMatch[1]), body) });
        return true;
      }

      // --- Sessions & Orchestrated Execution ---
      if (pathname === '/api/v1/sessions' && method === 'GET') {
        sendJson(res, 200, { sessions: engine.listSessions() });
        return true;
      }
      if (pathname === '/api/v1/sessions' && method === 'POST') {
        const body = await readJsonBody(req);
        assertSandboxAllowed(authResult, body.sandboxMode);
        const safeWorkspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace, serverWorkspace);
        sendJson(res, 201, {
          session: engine.createSession({
            ...body,
            workspacePath: safeWorkspacePath,
          }),
        });
        return true;
      }

      const sessMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
      if (sessMatch && method === 'GET') {
        const id = safeDecodeParam(sessMatch[1]);
        const session = engine.getSession(id);
        if (!session) throw new HttpError(404, 'Session not found');
        sendJson(res, 200, { session });
        return true;
      }
      if (sessMatch && method === 'PATCH') {
        const id = safeDecodeParam(sessMatch[1]);
        const body = await readJsonBody(req);
        const existing = db.raw.prepare('SELECT id, workspace_path FROM sessions WHERE id = ?').get(id);
        if (!existing) throw new HttpError(404, 'Session not found');
        assertSandboxAllowed(authResult, body.sandboxMode);
        assertBridgeModelsAuthorized(authResult, [body.rootModelId]);
        const hasWorkspaceUpdate = body.workspacePath !== undefined && body.workspacePath !== null && body.workspacePath !== '';
        const nextWorkspacePath = hasWorkspaceUpdate
          ? resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace)
          : null;
        const workspaceChanged = nextWorkspacePath !== null && nextWorkspacePath !== existing.workspace_path;
        db.raw.prepare(`
          UPDATE sessions SET
            title = COALESCE(?, title),
            root_model_id = COALESCE(?, root_model_id),
            sandbox_mode = COALESCE(?, sandbox_mode),
            workspace_mode = COALESCE(?, workspace_mode),
            workspace_path = COALESCE(?, workspace_path),
            pending_diff_json = CASE WHEN ? THEN NULL ELSE pending_diff_json END,
            approval_policy = COALESCE(?, approval_policy),
            budget_usd = COALESCE(?, budget_usd),
            system_prompt = COALESCE(?, system_prompt),
            plan_first = COALESCE(?, plan_first),
            updated_at = ?
          WHERE id = ?
        `).run(
          body.title ?? null,
          body.rootModelId ?? null,
          body.sandboxMode ?? null,
          body.workspaceMode ?? null,
          nextWorkspacePath,
          workspaceChanged ? 1 : 0,
          body.approvalPolicy ?? null,
          body.budgetUsd ?? null,
          body.systemPrompt ?? null,
          body.planFirst !== undefined ? (body.planFirst ? 1 : 0) : null,
          new Date().toISOString(),
          id
        );
        sendJson(res, 200, { session: engine.getSession(id) });
        return true;
      }
      if (sessMatch && method === 'DELETE') {
        const id = safeDecodeParam(sessMatch[1]);
        const existing = db.raw.prepare('SELECT id, isolated_workspace FROM sessions WHERE id = ?').get(id);
        if (!existing) throw new HttpError(404, 'Session not found');
        try {
          engine.abortSession?.(id);
        } catch {
          // Best-effort abort before deleting session
        }
        if (existing.isolated_workspace && isSafeBranchDir(existing.isolated_workspace)) {
          try {
            if (typeof workspaceManager?.discardBranch === 'function') {
              workspaceManager.discardBranch(existing.isolated_workspace);
            }
          } catch {
            // Best-effort cleanup
          }
        }
        db.raw.prepare('DELETE FROM sessions WHERE id = ?').run(id);
        sendJson(res, 200, { deleted: true, id });
        return true;
      }

      const abortMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/abort$/);
      if (abortMatch && method === 'POST') {
        sendJson(res, 200, engine.abortSession(safeDecodeParam(abortMatch[1])));
        return true;
      }

      const runMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/run$/);
      if (runMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [
          body.modelId,
          body.rootModelId,
          ...Object.values(body.subagentModels || {}),
          ...(Array.isArray(body.models) ? body.models : []),
          body.judgeModelId,
        ]);
        const result = await engine.executeTask({ sessionId: safeDecodeParam(runMatch[1]), ...body });
        sendJson(res, 200, result);
        return true;
      }

      const reactMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/react$/);
      if (reactMatch && method === 'POST') {
        const sessionId = safeDecodeParam(reactMatch[1]);
        const body = await readJsonBody(req);
        const sess = engine.getSession(sessionId);
        if (!sess) throw new HttpError(404, 'Session not found');
        const effectiveModelId = body.modelId || sess.rootModelId;
        assertBridgeModelsAuthorized(authResult, [effectiveModelId]);
        const safeWorkspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace, sess.workspacePath);
        const effectiveSandboxMode = body.sandboxMode || sess.sandboxMode;
        assertSandboxAllowed(authResult, effectiveSandboxMode);
        const result = await engine.runReActLoop({
          sessionId: sess.id,
          runId: null,
          modelId: effectiveModelId,
          prompt: body.prompt || '',
          workspacePath: safeWorkspacePath,
          sandboxMode: effectiveSandboxMode,
          approvalPolicy: body.approvalPolicy || sess.approvalPolicy,
          maxSteps: parseBoundedInt(body.maxSteps, 4, 1, 20),
          rules: configImporter.listRules(),
        });
        sendJson(res, 200, result);
        return true;
      }

      // Workspace branch Diff preview / apply / discard
      const diffApplyMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/diff\/apply$/);
      if (diffApplyMatch && method === 'POST') {
        const sessionId = safeDecodeParam(diffApplyMatch[1]);
        const row = db.raw.prepare('SELECT workspace_path, pending_diff_json, isolated_workspace FROM sessions WHERE id = ?').get(sessionId);
        if (!row) throw new HttpError(404, 'Session not found');
        if (!row.pending_diff_json) throw new HttpError(400, 'No pending diff for this session');
        const diff = JSON.parse(row.pending_diff_json);
        const applied = workspaceManager.applyDiffToBase(diff, row.workspace_path);
        db.raw.prepare('UPDATE sessions SET pending_diff_json = NULL, isolated_workspace = NULL WHERE id = ?').run(sessionId);
        if (row.isolated_workspace) {
          try { workspaceManager.discardBranch(row.isolated_workspace); } catch {}
        }
        trajectory.append({
          sessionId,
          eventType: 'diff_applied',
          actor: 'user',
          summary: `Applied ${applied.appliedCount} file changes from isolated branch to workspace`,
          payload: applied,
        });
        sendJson(res, 200, { ok: true, applied });
        return true;
      }

      const diffDiscardMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/diff\/discard$/);
      if (diffDiscardMatch && method === 'POST') {
        const sessionId = safeDecodeParam(diffDiscardMatch[1]);
        const row = db.raw.prepare('SELECT isolated_workspace FROM sessions WHERE id = ?').get(sessionId);
        if (!row) throw new HttpError(404, 'Session not found');
        if (row.isolated_workspace) {
          try { workspaceManager.discardBranch(row.isolated_workspace); } catch {}
        }
        db.raw.prepare('UPDATE sessions SET pending_diff_json = NULL, isolated_workspace = NULL WHERE id = ?').run(sessionId);
        trajectory.append({
          sessionId,
          eventType: 'diff_discarded',
          actor: 'user',
          summary: 'Discarded isolated branch changes',
          payload: {},
        });
        sendJson(res, 200, { ok: true, discarded: true });
        return true;
      }

      const planApproveMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/plan\/approve$/);
      if (planApproveMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await engine.approvePlan(safeDecodeParam(planApproveMatch[1]), body);
        sendJson(res, 200, result);
        return true;
      }

      // --- Multi-Model Cross-Calling & Sub-Agent Endpoints ---
      const subagentMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/subagents$/);
      if (subagentMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [body.modelId, body.targetModelId, body.callerModelId]);
        sendJson(res, 200, await coordinator.invokeSubagent({ sessionId: safeDecodeParam(subagentMatch[1]), ...body }));
        return true;
      }
      const callModelMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/call-model$/);
      if (callModelMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [body.targetModelId, body.modelId, body.callerModelId]);
        sendJson(res, 200, await coordinator.callModel({ sessionId: safeDecodeParam(callModelMatch[1]), ...body }));
        return true;
      }
      const fanoutMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/fanout$/);
      if (fanoutMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [
          ...(Array.isArray(body.models) ? body.models : []),
          ...(Array.isArray(body.tasks) ? body.tasks.map((t) => t?.modelId) : []),
          body.synthesizerModelId,
          body.judgeModelId,
        ]);
        sendJson(res, 200, await coordinator.parallelFanout({ sessionId: safeDecodeParam(fanoutMatch[1]), ...body }));
        return true;
      }
      const debateMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/debate$/);
      if (debateMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [
          ...(Array.isArray(body.models) ? body.models : []),
          body.judgeModelId,
        ]);
        sendJson(res, 200, await coordinator.debateSynthesize({ sessionId: safeDecodeParam(debateMatch[1]), ...body }));
        return true;
      }
      const theaterMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/theater$/);
      if (theaterMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [
          ...(Array.isArray(body.cast) ? body.cast.map((c) => c?.modelId) : []),
          body.judgeModelId,
        ]);
        sendJson(res, 200, await coordinator.runTheater({ sessionId: safeDecodeParam(theaterMatch[1]), ...body }));
        return true;
      }

      // Persistent Multi-Turn Messages + Real SSE Streaming Chat
      const msgsMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/messages$/);
      if (msgsMatch && method === 'GET') {
        const sessionId = safeDecodeParam(msgsMatch[1]);
        const limit = parseBoundedInt(url.searchParams.get('limit'), 200, 1, 1000);
        const rows = db.raw
          .prepare('SELECT id, session_id, role, model_id, content, meta_json, created_at FROM run_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?')
          .all(sessionId, limit)
          .reverse()
          .map((r) => ({
            id: r.id,
            sessionId: r.session_id,
            role: r.role,
            modelId: r.model_id,
            content: r.content,
            meta: JSON.parse(r.meta_json || '{}'),
            createdAt: r.created_at,
          }));
        sendJson(res, 200, { messages: rows });
        return true;
      }
      if (msgsMatch && method === 'DELETE') {
        const sessionId = safeDecodeParam(msgsMatch[1]);
        db.raw.prepare('DELETE FROM run_messages WHERE session_id = ?').run(sessionId);
        sendJson(res, 200, { cleared: true, sessionId });
        return true;
      }

      const chatStreamMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/chat-stream$/);
      if (chatStreamMatch && method === 'POST') {
        const sessionId = safeDecodeParam(chatStreamMatch[1]);
        const body = await readJsonBody(req);
        const sess = engine.getSession(sessionId);
        if (!sess) throw new HttpError(404, 'Session not found');
        const userText = String(body.content || body.prompt || '').trim();
        if (!userText) throw new HttpError(400, 'Message content is required');
        const modelId = body.modelId || sess.rootModelId;
        assertBridgeModelsAuthorized(authResult, [modelId]);
        assertSseCapacity();
        const now = new Date().toISOString();

        // Persist user message
        db.raw.prepare('INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(sessionId, 'user', null, userText, '{}', now);

        const history = db.raw
          .prepare('SELECT role, content FROM run_messages WHERE session_id = ? ORDER BY id DESC LIMIT 40')
          .all(sessionId)
          .reverse();

        const rules = configImporter.listRules();
        const ac = new AbortController();
        const sse = openSseStream(req, res, {
          registry: activeSseStreams,
          onClose: () => {
            if (!ac.signal.aborted) ac.abort();
          },
        });
        if (sse.isClosed()) return true;

        try {
          const reply = await adapters.invokeStream({
            modelId,
            systemPrompt: sess.systemPrompt || 'You are a helpful, accurate multi-model AI assistant inside OmniAgent Hub.',
            messages: history,
            rules,
            sessionId,
            workspacePath: sess.workspacePath,
            sandboxMode: sess.sandboxMode,
            signal: ac.signal,
            onDelta: (ev) => {
              if (sse.isClosed()) return;
              if (ev.type === 'text' && ev.delta) {
                sse.send('delta', { text: ev.delta });
              } else if (ev.type === 'reasoning' && ev.delta) {
                sse.send('reasoning', { text: ev.delta });
              }
            },
          });

          const meta = {
            mode: reply.mode,
            cacheHitRate: reply.cacheHitRate,
            costUsd: reply.costUsd,
            durationMs: reply.durationMs,
            inputTokens: reply.inputTokens,
            outputTokens: reply.outputTokens,
          };

          db.raw.prepare('INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(sessionId, 'assistant', reply.modelId, reply.content, JSON.stringify(meta), new Date().toISOString());

          trajectory.append({
            sessionId,
            eventType: 'chat_turn',
            modelId: reply.modelId,
            actor: reply.modelId,
            summary: `Multi-turn chat reply (${reply.mode}, ${reply.cacheHitRate}% cache, $${reply.costUsd.toFixed(5)})`,
            payload: { userPreview: userText.slice(0, 80), replyPreview: String(reply.content || '').slice(0, 120) },
            inputTokens: reply.inputTokens,
            outputTokens: reply.outputTokens,
            cachedTokens: reply.cachedTokens,
            costUsd: reply.costUsd,
          });

          if (!sse.isClosed()) {
            sse.send('meta', { modelId: reply.modelId, ...meta });
            sse.send('done', { ok: true, modelId: reply.modelId, ...meta });
          }
        } catch (err) {
          if (!sse.isClosed() && err?.name !== 'AbortError') {
            sse.send('error', { error: err?.message || 'Chat stream failed' });
          }
        } finally {
          sse.close();
        }
        return true;
      }

      const handoffMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/handoff$/);
      if (handoffMatch && method === 'POST') {
        const body = await readJsonBody(req);
        assertBridgeModelsAuthorized(authResult, [body.toModelId, body.modelId]);
        sendJson(res, 200, await coordinator.handoff({ sessionId: safeDecodeParam(handoffMatch[1]), ...body }));
        return true;
      }

      // --- Trajectory / Lineage / Timeline / Fork / Replay ---
      const lineageMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/lineage$/);
      if (lineageMatch && method === 'GET') {
        const sessionId = safeDecodeParam(lineageMatch[1]);
        sendJson(res, 200, trajectory.getLineage(sessionId));
        return true;
      }
      const timelineMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/timeline$/);
      if (timelineMatch && method === 'GET') {
        const sessionId = safeDecodeParam(timelineMatch[1]);
        const includePayloads = url.searchParams.get('includePayloads') !== 'false';
        const fromEventId = url.searchParams.get('fromEventId')
          ? parseBoundedInt(url.searchParams.get('fromEventId'), null, 0, Number.MAX_SAFE_INTEGER)
          : null;
        const toEventId = url.searchParams.get('toEventId')
          ? parseBoundedInt(url.searchParams.get('toEventId'), null, 0, Number.MAX_SAFE_INTEGER)
          : null;
        sendJson(res, 200, trajectory.getTimeline(sessionId, { includePayloads, fromEventId, toEventId }));
        return true;
      }
      const trajMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/trajectory$/);
      if (trajMatch && method === 'GET') {
        const events = trajectory.list(safeDecodeParam(trajMatch[1]), {
          eventType: url.searchParams.get('eventType'),
          search: url.searchParams.get('search'),
          limit: parseBoundedInt(url.searchParams.get('limit'), 500, 1, 2000),
          sinceId: parseBoundedInt(url.searchParams.get('sinceId'), 0, 0, Number.MAX_SAFE_INTEGER),
        });
        sendJson(res, 200, { events });
        return true;
      }
      const replayMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/replay$/);
      if (replayMatch && method === 'GET') {
        sendJson(res, 200, trajectory.getReplayBundle(safeDecodeParam(replayMatch[1])));
        return true;
      }
      const forkMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/fork$/);
      if (forkMatch && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, trajectory.forkSession(safeDecodeParam(forkMatch[1]), body.eventId || null, body));
        return true;
      }

      // --- Checkpoints & Instant Rewind ---
      const ckptListMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/checkpoints$/);
      if (ckptListMatch && method === 'GET') {
        sendJson(res, 200, { checkpoints: checkpoints.list(safeDecodeParam(ckptListMatch[1])) });
        return true;
      }
      if (ckptListMatch && method === 'POST') {
        const sessionId = safeDecodeParam(ckptListMatch[1]);
        const body = await readJsonBody(req);
        const s = engine.getSession(sessionId);
        if (!s) throw new HttpError(404, 'Session not found');
        const safeWorkspacePath = resolveAuthorizedWorkspace(authResult, body.workspacePath, serverWorkspace, s.workspacePath);
        const record = checkpoints.capture({
          sessionId: s.id,
          label: body.label || `manual-${Date.now().toString().slice(-5)}`,
          description: body.description || '',
          workspacePath: safeWorkspacePath,
        });
        sendJson(res, 201, { checkpoint: record });
        return true;
      }
      const ckptRestoreMatch = pathname.match(/^\/api\/v1\/checkpoints\/([^/]+)\/restore$/);
      if (ckptRestoreMatch && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, checkpoints.restore(safeDecodeParam(ckptRestoreMatch[1]), { dryRun: Boolean(body.dryRun) }));
        return true;
      }

      // --- Approvals & Tools ---
      if (pathname === '/api/v1/approvals' && method === 'GET') {
        sendJson(res, 200, {
          approvals: sandbox.listApprovals({
            sessionId: url.searchParams.get('sessionId'),
            status: url.searchParams.get('status'),
          }),
        });
        return true;
      }
      const apprMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)$/);
      if (apprMatch && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { approval: sandbox.resolveApproval(safeDecodeParam(apprMatch[1]), body) });
        return true;
      }
      if (pathname === '/api/v1/tools' && method === 'GET') {
        sendJson(res, 200, { tools: tools.list() });
        return true;
      }
      if (pathname === '/api/v1/tools/execute' && method === 'POST') {
        const body = await readJsonBody(req);
        const session = body.sessionId ? engine.getSession(body.sessionId) : null;
        const hasAdminScope = Boolean(authResult?.scopes?.includes('admin'));
        const safeApprovalGranted = hasAdminScope ? Boolean(body.approvalGranted) : false;

        const resTool = await tools.execute(body.toolName, body.args || {}, {
          kernel,
          sessionId: session?.id || null,
          runId: body.runId || null,
          modelId: body.modelId || session?.rootModelId || 'system',
          workspacePath: body.workspacePath || session?.workspacePath || process.cwd(),
          sandboxMode: body.sandboxMode || session?.sandboxMode || 'workspace-write',
          approvalPolicy: body.approvalPolicy || session?.approvalPolicy || 'balanced',
          approvalGranted: safeApprovalGranted,
        });
        sendJson(res, 200, { result: resTool });
        return true;
      }

      // --- Plugins ---
      if (pathname === '/api/v1/plugins' && method === 'GET') {
        sendJson(res, 200, {
          plugins: kernel.listPlugins().map((p) => ({
            ...p,
            config: p.config && typeof p.config === 'object' ? scrubSecretKeys(p.config) : p.config,
          })),
        });
        return true;
      }
      if (pathname === '/api/v1/plugins' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, { plugin: registerCustomDeclarativePlugin(kernel, body) });
        return true;
      }
      const pluginMatch = pathname.match(/^\/api\/v1\/plugins\/([^/]+)$/);
      if (pluginMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const id = safeDecodeParam(pluginMatch[1]);
        let plugin;
        if (body.enabled !== undefined) plugin = kernel.setPluginEnabled(id, body.enabled);
        if (body.config) plugin = kernel.updatePluginConfig(id, body.config);
        sendJson(res, 200, { plugin });
        return true;
      }

      // --- MCP Servers ---
      if (pathname === '/api/v1/mcp' && method === 'GET') {
        const isAdmin = hasScope(authResult, 'admin');
        sendJson(res, 200, { servers: mcp.list().map((s) => redactMcpServer(s, isAdmin)) });
        return true;
      }
      if (pathname === '/api/v1/mcp' && method === 'POST') {
        const body = await readJsonBody(req);
        if (String(body.transport || 'http').toLowerCase() === 'http' && body.endpoint) {
          body.endpoint = await validateOutboundUrl(body.endpoint, {
            allowLocalhost: Boolean(body.allowLocalhost),
          });
        }
        sendJson(res, 201, { server: redactMcpServer(mcp.register(body), hasScope(authResult, 'admin')) });
        return true;
      }
      const mcpProbeMatch = pathname.match(/^\/api\/v1\/mcp\/([^/]+)\/probe$/);
      if (mcpProbeMatch && method === 'POST') {
        sendJson(res, 200, await mcp.probe(safeDecodeParam(mcpProbeMatch[1])));
        return true;
      }
      const mcpMatch = pathname.match(/^\/api\/v1\/mcp\/([^/]+)$/);
      if (mcpMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        const server = mcp.toggle(safeDecodeParam(mcpMatch[1]), body.enabled);
        if (!server) throw new HttpError(404, 'MCP server not found');
        sendJson(res, 200, { server: redactMcpServer(server, hasScope(authResult, 'admin')) });
        return true;
      }
      if (mcpMatch && method === 'DELETE') {
        sendJson(res, 200, mcp.delete(safeDecodeParam(mcpMatch[1])));
        return true;
      }

      // --- Unified Config Importer & Rules ---
      if (pathname === '/api/v1/rules' && method === 'GET') {
        sendJson(res, 200, { rules: configImporter.listRules() });
        return true;
      }
      if (pathname === '/api/v1/import/directory' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, configImporter.importFromDirectory(body.directory || process.cwd()));
        return true;
      }
      if (pathname === '/api/v1/import/raw' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, configImporter.importRaw(body));
        return true;
      }
      const ruleMatch = pathname.match(/^\/api\/v1\/rules\/([^/]+)$/);
      if (ruleMatch && method === 'PATCH') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { rule: configImporter.toggleRule(safeDecodeParam(ruleMatch[1]), body.enabled) });
        return true;
      }
      if (ruleMatch && method === 'DELETE') {
        sendJson(res, 200, configImporter.deleteRule(safeDecodeParam(ruleMatch[1])));
        return true;
      }

      // --- Background Scheduler ---
      if (pathname === '/api/v1/schedules' && method === 'GET') {
        sendJson(res, 200, { schedules: scheduler.list() });
        return true;
      }
      if (pathname === '/api/v1/schedules' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, { schedule: scheduler.create(body) });
        return true;
      }
      const schedRunMatch = pathname.match(/^\/api\/v1\/schedules\/([^/]+)\/run$/);
      if (schedRunMatch && method === 'POST') {
        sendJson(res, 200, await scheduler.runNow(safeDecodeParam(schedRunMatch[1])));
        return true;
      }
      const schedMatch = pathname.match(/^\/api\/v1\/schedules\/([^/]+)$/);
      if (schedMatch && method === 'PATCH') {
        const id = safeDecodeParam(schedMatch[1]);
        const body = await readJsonBody(req);
        const schedule = scheduler.toggle(id, body.enabled);
        if (!schedule) throw new HttpError(404, 'Schedule not found');
        sendJson(res, 200, { schedule });
        return true;
      }
      if (schedMatch && method === 'DELETE') {
        sendJson(res, 200, scheduler.delete(safeDecodeParam(schedMatch[1])));
        return true;
      }

      const v7Handled = await handleV7Routes({
        req,
        res,
        url,
        method,
        pathname,
        services,
        sendJson,
        readJsonBody,
        safeDecodeParam,
        HttpError,
        authResult,
        assertBridgeModelsAuthorized: (ids) => assertBridgeModelsAuthorized(authResult, ids),
      });
      if (v7Handled) return true;

      if (isOpenAiRoute) {
        sendOpenAiError(res, 404, `API route not found: ${method} ${pathname}`, 'invalid_request_error', 'not_found');
      } else {
        sendJson(res, 404, { error: `API route not found: ${method} ${pathname}` });
      }
      return true;
    } catch (err) {
      const errCode = String(err?.code || '');
      const isInternalError =
        !(err instanceof HttpError) &&
        (
          err instanceof TypeError ||
          err instanceof RangeError ||
          /^SQLITE_/i.test(errCode) ||
          /^ERR_SQLITE/i.test(errCode)
        );
      const status = err instanceof HttpError
        ? err.status
        : isInternalError
          ? 500
          : /not found/i.test(err?.message || '')
            ? 404
            : 400;
      const message = isInternalError ? 'Internal server error' : (err?.message || 'Request failed');
      kernel.emit('kernel:error', { path: pathname, method, status, error: err?.message || String(err) });
      if (isOpenAiRoute) {
        sendOpenAiError(
          res,
          status,
          message,
          err?.type || (status >= 500 ? 'server_error' : 'invalid_request_error'),
          isInternalError ? 'internal_error' : (err?.code || null)
        );
      } else {
        const payload = { error: message };
        if (!isInternalError && err?.code) payload.code = err.code;
        if (!isInternalError && err?.details !== undefined) payload.details = err.details;
        sendJson(res, status, payload);
      }
      return true;
    }
  };
}
