import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createDatabase } from '../src/core/db.mjs';
import { createSecretVault } from '../src/core/crypto.mjs';
import { WebhookService } from '../src/core/webhook.mjs';
import { KnowledgeBase, chunkText, sanitizeFtsQuery } from '../src/core/knowledge.mjs';
import { MemoryService, MEMORY_KINDS } from '../src/core/memory.mjs';
import {
  PromptStudio,
  extractVariables,
  renderTemplate,
  diffPromptText,
} from '../src/core/prompts.mjs';
import { ObservabilityService, computePercentile } from '../src/core/observability.mjs';
import { CodeIntelService } from '../src/core/code-intel.mjs';
import {
  exportSwarmReport,
  exportEvalReport,
  exportSessionReport,
  exportCodeIntelReport,
} from '../src/core/exporter.mjs';
import { createOmniServer } from '../src/server.mjs';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

function makeTempDir(prefix = 'omni-v7-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTempWorkspace(prefix = 'omni-v7-ws-') {
  const dir = makeTempDir(prefix);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'tmp-v7-ws' }), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export function main() { return 42; }\n', 'utf8');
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

function assertNoScriptOrExternalCdn(html) {
  assert.doesNotMatch(html, /<script\b/i, 'HTML export must contain zero <script tags');
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*['"]?https?:\/\//i, 'HTML export must contain zero external http(s) links');
  assert.doesNotMatch(html, /@import\s+url\(\s*['"]?https?:\/\//i, 'HTML export must contain zero external CSS imports');
  assert.doesNotMatch(html, /https?:\/\//i, 'HTML export must contain zero external http:// or https:// URLs');
}

// =====================================================================
// 1. SQLite Migration v3 & FTS5 (db.mjs)
// =====================================================================

test('db.mjs Migration v3: FTS5 enabled, 6 base tables, 2 FTS5 tables, 3 triggers, 7 indexes, migrations 1..3', (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());

  assert.equal(db.hasFts5, true);

  const migrations = db.raw
    .prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC')
    .all()
    .map((r) => Number(r.version));
  assert.deepEqual(migrations, [1, 2, 3]);

  const tables = new Set(
    db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name)
  );
  for (const tbl of [
    'kb_documents',
    'kb_chunks',
    'memories',
    'prompt_templates',
    'prompt_versions',
    'obs_spans',
    'kb_chunks_fts',
    'memories_fts',
  ]) {
    assert.ok(tables.has(tbl), `Missing expected table: ${tbl}`);
  }

  // Verify the 2 FTS5 tables are genuinely virtual tables using fts5
  const ftsRows = db.raw
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('kb_chunks_fts', 'memories_fts') ORDER BY name")
    .all();
  assert.equal(ftsRows.length, 2);
  for (const row of ftsRows) {
    assert.match(row.sql, /USING\s+fts5/i, `${row.name} must be an FTS5 virtual table`);
  }

  const triggers = new Set(
    db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all()
      .map((r) => r.name)
  );
  for (const trg of ['kb_chunks_ai', 'kb_chunks_ad', 'kb_chunks_au']) {
    assert.ok(triggers.has(trg), `Missing expected trigger: ${trg}`);
  }

  const indexes = new Set(
    db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name)
  );
  for (const idx of [
    'idx_kb_docs_collection',
    'idx_kb_chunks_doc',
    'idx_memories_kind_pinned',
    'idx_prompt_versions_tpl',
    'idx_obs_spans_trace',
    'idx_obs_spans_started',
    'idx_obs_spans_kind_status',
  ]) {
    assert.ok(indexes.has(idx), `Missing expected index: ${idx}`);
  }
});

// =====================================================================
// 2. Webhook Secret Vault Encryption (webhook.mjs)
// =====================================================================

test('webhook.mjs: add() encrypts secret with AES-256-GCM, list() masks secret, migrateSecrets() is idempotent', (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());
  const vault = createSecretVault({ dataDir: null });
  const webhooks = new WebhookService(db, null, null, vault);

  const plaintext = 'whsec_super_secret_value_12345';
  const added = webhooks.add({
    name: 'Encrypted Hook',
    url: 'https://hooks.example.com/omni',
    events: ['plan_proposed'],
    format: 'generic',
    secret: plaintext,
  });

  assert.equal(added.hasSecret, true);
  assert.equal('secret' in added, false, 'add() return must not expose secret');

  // Inspect raw DB setting to confirm AES-256-GCM ciphertext envelope
  const rawList = db.getSetting('webhooks', []);
  assert.equal(rawList.length, 1);
  assert.ok(rawList[0].secret.startsWith('enc:v1:'), 'Secret in DB must be encrypted as enc:v1:...');
  assert.ok(!rawList[0].secret.includes(plaintext), 'Ciphertext must not contain plaintext');
  assert.equal(vault.decrypt(rawList[0].secret, `webhook:${rawList[0].id}`), plaintext);

  // list() exposes hasSecret: true with zero plaintext/ciphertext leak
  const listed = webhooks.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hasSecret, true);
  assert.equal('secret' in listed[0], false, 'list() must not leak secret property');
  const serialized = JSON.stringify(listed);
  assert.ok(!serialized.includes(plaintext));
  assert.ok(!serialized.includes('enc:v1:'));

  // Inject legacy plaintext webhook entry and verify migrateSecrets() idempotency
  const legacyId = 'wh_legacy01';
  const legacySecret = 'legacy_plaintext_secret_987';
  db.setSetting('webhooks', [
    ...rawList,
    {
      id: legacyId,
      name: 'Legacy Hook',
      url: 'https://legacy.example.com/hook',
      events: ['task_completed'],
      format: 'slack',
      secret: legacySecret,
      enabled: true,
      sentCount: 0,
      lastStatus: null,
      createdAt: new Date().toISOString(),
    },
  ]);

  const migratedFirst = webhooks.migrateSecrets();
  assert.equal(migratedFirst, 1);

  const afterMigrate = db.getSetting('webhooks', []);
  const migratedRecord = afterMigrate.find((w) => w.id === legacyId);
  assert.ok(migratedRecord.secret.startsWith('enc:v1:'));
  assert.equal(vault.decrypt(migratedRecord.secret, `webhook:${legacyId}`), legacySecret);

  // Second run is a no-op (idempotent)
  const migratedSecond = webhooks.migrateSecrets();
  assert.equal(migratedSecond, 0);

  // list() still masks everything
  const finalList = webhooks.list();
  assert.equal(finalList.length, 2);
  assert.ok(finalList.every((w) => w.hasSecret === true && !('secret' in w)));
});

// =====================================================================
// 3. KnowledgeBase FTS5 Hybrid RAG (knowledge.mjs)
// =====================================================================

