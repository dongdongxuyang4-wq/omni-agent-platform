import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ProviderCircuitBreaker,
  ProviderError,
  parseRetryAfterMs,
  parseSseStream,
  ModelAdapterService,
} from '../src/models/adapters.mjs';
import { isProviderLiveReady, ModelRegistry } from '../src/models/registry.mjs';
import { ModelRouter } from '../src/models/router.mjs';
import { BudgetManager } from '../src/core/budget.mjs';
import { ContextManager } from '../src/core/context.mjs';
import { createDatabase } from '../src/core/db.mjs';
import { McpRegistry } from '../src/orchestration/mcp-client.mjs';

function makeTempDir(prefix = 'omni-res-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function byteStream(text) {
  const bytes = Buffer.from(text, 'utf8');
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i++) {
        controller.enqueue(bytes.subarray(i, i + 1));
      }
      controller.close();
    },
  });
}

// =====================================================================
// 1. ProviderCircuitBreaker
// =====================================================================

test('ProviderCircuitBreaker: CLOSED -> OPEN -> HALF_OPEN -> CLOSED and re-open on failed probe', async () => {
  const cb = new ProviderCircuitBreaker({
    failureThreshold: 3,
    openCooldownMs: 40,
    maxCooldownMs: 200,
    halfOpenMaxProbes: 1,
  });

  assert.equal(cb.isAvailable('provA'), true);
  assert.equal(cb.canAttempt('provA'), true);

  cb.recordFailure('provA', { status: 500, message: 'err1' });
  cb.recordFailure('provA', { status: 502, message: 'err2' });
  assert.equal(cb.getSnapshot().targets.provA.state, 'CLOSED');

  cb.recordFailure('provA', { status: 503, message: 'err3' });
  assert.equal(cb.getSnapshot().targets.provA.state, 'OPEN');
  assert.equal(cb.isAvailable('provA'), false);
  assert.equal(cb.canAttempt('provA'), false);

  await sleep(55);
  // isAvailable() MUST be read-only and NOT consume the half-open probe
  assert.equal(cb.isAvailable('provA'), true);
  assert.equal(cb.getSnapshot().targets.provA.state, 'OPEN');

  // First canAttempt transitions to HALF_OPEN and consumes probe slot
  assert.equal(cb.canAttempt('provA'), true);
  assert.equal(cb.getSnapshot().targets.provA.state, 'HALF_OPEN');
  assert.equal(cb.canAttempt('provA'), false);

  // Failed probe re-opens immediately
  cb.recordFailure('provA', { status: 500, message: 'probe failed' });
  assert.equal(cb.getSnapshot().targets.provA.state, 'OPEN');

  await sleep(100);
  assert.equal(cb.canAttempt('provA'), true);
  cb.recordSuccess('provA', 120);
  assert.equal(cb.getSnapshot().targets.provA.state, 'CLOSED');
  assert.equal(cb.getObservedLatencyMs('provA'), 120);

  // EWMA latency update: 120 * 0.75 + 200 * 0.25 = 140
  cb.recordSuccess('provA', 200);
  assert.equal(cb.getObservedLatencyMs('provA'), 140);
});

test('ProviderCircuitBreaker: ignores 400/AbortError/context overflow, fast-opens on quota & 401', () => {
  const cb = new ProviderCircuitBreaker({ failureThreshold: 3, openCooldownMs: 1000 });

  for (let i = 0; i < 5; i++) {
    cb.recordFailure('safe', { status: 400, message: 'bad request' });
    cb.recordFailure('safe', { name: 'AbortError', isTimeout: false, message: 'cancelled' });
    cb.recordFailure('safe', { isContextOverflow: true, status: 400, message: 'context_length_exceeded' });
  }
  assert.equal(cb.isAvailable('safe'), true);
  assert.equal(cb.getSnapshot().targets.safe, undefined);

  // Fast-open on 429 insufficient_quota
  cb.recordFailure('quotaProv', {
    status: 429,
    rawBody: '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
  });
  assert.equal(cb.getSnapshot().targets.quotaProv.state, 'OPEN');

  // Fast-open on 401
  cb.recordFailure('authProv', { status: 401, message: 'Unauthorized' });
  assert.equal(cb.getSnapshot().targets.authProv.state, 'OPEN');
});

