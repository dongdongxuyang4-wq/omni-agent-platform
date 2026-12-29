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
import { loadPlugins } from './plugins/loader.mjs';
import { ModelRegistry } from './models/registry.mjs';
import { ModelAdapterService } from './models/adapters.mjs';
import { ModelRouter } from './models/router.mjs';
import { McpRegistry } from './orchestration/mcp-client.mjs';
import { MultiModelCoordinator } from './orchestration/coordinator.mjs';
import { AgentBridgeService } from './orchestration/agent-bridge.mjs';
import { createToolRegistry } from './orchestration/tools.mjs';
import { AgentEngine } from './orchestration/agent-engine.mjs';
import { createApiHandler } from './api/routes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(PROJECT_ROOT, 'web');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function createOmniPlatform({ dbPath = null, startScheduler = true, onShutdown = null } = {}) {
  // Load .env from project root automatically (zero dependencies)
  loadDotEnv(path.join(PROJECT_ROOT, '.env'));

  const db = createDatabase(dbPath);
  const vault = createSecretVault({ dataDir: db.dataDir });
  const logger = new LiveLogger({
    logFile: db.dataDir ? path.join(db.dataDir, 'omni-runtime.log') : null,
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

  const registry = kernel.provide('registry', new ModelRegistry(db, vault));
  const analytics = kernel.provide('analytics', new AnalyticsService(db, registry));
  const router = kernel.provide('router', new ModelRouter(registry));
  const agentBridge = kernel.provide('agentBridge', new AgentBridgeService({ db, kernel, trajectory }));
  const adapters = kernel.provide('adapters', new ModelAdapterService(registry, contextManager, budget, agentBridge));
  const mcp = kernel.provide('mcp', new McpRegistry(db, kernel));

  const coordinator = kernel.provide(
    'coordinator',
    new MultiModelCoordinator({ db, kernel, trajectory, registry, router, adapters, budget, configImporter })
  );
  const workflows = kernel.provide(
    'workflows',
    new WorkflowService({ db, coordinator, agentBridge, trajectory, logger })
  );
  const webhooks = kernel.provide('webhooks', new WebhookService(db, kernel, logger));
  const tools = kernel.provide(
    'tools',
    createToolRegistry({ sandbox, checkpoints, mcp, coordinator, agentBridge })
  );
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

  const scheduler = kernel.provide(
    'scheduler',
    new SchedulerService(db, kernel, async (sched) => {
      const session = engine.createSession({
        title: `[Auto] ${sched.name}`,
        rootModelId: sched.modelId,
        sandboxMode: sched.sandboxMode,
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

  loadPlugins(kernel, db);

  // Seed a rich showcase session on fresh persistent DB
  if (engine.listSessions().length === 0 && dbPath !== ':memory:') {
    const demo = engine.createSession({
      title: '欢迎使用：多模型协同架构示例',
      rootModelId: 'anthropic/claude-opus-4.7',
      sandboxMode: 'workspace-write',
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
    }).catch(() => {});
  }

  if (startScheduler) scheduler.start();

  let server;
  const requestShutdown = () => {
    if (typeof onShutdown === 'function') {
      onShutdown();
      return;
    }
    scheduler.stop();
    mcp.shutdownAll();
    if (server) {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 2000).unref();
    }
  };

  const services = {
    db,
    vault,
    kernel,
    trajectory,
    sandbox,
    checkpoints,
    contextManager,
    budget,
    registry,
    analytics,
    router,
    adapters,
    coordinator,
    workflows,
    webhooks,
    agentBridge,
    engine,
    mcp,
    tools,
    configImporter,
    workspaceManager,
    scheduler,
    logger,
    tokenService,
    requestShutdown,
  };

  const apiHandler = createApiHandler(services);

  server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) {
      await apiHandler(req, res, url);
      return;
    }

    let relPath = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const fullPath = path.resolve(WEB_DIR, '.' + relPath);
    if (!fullPath.startsWith(WEB_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let fileToServe = fullPath;
    if (!fs.existsSync(fileToServe) || fs.statSync(fileToServe).isDirectory()) {
      fileToServe = path.join(WEB_DIR, 'index.html');
    }

    try {
      const ext = path.extname(fileToServe).toLowerCase();
      const content = fs.readFileSync(fileToServe);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  return { server, services };
}

// Start directly when executed via `node src/server.mjs`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const PORT = Number(process.env.PORT || 3880);
  const HOST = process.env.HOST || '127.0.0.1';
  const { server, services } = createOmniPlatform();

  server.listen(PORT, HOST, () => {
    const bridges = services.agentBridge.detectAll().filter((b) => b.installed).map((b) => b.id);
    console.log('');
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log('║          OmniAgent Platform (OAP) v5.0.0 Ready               ║');
    console.log('╠══════════════════════════════════════════════════════════════╣');
    console.log(`║  Desktop / Web UI : http://${HOST}:${PORT}                    ║`);
    console.log(`║  Platform REST API: http://${HOST}:${PORT}/api/v1/health      ║`);
    console.log(`║  OpenAI-Compat API: http://${HOST}:${PORT}/v1/chat/completions║`);
    console.log(`║  Reverse MCP Hub  : http://${HOST}:${PORT}/api/v1/mcp/gateway ║`);
    console.log('╚══════════════════════════════════════════════════════════════╝');
    console.log(`  Models: ${services.registry.listModels().length} | Bridges installed: [${bridges.join(', ') || 'none'}] | Vault: AES-256-GCM`);
  });

  const graceful = () => {
    services.scheduler.stop();
    services.mcp.shutdownAll();
    server.close(() => {
      services.db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', graceful);
  process.on('SIGTERM', graceful);
}