test('knowledge.mjs: chunkText heading + fenced # safety, sanitizeFtsQuery, EN+CJK search, dedup, FTS5 integrity, indexWorkspace, retrieveContext', (t) => {
  const db = createDatabase(':memory:');
  const ws = makeTempDir('omni-v7-kb-');
  t.after(() => {
    db.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  // 1. chunkText heading awareness + fenced `#` preservation
  const markdown = [
    '# Architecture Overview',
    'Circuit breaker protects upstream model providers from cascading timeouts.',
    '',
    '```bash',
    '# This is a shell comment inside a fence, NOT a markdown heading',
    'export OMNI_MODE=production',
    '```',
    '',
    '## Caching Strategy',
    'Prefix cache ordering achieves 92% token cache hits across multi-turn sessions.',
  ].join('\n');

  const chunks = chunkText(markdown, { maxChars: 600, overlapChars: 60, kind: 'markdown' });
  assert.equal(chunks.length, 2, 'Fenced # comment must not split the section');
  assert.equal(chunks[0].heading, 'Architecture Overview');
  assert.ok(chunks[0].content.includes('# This is a shell comment inside a fence'));
  assert.equal(chunks[1].heading, 'Caching Strategy');

  // 2. sanitizeFtsQuery syntax safety
  const nastyQueries = [
    'AND OR NOT NEAR * ^ : - + (foo) "bar"',
    'unclosed "quote and (paren [bracket]',
    'foo:bar* NEAR/3 "baz^1"',
    '*** --- +++ :::',
    '架构设计 AND (安全审计 OR "缓存命中率")',
  ];
  for (const q of nastyQueries) {
    const safe = sanitizeFtsQuery(q);
    if (safe) {
      assert.doesNotThrow(() => {
        db.raw.prepare('SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?').all(safe);
      }, `Sanitized query should never throw in FTS5: ${q} -> ${safe}`);
    }
  }
  assert.equal(sanitizeFtsQuery('   *** ---   '), '');

  // 3. Ingest + SHA-256 deduplication + English BM25 + CJK bigram search
  const kb = new KnowledgeBase({ db });
  assert.equal(kb.hasFts5, true);

  const first = kb.ingestDocument({
    collection: 'docs',
    title: 'Gateway Guide',
    sourcePath: 'docs/gateway.md',
    content: markdown,
    tags: ['architecture', 'gateway'],
  });
  assert.equal(first.skipped, false);
  assert.equal(first.doc.chunkCount, 2);

  // Re-ingest identical content -> SHA-256 dedup skips re-chunking
  const dup = kb.ingestDocument({
    collection: 'docs',
    title: 'Gateway Guide',
    sourcePath: 'docs/gateway.md',
    content: markdown,
    tags: ['architecture', 'gateway'],
  });
  assert.equal(dup.skipped, true);
  assert.equal(dup.doc.id, first.doc.id);

  // CJK doc
  const cjkDoc = kb.ingestDocument({
    collection: 'docs',
    title: '系统安全手册',
    sourcePath: 'docs/security-zh.md',
    content: '# 安全边界\n系统采用三层沙箱隔离机制与路径遍历防护，所有密钥通过 AES-256-GCM 加密存储于本地保险箱。',
    tags: ['security', 'zh'],
  });
  assert.equal(cjkDoc.skipped, false);

  const enHits = kb.search('circuit breaker timeouts', { collection: 'docs', topK: 5 });
  assert.ok(enHits.length >= 1);
  assert.equal(enHits[0].docId, first.doc.id);
  assert.ok(enHits[0].score > 0);

  const zhHits = kb.search('沙箱隔离机制', { collection: 'docs', topK: 5 });
  assert.ok(zhHits.length >= 1);
  assert.equal(zhHits[0].docId, cjkDoc.doc.id);

  // retrieveContext respects maxChars
  const longDoc = kb.ingestDocument({
    collection: 'docs',
    title: 'Long Spec',
    sourcePath: 'docs/long.md',
    content: '# Long Spec\n' + 'circuit breaker resilience telemetry '.repeat(120),
  });
  assert.equal(longDoc.skipped, false);

  const maxChars = 420;
  const ctx = kb.retrieveContext('circuit breaker', { collection: 'docs', topK: 5, maxChars });
  assert.ok(ctx.text.length > 0);
  assert.ok(ctx.text.length <= maxChars, `retrieveContext length ${ctx.text.length} exceeded maxChars ${maxChars}`);
  assert.ok(ctx.sources.length >= 1);

  // deleteDocument cleans FTS5 cleanly & passes integrity-check
  assert.equal(kb.deleteDocument(first.doc.id), true);
  assert.equal(kb.deleteDocument(first.doc.id), false);
  assert.doesNotThrow(() => {
    db.raw.prepare("INSERT INTO kb_chunks_fts(kb_chunks_fts) VALUES('integrity-check')").run();
  }, 'kb_chunks_fts integrity-check must pass after deleteDocument');

  // indexWorkspace skips binary files and prunes missing files
  fs.writeFileSync(path.join(ws, 'guide.md'), '# Workspace Guide\nHybrid FTS5 retrieval engine documentation.', 'utf8');
  fs.writeFileSync(path.join(ws, 'obsolete.md'), '# Obsolete\nThis file will be deleted and pruned.', 'utf8');
  fs.writeFileSync(path.join(ws, 'binary.js'), Buffer.from([0x61, 0x00, 0x62, 0x63, 0x00]));
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'ignored.js'), 'export const ignored = true;\n', 'utf8');

  const idx1 = kb.indexWorkspace({ workspacePath: ws, collection: 'ws', pruneMissing: true });
  assert.equal(idx1.indexed, 2, 'Should index guide.md and obsolete.md only (skip binary & node_modules)');
  assert.ok(idx1.skipped >= 1, 'Binary file should increment skipped count');
  assert.equal(kb.listDocuments({ collection: 'ws' }).length, 2);

  // Remove obsolete.md and re-index with pruneMissing: true
  fs.unlinkSync(path.join(ws, 'obsolete.md'));
  const idx2 = kb.indexWorkspace({ workspacePath: ws, collection: 'ws', pruneMissing: true });
  assert.equal(idx2.removed, 1);
  assert.equal(kb.listDocuments({ collection: 'ws' }).length, 1);
  assert.equal(kb.listDocuments({ collection: 'ws' })[0].sourcePath, 'guide.md');

  assert.doesNotThrow(() => {
    db.raw.prepare("INSERT INTO kb_chunks_fts(kb_chunks_fts) VALUES('integrity-check')").run();
  });

  const stats = kb.getStats();
  assert.equal(stats.fts5Enabled, true);
  assert.ok(stats.totalDocs >= 2);
});

