import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

import { createOmniPlatform } from '../src/server.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const MCP_BIN = path.join(PROJECT_ROOT, 'bin', 'omni-mcp.mjs');

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-codex-mcp-'));
  fs.writeFileSync(
    path.join(dir, 'a.mjs'),
    `import { helper } from './b.mjs';\nexport function entry() { return helper('ok'); }\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'b.mjs'),
    `export function helper(tag) { return 'hello-' + tag; }\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'README.md'),
    `# Codex Co-Pilot Demo\nCircuit breaker threshold and hybrid FTS5 retrieval notes.\n`,
    'utf8'
  );
  return dir;
}

function createStdioMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_BIN], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...envOverrides },
    windowsHide: true,
  });

  let nextId = 1;
  const pending = new Map();
  let stderr = '';

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      resolve(msg);
    }
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const request = (method, params = {}, timeoutMs = 15_000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}. stderr=${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const close = () =>
    new Promise((resolve) => {
      child.once('close', () => resolve({ stderr }));
      child.stdin.end();
    });

  return { request, notify, close };
}

test('bin/omni-mcp.mjs stdio handshake, tools/list, and offline in-process tools', async () => {
  const ws = makeTempWorkspace();
  const client = createStdioMcpClient({
    OMNI_MCP_OFFLINE: '1',
    OMNI_DB_PATH: ':memory:',
    OMNI_CALLER: 'codex',
  });

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'codex-test', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'omniagent-mcp');
    assert.equal(init.result.protocolVersion, '2024-11-05');

    client.notify('notifications/initialized', {});

    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await client.request('tools/list');
    assert.ok(list.result.tools.length >= 14);
    const names = new Set(list.result.tools.map((t) => t.name));
    for (const expected of [
      'omni_list_models',
      'omni_call_model',
      'omni_invoke_bridge',
      'omni_debate',
      'omni_swarm',
      'omni_memory_save',
      'omni_memory_recall',
      'omni_rag_index',
      'omni_rag_search',
      'omni_code_intel',
      'omni_security_audit',
      'omni_antigravity_status',
      'omni_antigravity_conversations',
      'omni_antigravity_send',
    ]) {
      assert.ok(names.has(expected), `Missing MCP tool: ${expected}`);
    }

    // List models includes registered ollama/qwen3:14b
    const modelsRes = await client.request('tools/call', { name: 'omni_list_models', arguments: {} });
    const modelsData = JSON.parse(modelsRes.result.content[0].text);
    assert.ok(modelsData.apiModels.some((m) => m.id === 'ollama/qwen3:14b'));

    // Local code intel on external temp workspace
    const ciRes = await client.request('tools/call', {
      name: 'omni_code_intel',
      arguments: { action: 'scan', workspacePath: ws },
    });
    const ciData = JSON.parse(ciRes.result.content[0].text);
    assert.ok(ciData.stats.totalFiles >= 2);

    // Local security audit on external temp workspace
    const secRes = await client.request('tools/call', {
      name: 'omni_security_audit',
      arguments: { workspacePath: ws },
    });
    const secData = JSON.parse(secRes.result.content[0].text);
    assert.equal(typeof secData.score, 'number');

    // Memory save & recall roundtrip
    const saveRes = await client.request('tools/call', {
      name: 'omni_memory_save',
      arguments: {
        title: 'Codex Test Rule',
        content: 'Prefer surgical patches and verify tests.',
        kind: 'preference',
        pin: true,
      },
    });
    assert.ok(!saveRes.result.isError);
    const recallRes = await client.request('tools/call', {
      name: 'omni_memory_recall',
      arguments: { query: 'surgical patches' },
    });
    assert.ok(recallRes.result.content[0].text.includes('Codex Test Rule'));

    // RAG index & search roundtrip on external temp workspace
    const idxRes = await client.request('tools/call', {
      name: 'omni_rag_index',
      arguments: { workspacePath: ws, collection: 'demo' },
    });
    assert.ok(!idxRes.result.isError);
    const searchRes = await client.request('tools/call', {
      name: 'omni_rag_search',
      arguments: { query: 'circuit breaker', collection: 'demo' },
    });
    assert.ok(searchRes.result.content[0].text.toLowerCase().includes('circuit breaker'));
  } finally {
    await client.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('HTTP /api/v1/mcp/gateway exposes v7 co-pilot tools and enforces orchestrate RBAC', async () => {
  const { server, services } = createOmniPlatform({
    dbPath: ':memory:',
    startScheduler: false,
    skipDemoSeed: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const rpc = (body, token = null) =>
      fetch(`${base}/api/v1/mcp/gateway`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }).then((r) => r.json());

    const list = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = new Set(list.result.tools.map((t) => t.name));
    assert.ok(names.has('omni_debate'));
    assert.ok(names.has('omni_swarm'));
    assert.ok(names.has('omni_memory_save'));
    assert.ok(names.has('omni_memory_recall'));
    assert.ok(names.has('omni_rag_search'));
    assert.ok(names.has('omni_code_intel'));
    assert.ok(names.has('omni_security_audit'));

    // Save & recall memory via HTTP gateway
    const saved = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'omni_memory_save', arguments: { title: 'HTTP Gateway Memory', content: 'Shared with Codex.', pin: true } },
    });
    assert.ok(!saved.result.isError);
    const recalled = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'omni_memory_recall', arguments: { query: 'HTTP Gateway Memory' } },
    });
    assert.ok(recalled.result.content[0].text.includes('HTTP Gateway Memory'));

    // Code intel & security audit succeed via HTTP gateway
    const ci = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'omni_code_intel', arguments: { action: 'scan' } },
    });
    assert.ok(!ci.result.isError);
    const sec = await rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'omni_security_audit', arguments: {} },
    });
    assert.ok(!sec.result.isError);

    // Chat-only token must be rejected with -32003 for privileged orchestrate tools
    const { token: chatToken } = services.tokenService.create({ name: 'ChatOnlyMcp', scopes: ['chat'], rpmLimit: 20 });
    const deniedDebate = await rpc(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'omni_debate', arguments: { question: 'Should be denied' } },
      },
      chatToken
    );
    assert.equal(deniedDebate.error?.code, -32003);

    const deniedMemSave = await rpc(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'omni_memory_save', arguments: { title: 'Denied', content: 'No scope' } },
      },
      chatToken
    );
    assert.equal(deniedMemSave.error?.code, -32003);

    const deniedSwarm = await rpc(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'omni_swarm', arguments: { goal: 'Should be denied' } },
      },
      chatToken
    );
    assert.equal(deniedSwarm.error?.code, -32003);
  } finally {
    server.close();
    services.db.close();
  }
});

test('AgentBridgeService auto-detects WindowsApps Codex CLI on this machine', (t) => {
  if (process.env.CI === 'true') {
    t.skip('Local Codex Desktop installation is not present on CI runners');
    return;
  }
  const { services } = createOmniPlatform({
    dbPath: ':memory:',
    startScheduler: false,
    skipDemoSeed: true,
  });
  try {
    const bridges = services.agentBridge.detectAll();
    const codex = bridges.find((b) => b.id === 'codex');
    assert.ok(codex, 'codex bridge definition should exist');
    if (process.platform === 'win32') {
      const hasCodexHint = Boolean(
        process.env.CODEX_CLI_PATH ||
        fs.existsSync(path.join(process.env.USERPROFILE || '', '.codex', 'config.toml')) ||
        fs.existsSync(path.join(process.env.APPDATA || '', 'npm', 'codex.cmd'))
      );
      if (!hasCodexHint && !codex.installed) {
        t.skip('Codex CLI is not installed on this Windows host');
        return;
      }
      assert.equal(codex.installed, true, 'Expected WindowsApps/npm codex CLI to be detected');
      assert.ok(codex.binaryPath);
    }
  } finally {
    services.db.close();
  }
});