// =====================================================================
// 2. parseRetryAfterMs & parseSseStream
// =====================================================================

test('parseRetryAfterMs: parses ms, seconds, HTTP-date, Go durations, and clamps to maxDelayMs', () => {
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after-ms': '450' })), 450);
  assert.equal(parseRetryAfterMs({ 'retry-after': '5' }), 5000);
  assert.equal(parseRetryAfterMs({ 'retry-after': '999' }, 3000), 3000);

  const future = new Date(Date.now() + 2500).toUTCString();
  const dateMs = parseRetryAfterMs({ 'retry-after': future }, 10_000);
  assert.ok(dateMs !== null && dateMs >= 0 && dateMs <= 3500);

  assert.equal(parseRetryAfterMs({ 'x-ratelimit-reset-requests': '1m30s' }, 120_000), 90_000);
  assert.equal(parseRetryAfterMs({ 'x-ratelimit-reset-tokens': '250ms' }), 250);
  assert.equal(parseRetryAfterMs({ 'x-ratelimit-reset': '1m30s' }, 10_000), 10_000);
});

test('parseSseStream: reconstructs split multi-byte UTF-8 CJK across 1-byte chunks, multi-line data, comments', async () => {
  const payload = [
    ': keep-alive comment\n',
    '\n',
    'event: greeting\n',
    'data: 你好世界\n',
    'data: 第二行\n',
    '\n',
    'data: {"ok":true}\n',
    '\n',
  ].join('');

  const events = [];
  const count = await parseSseStream(byteStream(payload), {
    onEvent: (ev) => events.push(ev),
  });

  assert.equal(count, 2);
  assert.equal(events[0].event, 'greeting');
  assert.equal(events[0].data, '你好世界\n第二行');
  assert.equal(events[1].event, 'message');
  assert.equal(events[1].data, '{"ok":true}');

  // CRLF whole-chunk parsing
  const crlfPayload = ': comment\r\n\r\nevent: crlf\r\ndata: 你好\r\ndata: 世界\r\n\r\n';
  const crlfEvents = [];
  const crlfStream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(crlfPayload, 'utf8'));
      controller.close();
    },
  });
  const crlfCount = await parseSseStream(crlfStream, {
    onEvent: (ev) => crlfEvents.push(ev),
  });
  assert.equal(crlfCount, 1);
  assert.equal(crlfEvents[0].event, 'crlf');
  assert.equal(crlfEvents[0].data, '你好\n世界');
});

