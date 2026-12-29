import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createOmniPlatform } from '../src/server.mjs';

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-agent-test-'));
  fs.writeFileSync(path.join(dir, 'hello.js'), 'export const greet = () => "v1";\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Project Rules\nAlways write unit tests.\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Codex Rules\nPrefer minimal diffs.\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, '.mcp.json'),
    JSON.stringify({ mcpServers: { demo: { url: 'http://127.0.0.1:9999/mcp' } } }),
    'utf8'
  );
  return dir;
}

test('OmniAgent multi-model orchestration with explicit sub-agent models', async () => {
  const ws = makeTempWorkspace();
  const { services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });

  try {
    const session = services.engine.createSession({
      title: 'Test Orchestration',
      rootModelId: 'anthropic/claude-opus-4.7',
      workspacePath: ws,
      sandboxMode: 'workspace-write',
      budgetUsd: 5.0,
    });

    const res = await services.engine.executeTask({
      sessionId: session.id,
      prompt: '实现并审查缓存网关模块',
      workflow: 'orchestrated',
      subagentModels: {
        explorer: 'google/gemini-flash',
        coder: 'openai/codex-gpt-5',
        reviewer: 'xai/grok-4.7-build',
      },
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.output.rootModelId, 'anthropic/claude-opus-4.7');
    const usedModels = new Set(res.output.subagents.map((s) => s.modelId));
    assert.ok(usedModels.has('google/gemini-flash'));
    assert.ok(usedModels.has('openai/codex-gpt-5'));
    assert.ok(usedModels.has('xai/grok-4.7-build'));
    assert.ok(res.output.artifactContent.includes('Multi-Model Orchestration Report'));
    assert.ok(res.session.runs.length >= 4);
    assert.ok(res.checkpoint && res.checkpoint.fileCount >= 3);
  } finally {
    services.db.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Direct model-to-model call, debate synthesis, and live handoff', async () => {
  const { services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  try {
    const session = services.engine.createSession({
      title: 'Cross-Model Test',
      rootModelId: 'anthropic/claude-sonnet-4.6',
    });

    const peer = await services.coordinator.callModel({
      sessionId: session.id,
      callerModelId: 'anthropic/claude-sonnet-4.6',
      targetModelId: 'deepseek/deepseek-v4-reasoner',
      prompt: 'Trace a deadlock scenario',
      role: 'debugger',
    });
    assert.equal(peer.modelId, 'deepseek/deepseek-v4-reasoner');
    assert.ok(peer.content.includes('DeepSeek V4 Reasoner'));

    const debate = await services.coordinator.debateSynthesize({
      sessionId: session.id,
      question: 'SQLite vs Postgres for local agent trajectory store?',
      models: ['openai/codex-gpt-5', 'xai/grok-4.7-build'],
      judgeModelId: 'google/gemini-pro',
    });
    assert.equal(debate.participants.length, 2);
    assert.equal(debate.verdict.modelId, 'google/gemini-pro');

    const handoff = await services.coordinator.handoff({
      sessionId: session.id,
      fromModelId: 'anthropic/claude-sonnet-4.6',
      toModelId: 'ollama/qwen3-coder-local',
      reason: 'Switch to offline private model',
    });
    assert.equal(handoff.toModelId, 'ollama/qwen3-coder-local');
    const updated = services.engine.getSession(session.id);
    assert.equal(updated.rootModelId, 'ollama/qwen3-coder-local');
  } finally {
    services.db.close();
  }
});

test('Plan-First approval workflow (Grok Build strength)', async () => {
  const { services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  try {
    const session = services.engine.createSession({
      title: 'Plan First Session',
      rootModelId: 'xai/grok-4.7-build',
      planFirst: true,
    });

    const proposed = await services.engine.executeTask({
      sessionId: session.id,
      prompt: '重构插件加载器',
      subagentModels: { coder: 'deepseek/deepseek-v4' },
    });
    assert.equal(proposed.status, 'awaiting_plan');
    assert.equal(proposed.plan.steps.length, 4);
    assert.equal(proposed.plan.steps[1].modelId, 'deepseek/deepseek-v4');

    const executed = await services.engine.approvePlan(session.id, { approved: true, comment: 'LGTM' });
    assert.equal(executed.status, 'completed');
  } finally {
    services.db.close();
  }
});

test('Sandbox policy blocks read-only writes and path traversal', () => {
  const { services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  try {
    const ro = services.sandbox.evaluate({
      sandboxMode: 'read-only',
      approvalPolicy: 'autopilot',
      toolName: 'write_file',
      args: { path: 'a.js', content: 'x' },
      workspacePath: '/tmp/ws',
    });
    assert.equal(ro.allowed, false);

    const traversal = services.sandbox.evaluate({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'balanced',
      toolName: 'write_file',
      args: { path: '../../etc/passwd', content: 'bad' },
      workspacePath: '/tmp/ws',
    });
    assert.equal(traversal.allowed, false);

    const risky = services.sandbox.evaluate({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'balanced',
      toolName: 'run_shell',
      args: { command: 'rm -rf /important' },
      workspacePath: '/tmp/ws',
    });
    assert.equal(risky.needsApproval, true);
    assert.equal(risky.riskLevel, 'high');

    const safeEdit = services.sandbox.evaluate({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'balanced',
      toolName: 'edit_file',
      args: { path: 'src/index.js', target: 'a', replacement: 'b' },
      workspacePath: '/tmp/ws',
    });
    assert.equal(safeEdit.allowed, true);
    assert.equal(safeEdit.needsApproval, false);
  } finally {
    services.db.close();
  }
});

test('Checkpoint capture & instant rewind restores mutated files', () => {
  const ws = makeTempWorkspace();
  const { services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  try {
    const session = services.engine.createSession({ title: 'Ckpt Test', workspacePath: ws });
    const ckpt = services.checkpoints.capture({ sessionId: session.id, label: 'baseline', workspacePath: ws });
    fs.writeFileSync(path.join(ws, 'hello.js'), 'export const greet = () => "broken";\n', 'utf8');

    const restored = services.checkpoints.restore(ckpt.id);
    assert.ok(restored.restoredFiles.includes('hello.js'));
    assert.equal(fs.readFileSync(path.join(ws, 'hello.js'), 'utf8'), 'export const greet = () => "v1";\n');
  } finally {
    services.db.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Trajectory fork, plugin hot-swap, and unified config importer', async () => {
  const ws = makeTempWorkspace();
  const { services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  try {
    const imported = services.configImporter.importFromDirectory(ws);
    assert.ok(imported.importedRules.length >= 2);
    assert.equal(imported.importedMcp.length, 1);

    const session = services.engine.createSession({ title: 'Fork Source' });
    const ev = services.trajectory.append({
      sessionId: session.id,
      eventType: 'note',
      actor: 'user',
      summary: 'Decision checkpoint',
    });
    const forked = services.trajectory.forkSession(session.id, ev.id, { newModelId: 'deepseek/deepseek-v4-reasoner' });
    assert.equal(forked.rootModelId, 'deepseek/deepseek-v4-reasoner');
    assert.ok(forked.copiedEvents >= 1);

    const toggled = services.kernel.setPluginEnabled('builtin.code-review', false);
    assert.equal(toggled.enabled, false);
    const reenabled = services.kernel.setPluginEnabled('builtin.code-review', true);
    assert.equal(reenabled.enabled, true);

    // Budget hard cap prevents runaway spend
    const broke = services.engine.createSession({ title: 'Low Budget', budgetUsd: 0.0001 });
    services.db.raw.prepare('UPDATE sessions SET spent_usd = 0.05 WHERE id = ?').run(broke.id);
    await assert.rejects(
      () => services.coordinator.callModel({ sessionId: broke.id, targetModelId: 'anthropic/claude-opus-4.7', prompt: 'hi' }),
      /budget exceeded/i
    );
  } finally {
    services.db.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('HTTP server serves OpenAI-compatible API and control plane endpoints', async () => {
  const { server, services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/api/v1/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.ok(health.counts.models >= 10);

    const models = await fetch(`${base}/v1/models`).then((r) => r.json());
    assert.equal(models.object, 'list');
    assert.ok(models.data.length >= 10);

    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek/deepseek-v4',
        messages: [{ role: 'user', content: 'Hello gateway!' }],
      }),
    }).then((r) => r.json());
    assert.equal(chat.model, 'deepseek/deepseek-v4');
    assert.ok(chat.choices[0].message.content.includes('DeepSeek V4'));
  } finally {
    server.close();
    services.db.close();
  }
});

test('v2.0: AES-256-GCM vault, cross-subscription bridge, loop guard, reverse MCP gateway, and branch diff API', async () => {
  const ws = makeTempWorkspace();
  const { server, services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Encrypted API key storage
    await fetch(`${base}/api/v1/providers/openai`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-vault-test-key-888888' }),
    });
    const raw = services.db.raw.prepare('SELECT api_key_value FROM providers WHERE id = ?').get('openai');
    assert.ok(services.vault.isEncrypted(raw.api_key_value));
    assert.ok(!raw.api_key_value.includes('sk-vault-test'));

    // 2. Cross-subscription bridge + nested sub-model + loop guard via REST
    const brRes = await fetch(`${base}/api/v1/bridges/deepseek-harness/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        caller: 'codex',
        callChain: ['antigravity', 'codex'],
        targetSubModel: 'deepseek-v4-reasoner',
        prompt: 'Inspect concurrency design',
      }),
    }).then((r) => r.json());
    assert.equal(brRes.ok, true);
    assert.deepEqual(brRes.callChain, ['antigravity', 'codex', 'deepseek-harness']);

    const loopResp = await fetch(`${base}/api/v1/bridges/antigravity/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caller: 'codex', callChain: ['antigravity', 'codex'], prompt: 'loop' }),
    });
    assert.equal(loopResp.status, 400);
    const loopErr = await loopResp.json();
    assert.match(loopErr.error, /Circular bridge call blocked/i);

    // 3. Reverse MCP JSON-RPC 2.0 gateway
    const mcpList = await fetch(`${base}/api/v1/mcp/gateway`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }).then((r) => r.json());
    assert.ok(mcpList.result.tools.some((t) => t.name === 'omni_invoke_bridge'));

    // 4. Reverse configs endpoint
    const revCfg = await fetch(`${base}/api/v1/bridges/reverse-configs`).then((r) => r.json());
    assert.ok(revCfg.configs.codexToml.includes('omniagent'));
    assert.ok(revCfg.configs.claudeMcpJson.includes('mcpServers'));

    // 5. Branch workspace diff apply API
    const session = services.engine.createSession({ title: 'Diff API Test', workspacePath: ws });
    const prep = services.workspaceManager.prepareWorkspace({ sessionId: session.id, runId: 'r_diff', basePath: ws, workspaceMode: 'branch' });
    fs.writeFileSync(path.join(prep.activePath, 'hello.js'), 'export const greet = () => "v2-applied";\n', 'utf8');
    const diff = services.workspaceManager.computeDiff(prep.baseline, prep.activePath);
    services.db.raw.prepare('UPDATE sessions SET isolated_workspace = ?, pending_diff_json = ? WHERE id = ?')
      .run(prep.activePath, JSON.stringify(diff), session.id);

    const applyRes = await fetch(`${base}/api/v1/sessions/${session.id}/diff/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json());
    assert.equal(applyRes.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, 'hello.js'), 'utf8'), 'export const greet = () => "v2-applied";\n');

    // 6. Health & merged bridge models
    const health = await fetch(`${base}/api/v1/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.ok(health.version);
    const models = await fetch(`${base}/api/v1/models`).then((r) => r.json());
    assert.ok(models.models.some((m) => m.isBridge && m.id === 'bridge/codex-cli'));

    // 7. ReAct loop workspace inspection
    const reactRes = await fetch(`${base}/api/v1/sessions/${session.id}/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'google/gemini-flash', prompt: 'Inspect files' }),
    }).then((r) => r.json());
    assert.ok(reactRes.toolTrace.length >= 1);
  } finally {
    server.close();
    services.db.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('v4.0: Group Chat Theater, persistent streaming multi-turn chat, analytics, and secret-free backup', async () => {
  const { server, services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Theater multi-round debate + artifact generation
    const session = services.engine.createSession({ title: 'Theater & Analytics Test' });
    const theater = await fetch(`${base}/api/v1/sessions/${session.id}/theater`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '模块化单体 vs 微服务？',
        rounds: 2,
        cast: [
          { name: '鲸鱼娘', modelId: 'deepseek/deepseek-v4' },
          { name: '格洛克小恶魔', modelId: 'xai/grok-4.7-build' },
        ],
        judgeModelId: 'google/gemini-pro',
      }),
    }).then((r) => r.json());
    assert.equal(theater.transcript.length, 4);
    assert.equal(theater.verdict.modelId, 'google/gemini-pro');
    assert.ok(theater.artifactId);

    // 2. Persistent SSE streaming multi-turn chat
    const sseText = await fetch(`${base}/api/v1/sessions/${session.id}/chat-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'deepseek/deepseek-v4', content: '请总结一下刚才的讨论' }),
    }).then((r) => r.text());
    assert.ok(sseText.includes('event: delta'));
    assert.ok(sseText.includes('event: done'));

    const msgs = await fetch(`${base}/api/v1/sessions/${session.id}/messages`).then((r) => r.json());
    assert.equal(msgs.messages.length, 2);

    // 3. Analytics aggregation
    const analytics = await fetch(`${base}/api/v1/analytics`).then((r) => r.json());
    assert.ok(analytics.totals.runs >= 5);
    assert.ok(analytics.byModel.length >= 2);
    assert.ok(analytics.totals.baselineFlagshipCostUsd >= analytics.totals.spentUsd);

    // 4. Secret-free platform backup export & import
    services.registry.upsertProvider({ id: 'openai', apiKey: 'sk-do-not-export-9999' });
    const backup = await fetch(`${base}/api/v1/system/export`).then((r) => r.json());
    assert.equal(backup.schemaVersion, '4.0.0');
    assert.ok(!JSON.stringify(backup).includes('sk-do-not-export-9999'));
    const restored = await fetch(`${base}/api/v1/system/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: [{ sourceType: 'custom', sourcePath: 'backup-rule.md', content: 'Always test.' }] }),
    }).then((r) => r.json());
    assert.equal(restored.ok, true);
    assert.equal(restored.restored.rules, 1);
  } finally {
    server.close();
    services.db.close();
  }
});

test('v4.5: Visual workflows, scoped API tokens with RPM limit, and live logger', async () => {
  const { server, services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Visual workflows list + custom save + run
    const listRes = await fetch(`${base}/api/v1/workflows`).then((r) => r.json());
    assert.ok(listRes.workflows.length >= 3);

    const saved = await fetch(`${base}/api/v1/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Pipeline',
        nodes: [
          { id: 's1', label: 'Step 1', type: 'agent', modelId: 'google/gemini-flash', role: 'explorer', promptTemplate: 'Scan: {{input}}' },
          { id: 's2', label: 'Step 2', type: 'judge', modelId: 'deepseek/deepseek-v4', role: 'judge', promptTemplate: 'Review: {{prev}}' },
        ],
        edges: [{ from: 's1', to: 's2' }],
      }),
    }).then((r) => r.json());
    assert.ok(saved.workflow.id);

    const wfRun = await fetch(`${base}/api/v1/workflows/${saved.workflow.id}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'cache module' }),
    }).then((r) => r.json());
    assert.equal(wfRun.stepCount, 2);
    assert.equal(wfRun.steps[0].modelId, 'google/gemini-flash');
    assert.equal(wfRun.steps[1].modelId, 'deepseek/deepseek-v4');

    // 2. Scoped API Token (SHA-256 hashed, scope enforcement, RPM limit, revocation)
    const tokRes = await fetch(`${base}/api/v1/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ChatOnly', scopes: ['chat'], rpmLimit: 2 }),
    }).then((r) => r.json());
    assert.ok(tokRes.token.startsWith('omni_sk_'));
    const rawHash = services.db.raw.prepare('SELECT token_hash FROM api_tokens WHERE id = ?').get(tokRes.record.id).token_hash;
    assert.ok(!rawHash.includes(tokRes.token));

    // Allowed scope succeeds twice, 3rd hits RPM limit
    const ok1 = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${tokRes.token}` } });
    assert.equal(ok1.status, 200);
    const forbidden = await fetch(`${base}/api/v1/bridges`, { headers: { Authorization: `Bearer ${tokRes.token}` } });
    assert.equal(forbidden.status, 403);
    const ok2 = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${tokRes.token}` } });
    assert.equal(ok2.status, 200);
    const limited = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${tokRes.token}` } });
    assert.equal(limited.status, 429);

    // 3. Live logs capture events and export cleanly
    const logs = await fetch(`${base}/api/v1/logs?limit=50`).then((r) => r.json());
    assert.ok(logs.logs.length >= 2);
    const logText = await fetch(`${base}/api/v1/logs/export`).then((r) => r.text());
    assert.ok(logText.includes('[workflow]'));
    assert.ok(logText.includes('[auth]'));
  } finally {
    server.close();
    services.db.close();
  }
});

test('v5.0: Webhook notification CRUD and open-source publishing readiness', async () => {
  const { server, services } = createOmniPlatform({ dbPath: ':memory:', startScheduler: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const created = await fetch(`${base}/api/v1/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Feishu Alert', url: 'https://example.com/hook', format: 'feishu', events: ['plan_proposed'] }),
    }).then((r) => r.json());
    assert.equal(created.webhook.format, 'feishu');

    const listed = await fetch(`${base}/api/v1/webhooks`).then((r) => r.json());
    assert.equal(listed.webhooks.length, 1);

    const toggled = await fetch(`${base}/api/v1/webhooks/${created.webhook.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).then((r) => r.json());
    assert.equal(toggled.webhook.enabled, false);

    const deleted = await fetch(`${base}/api/v1/webhooks/${created.webhook.id}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(deleted.deleted, true);

    // Ensure open-source kit files exist
    const root = path.resolve(process.cwd());
    for (const rel of ['.gitignore', 'LICENSE', '.env.example', '.github/workflows/ci.yml', 'desktop/publish-github.ps1']) {
      assert.ok(fs.existsSync(path.join(root, rel)), `Missing ${rel}`);
    }
  } finally {
    server.close();
    services.db.close();
  }
});