// =====================================================================
// 4. MemoryService (memory.mjs)
// =====================================================================

test('memory.mjs: remember dedupe + tag merge + pin preservation, hybrid recall, formatMemoryBlock, extractFromSession, FTS5 integrity', (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());

  const mem = new MemoryService({ db });
  assert.equal(MEMORY_KINDS.length, 5);

  // Remember + pin
  const m1 = mem.remember({
    scope: 'global',
    kind: 'preference',
    title: 'Zero Dependency Policy',
    content: 'Use Node.js built-in modules only.',
    tags: ['architecture', 'deps'],
    importance: 0.7,
    pinned: true,
  });
  assert.equal(m1.deduplicated, false);
  assert.equal(m1.pinned, true);

  // Duplicate with different case/whitespace + new tags + pinned:false must merge tags and preserve pin
  const m1Dup = mem.remember({
    scope: 'global',
    kind: 'preference',
    title: '  zero   dependency policy ',
    content: 'Always use Node.js built-in modules only; zero external npm packages.',
    tags: ['deps', 'policy', 'nodejs'],
    importance: 0.65,
    pinned: false,
  });
  assert.equal(m1Dup.deduplicated, true);
  assert.equal(m1Dup.id, m1.id);
  assert.equal(m1Dup.pinned, true, 'Dedupe update must preserve pinned=true');
  assert.ok(m1Dup.importance > 0.7, 'Dedupe update should bump importance');
  for (const tag of ['architecture', 'deps', 'policy', 'nodejs']) {
    assert.ok(m1Dup.tags.includes(tag), `Merged tags should contain "${tag}"`);
  }

  // Add older vs newer memories to verify recency decay + CJK recall
  const oldMem = mem.remember({
    scope: 'global',
    kind: 'fact',
    title: 'Legacy Gateway Note',
    content: 'Gateway throttling uses sliding window counters.',
    importance: 0.6,
  });
  const newMem = mem.remember({
    scope: 'global',
    kind: 'fact',
    title: 'Recent Gateway Note',
    content: 'Gateway throttling uses sliding window counters.',
    importance: 0.6,
  });
  const ninetyDaysAgo = new Date(Date.now() - 90 * 86_400_000).toISOString();
  db.raw.prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?').run(ninetyDaysAgo, ninetyDaysAgo, oldMem.id);

  mem.remember({
    scope: 'global',
    kind: 'decision',
    title: '缓存架构决策',
    content: '系统统一采用前缀缓存排序策略以提升命中率至 92%。',
    tags: ['缓存', '架构'],
    importance: 0.8,
  });

  const recalledGateway = mem.recall('gateway throttling', { topK: 5, includePinned: true });
  assert.ok(recalledGateway.some((m) => m.id === m1.id), 'Pinned memory should be included in recall');
  const oldIdx = recalledGateway.findIndex((m) => m.id === oldMem.id);
  const newIdx = recalledGateway.findIndex((m) => m.id === newMem.id);
  assert.ok(newIdx !== -1 && oldIdx !== -1 && newIdx < oldIdx, 'Newer memory must outrank 90-day-old memory');

  const recalledCjk = mem.recall('前缀缓存', { topK: 5 });
  assert.ok(recalledCjk.length >= 1);
  assert.ok(recalledCjk.some((m) => m.title === '缓存架构决策'));

  // formatMemoryBlock
  const block = mem.formatMemoryBlock('前缀缓存', { scope: 'global', maxChars: 1200, topK: 4 });
  assert.equal(block.includes('## Long-Term Memory'), true);
  assert.ok(block.includes('[pinned]'));
  assert.ok(block.toLowerCase().includes('zero dependency policy'));
  assert.ok(block.length <= 1200);

  // extractFromSession creates linked memories
  const now = new Date().toISOString();
  const sessId = 'sess_mem_extract';
  db.raw.prepare(`
    INSERT INTO sessions (
      id, title, status, root_model_id, workspace_path, plan_status, plan_json, created_at, updated_at
    ) VALUES (?, ?, 'completed', 'deepseek/deepseek-v4', ?, 'approved', ?, ?, ?)
  `).run(
    sessId,
    'Security Audit Session',
    process.cwd(),
    JSON.stringify({
      title: 'Approved Security Remediation Plan',
      summary: 'Enforce strict workspace containment and sanitize download filenames.',
      steps: ['Audit routes', 'Add tests'],
    }),
    now,
    now
  );
  db.raw.prepare(`
    INSERT INTO trajectory_events (session_id, event_type, actor, summary, payload, created_at)
    VALUES (?, 'model_call_blocked', 'guard', 'Blocked SSRF vulnerability targeting cloud metadata endpoint', ?, ?)
  `).run(sessId, JSON.stringify({ reason: '169.254.169.254 denied by SSRF guard' }), now);
  db.raw.prepare(`
    INSERT INTO run_messages (session_id, role, content, meta_json, created_at)
    VALUES (?, 'user', 'Always prefer concise structured TypeScript interfaces over loose objects.', '{}', ?)
  `).run(sessId, now);

  const ext = mem.extractFromSession(sessId, { maxMemories: 5, scope: 'global' });
  assert.equal(ext.scanned.sessionFound, true);
  assert.ok(ext.extracted.length >= 2, `Expected >=2 extracted memories, got ${ext.extracted.length}`);
  assert.ok(ext.extracted.every((m) => m.sourceSessionId === sessId), 'All extracted memories must link sourceSessionId');

  // Remove one memory and verify memories_fts integrity-check
  const removed = mem.remove(oldMem.id);
  assert.equal(removed.removed, true);
  assert.doesNotThrow(() => {
    db.raw.prepare("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')").run();
  }, 'memories_fts integrity-check must pass');

  const stats = mem.getStats();
  assert.equal(stats.fts5Enabled, true);
  assert.ok(stats.total >= 4);
  assert.equal(stats.pinned, 1);
});

// =====================================================================
// 5. PromptStudio (prompts.mjs)
// =====================================================================

