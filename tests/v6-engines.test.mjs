import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  SWARM_PRESETS,
  validateDag as validateSwarmDag,
  SwarmBlackboard,
  SwarmMessageBus,
} from '../src/orchestration/swarm-engine.mjs';
import {
  evaluateAssertions,
  computeParetoFrontier,
} from '../src/orchestration/eval-engine.mjs';
import { validateDag as validateWorkflowDag } from '../src/core/workflows.mjs';
import { computeNextRun } from '../src/core/scheduler.mjs';
import { createOmniServer } from '../src/server.mjs';

function makeTempWorkspace(prefix = 'omni-v6-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'tmp-ws' }), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function main() { return 42; }\n', 'utf8');
  return dir;
}

async function startTestServer(extraOpts = {}) {
  const instance = createOmniServer({
    dbPath: ':memory:',
    startScheduler: false,
    skipDemoSeed: true,
    ...extraOpts,
  });
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const { port } = instance.server.address();
  return {
    ...instance,
    port,
    base: `http://127.0.0.1:${port}`,
    cleanup: () => instance.shutdown({ exitCode: null, graceMs: 500 }),
  };
}

// =====================================================================
// 1. SwarmEngine & HTTP API
// =====================================================================

test('SwarmEngine: validateDag rules, presets, parallel run, blackboard concurrency, message bus, retry & abort', async () => {
  const ws = makeTempWorkspace('omni-swarm-');
  const { services, cleanup } = await startTestServer({ workspacePath: ws });

  try {
    // validateDag checks
    assert.throws(() => validateSwarmDag([]), /non-empty/i);
    assert.throws(() => validateSwarmDag([{ id: 'a' }, { id: 'a' }]), /Duplicate/i);
    assert.throws(() => validateSwarmDag([{ id: 'a' }], [{ from: 'a', to: 'missing' }]), /unknown target/i);
    assert.throws(() => validateSwarmDag([{ id: 'a' }], [{ from: 'a', to: 'a' }]), /Self-loop/i);
    assert.throws(
      () => validateSwarmDag([{ id: 'a' }, { id: 'b' }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]),
      /cycle.*a.*b|cycle.*b.*a/i
    );

    const valid = validateSwarmDag(
      [{ id: 'a' }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['a'] }, { id: 'd', deps: ['b', 'c'] }],
      []
    );
    assert.deepEqual(valid.levels, [['a'], ['b', 'c'], ['d']]);
    assert.equal(valid.topoOrder.length, 4);

    // All 4 SWARM_PRESETS plan cleanly
    assert.equal(SWARM_PRESETS.length, 4);
    for (const preset of SWARM_PRESETS) {
      const plan = services.swarmEngine.planSwarm({ presetId: preset.id, goal: 'audit repo' });
      assert.ok(plan.nodes.length >= 4);
      assert.equal(plan.topoOrder.length, plan.nodes.length);
    }

    // Run parallel DAG swarm grounded on temp workspace
    const result = await services.swarmEngine.runSwarm({
      name: 'TempWS Swarm',
      goal: 'Inspect index.js and summarize architecture',
      workspacePath: ws,
      nodes: [
        { id: 'scan', label: 'Scan', role: 'explorer', deps: [], prompt: 'Scan workspace' },
        { id: 'sec', label: 'Sec', role: 'reviewer', deps: ['scan'], prompt: 'Audit security' },
        { id: 'perf', label: 'Perf', role: 'debugger', deps: ['scan'], prompt: 'Check perf' },
        { id: 'judge', label: 'Judge', role: 'judge', deps: ['sec', 'perf'], prompt: 'Synthesize' },
      ],
      maxConcurrency: 3,
    });
    assert.equal(result.swarm.status, 'completed');
    assert.equal(result.nodes.length, 4);

    const persistedNodes = services.db.raw.prepare('SELECT COUNT(*) AS cnt FROM swarm_nodes WHERE swarm_id = ?').get(result.swarm.id);
    assert.equal(persistedNodes.cnt, 4);
    const persistedMsgs = services.db.raw.prepare('SELECT COUNT(*) AS cnt FROM swarm_messages WHERE swarm_id = ?').get(result.swarm.id);
    assert.ok(persistedMsgs.cnt >= 1);
    const traj = services.trajectory.list(result.swarm.sessionId);
    assert.ok(traj.some((e) => e.eventType === 'swarm_started'));
    assert.ok(traj.some((e) => e.eventType === 'swarm_completed'));

    // Blackboard optimistic concurrency conflict
    const bb = new SwarmBlackboard({ db: services.db, swarmId: result.swarm.id, sessionId: result.swarm.sessionId });
    bb.set('k1', 'v1', { author: 'a', expectedVersion: 0 });
    assert.throws(
      () => bb.set('k1', 'v2', { author: 'b', expectedVersion: 0 }),
      /version conflict/i
    );
    assert.equal(bb.set('k1', 'v2', { author: 'b', expectedVersion: 1 }).version, 2);

    // Message bus topic filtering
    const bus = new SwarmMessageBus({ db: services.db, swarmId: result.swarm.id, sessionId: result.swarm.sessionId });
    bus.publish({ fromNode: 'scan', toNode: 'judge', topic: 'alert', payload: { msg: 'warn' } });
    bus.publish({ fromNode: 'scan', toNode: 'judge', topic: 'info', payload: { msg: 'ok' } });
    const alerts = bus.inbox('judge', { topics: ['alert'] });
    assert.ok(alerts.length >= 1 && alerts.every((m) => m.topic === 'alert'));

    // retryNode resets and re-executes a persisted node cleanly
    const retried = await services.swarmEngine.retryNode(result.swarm.id, 'sec');
    assert.equal(retried.swarm.status, 'completed');

    // abortSwarm returns aborted: false when idle, and can abort an active controller
    assert.equal(services.swarmEngine.abortSwarm('nonexistent_swarm').aborted, false);
    const fakeCtrl = new AbortController();
    services.swarmEngine._active.set(result.swarm.id, {
      controller: fakeCtrl,
      nodeControllers: new Map([['sec', new AbortController()]]),
      sessionId: result.swarm.sessionId,
      onEvent: null,
    });
    const abortRes = services.swarmEngine.abortSwarm(result.swarm.id);
    assert.equal(abortRes.aborted, true);
    assert.equal(fakeCtrl.signal.aborted, true);
    services.swarmEngine._active.delete(result.swarm.id);
  } finally {
    await cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('SwarmEngine HTTP API: presets, sync & async 202 run, get, blackboard, messages, abort', async () => {
  const ws = makeTempWorkspace('omni-swarm-api-');
  const { base, services, cleanup } = await startTestServer({ workspacePath: ws });

  try {
    const presetsRes = await fetch(`${base}/api/v1/swarms/presets`).then((r) => r.json());
    assert.equal(presetsRes.presets.length, 4);

    // Sync run
    const syncRes = await fetch(`${base}/api/v1/swarms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'API Sync Swarm',
        goal: 'Review index.js',
        workspacePath: ws,
        nodes: [{ id: 'n1', label: 'One', role: 'explorer', deps: [], prompt: 'Scan' }],
      }),
    }).then((r) => r.json());
    assert.equal(syncRes.swarm.status, 'completed');
    const id = syncRes.swarm.id;

    // Async run -> 202
    const asyncResp = await fetch(`${base}/api/v1/swarms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        async: true,
        name: 'API Async Swarm',
        goal: 'Async review',
        workspacePath: ws,
        nodes: [{ id: 'n1', label: 'One', role: 'explorer', deps: [], prompt: 'Scan' }],
      }),
    });
    assert.equal(asyncResp.status, 202);
    const asyncBody = await asyncResp.json();
    assert.ok(asyncBody.swarm.id);

    // GET /:id, /blackboard, /messages, POST /abort
    const detail = await fetch(`${base}/api/v1/swarms/${id}`).then((r) => r.json());
    assert.equal(detail.swarm.id, id);
    const bb = await fetch(`${base}/api/v1/swarms/${id}/blackboard`).then((r) => r.json());
    assert.ok(bb.blackboard);
    const msgs = await fetch(`${base}/api/v1/swarms/${id}/messages`).then((r) => r.json());
    assert.ok(Array.isArray(msgs.messages));
    const aborted = await fetch(`${base}/api/v1/swarms/${id}/abort`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(aborted.ok, true);

    // Wait briefly for async swarm to finish before closing DB
    for (let i = 0; i < 40 && services.swarmEngine._active.size > 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
  } finally {
    await cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// =====================================================================
// 2. EvalEngine & HTTP API
// =====================================================================

test('EvalEngine: all 9 assertion types, weight, hard:true, Pareto frontier, suite CRUD, 3-model benchmark & compare', async () => {
  const { services, base, cleanup } = await startTestServer();
  try {
    // 9 assertion types
    const out = 'Result:\n```json\n{"status":"ok","count":3}\n```\nExtra details for min length check.';
    const scored = evaluateAssertions(
      out,
      [
        { type: 'contains', value: 'result', weight: 1 },
        { type: 'not_contains', value: 'forbidden', weight: 1 },
        { type: 'regex', pattern: 'count":\\s*3', weight: 2 },
        { type: 'json_valid', requiredKeys: ['status', 'count'], weight: 2 },
        { type: 'min_length', value: 20, weight: 1 },
        { type: 'max_length', value: 500, weight: 1 },
        { type: 'tool_used', value: 'read_file', weight: 1 },
        { type: 'max_latency_ms', value: 1000, weight: 1 },
        { type: 'max_cost_usd', value: 0.05, weight: 1 },
      ],
      { toolTrace: [{ tool: 'read_file' }], latencyMs: 250, costUsd: 0.01 }
    );
    assert.equal(scored.score, 100);
    assert.equal(scored.passed, true);
    assert.equal(scored.hardFailed, false);
    assert.equal(scored.results.length, 9);

    // Hard assertion failure forces passed=false even with high score
    const hardFail = evaluateAssertions(
      'hello world',
      [
        { type: 'contains', value: 'hello', weight: 9 },
        { type: 'contains', value: 'missing', weight: 1, hard: true },
      ]
    );
    assert.equal(hardFail.score, 90);
    assert.equal(hardFail.hardFailed, true);
    assert.equal(hardFail.passed, false);

    // computeParetoFrontier
    const frontier = computeParetoFrontier([
      { modelId: 'dom', avgScore: 80, avgCostUsd: 0.05, p50LatencyMs: 500 },
      { modelId: 'better', avgScore: 90, avgCostUsd: 0.02, p50LatencyMs: 300 },
      { modelId: 'free', avgScore: 70, avgCostUsd: 0, p50LatencyMs: 400 },
    ]);
    assert.equal(frontier[0].modelId, 'better');
    assert.equal(frontier[0].arenaRank, 1);
    assert.equal(frontier[0].paretoOptimal, true);
    const domEntry = frontier.find((x) => x.modelId === 'dom');
    assert.equal(domEntry.paretoOptimal, false);
    assert.ok(domEntry.dominatedBy.includes('better'));
    const freeEntry = frontier.find((x) => x.modelId === 'free');
    assert.equal(freeEntry.qualityPerDollar, null);

    // Built-in suites seeded (3) + protect built-in from delete
    const suites = services.evalEngine.listSuites();
    assert.equal(suites.length, 3);
    assert.throws(() => services.evalEngine.deleteSuite(suites[0].id), /Cannot delete built-in/i);

    // HTTP API CRUD + run + leaderboard + compare
    const created = await fetch(`${base}/api/v1/evals/suites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Custom Smoke Suite',
        category: 'smoke',
        cases: [
          {
            id: 'c1',
            title: 'Simple check',
            prompt: 'Explain cache prefix ordering',
            assertions: [{ type: 'min_length', value: 20, weight: 1 }],
          },
        ],
      }),
    });
    assert.equal(created.status, 201);
    const { suite } = await created.json();

    const runRes = await fetch(`${base}/api/v1/evals/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        suiteId: suite.id,
        modelIds: ['deepseek/deepseek-v4', 'openai/gpt-5-mini', 'google/gemini-flash'],
        maxConcurrency: 3,
      }),
    }).then((r) => r.json());
    assert.equal(runRes.run.status, 'completed');
    assert.equal(runRes.results.length, 3);
    assert.equal(runRes.leaderboard.length, 3);

    const lb = await fetch(`${base}/api/v1/evals/leaderboard?suiteId=${suite.id}`).then((r) => r.json());
    assert.equal(lb.leaderboard.length, 3);

    const cmp = await fetch(
      `${base}/api/v1/evals/compare?modelA=deepseek/deepseek-v4&modelB=openai/gpt-5-mini&suiteId=${suite.id}`
    ).then((r) => r.json());
    assert.equal(cmp.comparison.cases.length, 1);

    const del = await fetch(`${base}/api/v1/evals/suites/${suite.id}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(del.ok, true);
    assert.equal(del.deleted, true);
  } finally {
    await cleanup();
  }
});

// =====================================================================
// 3. Storage, Checkpoints, Workspace Diff, Trajectory, Workflows, Scheduler
// =====================================================================

test('db.transaction nested SAVEPOINT rollback preserves outer row while rolling back inner failure', async () => {
  const { services, cleanup } = await startTestServer();
  try {
    const db = services.db;
    db.transaction(() => {
      db.raw.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('outer_ok', '\"yes\"', ?)").run(new Date().toISOString());
      assert.throws(() => {
        db.transaction(() => {
          db.raw.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('inner_fail', '\"no\"', ?)").run(new Date().toISOString());
          throw new Error('inner boom');
        });
      }, /inner boom/);
    });
    assert.equal(db.getSetting('outer_ok'), 'yes');
    assert.equal(db.getSetting('inner_fail'), null);
  } finally {
    await cleanup();
  }
});

test('CheckpointManager: binary null-byte bit-for-bit restore, deletes post-ckpt files, list() uses file_count', async () => {
  const ws = makeTempWorkspace('omni-ckpt-');
  const { services, cleanup } = await startTestServer({ workspacePath: ws });
  try {
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0xfe, 0x42]);
    fs.writeFileSync(path.join(ws, 'blob.bin'), binBytes);

    const session = services.engine.createSession({ title: 'Binary Ckpt', workspacePath: ws });
    const ckpt = services.checkpoints.capture({ sessionId: session.id, label: 'snap1', workspacePath: ws });
    assert.equal(ckpt.fileCount, 3);

    // Mutate binary & create a new file after checkpoint
    fs.writeFileSync(path.join(ws, 'blob.bin'), Buffer.from([0xaa, 0xbb]));
    fs.writeFileSync(path.join(ws, 'created-later.txt'), 'remove me', 'utf8');

    const listed = services.checkpoints.list(session.id);
    assert.equal(listed[0].fileCount, 3);

    const restored = services.checkpoints.restore(ckpt.id);
    assert.ok(restored.deletedFiles.includes('created-later.txt'));
    assert.equal(fs.existsSync(path.join(ws, 'created-later.txt')), false);
    assert.deepEqual(fs.readFileSync(path.join(ws, 'blob.bin')), binBytes);
  } finally {
    await cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('WorkspaceManager: >220-line diff at line 280, binary file diff, concurrent conflict detection', async () => {
  const ws = makeTempWorkspace('omni-ws-diff-');
  const { services, cleanup } = await startTestServer({ workspacePath: ws });
  try {
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
    fs.writeFileSync(path.join(ws, 'long.txt'), lines.join('\n'), 'utf8');
    const origBin = Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef]);
    fs.writeFileSync(path.join(ws, 'data.bin'), origBin);

    const prep = services.workspaceManager.prepareWorkspace({
      sessionId: 'sess_ws',
      runId: 'run_ws',
      basePath: ws,
      workspaceMode: 'branch',
    });

    const edited = [...lines];
    edited[279] = 'line 280 EDITED';
    fs.writeFileSync(path.join(prep.activePath, 'long.txt'), edited.join('\n'), 'utf8');

    const diff = services.workspaceManager.computeDiff(prep.baseline, prep.activePath);
    const longFileDiff = diff.files.find((f) => f.path === 'long.txt');
    assert.ok(longFileDiff, 'Expected diff for long.txt');
    assert.ok(longFileDiff.unified.includes('line 280 EDITED'));
    assert.ok(longFileDiff.added >= 1 && longFileDiff.removed >= 1);
    assert.equal(diff.files.some((f) => f.path === 'data.bin'), false, 'Untouched binary should not appear in diff');

    // Modify base concurrently -> conflict detected
    const baseConflict = [...lines];
    baseConflict[5] = 'CONCURRENT BASE CHANGE';
    fs.writeFileSync(path.join(ws, 'long.txt'), baseConflict.join('\n'), 'utf8');

    const applied = services.workspaceManager.applyDiffToBase(diff, ws, { checkConflicts: true, strictConflicts: true });
    assert.equal(applied.conflicts.length, 1);
    assert.equal(applied.conflicts[0].path, 'long.txt');
    assert.equal(applied.conflicts[0].skipped, true);

    services.workspaceManager.discardBranch(prep.activePath);
  } finally {
    await cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('TrajectoryService: forkSession remaps IDs & clones runs/messages/system_prompt, diff/lineage/timeline, LIKE escaping', async () => {
  const { services, cleanup } = await startTestServer();
  try {
    const s = services.engine.createSession({
      title: 'Origin',
      rootModelId: 'deepseek/deepseek-v4',
    });
    // Note: AgentEngine.createSession() does not accept systemPrompt directly; set via DB as PATCH /sessions/:id does
    services.db.raw.prepare('UPDATE sessions SET system_prompt = ? WHERE id = ?').run('Custom system prompt', s.id);
    const now = new Date().toISOString();
    services.db.raw.prepare(`
      INSERT INTO agent_runs (id, session_id, role, model_id, task_prompt, status, started_at)
      VALUES ('run_orig_1', ?, 'coder', 'deepseek/deepseek-v4', 'p', 'completed', ?)
    `).run(s.id, now);
    services.db.raw.prepare(`
      INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at)
      VALUES (?, 'user', NULL, 'hello fork', '{}', ?)
    `).run(s.id, now);

    const e1 = services.trajectory.append({
      sessionId: s.id,
      runId: 'run_orig_1',
      eventType: 'step',
      actor: 'coder',
      summary: '100%_match literal',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.01,
    });
    services.trajectory.append({
      sessionId: s.id,
      runId: 'run_orig_1',
      parentEventId: e1.id,
      eventType: 'step',
      actor: 'coder',
      summary: 'plain row',
    });

    // LIKE escaping for % and _
    const literalHits = services.trajectory.list(s.id, { search: '100%_' });
    assert.equal(literalHits.length, 1);
    assert.equal(literalHits[0].summary, '100%_match literal');

    const fork = services.trajectory.forkSession(s.id, e1.id, { newModelId: 'google/gemini-flash' });
    // createSession() emits initial session_created event, so events <= e1.id is 2 (session_created + e1)
    assert.equal(fork.copiedEvents, 2);
    assert.equal(fork.copiedRuns, 1);
    assert.equal(fork.copiedMessages, 1);

    const forkedSess = services.engine.getSession(fork.sessionId);
    assert.equal(forkedSess.systemPrompt, 'Custom system prompt');
    assert.notEqual(forkedSess.runs[0].id, 'run_orig_1');

    const diff = services.trajectory.diffSessions(s.id, fork.sessionId);
    assert.ok(diff.divergence);
    const lineage = services.trajectory.getLineage(fork.sessionId);
    assert.equal(lineage.rootSessionId, s.id);
    assert.equal(lineage.tree.children[0].id, fork.sessionId);
    const timeline = services.trajectory.getTimeline(s.id);
    assert.equal(timeline.timeline.length, 3);
  } finally {
    await cleanup();
  }
});

test('WorkflowService diamond parallel DAG & cycle rejection; SchedulerService cron parser & PATCH', async () => {
  const { services, base, cleanup } = await startTestServer();
  try {
    // Cycle rejection
    assert.throws(
      () => validateWorkflowDag([{ id: 'a' }, { id: 'b' }], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]),
      /cycle/i
    );

    const wf = services.workflows.save({
      name: 'Diamond',
      nodes: [
        { id: 'A', label: 'A', type: 'agent', modelId: 'google/gemini-flash', role: 'explorer', promptTemplate: 'Start: {{input}}' },
        { id: 'B', label: 'B', type: 'agent', modelId: 'deepseek/deepseek-v4', role: 'coder', promptTemplate: 'B from {{prev}}' },
        { id: 'C', label: 'C', type: 'agent', modelId: 'openai/gpt-5-mini', role: 'reviewer', promptTemplate: 'C from {{prev}}' },
        { id: 'D', label: 'D', type: 'judge', modelId: 'xai/grok-4.7-build', role: 'judge', promptTemplate: 'Join: {{prev}}' },
      ],
      edges: [
        { from: 'A', to: 'B' },
        { from: 'A', to: 'C' },
        { from: 'B', to: 'D' },
        { from: 'C', to: 'D' },
      ],
    });
    const sess = services.engine.createSession({ title: 'WF Diamond' });
    const run = await services.workflows.run(wf.id, { sessionId: sess.id, input: 'diamond-seed' });
    assert.equal(run.stepCount, 4);
    assert.equal(run.failedCount, 0);

    // Scheduler 5-field cron parser & PATCH /api/v1/schedules/:id
    const nextIso = computeNextRun('30 9 * * 1-5', new Date('2026-12-28T08:00:00.000Z'));
    const nextDate = new Date(nextIso);
    assert.equal(nextDate.getMinutes(), 30);
    assert.equal(nextDate.getHours(), 9);

    const createdSched = await fetch(`${base}/api/v1/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Cron Test',
        cronExpr: '0 */2 * * *',
        prompt: 'ping',
        modelId: 'google/gemini-flash',
      }),
    }).then((r) => r.json());

    const patched = await fetch(`${base}/api/v1/schedules/${createdSched.schedule.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).then((r) => r.json());
    assert.equal(patched.schedule.enabled, false);
  } finally {
    await cleanup();
  }
});

// =====================================================================
// 4. Regressions (45-turn chat, webhook testOne, reverse MCP, OpenAI SSE, diagnostics)
// =====================================================================

test('Regressions: >40-turn chat messages, webhook testOne, reverse MCP, OpenAI /v1/models/:model & SSE, diagnostics & trajectory diff', async () => {
  const { services, base, cleanup } = await startTestServer();
  const originalFetch = globalThis.fetch;
  try {
    // 1. >40-turn chat-stream & GET messages keeps newest message (turn 45)
    const s = services.engine.createSession({ title: 'Long Chat' });
    const ins = services.db.raw.prepare('INSERT INTO run_messages (session_id, role, model_id, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 1; i <= 44; i++) {
      ins.run(s.id, i % 2 === 1 ? 'user' : 'assistant', i % 2 === 1 ? null : 'deepseek/deepseek-v4', `turn-${i}`, '{}', new Date(Date.now() + i).toISOString());
    }
    const streamRes = await fetch(`${base}/api/v1/sessions/${s.id}/chat-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'deepseek/deepseek-v4', content: 'turn-45-marker' }),
    }).then((r) => r.text());
    assert.ok(streamRes.includes('event: done'));

    const msgRes = await fetch(`${base}/api/v1/sessions/${s.id}/messages`).then((r) => r.json());
    assert.ok(msgRes.messages.some((m) => m.content === 'turn-45-marker'));
    assert.equal(msgRes.messages[msgRes.messages.length - 1].role, 'assistant');

    // 2. POST /api/v1/webhooks/:id/test targets only that webhook ID
    const wh1 = services.webhooks.add({ name: 'Hook1', url: 'https://one.example/hook', format: 'generic' });
    const wh2 = services.webhooks.add({ name: 'Hook2', url: 'https://two.example/hook', format: 'generic' });
    const origTestOne = services.webhooks.testOne.bind(services.webhooks);
    const testedIds = [];
    services.webhooks.testOne = async (id) => {
      testedIds.push(id);
      return { id, ok: true, status: 200 };
    };
    const whTest = await fetch(`${base}/api/v1/webhooks/${wh2.id}/test`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(whTest.ok, true);
    assert.deepEqual(testedIds, [wh2.id]);
    assert.ok(!testedIds.includes(wh1.id));
    services.webhooks.testOne = origTestOne;

    // 3. Reverse MCP /api/v1/mcp/gateway: notifications/initialized (202), ping ({}), malformed JSON (-32700)
    const notif = await fetch(`${base}/api/v1/mcp/gateway`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notif.status, 202);

    const ping = await fetch(`${base}/api/v1/mcp/gateway`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'ping' }),
    }).then((r) => r.json());
    assert.equal(ping.id, 'p1');
    assert.deepEqual(ping.result, {});

    const badRpc = await fetch(`${base}/api/v1/mcp/gateway`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    }).then((r) => r.json());
    assert.equal(badRpc.error.code, -32700);

    // 4. OpenAI GET /v1/models/:model, dummy Bearer omni-local on unauth localhost, SSE stream with include_usage
    const modelRes = await fetch(`${base}/v1/models/${encodeURIComponent('deepseek/deepseek-v4')}`, {
      headers: { Authorization: 'Bearer omni-local' },
    });
    assert.equal(modelRes.status, 200);
    const modelBody = await modelRes.json();
    assert.equal(modelBody.id, 'deepseek/deepseek-v4');

    const oaiStream = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer omni-local' },
      body: JSON.stringify({
        model: 'deepseek/deepseek-v4',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    }).then((r) => r.text());
    assert.ok(oaiStream.includes('chat.completion.chunk'));
    assert.ok(oaiStream.includes('"usage":'));
    assert.ok(oaiStream.includes('data: [DONE]'));

    // 5. Diagnostics endpoints & POST /api/v1/trajectories/diff
    const diagHealth = await fetch(`${base}/api/v1/diagnostics/health`).then((r) => r.json());
    assert.equal(diagHealth.ok, true);
    const tripRes = await fetch(`${base}/api/v1/diagnostics/circuits/openai/trip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'qa_test' }),
    }).then((r) => r.json());
    assert.equal(tripRes.circuit.state, 'OPEN');
    const circuits = await fetch(`${base}/api/v1/diagnostics/circuits`).then((r) => r.json());
    assert.equal(circuits.circuits.targets.openai.state, 'OPEN');
    const resetRes = await fetch(`${base}/api/v1/diagnostics/circuits/openai/reset`, {
      method: 'POST',
      body: '{}',
    }).then((r) => r.json());
    assert.equal(resetRes.circuit.state, 'CLOSED');
    const doctor = await fetch(`${base}/api/v1/diagnostics/doctor`, { method: 'POST', body: '{}' }).then((r) => r.json());
    assert.equal(doctor.ok, true);
    assert.ok(doctor.checks.length >= 6);

    const s2 = services.engine.createSession({ title: 'Diff Target' });
    const diffRes = await fetch(`${base}/api/v1/trajectories/diff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leftSessionId: s.id, rightSessionId: s2.id }),
    }).then((r) => r.json());
    assert.ok(diffRes.diff.metricsDelta);
  } finally {
    globalThis.fetch = originalFetch;
    await cleanup();
  }
});

// =====================================================================
// 5. CLI subprocess tests (bin/omni.mjs)
// =====================================================================

test('CLI bin/omni.mjs: --version, --help without creating data/omni-agent.sqlite, unknown exit 1, models exit 0', () => {
  const cliPath = path.resolve('bin/omni.mjs');
  const tmpDir = makeTempWorkspace('omni-cli-');
  try {
    const ver = spawnSync(process.execPath, [cliPath, '--version'], { cwd: tmpDir, encoding: 'utf8' });
    assert.equal(ver.status, 0);
    assert.match(ver.stdout, /omni v\d+\.\d+\.\d+/);

    const help = spawnSync(process.execPath, [cliPath, '--help'], { cwd: tmpDir, encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /OmniAgent Platform CLI/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'data', 'omni-agent.sqlite')), false);

    const unknown = spawnSync(process.execPath, [cliPath, 'definitely-unknown-cmd'], { cwd: tmpDir, encoding: 'utf8' });
    assert.equal(unknown.status, 1);

    const models = spawnSync(process.execPath, [cliPath, 'models'], { cwd: tmpDir, encoding: 'utf8' });
    assert.equal(models.status, 0);
    assert.match(models.stdout, /deepseek\/deepseek-v4/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
