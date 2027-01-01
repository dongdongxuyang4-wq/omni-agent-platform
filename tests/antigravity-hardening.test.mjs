import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createOmniPlatform } from '../src/server.mjs';
import { AntigravityService, normalizeLsAddress } from '../src/orchestration/antigravity-client.mjs';
import { resolveBridgeDef } from '../src/orchestration/agent-bridge.mjs';
import { PLATFORM_VERSION } from '../src/core/version.mjs';

function startMockConversationService() {
  const store = new Map();
  let lastHeaders = null;
  let seq = 1;
  const server = http.createServer(async (req, res) => {
    lastHeaders = req.headers;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.headers['connect-protocol-version'] !== '1' || req.headers['x-antigravity-csrf-token'] !== 'mock-csrf-secret-token-12345') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'permission_denied', message: `invalid csrf token ${req.headers['x-antigravity-csrf-token'] || ''}` }));
      return;
    }

    const method = req.url.split('/').pop();
    const reply = (data) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (method === 'ListConversations') {
      const list = [...store.values()].filter((c) => body.includeArchived || !c.annotations?.archived);
      return reply({ conversations: list.slice(0, body.pageSize || 20), nextPageToken: '' });
    }
    if (method === 'CreateConversation') {
      const id = `conv_${seq++}`;
      const conv = {
        id,
        metadata: { projectId: body.projectId || 'outside-of-project', tags: body.tags || [] },
        annotations: { title: body.title || '', archived: false, pinned: false, starred: false },
        state: { summary: body.prompt?.[0]?.text?.slice(0, 40) || '', runState: 'RUN_STATE_RUNNING' },
      };
      store.set(id, conv);
      return reply({ conversation: conv });
    }
    if (method === 'GetConversation') {
      const conv = store.get(body.conversationId);
      if (!conv) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'Conversation not found' }));
        return;
      }
      return reply({ conversation: conv });
    }
    if (method === 'UpdateConversation') {
      const conv = store.get(body.conversationId);
      if (!conv) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'Conversation not found' }));
        return;
      }
      conv.annotations = { ...conv.annotations, ...(body.annotations || {}) };
      return reply({ conversation: conv });
    }
    if (method === 'DeleteConversation') {
      store.delete(body.conversationId);
      return reply({});
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unknown method: ${method}` }));
  });
  return { server, getLastHeaders: () => lastHeaders };
}

test('AntigravityService: SSRF guard, CSRF redaction, and full Connect HTTP+JSON CRUD lifecycle', async () => {
  assert.throws(() => normalizeLsAddress('evil.example.com:8080'), /loopback/i);
  assert.throws(() => normalizeLsAddress('http://user:pass@127.0.0.1:8080'), /credentials/i);
  assert.throws(() => normalizeLsAddress('http://127.0.0.1:8080/badpath'), /path/i);
  const okAddr = normalizeLsAddress('127.0.0.1:51234');
  assert.equal(okAddr.origin, 'http://127.0.0.1:51234');

  const mock = startMockConversationService();
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const lsAddress = `127.0.0.1:${mock.server.address().port}`;

  const { server, services, shutdown } = createOmniPlatform({
    dbPath: ':memory:',
    startScheduler: false,
    skipDemoSeed: true,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Configure via HTTP API (admin) — CSRF token encrypted in vault and never returned
    const cfgRes = await fetch(`${base}/api/v1/antigravity/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lsAddress, csrfToken: 'mock-csrf-secret-token-12345', defaultModel: 'pro' }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.ok(!cfgText.includes('mock-csrf-secret-token-12345'), 'CSRF token must never appear in response');
    const cfgJson = JSON.parse(cfgText);
    assert.equal(cfgJson.antigravity.configured, true);
    assert.equal(cfgJson.antigravity.hasCsrfToken, true);
    assert.equal(cfgJson.antigravity.defaultModel, 'pro');

    // Status probe
    const probe = await fetch(`${base}/api/v1/antigravity/status?probe=1`).then((r) => r.json());
    assert.equal(probe.antigravity.probe.ok, true);

    // Bridge status reflects Connect HTTP readiness
    const br = services.agentBridge.getBridgeStatus('antigravity');
    assert.equal(br.installed, true);
    assert.equal(br.connectReady, true);

    // CRUD lifecycle via REST API
    const created = await fetch(`${base}/api/v1/antigravity/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test Conv', prompt: 'Hello Antigravity', tags: ['test'] }),
    });
    assert.equal(created.status, 201);
    const convId = (await created.json()).conversation.id;
    assert.ok(convId);

    const listed = await fetch(`${base}/api/v1/antigravity/conversations?pageSize=10`).then((r) => r.json());
    assert.ok(listed.conversations.some((c) => c.id === convId));

    const got = await fetch(`${base}/api/v1/antigravity/conversations/${convId}`).then((r) => r.json());
    assert.equal(got.conversation.id, convId);

    const updated = await fetch(`${base}/api/v1/antigravity/conversations/${convId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ annotations: { title: 'Updated Title', pinned: true } }),
    }).then((r) => r.json());
    assert.equal(updated.conversation.annotations.title, 'Updated Title');
    assert.equal(updated.conversation.annotations.pinned, true);

    // Invoke via /api/v1/antigravity/invoke routes to Connect HTTP
    const inv = await fetch(`${base}/api/v1/antigravity/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Run audit', caller: 'codex' }),
    }).then((r) => r.json());
    assert.equal(inv.ok, true);
    assert.equal(inv.mode, 'connect-http');
    assert.ok(inv.conversationId);

    // Delete requires admin; test RBAC first with bridge-only token
    const { token: bridgeToken } = services.tokenService.create({ name: 'AgBridgeOnly', scopes: ['chat', 'bridge'], rpmLimit: 100 });
    const deniedDel = await fetch(`${base}/api/v1/antigravity/conversations/${convId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${bridgeToken}` },
    });
    assert.equal(deniedDel.status, 403);

    const delOk = await fetch(`${base}/api/v1/antigravity/conversations/${convId}`, { method: 'DELETE' });
    assert.equal(delOk.status, 200);

    // Bad CSRF token must be redacted in error text
    const badSvc = new AntigravityService();
    badSvc.configure({ lsAddress, csrfToken: 'wrong-token-value-99999' });
    await assert.rejects(
      () => badSvc.listConversations(),
      (err) =>
        !String(err.message).includes('wrong-token-value-99999') &&
        String(err.message).includes('[REDACTED:csrf_token]') &&
        /HTTP 403/.test(err.message)
    );
  } finally {
    await shutdown({ exitCode: null });
    mock.server.close();
  }
});

test('Bridge aliases, multi-turn history preservation, TOML arrays, and RBAC hardening', async () => {
  assert.equal(resolveBridgeDef('bridge/antigravity')?.id, 'antigravity');
  assert.equal(resolveBridgeDef('bridge/codex')?.id, 'codex');
  assert.equal(resolveBridgeDef('bridge/claude')?.id, 'claude');
  assert.equal(resolveBridgeDef('bridge/dsh')?.id, 'deepseek-harness');
  assert.equal(resolveBridgeDef('bridge/grok')?.id, 'grok-build');
  assert.equal(resolveBridgeDef('bridge/ollama')?.id, 'ollama');
  assert.equal(PLATFORM_VERSION, '7.0.0');

  const { server, services, shutdown } = createOmniPlatform({
    dbPath: ':memory:',
    startScheduler: false,
    skipDemoSeed: true,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. TOML array & escaped string parsing
    const imp = services.configImporter.importRaw({
      sourceType: 'grok-toml',
      name: 'codex-like.toml',
      content: '[mcp_servers.omni]\ncommand = "node"\nargs = ["bin/omni-mcp.mjs", "--flag"] # comment\nenabled = true\n',
    });
    assert.deepEqual(imp.parsed['mcp_servers.omni'].args, ['bin/omni-mcp.mjs', '--flag']);
    assert.equal(imp.parsed['mcp_servers.omni'].enabled, true);

    // 2. Adapters preserve systemPrompt & multi-turn history for bridge/* and throw on res.ok=false
    let capturedPrompt = null;
    const orig = services.agentBridge.invokeBridge.bind(services.agentBridge);
    services.agentBridge.invokeBridge = async (opts) => {
      capturedPrompt = opts.prompt;
      return { ok: true, mode: 'mock', content: 'ok', durationMs: 1 };
    };
    const brRes = await services.adapters.invoke({
      modelId: 'bridge/antigravity',
      systemPrompt: 'SYS_KEEP_ME',
      messages: [
        { role: 'user', content: 'TURN_ONE' },
        { role: 'assistant', content: 'ACK_ONE' },
        { role: 'user', content: 'TURN_TWO' },
      ],
    });
    assert.equal(brRes.modelId, 'bridge/antigravity-agy');
    assert.ok(capturedPrompt.includes('SYS_KEEP_ME'));
    assert.ok(capturedPrompt.includes('TURN_ONE'));
    assert.ok(capturedPrompt.includes('TURN_TWO'));

    services.agentBridge.invokeBridge = async () => ({
      ok: false,
      mode: 'cli-error',
      content: 'boom',
      error: 'CLI exited 2',
      durationMs: 5,
    });
    await assert.rejects(
      () => services.adapters.invoke({ modelId: 'bridge/claude', messages: [{ role: 'user', content: 'hi' }] }),
      /CLI exited 2/
    );
    services.agentBridge.invokeBridge = orig;

    // 3. RBAC checks on MCP gateway & session PATCH/handoff
    const { token: chatTok } = services.tokenService.create({ name: 'ChatOnlyH', scopes: ['chat'], rpmLimit: 100 });
    const { token: bridgeTok } = services.tokenService.create({ name: 'BridgeOnlyH', scopes: ['chat', 'bridge'], rpmLimit: 100 });
    const { token: orchTok } = services.tokenService.create({ name: 'OrchOnlyH', scopes: ['chat', 'orchestrate'], rpmLimit: 100 });

    const rpc = (body, tok) =>
      fetch(`${base}/api/v1/mcp/gateway`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify(body),
      }).then((r) => r.json());

    const secDenied = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'omni_security_audit', arguments: {} } }, chatTok);
    assert.equal(secDenied.error?.code, -32003);

    const ragIdxDenied = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'omni_rag_index', arguments: {} } }, chatTok);
    assert.equal(ragIdxDenied.error?.code, -32003);

    const agConvDenied = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'omni_antigravity_conversations', arguments: { action: 'list' } } }, chatTok);
    assert.equal(agConvDenied.error?.code, -32003);

    const brFullDenied = await rpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'omni_invoke_bridge', arguments: { bridgeId: 'grok-build', prompt: 'x', sandboxMode: 'full-access' } },
    }, bridgeTok);
    assert.equal(brFullDenied.error?.code, -32003);

    const brWsEscape = await rpc({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'omni_invoke_bridge', arguments: { bridgeId: 'grok-build', prompt: 'x', workspacePath: path.resolve(process.cwd(), '..') } },
    }, bridgeTok);
    assert.equal(brWsEscape.error?.code, -32003);

    // `model` alias accepted by omni_call_model
    const aliasCall = await rpc({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'omni_call_model', arguments: { model: 'deepseek/deepseek-v4', prompt: 'hello', maxTokens: 64 } },
    }, chatTok);
    assert.ok(!aliasCall.error && !aliasCall.result?.isError);

    // Session PATCH & handoff enforce bridge scope AND handoff supports bridge/*
    const sess = services.engine.createSession({ title: 'BridgeHandoffTest', rootModelId: 'deepseek/deepseek-v4' });
    const patchDenied = await fetch(`${base}/api/v1/sessions/${sess.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orchTok}` },
      body: JSON.stringify({ rootModelId: 'bridge/codex-cli' }),
    });
    assert.equal(patchDenied.status, 403);

    const handoffDenied = await fetch(`${base}/api/v1/sessions/${sess.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orchTok}` },
      body: JSON.stringify({ toModelId: 'bridge/codex-cli', reason: 'test' }),
    });
    assert.equal(handoffDenied.status, 403);

    const handoffOk = await fetch(`${base}/api/v1/sessions/${sess.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toModelId: 'bridge/antigravity', reason: 'switch to antigravity' }),
    });
    assert.equal(handoffOk.status, 200);
    const handoffData = await handoffOk.json();
    assert.equal(handoffData.toModelId, 'bridge/antigravity-agy');

    // Antigravity Gemini 4 models exist in registry
    const googleIds = services.registry.listModels().filter((m) => m.providerId === 'google').map((m) => m.id);
    assert.ok(googleIds.includes('google/gemini-4-neon'));
    assert.ok(googleIds.includes('google/gemini-4-carbon'));
    assert.ok(googleIds.includes('google/gemini-4-hydrogen'));
  } finally {
    await shutdown({ exitCode: null });
  }
});