test('prompts.mjs: 6 built-ins protected, extractVariables, renderTemplate strict & proto guard, diff, CRUD, versions, concurrent A/B', async (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());

  let inflight = 0;
  let maxInflight = 0;
  const mockAdapters = {
    async invoke({ systemPrompt, messages }) {
      inflight++;
      if (inflight > maxInflight) maxInflight = inflight;
      await new Promise((r) => setTimeout(r, 25));
      inflight--;
      const isB = systemPrompt.includes('VERSION_B_MARKER');
      return {
        mode: 'simulated',
        content: isB
          ? '# Executive Summary\n\n- **Finding**: Verified fix.\n- **Impact**: High.\n- **Action**: Deploy now.\n- **Owner**: Security.\n\n```json\n{"ok":true}\n```'
          : 'short output',
        latencyMs: isB ? 40 : 120,
        durationMs: isB ? 40 : 120,
        costUsd: isB ? 0.002 : 0.01,
        inputTokens: 100,
        outputTokens: 60,
        cachedTokens: isB ? 80 : 10,
      };
    },
  };

  const studio = new PromptStudio({ db, adapters: mockAdapters });

  // 6 built-in templates seeded & delete-protected
  const builtins = studio.listTemplates();
  assert.equal(builtins.length, 6);
  assert.ok(builtins.every((tpl) => tpl.isBuiltin === true));
  assert.throws(
    () => studio.deleteTemplate(builtins[0].id),
    (err) => err.code === 'BUILTIN_PROTECTED' && err.status === 403
  );

  // extractVariables
  assert.deepEqual(
    extractVariables('Hello {{user.name}}, task={{task}}, repeat={{user.name}}, env={{env}}'),
    ['user.name', 'task', 'env']
  );

  // renderTemplate strict mode & prototype traversal guard
  assert.equal(renderTemplate('Hi {{user.name}}!', { user: { name: 'Ada' } }, { strict: true }), 'Hi Ada!');
  assert.throws(
    () => renderTemplate('Hi {{missing}}', {}, { strict: true }),
    (err) => err.code === 'MISSING_TEMPLATE_VARIABLES' && err.missingVariables.includes('missing')
  );
  assert.throws(
    () => renderTemplate('Leak {{__proto__.polluted}}', {}, { strict: true }),
    (err) => err.code === 'MISSING_TEMPLATE_VARIABLES'
  );
  assert.throws(
    () => renderTemplate('Leak {{constructor.prototype.toString}}', { a: {} }, { strict: true }),
    (err) => err.code === 'MISSING_TEMPLATE_VARIABLES'
  );
  assert.throws(
    () => renderTemplate('Leak {{obj.constructor.name}}', { obj: {} }, { strict: true }),
    (err) => err.code === 'MISSING_TEMPLATE_VARIABLES'
  );

  // diffPromptText
  const d = diffPromptText('line 1\nold line\nline 3', 'line 1\nnew line\nextra\nline 3');
  assert.equal(d.removed, 1);
  assert.equal(d.added, 2);
  assert.equal(d.unchanged, 2);

  // Custom template CRUD + addVersion + activateVersion
  const custom = studio.createTemplate({
    slug: 'custom-qa-tpl',
    name: 'Custom QA Template',
    category: 'qa',
    systemPrompt: 'VERSION_A_MARKER review {{target}}',
    userTemplate: 'Analyze {{target}} thoroughly.',
  });
  assert.equal(custom.isBuiltin, false);
  assert.equal(custom.activeVersion, 1);

  const v2 = studio.addVersion(custom.slug, {
    systemPrompt: 'VERSION_B_MARKER review {{target}} with JSON',
    userTemplate: 'Analyze {{target}} thoroughly and output JSON.',
    notes: 'Structured output upgrade',
    activate: false,
  });
  assert.equal(v2.version, 2);
  assert.equal(studio.getTemplate(custom.slug).activeVersion, 1, 'activate:false must keep v1 active');

  const activated = studio.activateVersion(custom.slug, 2);
  assert.equal(activated.activeVersion, 2);

  const verDiff = studio.diffVersions(custom.slug, 1, 2);
  assert.ok(verDiff.systemDiff.added >= 1 && verDiff.systemDiff.removed >= 1);

  // Concurrent runAbTest
  const ab = await studio.runAbTest({
    templateId: custom.slug,
    versionA: 1,
    versionB: 2,
    modelId: 'deepseek/deepseek-v4',
    vars: { target: 'auth middleware' },
  });
  assert.equal(maxInflight, 2, 'runAbTest must invoke version A and version B concurrently');
  assert.equal(ab.winner, 'B');
  assert.ok(ab.versionB.score > ab.versionA.score);
  assert.ok(ab.deltaCostUsd < 0);

  const deleted = studio.deleteTemplate(custom.id);
  assert.equal(deleted.deleted, true);
  assert.equal(studio.getTemplate(custom.id), null);
});

// =====================================================================
// 6. ObservabilityService (observability.mjs)
// =====================================================================

