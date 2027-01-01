import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadDotEnv } from './core/env.mjs';
import { createSecretVault } from './core/crypto.mjs';
import { createDatabase } from './core/db.mjs';
import { OmniKernel } from './core/kernel.mjs';
import { TrajectoryService } from './core/trajectory.mjs';
import { SandboxPolicyEngine } from './core/sandbox.mjs';
import { CheckpointManager } from './core/checkpoint.mjs';
import { ContextManager } from './core/context.mjs';
import { BudgetManager } from './core/budget.mjs';
import { ConfigImporter } from './core/config-importer.mjs';
import { WorkspaceManager } from './core/workspace.mjs';
import { AnalyticsService } from './core/analytics.mjs';
import { LiveLogger } from './core/logger.mjs';
import { ApiTokenService } from './core/auth.mjs';
import { WorkflowService } from './core/workflows.mjs';
import { WebhookService } from './core/webhook.mjs';
import { SchedulerService } from './core/scheduler.mjs';
import { KnowledgeBase } from './core/knowledge.mjs';
import { MemoryService } from './core/memory.mjs';
import { PromptStudio } from './core/prompts.mjs';
import { ObservabilityService } from './core/observability.mjs';
import { CodeIntelService } from './core/code-intel.mjs';
import { SecurityAuditService } from './core/security-audit.mjs';
import { loadPlugins } from './plugins/loader.mjs';
import { ModelRegistry } from './models/registry.mjs';
import { ModelAdapterService, ProviderCircuitBreaker } from './models/adapters.mjs';
import { ModelRouter } from './models/router.mjs';
import { McpRegistry } from './orchestration/mcp-client.mjs';
import { MultiModelCoordinator } from './orchestration/coordinator.mjs';
import { PLATFORM_VERSION } from './core/version.mjs';
import { AgentBridgeService } from './orchestration/agent-bridge.mjs';
import { AntigravityService } from './orchestration/antigravity-client.mjs';
import { createToolRegistry } from './orchestration/tools.mjs';
import { AgentEngine } from './orchestration/agent-engine.mjs';
import { SwarmEngine } from './orchestration/swarm-engine.mjs';
import { EvalEngine } from './orchestration/eval-engine.mjs';
import { createApiHandler } from './api/routes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(PROJECT_ROOT, 'web');

export { PLATFORM_VERSION };

const STATIC_CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'";

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function parsePort(raw, fallback = 3880) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function isLoopbackBindHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function extractHostnameFromHostHeader(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const closeIdx = h.indexOf(']');
    if (closeIdx === -1) return '';
    return h.slice(0, closeIdx + 1);
  }
  const firstColon = h.indexOf(':');
  if (firstColon !== -1) {
    if (h.indexOf(':', firstColon + 1) !== -1) return h;
    return h.slice(0, firstColon);
  }
  return h;
}

function buildAllowedHostnames(explicitOrigins) {
  const set = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  for (const origin of explicitOrigins) {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname) {
        const hn = parsed.hostname.toLowerCase();
        set.add(hn);
        if (hn.startsWith('[') && hn.endsWith(']')) set.add(hn.slice(1, -1));
      }
    } catch {
      // Ignore invalid origin entries
    }
  }
  return set;
}

function buildAllowedOrigins(activePort, explicitOrigins) {
  return new Set([
    `http://127.0.0.1:${activePort}`,
    `http://localhost:${activePort}`,
    `http://[::1]:${activePort}`,
    ...explicitOrigins,
  ]);
}

function parseCorsConfig() {
  const raw = (process.env.OMNI_CORS_ORIGINS || '').trim();
  if (raw === '*') return { allowAllV1: true, explicit: new Set() };
  const explicit = new Set(
    raw
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );
  return { allowAllV1: false, explicit };
}

function sendEarlyJson(res, status, data) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function applyCorsHeaders(req, res, pathname, corsConfig, allowedOrigins) {
  const origin = req.headers.origin;
  if (!origin) return;

  const isV1 = pathname.startsWith('/v1/');

  if (corsConfig.allowAllV1 && isV1) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Last-Event-ID');
    return;
  }

  const normalizedOrigin = String(origin).trim().replace(/\/+$/, '');
  if (allowedOrigins.has(normalizedOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Last-Event-ID');
  }
}