test('parseSseStream: CRLF split across 1-byte chunk boundary', async () => {
  const payload = 'event: greeting\r\ndata: 你好世界\r\ndata: 第二行\r\n\r\n';
  const events = [];
  const count = await parseSseStream(byteStream(payload), {
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(count, 1);
  assert.equal(events[0].event, 'greeting');
  assert.equal(events[0].data, '你好世界\n第二行');
});

// =====================================================================
// 3. ModelRegistry, ModelRouter & BudgetManager
// =====================================================================

test('ModelRegistry & ModelRouter: live readiness, disabled filtering, strict local isolation, fallbackChain', () => {
  assert.equal(isProviderLiveReady({ id: 'openai', kind: 'openai', enabled: true, mode: 'auto', apiKey: 'sk-1' }), true);
  assert.equal(isProviderLiveReady({ id: 'openai', kind: 'openai', enabled: false, mode: 'auto', apiKey: 'sk-1' }), false);
  assert.equal(isProviderLiveReady({ id: 'openai', kind: 'openai', enabled: true, mode: 'simulate', apiKey: 'sk-1' }), false);
  assert.equal(isProviderLiveReady({ id: 'ollama', kind: 'openai', enabled: true, mode: 'auto', apiKey: '' }), true);
  assert.equal(
    isProviderLiveReady({ id: 'vllm', kind: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', enabled: true, mode: 'auto', apiKey: '' }),
    true
  );

  const db = createDatabase(':memory:');
  const registry = new ModelRegistry(db);
  const cb = new ProviderCircuitBreaker();
  const router = new ModelRouter(registry, { circuitBreaker: cb });
  try {
    // Disable ollama -> excluded from enabledOnly and strict local throws (NEVER cloud!)
    registry.upsertProvider({ id: 'ollama', enabled: false });
    const enabled = registry.listModels({ enabledOnly: true });
    assert.equal(enabled.some((m) => m.providerId === 'ollama'), false);

    assert.throws(() => router.selectModel({ strategy: 'local' }), /No enabled local models/i);
    assert.throws(() => router.selectModel({ preferLocal: true }), /No enabled local models/i);

    // selectModelChain wires profile.fallbackModelId and builds cross-provider diverse fallbackChain
    const coderPick = router.selectModelChain({ role: 'coder', maxFallbacks: 3 });
    assert.equal(coderPick.model.id, 'openai/codex-gpt-5');
    assert.equal(coderPick.fallbackChain[0].id, 'deepseek/deepseek-v4');
    const providers = new Set([coderPick.model.providerId, ...coderPick.fallbackChain.map((m) => m.providerId)]);
    assert.ok(providers.size >= 3, `Expected diverse providers, got ${[...providers].join(',')}`);
  } finally {
    db.close();
  }
});

test('BudgetManager: calculateCost precision/clamping/NaN and atomic reserve/settle hard cap', () => {
  const db = createDatabase(':memory:');
  const kernel = { emit() {}, runHook: async () => ({}) };
  const budget = new BudgetManager(db, kernel);
  try {
    const model = {
      id: 'anthropic/test',
      inputPricePerM: 10.0,
      outputPricePerM: 20.0,
      cacheReadPricePerM: 1.0,
    };
    // 100k input: 20k cached ($1/M), 30k cacheCreation (1.25x = $12.5/M), 50k uncached ($10/M) + 10k output ($20/M)
    const cost = budget.calculateCost(model, {
      inputTokens: 100_000,
      cachedTokens: 20_000,
      cacheCreationTokens: 30_000,
      outputTokens: 10_000,
    });
    const expected = 0.5 + 0.02 + 0.375 + 0.2; // 1.095
    assert.equal(cost, expected);

    // Clamps cachedTokens <= inputTokens
    const clamped = budget.calculateCost(model, { inputTokens: 10_000, cachedTokens: 99_999, outputTokens: 0 });
    assert.equal(clamped, 0.01);

    // Handles NaN safely
    const nanSafe = budget.calculateCost(model, { inputTokens: NaN, outputTokens: NaN, cachedTokens: NaN });
    assert.equal(nanSafe, 0);

    // Parallel reserve / settle prevents overspend
    const now = new Date().toISOString();
    db.raw.prepare(`
      INSERT INTO sessions (id, title, root_model_id, workspace_path, budget_usd, spent_usd, created_at, updated_at)
      VALUES ('s_cap', 'Cap', 'deepseek/deepseek-v4', '.', 1.0, 0.0, ?, ?)
    `).run(now, now);

    const r1 = budget.reserve('s_cap', 0.6);
    assert.equal(r1.ok, true);
    const r2 = budget.reserve('s_cap', 0.6);
    assert.equal(r2.ok, false);
    assert.match(r2.reason, /Insufficient budget/i);

    budget.settle(r1.reservationId);
    const r3 = budget.reserve('s_cap', 0.6);
    assert.equal(r3.ok, true);
    budget.settle(r3.reservationId);

    // budget_usd = 0 strictly enforced
    db.raw.prepare(`
      INSERT INTO sessions (id, title, root_model_id, workspace_path, budget_usd, spent_usd, created_at, updated_at)
      VALUES ('s_zero', 'Zero', 'deepseek/deepseek-v4', '.', 0.0, 0.0, ?, ?)
    `).run(now, now);
    const zeroCheck = budget.checkBudget({ id: 's_zero', spent_usd: 0, budget_usd: 0 }, model);
    assert.equal(zeroCheck.ok, false);
    assert.equal(zeroCheck.level, 'exceeded');
  } finally {
    db.close();
  }
});

// =====================================================================
// 4. Adapters w/ stubbed globalThis.fetch
// =====================================================================

test('adapters: Anthropic, Gemini, OpenAI gpt-5 formatting, strict live errors, and cross-provider failover', async () => {
  const originalFetch = globalThis.fetch;
  const db = createDatabase(':memory:');
  const kernel = { emit() {}, runHook: async () => ({}) };
  const registry = new ModelRegistry(db);
  const contextManager = new ContextManager(db, kernel);
  const budget = new BudgetManager(db, kernel);
  const cb = new ProviderCircuitBreaker({ failureThreshold: 2, openCooldownMs: 60_000 });
  const router = new ModelRouter(registry, { circuitBreaker: cb });
  const adapters = new ModelAdapterService(registry, contextManager, budget, null, { router, circuitBreaker: cb });

  try {
    // Configure live keys on anthropic, google, openai, deepseek
    registry.upsertProvider({ id: 'anthropic', apiKey: 'sk-ant-test', mode: 'live' });
    registry.upsertProvider({ id: 'google', apiKey: 'AIza-test-key', mode: 'live' });
    registry.upsertProvider({ id: 'openai', apiKey: 'sk-oai-test', mode: 'live' });
    registry.upsertProvider({ id: 'deepseek', apiKey: 'sk-ds-test', mode: 'live' });

    const captured = [];

    // 1. Anthropic: empty system omitted, cache_creation_input_tokens counted, tool_use/tool_result merge
    globalThis.fetch = async (url, init) => {
      captured.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'anthropic ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 50, output_tokens: 30 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const antRes = await adapters.invoke({
      modelId: 'anthropic/claude-sonnet-4.6',
      systemPrompt: '',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second' },
        { role: 'assistant', content: 'calling tool', toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'a.js' } }] },
        { role: 'tool', tool_call_id: 't1', content: 'file body' },
        { role: 'user', content: 'thanks' },
      ],
    });
    assert.equal(antRes.content, 'anthropic ok');
    assert.equal(antRes.cacheCreationTokens, 200);
    assert.equal(antRes.inputTokens, 350);
    const antBody = captured[captured.length - 1].body;
    assert.equal('system' in antBody, false, 'Empty system must be omitted');
    // Consecutive user messages merged; tool_result + user merged into same user turn
    assert.equal(antBody.messages[0].role, 'user');
    assert.equal(antBody.messages[0].content.length, 2);
    assert.equal(antBody.messages[1].role, 'assistant');
    assert.ok(antBody.messages[1].content.some((b) => b.type === 'tool_use'));
    assert.equal(antBody.messages[2].role, 'user');
    assert.ok(antBody.messages[2].content.some((b) => b.type === 'tool_result'));
    assert.ok(antBody.messages[2].content.some((b) => b.type === 'text' && b.text === 'thanks'));

    // 2. Gemini: x-goog-api-key header (NOT ?key=), separates part.thought, adds thoughtsTokenCount
    globalThis.fetch = async (url, init) => {
      captured.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        candidates: [{
          finishReason: 'STOP',
          content: {
            parts: [
              { thought: true, text: 'internal reasoning' },
              { text: 'final answer' },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20, thoughtsTokenCount: 55 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const gemRes = await adapters.invoke({
      modelId: 'google/gemini-pro',
      messages: [{ role: 'user', content: 'think' }],
    });
    const gemReq = captured[captured.length - 1];
    assert.ok(!gemReq.url.includes('?key='), 'Gemini API key must NOT be in URL query string');
    assert.equal(gemReq.headers['x-goog-api-key'], 'AIza-test-key');
    assert.equal(gemRes.reasoningContent, 'internal reasoning');
    assert.equal(gemRes.content, 'final answer');
    assert.equal(gemRes.reasoningTokens, 55);
    assert.equal(gemRes.outputTokens, 75);

    // 3. OpenAI gpt-5 uses max_completion_tokens and omits temperature
    globalThis.fetch = async (url, init) => {
      captured.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'gpt5 ok' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    await adapters.invoke({
      modelId: 'openai/codex-gpt-5',
      temperature: 0.7,
      maxTokens: 512,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const oaiBody = captured[captured.length - 1].body;
    assert.equal(oaiBody.max_completion_tokens, 512);
    assert.equal('max_tokens' in oaiBody, false);
    assert.equal('temperature' in oaiBody, false);

    // 4. Live-mode adapter throws ProviderError instead of silently simulating on 500
    cb.updatePolicy({ autoFallback: false });
    globalThis.fetch = async () => new Response('{"error":{"message":"boom"}}', { status: 500 });
    await assert.rejects(
      () => adapters.invoke({
        modelId: 'openai/codex-gpt-5',
        messages: [{ role: 'user', content: 'fail hard' }],
        timeoutMs: 2000,
      }),
      (err) => err instanceof ProviderError && err.status === 500
    );

    // 5. Cross-provider failover recovers cleanly when primary circuit is tripped
    cb.updatePolicy({ autoFallback: true });
    cb.trip('openai', 'simulated_outage');
    globalThis.fetch = async (url) => {
      assert.ok(!String(url).includes('api.openai.com'), 'Must not hit tripped openai');
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'failover ok' } }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const failRes = await adapters.invoke({
      modelId: 'openai/codex-gpt-5',
      role: 'coder',
      messages: [{ role: 'user', content: 'recover please' }],
    });
    assert.equal(failRes.mode, 'live');
    assert.equal(failRes.failoverUsed, true);
    assert.notEqual(failRes.providerId, 'openai');
    assert.equal(failRes.content, 'failover ok');
    assert.ok(failRes.failoverTrail.some((t) => t.providerId === 'openai' && t.reason === 'circuit_open'));
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

// =====================================================================
// 5. McpRegistry dual framing & registry fixes
// =====================================================================

test('McpRegistry: toggle/delete by name, corrupt JSON resilience, stdio Content-Length + split UTF-8 + string ID + stderr', async () => {
  const dir = makeTempDir('omni-mcp-');
  const db = createDatabase(':memory:');
  const mcp = new McpRegistry(db, { emit() {} });

  try {
    // toggle/delete by name
    const reg = mcp.register({ name: 'ByNameSrv', transport: 'http', endpoint: 'http://127.0.0.1:1/mcp' });
    assert.equal(mcp.toggle('ByNameSrv', false).enabled, false);
    assert.equal(mcp.toggle(reg.id, true).enabled, true);
    assert.equal(mcp.delete('ByNameSrv').deleted, true);
    assert.equal(mcp.get('ByNameSrv'), null);

    // hydrateMcp survives corrupt JSON in DB without crashing
    db.raw.prepare(`
      INSERT INTO mcp_servers (id, name, transport, endpoint, args, env, tools, enabled, status, created_at)
      VALUES ('mcp_corrupt', 'CorruptSrv', 'http', 'http://127.0.0.1:1/mcp', '{bad', '{bad', '{bad', 1, 'configured', ?)
    `).run(new Date().toISOString());
    const corrupt = mcp.get('mcp_corrupt');
    assert.deepEqual(corrupt.args, []);
    assert.deepEqual(corrupt.env, {});
    assert.deepEqual(corrupt.tools, []);

    // Real tiny Node stdio mock MCP script: Content-Length framing, split UTF-8, string JSON-RPC ID, stderr output
    const mockScript = path.join(dir, 'mock-mcp.mjs');
    fs.writeFileSync(
      mockScript,
      `
import readline from 'node:readline';
function sendFramedSplit(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  const full = Buffer.concat([header, body]);
  // Split right inside UTF-8 bytes
  const mid = Math.min(header.length + 12, full.length - 1);
  process.stdout.write(full.subarray(0, mid));
  setTimeout(() => process.stdout.write(full.subarray(mid)), 10);
}
process.stderr.write('mock-mcp booting\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    sendFramedSplit({
      jsonrpc: '2.0',
      id: String(msg.id),
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-utf8', version: '1.0' } },
    });
  } else if (msg.method === 'tools/list') {
    sendFramedSplit({
      jsonrpc: '2.0',
      id: String(msg.id),
      result: { tools: [{ name: '你好工具', description: '中文测试工具' }] },
    });
  } else if (msg.method === 'tools/call') {
    sendFramedSplit({
      jsonrpc: '2.0',
      id: String(msg.id),
      result: { content: [{ type: 'text', text: '回声:' + (msg.params?.arguments?.text || '') }] },
    });
  }
});
`,
      'utf8'
    );

    const stdioSrv = mcp.register({
      name: 'MockStdio',
      transport: 'stdio',
      endpoint: process.execPath,
      args: [mockScript],
    });

    const probe = await mcp.probe(stdioSrv.id);
    assert.equal(probe.ok, true);
    assert.equal(probe.toolCount, 1);
    assert.equal(probe.tools[0].name, '你好工具');

    const callRes = await mcp.callTool(stdioSrv.id, '你好工具', { text: '世界' });
    assert.equal(callRes.ok, true);
    assert.equal(callRes.result.content[0].text, '回声:世界');

    mcp.shutdownAll();
    assert.equal(mcp.sessions.size, 0);
  } finally {
    mcp.shutdownAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