test('observability.mjs: computePercentile, circular attrs, traces/waterfall, metrics, all 4 anomaly kinds, OTLP hex IDs, prune', (t) => {
  const db = createDatabase(':memory:');
  t.after(() => db.close());

  const obs = new ObservabilityService({ db });

  // computePercentile
  assert.equal(computePercentile([], 95), 0);
  assert.equal(computePercentile([42], 99), 42);
  const sample = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(computePercentile(sample, 50), 55);
  assert.equal(computePercentile(sample, 0.95), computePercentile(sample, 95));
  assert.ok(computePercentile(sample, 95) >= 95);
  assert.ok(computePercentile(sample, 99) >= 99);

  // startSpan / end with circular attributes
  const circular = { label: 'root-meta' };
  circular.self = circular;
  const rootSpan = obs.startSpan({
    sessionId: 'sess_obs_1',
    kind: 'agent',
    name: 'root.orchestrate',
    modelId: 'anthropic/claude-opus-4.7',
    attributes: circular,
  });
  const childSpan = obs.startSpan({
    traceId: rootSpan.traceId,
    parentSpanId: rootSpan.spanId,
    sessionId: 'sess_obs_1',
    kind: 'tool',
    name: 'tool.read_file',
  });
  const endedChild = childSpan.end({ status: 'ok', durationMs: 120, inputTokens: 200, outputTokens: 50, costUsd: 0.001 });
  const endedRoot = rootSpan.end({ status: 'ok', durationMs: 500, inputTokens: 1000, outputTokens: 300, cachedTokens: 800, costUsd: 0.01 });
  assert.equal(endedChild.status, 'ok');
  assert.equal(endedRoot.status, 'ok');

  const traces = obs.listTraces({ sessionId: 'sess_obs_1' });
  assert.equal(traces.length, 1);
  assert.equal(traces[0].spanCount, 2);

  const waterfall = obs.getTraceWaterfall(rootSpan.traceId);
  assert.equal(waterfall.length, 2);
  assert.equal(waterfall[0].depth, 0);
  assert.equal(waterfall[0].childrenCount, 1);
  assert.equal(waterfall[1].depth, 1);
  assert.equal(waterfall[1].relativeStartMs >= 0, true);

  // Seed spans triggering ALL 4 anomaly kinds: cost_spike, error_rate, latency, cache_drop
  // Earlier hours have high cache hit rate & low cost; most recent hour (now) spikes cost, errors, latency, and drops cache hit to 0%.
  const now = Date.now();
  const h3 = new Date(now - 3 * 3_600_000).toISOString();
  const h2 = new Date(now - 2 * 3_600_000).toISOString();
  const hNow = new Date(now + 1000).toISOString();

  obs.recordSpan({
    traceId: 'tr_anom_1',
    kind: 'llm',
    name: 'baseline-a',
    modelId: 'flaky/model',
    status: 'ok',
    durationMs: 200,
    inputTokens: 1000,
    cachedTokens: 850,
    outputTokens: 100,
    costUsd: 0.05,
    startedAt: h3,
  });
  obs.recordSpan({
    traceId: 'tr_anom_2',
    kind: 'llm',
    name: 'baseline-b',
    modelId: 'flaky/model',
    status: 'error',
    durationMs: 300,
    inputTokens: 1000,
    cachedTokens: 800,
    outputTokens: 100,
    costUsd: 0.05,
    errorMessage: 'upstream timeout',
    startedAt: h2,
  });
  obs.recordSpan({
    traceId: 'tr_anom_3',
    kind: 'llm',
    name: 'spike-and-slow',
    modelId: 'flaky/model',
    status: 'error',
    durationMs: 22_000,
    inputTokens: 5000,
    cachedTokens: 0,
    outputTokens: 100,
    costUsd: 1.50,
    errorMessage: 'rate limit',
    startedAt: hNow,
  });

  const metrics = obs.getMetrics({ windowHours: 24 });
  assert.ok(metrics.totalSpans >= 5);
  assert.ok(metrics.latency.p95 >= metrics.latency.p50);
  assert.ok(metrics.latency.p99 >= metrics.latency.p95);

  const { anomalies } = obs.detectAnomalies({ windowHours: 24 });
  const kinds = new Set(anomalies.map((a) => a.kind));
  assert.ok(kinds.has('cost_spike'), `Expected cost_spike anomaly, got ${[...kinds]}`);
  assert.ok(kinds.has('error_rate'), `Expected error_rate anomaly, got ${[...kinds]}`);
  assert.ok(kinds.has('latency'), `Expected latency anomaly, got ${[...kinds]}`);
  assert.ok(kinds.has('cache_drop'), `Expected cache_drop anomaly, got ${[...kinds]}`);

  // exportOtlpJson produces valid 32-hex traceId & 16-hex spanId/parentSpanId
  const otlp = obs.exportOtlpJson({ traceId: rootSpan.traceId });
  const otlpSpans = otlp.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(otlpSpans.length, 2);
  for (const sp of otlpSpans) {
    assert.match(sp.traceId, /^[0-9a-f]{32}$/);
    assert.match(sp.spanId, /^[0-9a-f]{16}$/);
    if (sp.parentSpanId) {
      assert.match(sp.parentSpanId, /^[0-9a-f]{16}$/);
    }
  }

  // pruneOldSpans removes aged spans only
  const oldDate = new Date(Date.now() - 45 * 86_400_000).toISOString();
  obs.recordSpan({ traceId: 'tr_old', kind: 'internal', name: 'old-span', startedAt: oldDate });
  const pruned = obs.pruneOldSpans(30);
  assert.equal(pruned.deleted, 1);
  assert.equal(obs.getTraceWaterfall('tr_old').length, 0);
  assert.equal(obs.getTraceWaterfall(rootSpan.traceId).length, 2);
});

// =====================================================================
// 7. CodeIntelService (code-intel.mjs)
// =====================================================================