export function createOmniPlatform({
  port = null,
  host = null,
  dbPath = null,
  dataDir = null,
  workspacePath = null,
  startScheduler = true,
  skipDemoSeed = false,
  onShutdown = null,
} = {}) {
  // Load .env from project root automatically (zero dependencies)
  loadDotEnv(path.join(PROJECT_ROOT, '.env'));

  const resolvedPort = parsePort(port ?? process.env.PORT, 3880);
  const resolvedHost = host ?? process.env.HOST ?? '127.0.0.1';
  const resolvedDbPath = dbPath ?? (dataDir ? path.join(dataDir, 'omni-agent.sqlite') : null);

  const db = createDatabase(resolvedDbPath);
  const effectiveDataDir = resolvedDbPath === ':memory:' ? null : (dataDir || db.dataDir);
  const vault = createSecretVault({ dataDir: effectiveDataDir });
  const logger = new LiveLogger({
    logFile: effectiveDataDir ? path.join(effectiveDataDir, 'omni-runtime.log') : null,
  });
  const tokenService = new ApiTokenService(db, logger);
  const kernel = new OmniKernel(db);
  kernel.provide('logger', logger);
  kernel.provide('tokenService', tokenService);
  kernel.on('kernel:error', (e) => logger.error(e.component || 'kernel', e.error || 'Kernel error', e));

  const trajectory = kernel.provide('trajectory', new TrajectoryService(db, kernel));
  const sandbox = kernel.provide('sandbox', new SandboxPolicyEngine(db, kernel));
  const checkpoints = kernel.provide('checkpoints', new CheckpointManager(db, kernel, trajectory));
  const contextManager = kernel.provide('context', new ContextManager(db, kernel));
  const budget = kernel.provide('budget', new BudgetManager(db, kernel));
  const configImporter = kernel.provide('configImporter', new ConfigImporter(db, kernel));
  const workspaceManager = kernel.provide('workspaceManager', new WorkspaceManager());

  const circuitBreaker = kernel.provide('circuitBreaker', new ProviderCircuitBreaker());
  const registry = kernel.provide('registry', new ModelRegistry(db, vault));
  const analytics = kernel.provide('analytics', new AnalyticsService(db, registry));
  const agentBridge = kernel.provide('agentBridge', new AgentBridgeService({ db, kernel, trajectory }));
  const antigravity = kernel.provide(
    'antigravity',
    new AntigravityService({ db, vault, logger, agentBridge })
  );
  agentBridge.setAntigravity(antigravity);
  const router = kernel.provide('router', new ModelRouter(registry, { circuitBreaker, agentBridge }));
  const adapters = kernel.provide(
    'adapters',
    new ModelAdapterService(registry, contextManager, budget, agentBridge, { router, circuitBreaker })
  );
  const mcp = kernel.provide('mcp', new McpRegistry(db, kernel));

  const knowledge = kernel.provide('knowledge', new KnowledgeBase({ db, kernel, logger }));
  const memory = kernel.provide('memory', new MemoryService({ db, kernel, logger }));
  const prompts = kernel.provide('prompts', new PromptStudio({ db, adapters, router, registry, kernel, logger }));
  const observability = kernel.provide('observability', new ObservabilityService({ db, kernel, logger }));
  const codeIntel = kernel.provide('codeIntel', new CodeIntelService({ workspacePath: workspacePath || process.cwd() }));

  const coordinator = kernel.provide(
    'coordinator',
    new MultiModelCoordinator({ db, kernel, trajectory, registry, router, adapters, budget, configImporter })
  );
  const workflows = kernel.provide(
    'workflows',
    new WorkflowService({ db, coordinator, agentBridge, trajectory, logger })
  );
  const webhooks = kernel.provide('webhooks', new WebhookService(db, kernel, logger, vault));
  const tools = kernel.provide(
    'tools',
    createToolRegistry({ sandbox, checkpoints, mcp, coordinator, agentBridge, knowledge, memory })
  );
  if (typeof tools.setKnowledgeAndMemory === 'function') {
    tools.setKnowledgeAndMemory({ knowledge, memory });
  } else {
    tools.knowledge = knowledge;
    tools.memory = memory;
  }
  const engine = kernel.provide(
    'engine',
    new AgentEngine({
      db,
      kernel,
      trajectory,
      sandbox,
      checkpoints,
      contextManager,
      budget,
      registry,
      router,
      adapters,
      coordinator,
      configImporter,
      workspaceManager,
      tools,
    })
  );

  const swarmEngine = kernel.provide(
    'swarmEngine',
    new SwarmEngine({
      db,
      kernel,
      trajectory,
      budget,
      registry,
      router,
      adapters,
      engine,
      tools,
      configImporter,
      logger,
    })
  );

  const evalEngine = kernel.provide(
    'evalEngine',
    new EvalEngine({
      db,
      kernel,
      trajectory,
      registry,
      router,
      adapters,
      budget,
      engine,
      configImporter,
      logger,
    })
  );

  const scheduler = kernel.provide(
    'scheduler',
    new SchedulerService(db, kernel, async (sched) => {
      const session = engine.createSession({
        title: `[Auto] ${sched.name}`,
        rootModelId: sched.modelId,
        sandboxMode: sched.sandboxMode,
        workspacePath: workspacePath || undefined,
        planFirst: false,
      });
      return await engine.executeTask({
        sessionId: session.id,
        prompt: sched.prompt,
        workflow: 'single',
        createCheckpoint: false,
      });
    })
  );

  const securityAudit = kernel.provide(
    'securityAudit',
    new SecurityAuditService({
      workspacePath: workspacePath || process.cwd(),
      db,
      registry,
      auth: tokenService,
      mcp,
      webhooks,
      vault,
      agentBridge,
    })
  );

  loadPlugins(kernel, db);

  const activeSseStreams = new Set();
  let shuttingDown = false;
  let shutdownPromise = null;
  let requestedExitCode = null;
  let server = null;

  // Seed a rich showcase session on fresh persistent DB
  if (!skipDemoSeed && engine.listSessions().length === 0 && resolvedDbPath !== ':memory:') {
    const demo = engine.createSession({
      title: '欢迎使用：多模型协同架构示例',
      rootModelId: 'anthropic/claude-opus-4.7',
      sandboxMode: 'workspace-write',
      workspacePath: workspacePath || undefined,
      planFirst: false,
      budgetUsd: 5.0,
    });
    engine.executeTask({
      sessionId: demo.id,
      prompt: '设计一个高可用的多模型 AI Agent API 网关，并由 Gemini Flash 扫描、Codex 实现、Grok 4.7 安全审计，最终由 Claude Opus 综合汇总。',
      workflow: 'orchestrated',
      subagentModels: {
        explorer: 'google/gemini-flash',
        coder: 'openai/codex-gpt-5',
        reviewer: 'xai/grok-4.7-build',
      },
      createCheckpoint: false,
    }).catch((err) => {
      if (!shuttingDown) {
        logger.warn('seed', `Demo showcase run skipped: ${err?.message || err}`);
      }
    });
  }

  if (startScheduler) scheduler.start();

  // Best-effort non-blocking local Ollama tag sync so liveReady reflects actually pulled models
  if (typeof registry.syncOllamaModels === 'function') {
    registry.syncOllamaModels().catch(() => {});
  }
  if (typeof agentBridge.syncOllamaDefaultModel === 'function') {
    agentBridge.syncOllamaDefaultModel().catch(() => {});
  }

  const shutdown = ({ exitCode = null, graceMs = 2000 } = {}) => {
    if (exitCode !== null && Number.isInteger(exitCode)) {
      if (requestedExitCode === null || exitCode !== 0) {
        requestedExitCode = exitCode;
      }
    }
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;

    shutdownPromise = (async () => {
      // 1. Close all tracked SSE streams
      for (const stream of [...activeSseStreams]) {
        try {
          stream.close();
        } catch {
          // ignore
        }
      }
      activeSseStreams.clear();

      // 2. Abort active engine / swarm / eval runs
      try {
        for (const sessId of [...(engine.activeControllers?.keys?.() || [])]) {
          engine.abortSession(sessId);
        }
      } catch {
        // ignore
      }
      try {
        for (const swarmId of [...(swarmEngine._active?.keys?.() || [])]) {
          swarmEngine.abortSwarm(swarmId);
        }
      } catch {
        // ignore
      }
      try {
        for (const runId of [...(evalEngine._activeRuns?.keys?.() || [])]) {
          evalEngine.abortRun(runId);
        }
      } catch {
        // ignore
      }

      // 3. Stop scheduler, token cleanup timer, and MCP child processes
      try {
        await scheduler.stop();
      } catch {
        // ignore
      }
      try {
        tokenService.stop?.();
      } catch {
        // ignore
      }
      try {
        mcp.shutdownAll();
      } catch {
        // ignore
      }

      // 4. Close HTTP server gracefully with fallback force-close after graceMs
      if (server && server.listening) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          const timer = setTimeout(() => {
            server.closeAllConnections?.();
            finish();
          }, graceMs);
          timer.unref?.();

          server.close(() => {
            clearTimeout(timer);
            finish();
          });
          server.closeIdleConnections?.();
        });
      }

      // 5. Unbind observability listeners, flush logs, and close SQLite database
      try {
        observability.unbind?.();
      } catch {
        // ignore
      }
      try {
        if (typeof logger.close === 'function') logger.close();
        else logger.flushSync?.();
      } catch {
        // ignore
      }
      try {
        db.close();
      } catch {
        // ignore
      }

      if (requestedExitCode !== null && Number.isInteger(requestedExitCode)) {
        process.exit(requestedExitCode);
      }
    })();

    return shutdownPromise;
  };

  const requestShutdown = () => {
    if (typeof onShutdown === 'function') {
      return onShutdown();
    }
    return shutdown({ exitCode: null });
  };

  const services = {
    version: PLATFORM_VERSION,
    workspacePath: workspacePath || process.cwd(),
    db,
    vault,
    kernel,
    trajectory,
    sandbox,
    checkpoints,
    contextManager,
    budget,
    circuitBreaker,
    registry,
    analytics,
    router,
    adapters,
    coordinator,
    workflows,
    webhooks,
    knowledge,
    memory,
    prompts,
    observability,
    codeIntel,
    securityAudit,
    agentBridge,
    antigravity,
    engine,
    swarmEngine,
    evalEngine,
    mcp,
    tools,
    configImporter,
    workspaceManager,
    scheduler,
    logger,
    tokenService,
    activeSseStreams,
    shutdown,
    requestShutdown,
  };

  const apiHandler = createApiHandler(services);

  server = http.createServer(async (req, res) => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

      const rawHost = String(req.headers.host || `${resolvedHost}:${resolvedPort}`).trim();
      const safeHost = /^[a-zA-Z0-9._:[\]-]+$/.test(rawHost) ? rawHost : '';
      if (!safeHost) {
        sendEarlyJson(res, 400, { error: 'Invalid Host header' });
        return;
      }

      const corsConfig = parseCorsConfig();
      if (isLoopbackBindHost(resolvedHost)) {
        const allowedHostnames = buildAllowedHostnames(corsConfig.explicit);
        const reqHostname = extractHostnameFromHostHeader(safeHost);
        if (!reqHostname || !allowedHostnames.has(reqHostname)) {
          sendEarlyJson(res, 403, { error: 'Forbidden Host header' });
          return;
        }
      }

      const rawReqUrl = req.url ?? '/';
      if (typeof rawReqUrl !== 'string' || !rawReqUrl.startsWith('/') || rawReqUrl.startsWith('//') || rawReqUrl.startsWith('/\\')) {
        sendEarlyJson(res, 400, { error: 'Malformed request URL' });
        return;
      }

      let url;
      try {
        url = new URL(rawReqUrl, `http://${safeHost}`);
      } catch {
        sendEarlyJson(res, 400, { error: 'Malformed request URL' });
        return;
      }

      const normalizedSafeHost = safeHost.toLowerCase().replace(/:80$/, '');
      if (url.host.toLowerCase() !== normalizedSafeHost) {
        sendEarlyJson(res, 400, { error: 'Malformed request URL' });
        return;
      }

      const addr = server?.address?.();
      const activePort = typeof addr === 'object' && addr?.port ? addr.port : resolvedPort;
      const allowedOrigins = buildAllowedOrigins(activePort, corsConfig.explicit);

      applyCorsHeaders(req, res, url.pathname, corsConfig, allowedOrigins);

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const isV1 = url.pathname.startsWith('/v1/');
      const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
      const reqOrigin = req.headers.origin ? String(req.headers.origin).trim().replace(/\/+$/, '') : '';
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();

      if (isMutating && !(corsConfig.allowAllV1 && isV1)) {
        if ((reqOrigin && !allowedOrigins.has(reqOrigin)) || secFetchSite === 'cross-site') {
          sendEarlyJson(res, 403, { error: 'Cross-origin mutating request blocked' });
          return;
        }
      }

      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) {
        await apiHandler(req, res, url);
        return;
      }

      // Static file serving: GET/HEAD only
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD, OPTIONS' });
        res.end('Method Not Allowed');
        return;
      }

      let relPath;
      try {
        relPath = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      if (relPath.includes('\0')) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      const fullPath = path.resolve(WEB_DIR, '.' + relPath);
      const cmpWebDirBase = process.platform === 'win32' ? WEB_DIR.toLowerCase() : WEB_DIR;
      const cmpFullPath = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
      const relCheck = path.relative(cmpWebDirBase, cmpFullPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      let fileToServe = fullPath;
      let existsAsFile = false;
      try {
        const stat = await fs.promises.stat(fileToServe);
        existsAsFile = stat.isFile();
      } catch {
        existsAsFile = false;
      }

      if (!existsAsFile) {
        // Return 404 for missing paths with a file extension; SPA fallback only for extensionless routes
        if (path.extname(relPath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Not found');
          return;
        }
        fileToServe = path.join(WEB_DIR, 'index.html');
      }

      let realWebDir;
      let realFile;
      try {
        realWebDir = await fs.promises.realpath(WEB_DIR);
        realFile = await fs.promises.realpath(fileToServe);
      } catch {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Not found');
        }
        return;
      }

      const cmpRealWebDir = process.platform === 'win32' ? realWebDir.toLowerCase() : realWebDir;
      const cmpRealFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
      const realRel = path.relative(cmpRealWebDir, cmpRealFile);
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      try {
        const ext = path.extname(realFile).toLowerCase();
        const content = await fs.promises.readFile(realFile);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': STATIC_CSP,
        });
        res.end(req.method === 'HEAD' ? undefined : content);
      } catch {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end('Not found');
        }
      }
    } catch (err) {
      logger.error('http', `Unhandled request error: ${err?.message || err}`);
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      } else if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
  });

  return { server, services, shutdown };
}

