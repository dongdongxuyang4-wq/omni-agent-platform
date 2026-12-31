import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createOmniPlatform } from '../src/server.mjs';
import { SecurityAuditService, redactSecrets } from '../src/core/security-audit.mjs';
import { validateOutboundUrl } from '../src/core/webhook.mjs';
import { ProviderCircuitBreaker } from '../src/models/adapters.mjs';
import { CodeIntelService } from '../src/core/code-intel.mjs';
import { exportEvalReport, exportSessionReport, exportSwarmReport } from '../src/core/exporter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startPlatform(t, opts = {}) {
  const dataDir = makeTempDir('omni-v71-data-');
  const ws = opts.workspacePath || makeTempDir('omni-v71-ws-');
  const instance = createOmniPlatform({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    dbPath: ':memory:',
    workspacePath: ws,
    startScheduler: false,
    skipDemoSeed: true,
    ...opts,
  });
  await new Promise((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(0, '127.0.0.1', resolve);
  });
  const addr = instance.server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await instance.shutdown({ exitCode: null });
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (!opts.workspacePath) fs.rmSync(ws, { recursive: true, force: true });
  });
  return { base, ws, services: instance.services, server: instance.server };
}

test('v7.1 SecurityAuditService: redacts secrets, scans workspace, scores posture, emits redacted Markdown', () => {
  const ws = makeTempDir('omni-v71-scan-');
  try {
    fs.writeFileSync(
      path.join(ws, 'leak.mjs'),
      'export const k = "sk-proj-1234567890abcdefghijklmnopqrstuv";\nexport const g = "ghp_1234567890abcdefghijklmnopqrstuv123456";\n'
    );
    const svc = new SecurityAuditService({
      workspacePath: ws,
      db: { getSetting: (_k, d) => d, raw: null },
    });
    const audit = svc.runFullAudit({ workspacePath: ws });
    assert.ok(audit.summary.secretHits >= 2);
    assert.ok(audit.score >= 0 && audit.score <= 100);
    const rawJson = JSON.stringify(audit);
    assert.ok(!rawJson.includes('sk-proj-1234567890abcdefghijklmnopqrstuv'));
    assert.ok(!rawJson.includes('ghp_1234567890abcdefghijklmnopqrstuv123456'));
    const md = svc.toMarkdownReport(audit);
    assert.ok(md.includes('OmniAgent Security Audit'));
    assert.ok(!md.includes('sk-proj-1234567890abcdefghijklmnopqrstuv'));
    assert.ok(redactSecrets('Bearer sk-proj-1234567890abcdefghijklmnopqrstuv').includes('[REDACTED:'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('v7.1 HTTP hardening: /api/v1/security/*, CSRF/Origin/Host, protocol-relative URL, 415, bridge & swarm RBAC, HTML export CSP', async (t) => {
  const { base, services } = await startPlatform(t);

  // Security endpoints wired & admin-only
  const auditResp = await fetch(`${base}/api/v1/security/audit`);
  assert.equal(auditResp.status, 200);
  const auditData = await auditResp.json();
  assert.equal(typeof auditData.audit?.score, 'number');

  const mdResp = await fetch(`${base}/api/v1/security/report`);
  assert.equal(mdResp.status, 200);
  assert.ok((mdResp.headers.get('content-type') || '').includes('text/markdown'));

  // Cross-origin mutating request blocked (CSRF guard)
  const csrfResp = await fetch(`${base}/api/v1/sessions`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'csrf' }),
  });
  assert.equal(csrfResp.status, 403);

  // Non-JSON Content-Type rejected with 415
  const ctResp = await fetch(`${base}/api/v1/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ title: 'plain' }),
  });
  assert.equal(ctResp.status, 415);

  // Protocol-relative URL & forged Host rejected
  const rawReq = (reqPath, hostHeader) =>
    new Promise((resolve, reject) => {
      const port = Number(new URL(base).port);
      const req = http.request({ host: '127.0.0.1', port, path: reqPath, headers: { Host: hostHeader || `127.0.0.1:${port}` } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
  assert.equal(await rawReq('//x/api/v1/health'), 400);
  assert.equal(await rawReq('/api/v1/health', 'evil.rebind.example'), 403);

  // Scoped tokens: chat token cannot invoke bridge/* or export swarm state or access /api/v1/security/audit
  const chatTok = services.tokenService.create({ name: 'chat-only', scopes: ['chat'] }).token;
  const authHeaders = { Authorization: `Bearer ${chatTok}`, 'Content-Type': 'application/json' };
  const secDenied = await fetch(`${base}/api/v1/security/audit`, { headers: authHeaders });
  assert.equal(secDenied.status, 403);
  const swarmExpDenied = await fetch(`${base}/api/v1/exports/swarm/sw_fake?format=json`, { headers: authHeaders });
  assert.equal(swarmExpDenied.status, 403);
  const bridgeDenied = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ model: 'bridge/codex-cli', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(bridgeDenied.status, 403);

  // HTML export carries strict CSP header
  const s = services.engine.createSession({ title: 'Export CSP Test' });
  const expResp = await fetch(`${base}/api/v1/exports/session/${s.id}?format=html`);
  assert.equal(expResp.status, 200);
  assert.ok((expResp.headers.get('content-security-policy') || '').includes("default-src 'none'"));

  // CLI security command exits 0 with valid JSON
  const cliOut = execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'bin/omni.mjs'), 'security', '--json'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  const cliJson = JSON.parse(cliOut);
  assert.equal(typeof cliJson.score, 'number');
});

test('v7.1 Core regressions: IPv6 SSRF, HALF_OPEN probe release, CodeIntel dense SCC cap, Exporter metrics & CSP, Observability no 2x cost', async (t) => {
  // IPv6 special-use SSRF blocks
  for (const bad of [
    'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
    'http://[::ffff:0:127.0.0.1]/',
    'http://[::127.0.0.1]/',
    'http://[2002:7f00:1::]/',
    'http://[fec0::1]/',
    'http://localhost./hook',
  ]) {
    await assert.rejects(() => validateOutboundUrl(bad, { allowLocalhost: false }), `Should block ${bad}`);
  }

  // HALF_OPEN probe release on caller abort & 400
  const cb = new ProviderCircuitBreaker({ failureThreshold: 1, openCooldownMs: 15 });
  cb.recordFailure('p1', { status: 500, message: 'boom' });
  assert.equal(cb.getSnapshot().targets.p1.state, 'OPEN');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cb.canAttempt('p1'), true);
  cb.recordFailure('p1', { status: 400, message: 'bad req' });
  assert.equal(cb.canAttempt('p1'), true, 'HALF_OPEN probe must not deadlock after HTTP 400');
  cb.releaseProbe('p1');
  assert.equal(cb.canAttempt('p1'), true, 'HALF_OPEN probe must remain usable after releaseProbe');

  // CodeIntel dense 14-file SCC finishes fast via MAX_CYCLE_DFS_STEPS budget
  const ws = makeTempDir('omni-v71-scc-');
  try {
    for (let i = 0; i < 14; i++) {
      const imports = [];
      for (let j = 0; j < 14; j++) {
        if (i !== j) imports.push(`import './f${String(j).padStart(2, '0')}.mjs';`);
      }
      fs.writeFileSync(path.join(ws, `f${String(i).padStart(2, '0')}.mjs`), imports.join('\n') + `\nexport const x${i} = ${i};\n`);
    }
    const start = performance.now();
    const ci = new CodeIntelService({ workspacePath: ws });
    const scan = ci.scan({ workspacePath: ws, force: true });
    assert.ok(performance.now() - start < 3000, 'Dense SCC scan must terminate quickly');
    assert.ok(scan.cycles.length >= 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // Exporter fixes: CSP meta, no double-escape, passRate=1 -> 1.0%, spentUsd
  const swarmExp = exportSwarmReport(
    { swarm: { id: 'sw1', goal: 'g', status: 'completed' }, nodes: [], blackboard: {}, messages: [{ fromNodeId: 'a', toNodeId: 'b', payload: '{"k":"<ok>"}' }] },
    'html'
  );
  assert.ok(swarmExp.body.includes('Content-Security-Policy'));
  assert.ok(!swarmExp.body.includes('&amp;quot;'), 'Swarm HTML preview must not double-escape quotes');

  const evalExp = exportEvalReport(
    { run: { id: 'ev1', status: 'completed' }, leaderboard: [{ arenaRank: 1, modelId: 'm1', passRate: 1, p50LatencyMs: 123, paretoOptimal: true }], results: [] },
    'markdown'
  );
  assert.ok(evalExp.body.includes('1.0%'), 'passRate=1 on 0..100 scale must render as 1.0%, not 100.0%');
  assert.ok(evalExp.body.includes('123ms'));

  const sessExp = exportSessionReport({ session: { id: 's1', title: 'T', spentUsd: 0.42 }, runs: [], messages: [] }, [], 'markdown');
  assert.ok(sessExp.body.includes('0.42'));

  // Observability: no 2x double-counting for swarm_completed / eval_completed aggregate events
  const { services } = await startPlatform(t);
  services.kernel.emit('swarm:event', { type: 'node_completed', swarmId: 'sw-cost', nodeId: 'n1', label: 'architect', costUsd: 0.05, inputTokens: 100, outputTokens: 50 });
  services.kernel.emit('trajectory:event', { sessionId: 'sess-1', eventType: 'swarm_completed', costUsd: 0.05, inputTokens: 100, outputTokens: 50 });
  const metrics = services.observability.getMetrics({});
  assert.ok(Math.abs(metrics.totalCostUsd - 0.05) < 1e-6, `Expected 0.05 without double count, got ${metrics.totalCostUsd}`);
});