test('code-intel.mjs: circular deps a.mjs -> b.mjs -> a.mjs, symbols/exports/TODOs, hotspots, fuzzy search, summary, markdown, ignores', () => {
  const repo = makeTempDir('omni-v7-ci-');
  try {
    fs.writeFileSync(
      path.join(repo, 'a.mjs'),
      [
        "import { helperB } from './b.mjs';",
        '// TODO: decouple mutual dependency with b.mjs',
        'export function alphaOrchestrator(x) {',
        '  if (x > 0) {',
        '    return helperB(x - 1);',
        '  }',
        '  return 0;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'b.mjs'),
      [
        "import { alphaOrchestrator } from './a.mjs';",
        '// FIXME: guard recursion depth',
        'export class BetaService {',
        '  run(n) {',
        '    return n > 1 ? alphaOrchestrator(n) : 1;',
        '  }',
        '}',
        'export function helperB(n) {',
        '  return new BetaService().run(n);',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(repo, 'bin.js'), Buffer.from([0x65, 0x78, 0x00, 0xff]));
    fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'export const skip = 1;\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'bundle.js'), 'export const built = 1;\n', 'utf8');

    const ci = new CodeIntelService({ workspacePath: repo });
    const scan = ci.scan({ force: true });

    assert.equal(scan.stats.totalFiles, 2, 'Should skip binary, node_modules, and dist');
    assert.ok(scan.cycles.length >= 1, 'Expected circular dependency detection');
    assert.ok(
      scan.cycles.some((c) => c.includes('a.mjs') && c.includes('b.mjs')),
      `Expected cycle containing a.mjs and b.mjs, got ${JSON.stringify(scan.cycles)}`
    );
    assert.ok(scan.todos.length >= 2);
    assert.ok(scan.todos.some((t) => t.tag === 'TODO'));
    assert.ok(scan.todos.some((t) => t.tag === 'FIXME'));
    assert.ok(scan.hotspots.length === 2);
    assert.ok(scan.hotspots[0].hotspotScore > 0);

    // Fuzzy searchSymbols
    const hits = ci.searchSymbols('BetaSvc');
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].name, 'BetaService');
    assert.equal(hits[0].exported, true);

    // getFileSummary
    const summary = ci.getFileSummary('a.mjs');
    assert.ok(summary);
    assert.ok(summary.exports.includes('alphaOrchestrator'));
    assert.ok(summary.importedBy.includes('b.mjs'));
    assert.equal(summary.isCycle, true);

    // toMarkdownReport
    const md = ci.toMarkdownReport(scan);
    assert.ok(md.includes('# Code Intelligence Report'));
    assert.ok(md.includes('a.mjs'));
    assert.ok(md.includes('Circular Dependencies'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// =====================================================================
// 8. Report Exporter (exporter.mjs)
// =====================================================================

test('exporter.mjs: all 4 exporters × 3 formats, zero <script>, zero external CDN URLs, XSS escaping', () => {
  const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
  const formats = ['markdown', 'html', 'json'];

  const swarmSample = {
    swarm: {
      id: 'sw_xss_1',
      name: `Swarm ${xss}`,
      goal: `Test ${xss}`,
      status: 'completed',
      budgetUsd: 2.0,
      spentUsd: 0.1234,
      summary: xss,
      startedAt: '2026-12-30T00:00:00.000Z',
      finishedAt: '2026-12-30T00:01:00.000Z',
    },
    nodes: [
      { id: 'n1', label: xss, role: 'coder', modelId: 'deepseek/deepseek-v4', status: 'completed', attempts: 1, durationMs: 500, inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
    ],
    blackboard: { finding: xss },
    messages: [{ fromNode: 'n1', toNode: '*', topic: 'finding', payload: { text: xss }, createdAt: '2026-12-30T00:00:10.000Z' }],
    artifacts: [{ title: xss, content: xss }],
  };

  const evalSample = {
    run: { id: 'ev_xss_1', suiteId: 's1', suiteName: xss, suiteCategory: 'security', status: 'completed', completedCells: 1, totalCells: 1, totalCostUsd: 0.02 },
    leaderboard: [{ rank: 1, modelId: 'deepseek/deepseek-v4', avgScore: 95, passRate: 1, avgLatencyMs: 250, avgCostUsd: 0.02, totalCostUsd: 0.02, pareto: true }],
    results: [{ caseId: xss, modelId: 'deepseek/deepseek-v4', status: 'completed', passed: true, deterministicScore: 95, finalScore: 95, latencyMs: 250, costUsd: 0.02 }],
  };

  const sessionSample = {
    id: 'sess_xss_1',
    title: xss,
    rootModelId: 'anthropic/claude-opus-4.7',
    sandboxMode: 'read-only',
    workspacePath: '/tmp/ws',
    budgetUsd: 5,
    totalCostUsd: 0.05,
    runs: [{ id: 'r1', role: 'root', modelId: 'anthropic/claude-opus-4.7', status: 'completed', costUsd: 0.05 }],
    artifacts: [{ id: 'a1', title: xss, kind: 'markdown', content: xss }],
  };
  const timelineSample = [{ step: 1, eventType: 'user_prompt', actor: 'user', summary: xss, costUsd: 0, cumCostUsd: 0, createdAt: '2026-12-30T00:00:00.000Z' }];

  const ciSample = {
    workspacePath: xss,
    scannedAt: '2026-12-30T00:00:00.000Z',
    stats: { totalFiles: 2, totalLines: 50, totalCodeLines: 40, totalSymbols: 4, totalExports: 2, totalEdges: 2, cycleCount: 1, totalTodos: 1, byLanguage: { javascript: 2 } },
    hotspots: [{ path: xss, language: 'javascript', lines: 30, complexity: 4, inDegree: 1, todoCount: 1, hotspotScore: 22.5, isCycle: true }],
    cycles: [['a.mjs', 'b.mjs', 'a.mjs']],
    todos: [{ file: 'a.mjs', line: 2, tag: 'TODO', snippet: xss }],
  };

  const exporters = [
    ['swarm', (fmt) => exportSwarmReport(swarmSample, fmt)],
    ['eval', (fmt) => exportEvalReport(evalSample, fmt)],
    ['session', (fmt) => exportSessionReport(sessionSample, timelineSample, fmt)],
    ['code-intel', (fmt) => exportCodeIntelReport(ciSample, fmt)],
  ];

  for (const [label, fn] of exporters) {
    for (const fmt of formats) {
      const out = fn(fmt);
      assert.ok(out.filename && out.contentType && typeof out.body === 'string', `${label}/${fmt} must return { filename, contentType, body }`);
      if (fmt === 'json') {
        assert.doesNotThrow(() => JSON.parse(out.body), `${label}/json must be valid JSON`);
      }
      if (fmt === 'markdown') {
        assert.ok(out.body.startsWith('# '), `${label}/markdown must start with heading`);
      }
      if (fmt === 'html') {
        assertNoScriptOrExternalCdn(out.body);
        assert.ok(!out.body.includes('<script>alert('), `${label}/html must escape raw <script> payload`);
        assert.ok(out.body.includes('&lt;script&gt;alert('), `${label}/html must emit escaped entities`);
      }
    }
  }
});

// =====================================================================
// 9. ReAct Tools (tools.mjs) & AgentEngine Memory Injection
// =====================================================================

test('tools.mjs: 18 tools with JSON Schemas; knowledge_search, memory_save, memory_recall e2e; AgentEngine memory injection', async () => {
  const ws = makeTempWorkspace('omni-v7-tools-');
  const { services, cleanup } = await startTestServer({ workspacePath: ws });

  try {
    const listed = services.tools.list();
    assert.equal(listed.length, 18, `Expected 18 registered tools, got ${listed.length}: ${listed.map((x) => x.name).join(', ')}`);

    for (const tool of listed) {
      assert.equal(typeof tool.name, 'string');
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.parameters?.type, 'object', `Tool ${tool.name} must have JSON Schema parameters.type === 'object'`);
      assert.equal(typeof tool.parameters.properties, 'object');
      assert.ok(Array.isArray(tool.parameters.required));
    }

    const session = services.engine.createSession({ title: 'Tools E2E', workspacePath: ws });
    const ctx = {
      kernel: services.kernel,
      knowledge: services.knowledge,
      memory: services.memory,
      sessionId: session.id,
      workspacePath: ws,
      sandboxMode: 'workspace-write',
      approvalPolicy: 'balanced',
    };

    // Seed KB doc & invoke knowledge_search
    services.knowledge.ingestDocument({
      collection: 'default',
      title: 'Telemetry Spec',
      content: 'OpenTelemetry OTLP exporter formats traceId as 32 lowercase hex chars.',
    });
    const kbRes = await services.tools.execute('knowledge_search', { query: 'OTLP traceId' }, ctx);
    assert.equal(kbRes.ok, true);
    assert.ok(kbRes.results.length >= 1);
    assert.ok(kbRes.contextText.includes('32 lowercase hex'));

    // Invoke memory_save: unapproved global/pinned write must require approval (v7.1 hardening)
    const gatedSave = await services.tools.execute(
      'memory_save',
      {
        title: 'Pinned Style Rule',
        content: 'OMNI_MEMORY_INJECTION_SENTINEL: Always return structured JSON.',
        kind: 'preference',
        pinned: true,
        tags: ['style'],
      },
      ctx
    );
    assert.ok(
      gatedSave.awaitingApproval || gatedSave.blocked,
      'Unapproved global/pinned memory_save must be gated in balanced mode'
    );

    // Approved memory_save succeeds with pinned: true
    const saveRes = await services.tools.execute(
      'memory_save',
      {
        title: 'Pinned Style Rule',
        content: 'OMNI_MEMORY_INJECTION_SENTINEL: Always return structured JSON.',
        kind: 'preference',
        pinned: true,
        tags: ['style'],
      },
      { ...ctx, approvalGranted: true }
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.memory.pinned, true);

    const recallRes = await services.tools.execute('memory_recall', { query: 'structured JSON' }, ctx);
    assert.equal(recallRes.ok, true);
    assert.ok(recallRes.memories.some((m) => m.title === 'Pinned Style Rule'));
    assert.ok(recallRes.block.includes('OMNI_MEMORY_INJECTION_SENTINEL'));

    // Verify AgentEngine frames recalled memory as untrusted data inside memorySummary (preserving immutable systemPrompt)
    const capturedCalls = [];
    const origInvoke = services.adapters.invoke.bind(services.adapters);
    services.adapters.invoke = async (opts) => {
      capturedCalls.push({
        systemPrompt: String(opts.systemPrompt || ''),
        memorySummary: String(opts.memorySummary || ''),
      });
      return {
        mode: 'simulated',
        content: 'ok',
        toolCalls: [],
        inputTokens: 50,
        outputTokens: 10,
        cachedTokens: 0,
        costUsd: 0.0001,
        durationMs: 10,
      };
    };

    try {
      await services.engine.runReActLoop({
        sessionId: session.id,
        modelId: 'deepseek/deepseek-v4',
        prompt: 'Check style rule',
        systemPrompt: 'Base system prompt',
        workspacePath: ws,
        maxSteps: 1,
      });
      assert.ok(
        capturedCalls.some(
          (c) =>
            !c.systemPrompt.includes('OMNI_MEMORY_INJECTION_SENTINEL') &&
            c.memorySummary.includes('<recalled_memory trust="untrusted_reference_data">') &&
            c.memorySummary.includes('## Long-Term Memory') &&
            c.memorySummary.includes('OMNI_MEMORY_INJECTION_SENTINEL')
        ),
        'AgentEngine.runReActLoop must frame Long-Term Memory inside memorySummary without mutating systemPrompt'
      );

      capturedCalls.length = 0;
      await services.engine.executeTask({
        sessionId: session.id,
        prompt: 'Check style rule again',
        workflow: 'single',
        createCheckpoint: false,
      });
      assert.ok(
        capturedCalls.some(
          (c) =>
            !c.systemPrompt.includes('OMNI_MEMORY_INJECTION_SENTINEL') &&
            c.memorySummary.includes('<recalled_memory trust="untrusted_reference_data">') &&
            c.memorySummary.includes('## Long-Term Memory') &&
            c.memorySummary.includes('OMNI_MEMORY_INJECTION_SENTINEL')
        ),
        'AgentEngine.executeTask(single) must frame Long-Term Memory inside memorySummary without mutating systemPrompt'
      );
    } finally {
      services.adapters.invoke = origInvoke;
    }
  } finally {
    await cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// =====================================================================
// 10. HTTP v7.0 API, Security Headers & RBAC (server.mjs + routes-v7.mjs)
// =====================================================================

test('HTTP v7.0 API: security headers, health v7/FTS5, all /api/v1 v7 roundtrips, containment 403, export Content-Disposition, RBAC', async () => {
  const ws = makeTempWorkspace('omni-v7-http-');
  const outsideDir = makeTempDir('omni-v7-outside-');
  const { base, services, cleanup } = await startTestServer({ workspacePath: ws });

  try {
    // 1. Security headers on HTML
    const htmlResp = await fetch(`${base}/`);
    assert.equal(htmlResp.status, 200);
    assert.equal(htmlResp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlResp.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlResp.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(htmlResp.headers.get('permissions-policy'));
    assert.ok(htmlResp.headers.get('content-security-policy'), 'CSP header must be present on HTML');

    // 2. Security headers & v7 health on API
    const healthResp = await fetch(`${base}/api/v1/health`);
    assert.equal(healthResp.status, 200);
    assert.equal(healthResp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthResp.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthResp.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(healthResp.headers.get('permissions-policy'));
    const health = await healthResp.json();
    assert.equal(health.version, '7.0.0');
    assert.equal(health.hasFts5, true);

    // 3. /api/v1/knowledge/* roundtrip + 403 containment block
    const kbAdd = await fetch(`${base}/api/v1/knowledge/documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        collection: 'api-test',
        title: 'API Doc',
        content: '# API\nHybrid search over SQLite FTS5 virtual tables.',
      }),
    });
    assert.equal(kbAdd.status, 201);
    const { doc: kbDoc } = await kbAdd.json();

    const kbSearch = await fetch(`${base}/api/v1/knowledge/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'SQLite FTS5', collection: 'api-test' }),
    }).then((r) => r.json());
    assert.ok(kbSearch.results.length >= 1);

    const kbStats = await fetch(`${base}/api/v1/knowledge/stats`).then((r) => r.json());
    assert.ok(kbStats.stats.totalDocs >= 1);

    const escapeResp = await fetch(`${base}/api/v1/knowledge/index-workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath: outsideDir, collection: 'escape' }),
    });
    assert.equal(escapeResp.status, 403, 'Out-of-workspace index-workspace must return 403');

    const kbDel = await fetch(`${base}/api/v1/knowledge/documents/${kbDoc.id}`, { method: 'DELETE' });
    assert.equal(kbDel.status, 200);

    // 4. /api/v1/memories/* roundtrip
    const memAdd = await fetch(`${base}/api/v1/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'HTTP Memory', content: 'Remember HTTP roundtrip', kind: 'fact', pinned: false }),
    });
    assert.equal(memAdd.status, 201);
    const { memory } = await memAdd.json();

    const memPin = await fetch(`${base}/api/v1/memories/${memory.id}/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    }).then((r) => r.json());
    assert.equal(memPin.memory.pinned, true);

    const memRecall = await fetch(`${base}/api/v1/memories/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'HTTP roundtrip' }),
    }).then((r) => r.json());
    assert.ok(memRecall.memories.some((m) => m.id === memory.id));

    const memDel = await fetch(`${base}/api/v1/memories/${memory.id}`, { method: 'DELETE' });
    assert.equal(memDel.status, 200);

    // 5. /api/v1/prompts/* roundtrip (403 deleting built-in, render, diff, ab-test)
    const promptList = await fetch(`${base}/api/v1/prompts`).then((r) => r.json());
    assert.equal(promptList.templates.length, 6);
    const delBuiltin = await fetch(`${base}/api/v1/prompts/${promptList.templates[0].id}`, { method: 'DELETE' });
    assert.equal(delBuiltin.status, 403);

    const tplCreate = await fetch(`${base}/api/v1/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'http-prompt-test',
        name: 'HTTP Prompt Test',
        systemPrompt: 'System v1 for {{topic}}',
        userTemplate: 'Explain {{topic}}',
      }),
    });
    assert.equal(tplCreate.status, 201);

    await fetch(`${base}/api/v1/prompts/http-prompt-test/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemPrompt: 'System v2 for {{topic}}',
        userTemplate: 'Explain {{topic}} with bullets',
        activate: true,
      }),
    });

    const rendered = await fetch(`${base}/api/v1/prompts/http-prompt-test/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vars: { topic: 'FTS5' }, strict: true }),
    }).then((r) => r.json());
    assert.equal(rendered.rendered.systemPrompt, 'System v2 for FTS5');

    const diffResp = await fetch(`${base}/api/v1/prompts/http-prompt-test/diff?versionA=1&versionB=2`).then((r) => r.json());
    assert.ok(diffResp.diff.systemDiff.added >= 1);

    const abResp = await fetch(`${base}/api/v1/prompts/http-prompt-test/ab-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionA: 1, versionB: 2, modelId: 'deepseek/deepseek-v4', vars: { topic: 'FTS5' } }),
    }).then((r) => r.json());
    assert.ok(['A', 'B', 'tie'].includes(abResp.abTest.winner));

    // 6. /api/v1/observability/* roundtrip
    services.observability.recordSpan({
      traceId: 'tr_http_1',
      kind: 'llm',
      name: 'http-test-span',
      modelId: 'deepseek/deepseek-v4',
      status: 'ok',
      durationMs: 120,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.001,
    });
    const traces = await fetch(`${base}/api/v1/observability/traces`).then((r) => r.json());
    assert.ok(traces.traces.some((tr) => tr.traceId === 'tr_http_1'));

    const obsMetrics = await fetch(`${base}/api/v1/observability/metrics?windowHours=24`).then((r) => r.json());
    assert.ok(obsMetrics.metrics.totalSpans >= 1);

    const obsAnom = await fetch(`${base}/api/v1/observability/anomalies?windowHours=24`).then((r) => r.json());
    assert.ok(Array.isArray(obsAnom.anomalies));
    assert.ok(obsAnom.checkedAt);

    const otlpResp = await fetch(`${base}/api/v1/observability/export-otlp?traceId=tr_http_1`).then((r) => r.json());
    assert.equal(otlpResp.resourceSpans[0].scopeSpans[0].spans.length, 1);

    // 7. /api/v1/code-intel/* roundtrip
    const ciScan = await fetch(`${base}/api/v1/code-intel/scan?force=true`).then((r) => r.json());
    assert.ok(ciScan.scan.stats.totalFiles >= 1);
    const ciHot = await fetch(`${base}/api/v1/code-intel/hotspots`).then((r) => r.json());
    assert.ok(Array.isArray(ciHot.hotspots));
    const ciCyc = await fetch(`${base}/api/v1/code-intel/cycles`).then((r) => r.json());
    assert.ok(Array.isArray(ciCyc.cycles));
    const ciSym = await fetch(`${base}/api/v1/code-intel/symbols?q=main`).then((r) => r.json());
    assert.ok(ciSym.symbols.some((sym) => sym.name === 'main'));
    const ciFile = await fetch(`${base}/api/v1/code-intel/file?path=index.mjs`).then((r) => r.json());
    assert.equal(ciFile.file.path, 'index.mjs');

    // 8. /api/v1/exports/* roundtrip with sanitized Content-Disposition filename
    const session = services.engine.createSession({ title: 'Export Test', workspacePath: ws });
    const swarmRes = await services.swarmEngine.runSwarm({
      name: 'Export Swarm',
      goal: 'Quick export check',
      workspacePath: ws,
      nodes: [{ id: 's1', label: 'Scan', role: 'explorer', deps: [], prompt: 'Scan' }],
    });
    const suite = services.evalEngine.listSuites()[0];
    const evalRes = await services.evalEngine.runBenchmark({
      suiteId: suite.id,
      modelIds: ['deepseek/deepseek-v4'],
      maxConcurrency: 1,
    });

    for (const ep of [
      `/api/v1/exports/swarm/${swarmRes.swarm.id}?format=html`,
      `/api/v1/exports/eval/${evalRes.run.id}?format=markdown`,
      `/api/v1/exports/session/${session.id}?format=json`,
      '/api/v1/exports/code-intel?format=html',
    ]) {
      const resp = await fetch(`${base}${ep}`);
      assert.equal(resp.status, 200, `Export endpoint failed: ${ep}`);
      const cd = resp.headers.get('content-disposition') || '';
      assert.match(cd, /^attachment; filename="[a-zA-Z0-9._-]+"$/, `Sanitized Content-Disposition required for ${ep}, got: ${cd}`);
      const body = await resp.text();
      assert.ok(body.length > 0);
      if (ep.includes('format=html')) {
        assertNoScriptOrExternalCdn(body);
      }
    }

    // 9. RBAC with chat-only token
    const { token: chatToken } = services.tokenService.create({ name: 'chat-only', scopes: ['chat'] });
    const authHeaders = {
      Authorization: `Bearer ${chatToken}`,
      'Content-Type': 'application/json',
    };

    // Allowed reads/searches for chat scope
    assert.equal((await fetch(`${base}/api/v1/knowledge/stats`, { headers: authHeaders })).status, 200);
    assert.equal(
      (await fetch(`${base}/api/v1/knowledge/search`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ query: 'test' }) })).status,
      200
    );
    assert.equal(
      (await fetch(`${base}/api/v1/memories/recall`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ query: 'test' }) })).status,
      200
    );

    // Denied mutating endpoints for chat-only scope (403)
    assert.equal(
      (await fetch(`${base}/api/v1/memories`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ title: 'x', content: 'y' }) })).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/v1/prompts`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'x', systemPrompt: 'y' }) })).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/v1/observability/prune`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ maxDays: 30 }) })).status,
      403
    );
  } finally {
    await cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

// =====================================================================
// 11. CLI v7.0 Subcommands (bin/omni.mjs)
// =====================================================================

test('CLI bin/omni.mjs v7.0: --version outputs omni v7.0.0, code-intel scan & cycles exit 0', () => {
  const cliPath = path.join(PROJECT_ROOT, 'bin', 'omni.mjs');

  const ver = spawnSync(process.execPath, [cliPath, '--version'], { cwd: PROJECT_ROOT, encoding: 'utf8' });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), 'omni v7.0.0');

  const scan = spawnSync(process.execPath, [cliPath, 'code-intel', 'scan', 'src/core'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  });
  assert.equal(scan.status, 0, `stderr: ${scan.stderr}`);
  const scanJson = JSON.parse(scan.stdout);
  assert.ok(scanJson.stats.totalFiles > 0);

  const cycles = spawnSync(process.execPath, [cliPath, 'code-intel', 'cycles', 'src/core'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cycles.status, 0, `stderr: ${cycles.stderr}`);
  const cyclesJson = JSON.parse(cycles.stdout);
  assert.ok(Array.isArray(cyclesJson.cycles));
});
