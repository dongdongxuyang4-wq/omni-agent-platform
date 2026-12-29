import crypto from 'node:crypto';
import { registerCustomDeclarativePlugin } from '../plugins/loader.mjs';
import { exportPlatformConfig, importPlatformConfig } from '../core/backup.mjs';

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

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function createApiHandler(services) {
  const {
    db,
    kernel,
    trajectory,
    sandbox,
    checkpoints,
    workspaceManager,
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
    scheduler,
    logger,
    tokenService,
    requestShutdown,
  } = services;

  function resolveRequiredScope(pathname) {
    if (pathname.startsWith('/v1/')) return 'chat';
    if (pathname.startsWith('/api/v1/bridges')) return 'bridge';
    if (pathname.startsWith('/api/v1/tokens') || pathname.startsWith('/api/v1/system/') || pathname.startsWith('/api/v1/providers')) return 'admin';
    if (pathname.startsWith('/api/v1/workflows') || pathname.startsWith('/api/v1/sessions')) return 'orchestrate';
    return 'chat';
  }

  return async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // API Token auth enforcement (allows seamless local UI unless enforced or Bearer token is explicitly provided)
    const authHeader = req.headers.authorization || '';
    const headerKey = req.headers['x-api-key'] || '';
    const presentedToken = authHeader.replace(/^Bearer\s+/i, '').trim() || String(headerKey).trim();
    const isLocalHost = ['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress || '');
    const exempt = pathname === '/api/v1/health';

    if (!exempt && tokenService) {
      const mustVerify = Boolean(presentedToken) || (tokenService.isEnforced() && !isLocalHost) || Boolean(process.env.OMNI_API_KEY);
      if (mustVerify) {
        const check = tokenService.verify(presentedToken, resolveRequiredScope(pathname));
        if (!check.ok) {
          sendJson(res, check.status, { error: check.error });
          return true;
        }
      }
    }

    if (logger && pathname !== '/api/v1/logs' && pathname !== '/api/v1/logs/stream' && pathname !== '/api/v1/health') {
      logger.info('http', `${method} ${pathname}`);
    }

    try {
      // --- Health & Matrix & System ---
      if (pathname === '/api/v1/health' && method === 'GET') {
        const models = registry.listModels();
        const plugins = kernel.listPlugins();
        const bridges = agentBridge ? agentBridge.detectAll() : [];
        sendJson(res, 200, {
          ok: true,
          platform: 'OmniAgent Platform',
          version: '5.0.0',
          nodeVersion: process.version,
          pid: process.pid,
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

      // --- v5.0 Webhook Notifications API ---
      if (pathname === '/api/v1/webhooks' && method === 'GET') {
        sendJson(res, 200, { webhooks: webhooks.list() });
        return true;
      }
      if (pathname === '/api/v1/webhooks' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { webhook: webhooks.add(body) });
        return true;
      }
      const whTestMatch = pathname.match(/^\/api\/v1\/webhooks\/([^/]+)\/test$/);
      if (whTestMatch && method === 'POST') {
        const target = webhooks.list().find((w) => w.id === whTestMatch[1]);
        if (!target) return sendJson(res, 404, { error: 'Webhook not found' }), true;
        const results = await webhooks.dispatch('test_ping', 'OmniAgent Webhook test ping OK!', { webhookId: target.id });
        sendJson(res, 200, { ok: true, results });
        return true;
      }
      const whMatch = pathname.match(/^\/api\/v1\/webhooks\/([^/]+)$/);
      if (whMatch && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { webhook: webhooks.toggle(whMatch[1], body.enabled) });
        return true;
      }
      if (whMatch && method === 'DELETE') {
        sendJson(res, 200, webhooks.remove(whMatch[1]));
        return true;
      }

      // --- v4.5 Visual Workflows API ---
      if (pathname === '/api/v1/workflows' && method === 'GET') {
        sendJson(res, 200, { workflows: workflows.list() });
        return true;
      }
      if (pathname === '/api/v1/workflows' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { workflow: workflows.save(body) });
        return true;
      }
      const wfRunMatch = pathname.match(/^\/api\/v1\/workflows\/([^/]+)\/run$/);
      if (wfRunMatch && method === 'POST') {
        const body = await readBody(req);
        let sessId = body.sessionId;
        if (!sessId) {
          sessId = engine.createSession({ title: `Workflow: ${wfRunMatch[1]}` }).id;
        }
        sendJson(res, 200, await workflows.run(wfRunMatch[1], { sessionId: sessId, input: body.input || '' }));
        return true;
      }
      const wfMatch = pathname.match(/^\/api\/v1\/workflows\/([^/]+)$/);
      if (wfMatch && method === 'DELETE') {
        sendJson(res, 200, workflows.delete(wfMatch[1]));
        return true;
      }

      // --- v4.5 API Token Permission Management ---
      if (pathname === '/api/v1/tokens' && method === 'GET') {
        sendJson(res, 200, { enforced: tokenService.isEnforced(), tokens: tokenService.list() });
        return true;
      }
      if (pathname === '/api/v1/tokens' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, tokenService.create(body));
        return true;
      }
      if (pathname === '/api/v1/tokens/policy' && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, tokenService.setEnforced(body.enforced));
        return true;
      }
      const tokMatch = pathname.match(/^\/api\/v1\/tokens\/([^/]+)$/);
      if (tokMatch && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { token: tokenService.toggle(tokMatch[1], body.enabled) });
        return true;
      }
      if (tokMatch && method === 'DELETE') {
        sendJson(res, 200, tokenService.delete(tokMatch[1]));
        return true;
      }

      // --- v4.5 Live Logs Viewer & SSE Stream ---
      if (pathname === '/api/v1/logs' && method === 'GET') {
        sendJson(res, 200, {
          logs: logger.query({
            level: url.searchParams.get('level'),
            search: url.searchParams.get('search'),
            limit: url.searchParams.get('limit') || 200,
            sinceId: url.searchParams.get('sinceId') || 0,
          }),
        });
        return true;
      }
      if (pathname === '/api/v1/logs/export' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(logger.exportText());
        return true;
      }
      if (pathname === '/api/v1/logs' && method === 'DELETE') {
        sendJson(res, 200, logger.clear());
        return true;
      }
      if (pathname === '/api/v1/logs/stream' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        const onEntry = (entry) => res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
        logger.on('entry', onEntry);
        req.on('close', () => {
          clearInterval(ping);
          logger.off('entry', onEntry);
        });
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
        const body = await readBody(req);
        sendJson(res, 200, importPlatformConfig(body, { db, kernel, registry, mcp, configImporter, scheduler }));
        return true;
      }

      if (pathname === '/api/v1/system/shutdown' && method === 'POST') {
        sendJson(res, 200, { ok: true, message: 'OmniAgent Platform is shutting down gracefully...' });
        if (typeof requestShutdown === 'function') {
          setTimeout(() => requestShutdown(), 150);
        }
        return true;
      }

      if (pathname === '/api/v1/matrix' && method === 'GET') {
        sendJson(res, 200, { matrix: PLATFORM_MATRIX });
        return true;
      }

      // --- SSE Live Stream ---
      if (pathname === '/api/v1/stream' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, version: '2.0.0', time: new Date().toISOString() })}\n\n`);

        const onTraj = (ev) => res.write(`event: trajectory\ndata: ${JSON.stringify(ev)}\n\n`);
        const onPlugin = (ev) => res.write(`event: plugin\ndata: ${JSON.stringify(ev)}\n\n`);
        const onApproval = (ev) => res.write(`event: approval\ndata: ${JSON.stringify(ev)}\n\n`);
        const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);

        kernel.on('trajectory:event', onTraj);
        kernel.on('kernel:plugin_changed', onPlugin);
        kernel.on('approval:created', onApproval);
        kernel.on('approval:resolved', onApproval);

        req.on('close', () => {
          clearInterval(heartbeat);
          kernel.off('trajectory:event', onTraj);
          kernel.off('kernel:plugin_changed', onPlugin);
          kernel.off('approval:created', onApproval);
          kernel.off('approval:resolved', onApproval);
        });
        return true;
      }

      // --- Cross-Subscription CLI / Agent Bridge API ---
      if (pathname === '/api/v1/bridges' && method === 'GET') {
        sendJson(res, 200, { bridges: agentBridge.detectAll() });
        return true;
      }
      if (pathname === '/api/v1/bridges/reverse-configs' && method === 'GET') {
        const host = url.searchParams.get('host') || '127.0.0.1';
        const port = Number(url.searchParams.get('port') || process.env.PORT || 3880);
        sendJson(res, 200, { configs: agentBridge.generateReverseConfigs({ host, port }) });
        return true;
      }
      const bridgeInvokeMatch = pathname.match(/^\/api\/v1\/bridges\/([^/]+)\/invoke$/);
      if (bridgeInvokeMatch && method === 'POST') {
        const body = await readBody(req);
        const bridgeId = decodeURIComponent(bridgeInvokeMatch[1]);
        const result = await agentBridge.invokeBridge({
          bridgeId,
          prompt: body.prompt || '',
          workspacePath: body.workspacePath || process.cwd(),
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
        const body = await readBody(req);
        const bridge = agentBridge.configureBridge(decodeURIComponent(bridgePatchMatch[1]), body);
        sendJson(res, 200, { bridge });
        return true;
      }

      // --- OpenAI-compatible Gateway (/v1/models, /v1/chat/completions) ---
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
        const bridgeModels = (agentBridge ? agentBridge.detectAll() : []).map((b) => ({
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

      if (pathname === '/v1/chat/completions' && method === 'POST') {
        const body = await readBody(req);
        const requestedModel = body.model || 'deepseek/deepseek-v4';
        const messages = Array.isArray(body.messages) ? body.messages : [{ role: 'user', content: String(body.prompt || '') }];
        const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
        const nonSystem = messages.filter((m) => m.role !== 'system');
        const rules = configImporter.listRules();

        const resCall = await adapters.invoke({
          modelId: requestedModel,
          systemPrompt: systemMsg,
          messages: nonSystem,
          temperature: body.temperature ?? 0.2,
          maxTokens: body.max_tokens ?? 2048,
          rules,
        });

        if (body.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const id = `chatcmpl-${crypto.randomUUID().slice(0, 12)}`;
          // Chunked streaming for responsive UX
          const text = String(resCall.content || '');
          const step = Math.max(24, Math.ceil(text.length / 8));
          for (let i = 0; i < text.length; i += step) {
            const deltaText = text.slice(i, i + step);
            const chunk = {
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: resCall.modelId,
              choices: [{ index: 0, delta: { role: i === 0 ? 'assistant' : undefined, content: deltaText }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
          res.write(
            `data: ${JSON.stringify({
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: resCall.modelId,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return true;
        }

        sendJson(res, 200, {
          id: `chatcmpl-${crypto.randomUUID().slice(0, 12)}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: resCall.modelId,
          choices: [{ index: 0, message: { role: 'assistant', content: resCall.content }, finish_reason: 'stop' }],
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

      // --- Reverse MCP JSON-RPC 2.0 Gateway (lets Codex / Claude / Antigravity call OmniAgent!) ---
      if (pathname === '/api/v1/mcp/gateway' && method === 'POST') {
        const body = await readBody(req);
        const rpcId = body.id ?? null;
        if (body.method === 'initialize') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'omniagent-hub', version: '2.0.0' },
            },
          });
          return true;
        }
        if (body.method === 'tools/list') {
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
                  description: 'Directly invoke any registered API or bridge model via OmniAgent Hub.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      modelId: { type: 'string' },
                      prompt: { type: 'string' },
                    },
                    required: ['modelId', 'prompt'],
                  },
                },
                {
                  name: 'omni_list_models',
                  description: 'List all API models and local subscription bridges available in OmniAgent.',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          });
          return true;
        }
        if (body.method === 'tools/call') {
          const toolName = body.params?.name;
          const args = body.params?.arguments || {};
          let output;
          if (toolName === 'omni_invoke_bridge') {
            output = await agentBridge.invokeBridge(args);
          } else if (toolName === 'omni_call_model') {
            output = await adapters.invoke({
              modelId: args.modelId,
              messages: [{ role: 'user', content: args.prompt }],
              rules: configImporter.listRules(),
            });
          } else if (toolName === 'omni_list_models') {
            output = { apiModels: registry.listModels(), bridges: agentBridge.detectAll() };
          } else {
            sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
            return true;
          }
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            result: { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] },
          });
          return true;
        }
        sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unsupported MCP method: ${body.method}` } });
        return true;
      }

      // --- Providers & Models & Role Profiles ---
      if (pathname === '/api/v1/providers' && method === 'GET') {
        sendJson(res, 200, { providers: registry.listProviders() });
        return true;
      }
      if (pathname === '/api/v1/providers' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { provider: registry.upsertProvider(body) });
        return true;
      }
      const provTestMatch = pathname.match(/^\/api\/v1\/providers\/([^/]+)\/test$/);
      if (provTestMatch && method === 'POST') {
        const result = await registry.testProvider(decodeURIComponent(provTestMatch[1]));
        sendJson(res, 200, result);
        return true;
      }
      const provMatch = pathname.match(/^\/api\/v1\/providers\/([^/]+)$/);
      if (provMatch && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { provider: registry.upsertProvider({ ...body, id: decodeURIComponent(provMatch[1]) }) });
        return true;
      }

      if (pathname === '/api/v1/models' && method === 'GET') {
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
        const body = await readBody(req);
        sendJson(res, 201, { model: registry.upsertModel(body) });
        return true;
      }
      if (pathname === '/api/v1/router/select' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, router.selectModel(body));
        return true;
      }

      if (pathname === '/api/v1/profiles' && method === 'GET') {
        sendJson(res, 200, { profiles: registry.listProfiles() });
        return true;
      }
      const profileMatch = pathname.match(/^\/api\/v1\/profiles\/([^/]+)$/);
      if (profileMatch && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { profile: registry.updateProfile(decodeURIComponent(profileMatch[1]), body) });
        return true;
      }

      // --- Sessions & Orchestrated Execution ---
      if (pathname === '/api/v1/sessions' && method === 'GET') {
        sendJson(res, 200, { sessions: engine.listSessions() });
        return true;
      }
      if (pathname === '/api/v1/sessions' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { session: engine.createSession(body) });
        return true;
      }

      const sessMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
      if (sessMatch && method === 'GET') {
        const session = engine.getSession(sessMatch[1]);
        if (!session) return sendJson(res, 404, { error: 'Session not found' }), true;
        sendJson(res, 200, { session });
        return true;
      }
      if (sessMatch && method === 'PATCH') {
        const body = await readBody(req);
        const id = sessMatch[1];
        const existing = db.raw.prepare('SELECT id FROM sessions WHERE id = ?').get(id);
        if (!existing) return sendJson(res, 404, { error: 'Session not found' }), true;
        db.raw.prepare(`
          UPDATE sessions SET
            title = COALESCE(?, title),
            root_model_id = COALESCE(?, root_model_id),
            sandbox_mode = COALESCE(?, sandbox_mode),
            workspace_mode = COALESCE(?, workspace_mode),
            workspace_path = COALESCE(?, workspace_path),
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
          body.workspacePath ?? null,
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
        db.raw.prepare('DELETE FROM sessions WHERE id = ?').run(sessMatch[1]);
        sendJson(res, 200, { deleted: true, id: sessMatch[1] });
        return true;
      }

      const abortMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/abort$/);
      if (abortMatch && method === 'POST') {
        sendJson(res, 200, engine.abortSession(abortMatch[1]));
        return true;
      }

      const runMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/run$/);
      if (runMatch && method === 'POST') {
        const body = await readBody(req);
        const result = await engine.executeTask({ sessionId: runMatch[1], ...body });
        sendJson(res, 200, result);
        return true;
      }

      const reactMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/react$/);
      if (reactMatch && method === 'POST') {
        const body = await readBody(req);
        const sess = engine.getSession(reactMatch[1]);
        if (!sess) return sendJson(res, 404, { error: 'Session not found' }), true;
        const result = await engine.runReActLoop({
          sessionId: sess.id,
          runId: null,
          modelId: body.modelId || sess.rootModelId,
          prompt: body.prompt || '',
          workspacePath: body.workspacePath || sess.workspacePath,
          sandboxMode: body.sandboxMode || sess.sandboxMode,
          approvalPolicy: body.approvalPolicy || sess.approvalPolicy,
          maxSteps: Number(body.maxSteps || 4),
          rules: configImporter.listRules(),
        });
        sendJson(res, 200, result);
        return true;
      }

      // Workspace branch Diff preview / apply / discard
      const diffApplyMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/diff\/apply$/);
      if (diffApplyMatch && method === 'POST') {
        const row = db.raw.prepare('SELECT workspace_path, pending_diff_json, isolated_workspace FROM sessions WHERE id = ?').get(diffApplyMatch[1]);
        if (!row) return sendJson(res, 404, { error: 'Session not found' }), true;
        if (!row.pending_diff_json) return sendJson(res, 400, { error: 'No pending diff for this session' }), true;
        const diff = JSON.parse(row.pending_diff_json);
        const applied = workspaceManager.applyDiffToBase(diff, row.workspace_path);
        db.raw.prepare('UPDATE sessions SET pending_diff_json = NULL, isolated_workspace = NULL WHERE id = ?').run(diffApplyMatch[1]);
        if (row.isolated_workspace) {
          try { workspaceManager.discardBranch(row.isolated_workspace); } catch {}
        }
        trajectory.append({
          sessionId: diffApplyMatch[1],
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
        const row = db.raw.prepare('SELECT isolated_workspace FROM sessions WHERE id = ?').get(diffDiscardMatch[1]);
        if (!row) return sendJson(res, 404, { error: 'Session not found' }), true;
        if (row.isolated_workspace) {
          try { workspaceManager.discardBranch(row.isolated_workspace); } catch {}
        }
        db.raw.prepare('UPDATE sessions SET pending_diff_json = NULL, isolated_workspace = NULL WHERE id = ?').run(diffDiscardMatch[1]);
        trajectory.append({
          sessionId: diffDiscardMatch[1],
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
        const body = await readBody(req);
        const result = await engine.approvePlan(planApproveMatch[1], body);
        sendJson(res, 200, result);
        return true;
      }

      // --- Multi-Model Cross-Calling & Sub-Agent Endpoints ---
      const subagentMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/subagents$/);
      if (subagentMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, await coordinator.invokeSubagent({ sessionId: subagentMatch[1], ...body }));
        return true;
      }
      const callModelMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/call-model$/);
      if (callModelMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, await coordinator.callModel({ sessionId: callModelMatch[1], ...body }));
        return true;
      }
      const fanoutMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/fanout$/);
      if (fanoutMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, await coordinator.parallelFanout({ sessionId: fanoutMatch[1], ...body }));
        return true;
      }
      const debateMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/debate$/);
      if (debateMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, await coordinator.debateSynthesize({ sessionId: debateMatch[1], ...body }));
        return true;
      }
      const theaterMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/theater$/);
      if (theaterMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, await coordinator.runTheater({ sessionId: theaterMatch[1], ...body }));
        return true;
      }

      // Persistent Multi-Turn Messages + SSE Streaming Chat
      const msgsMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/messages$/);
      if (msgsMatch && method === 'GET') {
        const rows = db.raw
          .prepare('SELECT id, session_id, role, model_id, content, meta_json, created_at FROM run_messages WHERE session_id = ? ORDER BY id ASC LIMIT 200')
          .all(msgsMatch[1])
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
        db.raw.prepare('DELETE FROM run_messages WHERE session_id = ?').run(msgsMatch[1]);
        sendJson(res, 200, { cleared: true, sessionId: msgsMatch[1] });
        return true;
      }

      const chatStreamMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/chat-stream$/);
      if (chatStreamMatch && method === 'POST') {
        const sessionId = chatStreamMatch[1];
        const body = await readBody(req);
        const sess = engine.getSession(sessionId);
        if (!sess) return sendJson(res, 404, { error: 'Session not found' }), true;
        const userText = String(body.content || body.prompt || '').trim();
        if (!userText) return sendJson(res, 400, { error: 'Message content is required' }), true;
        const modelId = body.modelId || sess.rootModelId;
        const now = new Date().toISOString();

        // Persist user message
        db.raw.prepare('INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(sessionId, 'user', null, userText, '{}', now);

        const history = db.raw
          .prepare('SELECT role, content FROM run_messages WHERE session_id = ? ORDER BY id ASC LIMIT 40')
          .all(sessionId);

        const rules = configImporter.listRules();
        const reply = await adapters.invoke({
          modelId,
          systemPrompt: sess.systemPrompt || 'You are a helpful, accurate multi-model AI assistant inside OmniAgent Hub.',
          messages: history,
          rules,
          sessionId,
          workspacePath: sess.workspacePath,
          sandboxMode: sess.sandboxMode,
        });

        const meta = { mode: reply.mode, cacheHitRate: reply.cacheHitRate, costUsd: reply.costUsd, durationMs: reply.durationMs, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens };
        db.raw.prepare('INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(sessionId, 'assistant', reply.modelId, reply.content, JSON.stringify(meta), new Date().toISOString());

        trajectory.append({
          sessionId,
          eventType: 'chat_turn',
          modelId: reply.modelId,
          actor: reply.modelId,
          summary: `Multi-turn chat reply (${reply.mode}, ${reply.cacheHitRate}% cache, $${reply.costUsd.toFixed(5)})`,
          payload: { userPreview: userText.slice(0, 80), replyPreview: reply.content.slice(0, 120) },
          inputTokens: reply.inputTokens,
          outputTokens: reply.outputTokens,
          cachedTokens: reply.cachedTokens,
          costUsd: reply.costUsd,
        });

        // Stream tokens progressively over SSE
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: meta\ndata: ${JSON.stringify({ modelId: reply.modelId, ...meta })}\n\n`);
        const text = String(reply.content || '');
        const chunkSize = Math.max(8, Math.ceil(text.length / 22));
        for (let i = 0; i < text.length; i += chunkSize) {
          res.write(`event: delta\ndata: ${JSON.stringify({ text: text.slice(i, i + chunkSize) })}\n\n`);
        }
        res.write(`event: done\ndata: ${JSON.stringify({ ok: true, modelId: reply.modelId, ...meta })}\n\n`);
        res.end();
        return true;
      }

      const handoffMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/handoff$/);
      if (handoffMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, await coordinator.handoff({ sessionId: handoffMatch[1], ...body }));
        return true;
      }

      // --- Trajectory / Fork / Replay ---
      const trajMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/trajectory$/);
      if (trajMatch && method === 'GET') {
        const events = trajectory.list(trajMatch[1], {
          eventType: url.searchParams.get('eventType'),
          search: url.searchParams.get('search'),
          limit: url.searchParams.get('limit') || 500,
          sinceId: url.searchParams.get('sinceId') || 0,
        });
        sendJson(res, 200, { events });
        return true;
      }
      const replayMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/replay$/);
      if (replayMatch && method === 'GET') {
        sendJson(res, 200, trajectory.getReplayBundle(replayMatch[1]));
        return true;
      }
      const forkMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/fork$/);
      if (forkMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, trajectory.forkSession(forkMatch[1], body.eventId || null, body));
        return true;
      }

      // --- Checkpoints & Instant Rewind ---
      const ckptListMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/checkpoints$/);
      if (ckptListMatch && method === 'GET') {
        sendJson(res, 200, { checkpoints: checkpoints.list(ckptListMatch[1]) });
        return true;
      }
      if (ckptListMatch && method === 'POST') {
        const body = await readBody(req);
        const s = engine.getSession(ckptListMatch[1]);
        if (!s) return sendJson(res, 404, { error: 'Session not found' }), true;
        const record = checkpoints.capture({
          sessionId: s.id,
          label: body.label || `manual-${Date.now().toString().slice(-5)}`,
          description: body.description || '',
          workspacePath: body.workspacePath || s.workspacePath,
        });
        sendJson(res, 201, { checkpoint: record });
        return true;
      }
      const ckptRestoreMatch = pathname.match(/^\/api\/v1\/checkpoints\/([^/]+)\/restore$/);
      if (ckptRestoreMatch && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, checkpoints.restore(ckptRestoreMatch[1], { dryRun: Boolean(body.dryRun) }));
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
        const body = await readBody(req);
        sendJson(res, 200, { approval: sandbox.resolveApproval(apprMatch[1], body) });
        return true;
      }
      if (pathname === '/api/v1/tools' && method === 'GET') {
        sendJson(res, 200, { tools: tools.list() });
        return true;
      }
      if (pathname === '/api/v1/tools/execute' && method === 'POST') {
        const body = await readBody(req);
        const session = body.sessionId ? engine.getSession(body.sessionId) : null;
        const resTool = await tools.execute(body.toolName, body.args || {}, {
          kernel,
          sessionId: session?.id || null,
          runId: body.runId || null,
          modelId: body.modelId || session?.rootModelId || 'system',
          workspacePath: body.workspacePath || session?.workspacePath || process.cwd(),
          sandboxMode: body.sandboxMode || session?.sandboxMode || 'workspace-write',
          approvalPolicy: body.approvalPolicy || session?.approvalPolicy || 'balanced',
          approvalGranted: Boolean(body.approvalGranted),
        });
        sendJson(res, 200, { result: resTool });
        return true;
      }

      // --- Plugins ---
      if (pathname === '/api/v1/plugins' && method === 'GET') {
        sendJson(res, 200, { plugins: kernel.listPlugins() });
        return true;
      }
      if (pathname === '/api/v1/plugins' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { plugin: registerCustomDeclarativePlugin(kernel, body) });
        return true;
      }
      const pluginMatch = pathname.match(/^\/api\/v1\/plugins\/([^/]+)$/);
      if (pluginMatch && method === 'PATCH') {
        const body = await readBody(req);
        const id = decodeURIComponent(pluginMatch[1]);
        let plugin;
        if (body.enabled !== undefined) plugin = kernel.setPluginEnabled(id, body.enabled);
        if (body.config) plugin = kernel.updatePluginConfig(id, body.config);
        sendJson(res, 200, { plugin });
        return true;
      }

      // --- MCP Servers ---
      if (pathname === '/api/v1/mcp' && method === 'GET') {
        sendJson(res, 200, { servers: mcp.list() });
        return true;
      }
      if (pathname === '/api/v1/mcp' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { server: mcp.register(body) });
        return true;
      }
      const mcpProbeMatch = pathname.match(/^\/api\/v1\/mcp\/([^/]+)\/probe$/);
      if (mcpProbeMatch && method === 'POST') {
        sendJson(res, 200, await mcp.probe(decodeURIComponent(mcpProbeMatch[1])));
        return true;
      }
      const mcpMatch = pathname.match(/^\/api\/v1\/mcp\/([^/]+)$/);
      if (mcpMatch && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { server: mcp.toggle(decodeURIComponent(mcpMatch[1]), body.enabled) });
        return true;
      }
      if (mcpMatch && method === 'DELETE') {
        sendJson(res, 200, mcp.delete(decodeURIComponent(mcpMatch[1])));
        return true;
      }

      // --- Unified Config Importer & Rules ---
      if (pathname === '/api/v1/rules' && method === 'GET') {
        sendJson(res, 200, { rules: configImporter.listRules() });
        return true;
      }
      if (pathname === '/api/v1/import/directory' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 200, configImporter.importFromDirectory(body.directory || process.cwd()));
        return true;
      }
      if (pathname === '/api/v1/import/raw' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, configImporter.importRaw(body));
        return true;
      }
      const ruleMatch = pathname.match(/^\/api\/v1\/rules\/([^/]+)$/);
      if (ruleMatch && method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { rule: configImporter.toggleRule(ruleMatch[1], body.enabled) });
        return true;
      }
      if (ruleMatch && method === 'DELETE') {
        sendJson(res, 200, configImporter.deleteRule(ruleMatch[1]));
        return true;
      }

      // --- Background Scheduler ---
      if (pathname === '/api/v1/schedules' && method === 'GET') {
        sendJson(res, 200, { schedules: scheduler.list() });
        return true;
      }
      if (pathname === '/api/v1/schedules' && method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { schedule: scheduler.create(body) });
        return true;
      }
      const schedRunMatch = pathname.match(/^\/api\/v1\/schedules\/([^/]+)\/run$/);
      if (schedRunMatch && method === 'POST') {
        sendJson(res, 200, await scheduler.runNow(schedRunMatch[1]));
        return true;
      }
      const schedMatch = pathname.match(/^\/api\/v1\/schedules\/([^/]+)$/);
      if (schedMatch && method === 'DELETE') {
        sendJson(res, 200, scheduler.delete(schedMatch[1]));
        return true;
      }

      sendJson(res, 404, { error: `API route not found: ${method} ${pathname}` });
      return true;
    } catch (err) {
      kernel.emit('kernel:error', { path: pathname, method, error: err.message });
      sendJson(res, 400, { error: err.message });
      return true;
    }
  };
}