export function createOmniServer(options = {}) {
  return createOmniPlatform(options);
}

// Start directly when executed via `node src/server.mjs`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const PORT = parsePort(process.env.PORT, 3880);
  const HOST = process.env.HOST || '127.0.0.1';

  let instance;
  instance = createOmniPlatform({
    port: PORT,
    host: HOST,
    onShutdown: () => instance?.shutdown({ exitCode: 0 }),
  });

  const { server, services, shutdown } = instance;

  server.on('error', (err) => {
    console.error(`HTTP server error: ${err?.message || err}`);
    shutdown({ exitCode: 1 }).catch(() => process.exit(1));
  });

  server.listen(PORT, HOST, () => {
    const bridges = services.agentBridge.detectAll().filter((b) => b.installed).map((b) => b.id);
    console.log('');
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log(`║          OmniAgent Platform (OAP) v${PLATFORM_VERSION} Ready               ║`);
    console.log('╠══════════════════════════════════════════════════════════════╣');
    console.log(`║  Desktop / Web UI : http://${HOST}:${PORT}                    ║`);
    console.log(`║  Platform REST API: http://${HOST}:${PORT}/api/v1/health      ║`);
    console.log(`║  OpenAI-Compat API: http://${HOST}:${PORT}/v1/chat/completions║`);
    console.log(`║  Reverse MCP Hub  : http://${HOST}:${PORT}/api/v1/mcp/gateway ║`);
    console.log('╚══════════════════════════════════════════════════════════════╝');
    console.log(`  Models: ${services.registry.listModels().length} | Bridges installed: [${bridges.join(', ') || 'none'}] | Vault: AES-256-GCM | FTS5: ${services.db.hasFts5 ? 'ON' : 'OFF'}`);
  });

  process.on('SIGINT', () => {
    shutdown({ exitCode: 0 }).catch(() => process.exit(1));
  });
  process.on('SIGTERM', () => {
    shutdown({ exitCode: 0 }).catch(() => process.exit(1));
  });
}
