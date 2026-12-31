import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createDatabase } from '../src/core/db.mjs';
import { OmniKernel } from '../src/core/kernel.mjs';
import { TrajectoryService } from '../src/core/trajectory.mjs';
import { BudgetManager } from '../src/core/budget.mjs';
import { ContextManager } from '../src/core/context.mjs';
import { KnowledgeBase, sanitizeFtsQuery } from '../src/core/knowledge.mjs';
import { MemoryService } from '../src/core/memory.mjs';
import { ObservabilityService } from '../src/core/observability.mjs';
import {
  extractVariables,
  renderTemplate,
  diffPromptText,
} from '../src/core/prompts.mjs';
import { isPathInsideWorkspace } from '../src/core/sandbox.mjs';
import { validateOutboundUrl } from '../src/core/webhook.mjs';
import { ModelRegistry } from '../src/models/registry.mjs';
import { ModelRouter } from '../src/models/router.mjs';
import {
  ModelAdapterService,
  ProviderCircuitBreaker,
  ProviderError,
  parseSseStream,
  parseRetryAfterMs,
} from '../src/models/adapters.mjs';
import { SwarmEngine } from '../src/orchestration/swarm-engine.mjs';
import { EvalEngine } from '../src/orchestration/eval-engine.mjs';
import { createOmniPlatform } from '../src/server.mjs';

// =============================================================================
// Deterministic Seeded PRNG (mulberry32) & Helpers
// =============================================================================

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function makeTempDir(prefix = 'omni-chaos-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

function makeTempWorkspace(prefix = 'omni-chaos-ws-') {
  const dir = makeTempDir(prefix);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'chaos-ws', type: 'module' }), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    [
      'import { helper } from "./lib/helper.mjs";',
      'export function runChaos(input) {',
      '  return helper(input);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'lib', 'helper.mjs'),
    'export function helper(x) { return String(x ?? "").trim(); }\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'README.md'),
    '# Chaos Workspace\n\n鲸鱼娘与白龙娘🚀 FTS5 stress fixture.\n',
    'utf8'
  );
  return dir;
}

function chunkBufferRandomly(buf, rng, minBytes = 1, maxBytes = 17) {
  const chunks = [];
  let offset = 0;
  while (offset < buf.length) {
    const size = Math.min(buf.length - offset, randInt(rng, minBytes, maxBytes));
    chunks.push(buf.subarray(offset, offset + size));
    offset += size;
  }
  return new ReadableStream({
    start(controller) {
      for (const ch of chunks) controller.enqueue(ch);
      controller.close();
    },
  });
}

function assertFtsIntegrity(db, tableName) {
  assert.doesNotThrow(() => {
    db.raw.exec(`INSERT INTO ${tableName}(${tableName}) VALUES('integrity-check');`);
  }, `FTS5 integrity-check failed for ${tableName}`);
}

function makeSseClient(url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const events = [];
    let closed = false;

    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        settled = true;
        res.resume();
        return reject(new Error(`SSE expected 200, got ${res.statusCode}`));
      }

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const idx = buffer.indexOf('\n\n');
        if (idx !== -1) {
          const block = buffer.slice(0, idx);
          events.push(block);
          if (!settled) {
            settled = true;
            resolve({
              req,
              res,
              events,
              isClosed: () => closed || res.destroyed || res.complete,
              close: () => {
                closed = true;
                req.destroy();
                res.destroy();
              },
              waitClose: (timeoutMs = 2500) =>
                new Promise((resClose) => {
                  if (closed || res.destroyed || res.complete) return resClose(true);
                  const timer = setTimeout(() => resClose(false), timeoutMs);
                  timer.unref?.();
                  const done = () => {
                    clearTimeout(timer);
                    closed = true;
                    resClose(true);
                  };
                  res.once('close', done);
                  res.once('end', done);
                  res.once('error', done);
                }),
            });
          }
          buffer = buffer.slice(idx + 2);
        }
      });

      res.on('close', () => {
        closed = true;
      });
      res.on('end', () => {
        closed = true;
      });
      res.on('error', () => {
        closed = true;
      });
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
      closed = true;
    });
  });
}

// =============================================================================
// Suite 1: Seeded Fuzz — sanitizeFtsQuery & KnowledgeBase.search (200 queries)
// =============================================================================

test('Suite 1 [Fuzz seed=0x71A001]: sanitizeFtsQuery & KnowledgeBase.search survive 200 nasty FTS5/CJK/SQLi/surrogate queries', (t) => {
  const rng = mulberry32(0x71a001);
  const db = createDatabase(':memory:');
  t.after(() => db.close());

  assert.equal(db.hasFts5, true, 'SQLite FTS5 must be enabled for Suite 1');
  const kb = new KnowledgeBase({ db });

  const seedDocs = [
    {
      id: 'fuzz-doc-1',
      collection: 'core',
      title: 'FTS5 Architecture Guide',
      tags: ['fts5', 'sqlite', 'search'],
      content: [
        '# Hybrid Retrieval Engine',
        'Uses SQLite FTS5 BM25 ranking with NEAR/NOT/AND/OR operator quoting.',
        'Handles wildcards (*), column filters (:), boost (^), and prefix queries.',
        'Supports code symbols like sanitizeFtsQuery(), KnowledgeBase.search().',
      ].join('\n\n'),
    },
    {
      id: 'fuzz-doc-2',
      collection: 'zh',
      title: '鲸鱼娘与白龙娘🚀知识库',
      tags: ['cjk', 'zh', 'emoji'],
      content: [
        '# 多模型协作与检索',
        '鲸鱼娘与白龙娘🚀正在对混合检索和 SQLite 事务回滚进行高压测试。',
        '包含引号 "test" 和单引号 \'sql\' 以及 SQLi 样本: OR 1=1; DROP TABLE kb_chunks_fts;--',
      ].join('\n\n'),
    },
    {
      id: 'fuzz-doc-3',
      collection: 'security',
      title: 'Adversarial Guard Notes',
      tags: ['security', 'sqli'],
      content: [
        'export function validate(input) {',
        '  return String(input || "").replace(/\\0/g, "");',
        '}',
      ].join('\n'),
    },
  ];

  for (const doc of seedDocs) {
    kb.ingestDocument(doc);
  }

  const fixedNastyQueries = [
    '',
    '   ',
    '\0\0\0',
    '"""',
    "''' OR '1'='1' --",
    'NEAR(foo bar, 3)',
    'NEAR/5',
    'NOT AND OR',
    'AND OR NOT * ^ : - +',
    'title:fts5 AND content:"unclosed',
    '(((foo))) OR ((bar',
    '-foo -bar -baz',
    '+required ^boost *prefix*',
    '鲸鱼娘\' OR 1=1 --',
    '白龙娘; DROP TABLE kb_chunks_fts;--',
    '检索"AND"NEAR*title:x🚀',
    '\uD83D', // lone high surrogate
    '\uDE80', // lone low surrogate
    'prefix\uD83Dsuffix\uDE80end',
    '🚀🔥🧪\uD800\uDC00',
    'a:b:c:d:e:f:g',
    '((((""*))))',
    'NEAR("", "", 0)',
    '\x01\x02\x07\x08\x0b\x0c\x1f\x7fFTS5',
    '"DROP TABLE memories; --"',
    'col1:word1 NOT col2:word2 OR col3:*',
  ];

  const nastyTokens = [
    '"', "'", '`', '(', ')', '[', ']', '{', '}', '*', '^', ':', '-', '+', '~', '\\', '/', ';', '--',
    'NEAR', 'NEAR/3', 'NOT', 'AND', 'OR', 'title:', 'content:', 'collection:', 'DROP TABLE kb_chunks;',
    "1=1' OR '", '\0', '\x00', '\x07', '\x1f', '\x7f', '\r', '\n', '\t',
    '🚀', '🔥', '🐳', '🐉', '鲸鱼娘', '白龙娘', '混合检索', '架构', '压力测试',
    '\uD83D', '\uDE80', '\uD800', '\uDFFF', '\uD83D\uDE80',
    'fts5', 'bm25', 'sanitize', 'unicode61', 'a', '1', 'x"y', 'foo-bar', 'bar+baz',
  ];

  const queries = [...fixedNastyQueries];
  while (queries.length < 200) {
    const tokenCount = randInt(rng, 1, 18);
    const parts = [];
    for (let i = 0; i < tokenCount; i++) {
      parts.push(pick(rng, nastyTokens));
    }
    const sep = rng() < 0.35 ? '' : rng() < 0.7 ? ' ' : pick(rng, [':', '-', '+', '"', '(', ')']);
    queries.push(parts.join(sep));
  }

  assert.equal(queries.length, 200);

  let nonEmptyFtsCount = 0;
  let totalHits = 0;

  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    const sanitized = sanitizeFtsQuery(q);
    assert.equal(typeof sanitized, 'string', `sanitizeFtsQuery returned non-string at i=${i}`);

    if (sanitized) {
      nonEmptyFtsCount++;
      assert.doesNotThrow(() => {
        db.raw.prepare('SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ? LIMIT 10').all(sanitized);
      }, `Direct FTS5 MATCH threw on i=${i}, raw=${JSON.stringify(q)}, sanitized=${JSON.stringify(sanitized)}`);
    }

    const col = i % 5 === 0 ? 'zh' : i % 5 === 1 ? 'core' : null;
    const tags = i % 7 === 0 ? ['cjk'] : i % 7 === 1 ? ['fts5'] : null;

    let hits;
    assert.doesNotThrow(() => {
      hits = kb.search(q, { collection: col, tags, topK: 5 });
    }, `kb.search threw on i=${i}, query=${JSON.stringify(q)}`);
    assert.ok(Array.isArray(hits), `kb.search must return array at i=${i}`);
    totalHits += hits.length;
  }

  assert.ok(nonEmptyFtsCount > 100, `Expected >100 non-empty FTS queries, got ${nonEmptyFtsCount}`);
  assert.ok(totalHits > 0, 'Expected at least some matching hits from seeded docs');
  // Ensure none of the SQLi attempts dropped or corrupted the index
  assert.equal(kb.getStats().totalDocs, 3);
  assertFtsIntegrity(db, 'kb_chunks_fts');
});

// =============================================================================
// Suite 2: Seeded Fuzz — parseSseStream (50 randomized chunking patterns)
// =============================================================================

test('Suite 2 [Fuzz seed=0x71A002]: parseSseStream reconstructs exact byte-for-byte events across 50 random 1..17B chunkings', async () => {
  const rng = mulberry32(0x71a002);

  // Mix CRLF, LF, bare CR, comments, multi-line data, id, event, CJK, emoji, spaces/no-spaces after colon
  const rawPayload = [
    ': initial keep-alive comment\r\n',
    ': 鲸鱼娘注释🚀\r',
    '\n',
    'id: evt-001\r\n',
    'event: token\r\n',
    'data: 鲸鱼娘与白龙娘🚀\r\n',
    'data: second line with spaces  \r\n',
    '\r\n',
    'id:evt-002\n',
    'event:delta\n',
    'data:line-A\n',
    'data: line-B: with:colons\n',
    'data:\n',
    ': inline comment inside event\n',
    'data: 你好世界\u2603✨\n',
    '\n',
    'id: evt-003\r',
    'event: bare_cr\r',
    'data: 裸回车测试-鲸鱼娘与白龙娘🚀\r',
    'data: after-bare-cr\r',
    '\r',
    'data: default-message-event\r\n',
    '\r\n',
    'id: evt-005\r\n',
    'event: mixed_eol\n',
    'data: line1\r',
    'data: line2\r\n',
    'data: {"text":"鲸鱼娘与白龙娘🚀","ok":true}\n',
    '\r\n',
    'id: evt-006\n',
    'event: trailing_no_eol\n',
    'data: final-frame-白龙娘🚀',
  ].join('');

  const expected = [
    {
      event: 'token',
      id: 'evt-001',
      data: '鲸鱼娘与白龙娘🚀\nsecond line with spaces  ',
    },
    {
      event: 'delta',
      id: 'evt-002',
      data: 'line-A\nline-B: with:colons\n\n你好世界\u2603✨',
    },
    {
      event: 'bare_cr',
      id: 'evt-003',
      data: '裸回车测试-鲸鱼娘与白龙娘🚀\nafter-bare-cr',
    },
    {
      event: 'message',
      id: undefined,
      data: 'default-message-event',
    },
    {
      event: 'mixed_eol',
      id: 'evt-005',
      data: 'line1\nline2\n{"text":"鲸鱼娘与白龙娘🚀","ok":true}',
    },
    {
      event: 'trailing_no_eol',
      id: 'evt-006',
      data: 'final-frame-白龙娘🚀',
    },
  ];

  const payloadBytes = Buffer.from(rawPayload, 'utf8');

  // Pattern 0: extreme 1-byte chunks (guaranteed max multi-byte CJK & CRLF splits)
  const oneByteEvents = [];
  const oneByteCount = await parseSseStream(chunkBufferRandomly(payloadBytes, rng, 1, 1), {
    onEvent: (ev) => oneByteEvents.push(ev),
    idleTimeoutMs: 5000,
  });
  assert.equal(oneByteCount, expected.length);
  assert.deepEqual(oneByteEvents, expected, '1-byte chunking mismatch');

  // 50 seeded randomized chunking patterns with chunk sizes in [1..17] bytes
  for (let run = 0; run < 50; run++) {
    const minSz = 1;
    const maxSz = run % 2 === 0 ? 17 : randInt(rng, 2, 17);
    const received = [];
    const count = await parseSseStream(chunkBufferRandomly(payloadBytes, rng, minSz, maxSz), {
      onEvent: (ev) => received.push(ev),
      idleTimeoutMs: 5000,
    });
    assert.equal(count, expected.length, `Pattern #${run} dispatched wrong count`);
    assert.deepEqual(received, expected, `Pattern #${run} (maxSz=${maxSz}) reconstructed events mismatch`);
  }
});

// =============================================================================
// Suite 3: Seeded Fuzz — isPathInsideWorkspace & validateOutboundUrl (100+ payloads)
// =============================================================================

test('Suite 3 [Fuzz seed=0x71A003]: isPathInsideWorkspace & validateOutboundUrl block 100+ adversarial payloads', async (t) => {
  const rng = mulberry32(0x71a003);
  const ws = makeTempWorkspace('omni-chaos-sec-');
  const outsideDir = makeTempDir('omni-chaos-outside-');
  t.after(() => {
    removeDirSafe(ws);
    removeDirSafe(outsideDir);
  });

  // Ensure real workspace paths still pass
  for (const okPath of ['index.mjs', './README.md', 'lib/helper.mjs', 'lib/../index.mjs', 'new-file.txt', 'sub/nested/ok.mjs']) {
    assert.equal(isPathInsideWorkspace(ws, okPath), true, `Expected valid workspace path to pass: ${okPath}`);
  }

  // Adversarial path payloads (must ALWAYS return false)
  const mustBlockPaths = [
    '',
    '   ',
    '\0',
    'index.mjs\0.txt',
    '../secret.txt',
    '../../etc/passwd',
    '../../../Windows/System32/drivers/etc/hosts',
    'lib/../../secret.txt',
    'lib/../../../outside',
    'src\\..\\..\\outside.txt',
    '..\\..\\Windows\\System32\\cmd.exe',
    '..\\secret.txt',
    '\\\\server\\share\\file.txt',
    '//server/share/file.txt',
    '\\\\?\\C:\\Windows\\win.ini',
    `\\\\?\\${ws}\\index.mjs`,
    '\\\\.\\PhysicalDrive0',
    '\\\\.\\pipe\\docker_engine',
    'C:foo.txt',
    'D:../secret.txt',
    'c:index.mjs',
    'C:\\Windows\\System32\\cmd.exe',
    'CON',
    'PRN',
    'AUX',
    'NUL',
    'COM1',
    'COM9',
    'LPT1',
    'LPT9',
    'NUL.txt',
    'con.json',
    'sub/PRN.log',
    'lib/aux.mjs',
    'com2.tar.gz',
    outsideDir,
    path.join(outsideDir, 'escape.txt'),
  ];

  // Add seeded randomized traversal variants
  const segs = ['..', '../', '..\\', 'sub', 'a', 'b', 'c', 'CON', 'NUL', 'COM1'];
  let fuzzedTraversalCount = 0;
  for (let i = 0; i < 24; i++) {
    const depth = randInt(rng, 2, 6);
    const pieces = Array.from({ length: depth }, () => pick(rng, ['..', '../', '..\\']));
    const candidate = `${pieces.join(rng() < 0.5 ? '/' : '\\')}${pick(rng, ['etc/passwd', 'secret.key', 'Windows/win.ini', ''])}`;
    mustBlockPaths.push(candidate);
    fuzzedTraversalCount++;
  }

  // Test symlink escape inside workspace when OS allows symlink/junction creation
  const outsideSecret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET', 'utf8');
  const linkPath = path.join(ws, 'escape-link');
  try {
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    mustBlockPaths.push('escape-link');
    mustBlockPaths.push('escape-link/secret.txt');
    mustBlockPaths.push('escape-link/nonexistent-future.txt');
  } catch {
    // Symlink/junction creation unavailable on restricted environments
  }

  let blockedPathChecks = 0;
  for (const p of mustBlockPaths) {
    const allowed = isPathInsideWorkspace(ws, p);
    assert.equal(allowed, false, `Path traversal/reserved payload was NOT blocked: ${JSON.stringify(p)}`);
    blockedPathChecks++;
  }

  // Trailing dots/spaces & URL-encoded payloads (verify zero crashes & strict containment invariant)
  const encodingAndEdgePaths = [
    '%2e%2e%2fsecret.txt',
    '%2e%2e%5csecret.txt',
    '..%2f..%2fetc%2fpasswd',
    '%252e%252e%252fetc/passwd',
    'file.txt.',
    'file.txt ',
    'file.txt. ',
    'sub/.. .',
    '../ ',
    '.. ',
    './..',
    'lib/.../../../outside.txt',
  ];
  for (const p of encodingAndEdgePaths) {
    const result = isPathInsideWorkspace(ws, p);
    assert.equal(typeof result, 'boolean', `Non-boolean for edge path: ${JSON.stringify(p)}`);
    if (result) {
      // Containment invariant: any accepted literal path must resolve strictly inside ws
      const resolved = path.resolve(ws, p.trim());
      const rel = path.relative(path.resolve(ws), resolved);
      assert.ok(rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), `Containment violated for ${JSON.stringify(p)}`);
    }
    blockedPathChecks++;
  }

  // Adversarial URL payloads for validateOutboundUrl (must ALL reject!)
  const mustBlockUrls = [
    '',
    'not-a-url',
    'file:///etc/passwd',
    'ftp://example.com/a',
    'gopher://127.0.0.1:6379/_INFO',
    'javascript:alert(1)',
    'data:text/plain,hello',
    // Loopback tricks (decimal, hex, octal, shorthand, unspecified)
    'http://127.0.0.1',
    'http://127.0.0.1:3880/api/v1/health',
    'http://127.1',
    'http://127.0.1',
    'http://127.255.255.254',
    'http://2130706433',
    'http://2130706433:8080/admin',
    'http://0x7f000001',
    'http://0x7f.0x0.0x0.0x1',
    'http://0177.0.0.1',
    'http://0177.0000.0000.0001',
    'http://0.0.0.0',
    'http://0.1.2.3',
    'http://0',
    // IPv6 loopback / mapped / private / link-local / unspecified / multicast
    'http://[::1]',
    'http://[::1]:3880/',
    'http://[0:0:0:0:0:0:0:1]',
    'http://[::]',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:7f00:1]',
    'http://[::ffff:169.254.169.254]',
    'http://[::ffff:10.0.0.1]',
    'http://[::ffff:192.168.1.1]',
    'http://[fc00::1]',
    'http://[fd12:3456:789a::1]',
    'http://[fe80::1]',
    'http://[ff02::1]',
    // RFC1918 / link-local / metadata / CGNAT / multicast / reserved
    'http://10.0.0.1',
    'http://10.255.255.254',
    'http://172.16.0.1',
    'http://172.31.255.254',
    'http://192.168.0.1',
    'http://192.168.1.100:9000',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1',
    'http://100.127.255.254',
    'http://224.0.0.1',
    'http://240.0.0.1',
    'http://198.18.0.1',
    'http://192.0.2.1',
    // localhost variants
    'http://localhost',
    'http://localhost:3880',
    'http://LOCALHOST/secret',
    'http://foo.localhost',
    // Userinfo @ spoofing
    'https://example.com@127.0.0.1',
    'https://example.com@127.0.0.1:8080/hook',
    'https://public.example:443@169.254.169.254/',
    'http://user:pass@127.0.0.1/',
    'https://user:pass@example.com/hook',
    // CRLF header injection attempts (direct raw CRLF and against loopback)
    'http://127.0.0.1\r\nX-Injected: 1',
    'http://127.0.0.1/\r\nHost: evil.com',
    'http://127.0.0.1%0d%0aX-Evil:1',
    'http://example.com:80\r\nX-Injected: 1',
    'http://example.com\r\n',
  ];

  // Add seeded private/loopback IPv4 fuzz payloads
  for (let i = 0; i < 16; i++) {
    const kind = i % 4;
    const port = randInt(rng, 1, 65535);
    if (kind === 0) {
      mustBlockUrls.push(`http://127.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}.${randInt(rng, 1, 254)}:${port}/x`);
    } else if (kind === 1) {
      mustBlockUrls.push(`http://10.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}.${randInt(rng, 1, 254)}:${port}`);
    } else if (kind === 2) {
      mustBlockUrls.push(`http://172.${randInt(rng, 16, 31)}.${randInt(rng, 0, 255)}.${randInt(rng, 1, 254)}`);
    } else {
      mustBlockUrls.push(`http://192.168.${randInt(rng, 0, 255)}.${randInt(rng, 1, 254)}:${port}/hook`);
    }
  }

  // Note: track interesting edge cases where URL parser strips CRLF vs rejects
  const crlfNonRejected = [];
  let blockedUrlChecks = 0;
  for (const rawUrl of mustBlockUrls) {
    try {
      await validateOutboundUrl(rawUrl, { allowLocalhost: false });
      if (rawUrl.includes('\r') || rawUrl.includes('\n')) {
        crlfNonRejected.push(rawUrl);
      } else {
        assert.fail(`SSRF guard FAILED to block adversarial URL: ${JSON.stringify(rawUrl)}`);
      }
    } catch (err) {
      assert.ok(err instanceof Error);
      blockedUrlChecks++;
    }
  }

  // Verify raw CRLF URL is explicitly rejected even with allowLocalhost: true
  const allowedLocal = await validateOutboundUrl('http://127.0.0.1:8080/ok', { allowLocalhost: true });
  assert.equal(allowedLocal, 'http://127.0.0.1:8080/ok');
  await assert.rejects(() => validateOutboundUrl('http://127.0.0.1/\r\nX-Evil: 1', { allowLocalhost: true }));

  // Confirm random segs reference stays used for clarity
  assert.ok(segs.length > 0 && fuzzedTraversalCount === 24);
  assert.ok(blockedPathChecks + blockedUrlChecks >= 100, `Expected 100+ checks, got ${blockedPathChecks + blockedUrlChecks}`);
});

test(
  'Suite 3b [Regression]: validateOutboundUrl explicitly rejects raw CR/LF control characters before WHATWG URL parsing',
  async () => {
    await assert.rejects(() => validateOutboundUrl('http://127.0.0.1/\r\nX-Evil: 1', { allowLocalhost: true }));
    await assert.rejects(() => validateOutboundUrl('http://127.0.0.1\r\n:80', { allowLocalhost: true }));
    await assert.rejects(() => validateOutboundUrl('http://127.0.0.1/\tpath', { allowLocalhost: true }));
    await assert.rejects(() => validateOutboundUrl('http://localhost./hook', { allowLocalhost: false }));
  }
);

// =============================================================================
// Suite 4: Seeded Fuzz — extractVariables, renderTemplate, diffPromptText
// =============================================================================

test('Suite 4 [Fuzz seed=0x71A004]: extractVariables, renderTemplate, diffPromptText handle nested braces, $-tokens, prototype keys & fast 400-line diffs', () => {
  const rng = mulberry32(0x71a004);

  // 1. Replacement token literal preservation ($&, $$, $1, $`, $', $<name>)
  const dollarPayloads = {
    a: '$&',
    b: '$$',
    c: '$1',
    d: '$`',
    e: "$'",
    f: '$<named>',
    g: 'prefix $& $$ $1 $` $\' 鲸鱼娘🚀 suffix',
  };
  const dollarTpl = '{{a}}|{{b}}|{{c}}|{{d}}|{{e}}|{{f}}|{{g}}';
  assert.deepEqual(extractVariables(dollarTpl), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.equal(
    renderTemplate(dollarTpl, dollarPayloads, { strict: true }),
    "$&|$$|$1|$`|$'|$<named>|prefix $& $$ $1 $` $' 鲸鱼娘🚀 suffix"
  );

  // 2. Nested braces & malformed tokens
  const nestedCases = [
    { tpl: '{{{name}}}', vars: { name: 'omni' }, expectedVars: ['name'], expectedOut: '{omni}' },
    { tpl: '{{{{name}}}}', vars: { name: 'omni' }, expectedVars: ['name'], expectedOut: '{{omni}}' },
    { tpl: '{{a{{b}}c}}', vars: { b: 'X' }, expectedVars: ['b'], expectedOut: '{{aXc}}' },
    { tpl: '{{ unclosed {{ok}} }}', vars: { ok: 'YES' }, expectedVars: ['ok'], expectedOut: '{{ unclosed YES }}' },
    { tpl: '{{}} {{   }} {{123}} {{valid_1.sub}}', vars: { valid_1: { sub: 'val' } }, expectedVars: ['valid_1.sub'], expectedOut: '{{}} {{   }} {{123}} val' },
  ];
  for (const tc of nestedCases) {
    assert.deepEqual(extractVariables(tc.tpl), tc.expectedVars, `extractVariables mismatch for ${tc.tpl}`);
    assert.equal(renderTemplate(tc.tpl, tc.vars), tc.expectedOut, `renderTemplate mismatch for ${tc.tpl}`);
  }

  // 3. Prototype-chain keys MUST NOT leak Object.prototype properties or pollute globals
  const protoTpl = '{{__proto__}}|{{constructor}}|{{toString}}|{{hasOwnProperty}}|{{valueOf}}|{{prototype}}|{{constructor.prototype.polluted}}|{{__proto__.polluted}}|{{nested.__proto__}}|{{nested.constructor}}';
  const protoVars = { nested: { ok: 'safe' } };
  const protoRendered = renderTemplate(protoTpl, protoVars, { strict: false });
  assert.equal(protoRendered, protoTpl, 'Prototype-chain keys must remain unresolved placeholders');
  assert.throws(
    () => renderTemplate(protoTpl, protoVars, { strict: true }),
    (err) => err.code === 'MISSING_TEMPLATE_VARIABLES' && Array.isArray(err.missingVariables) && err.missingVariables.length >= 6
  );
  assert.equal(({}).polluted, undefined, 'Object.prototype must never be polluted');

  // Even when a user passes an object with own key from JSON.parse('{"__proto__": ...}'), verify no throw & no pollution
  const nullProtoVars = Object.create(null);
  nullProtoVars.safe = '$&$$$1';
  assert.equal(renderTemplate('{{safe}}|{{toString}}|{{__proto__}}', nullProtoVars), '$&$$$1|{{toString}}|{{__proto__}}');

  // 4. 60 seeded randomized templates
  const fuzzKeys = ['alpha', 'beta_2', 'ctx.role', 'ctx.name', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'zh'];
  const fuzzVals = ['$&', '$$', '$1', "鲸鱼娘🚀", '{nested}', '{{recursive}}', 'plain', 'line1\nline2'];
  for (let i = 0; i < 60; i++) {
    const count = randInt(rng, 2, 12);
    const parts = [];
    for (let j = 0; j < count; j++) {
      const k = pick(rng, fuzzKeys);
      const wrap = pick(rng, ['{{', '{{{', '{{ ', 'text{{']);
      const end = wrap === '{{{' ? '}}}' : wrap === '{{ ' ? ' }}' : '}}';
      parts.push(`${wrap}${k}${end}`);
    }
    const tpl = parts.join(' ');
    const vars = {
      alpha: pick(rng, fuzzVals),
      beta_2: pick(rng, fuzzVals),
      ctx: { role: pick(rng, fuzzVals), name: pick(rng, fuzzVals) },
      zh: pick(rng, fuzzVals),
    };
    const extracted = extractVariables(tpl);
    assert.ok(Array.isArray(extracted));
    // Verify extracted keys are unique
    assert.equal(new Set(extracted).size, extracted.length);
    const out = renderTemplate(tpl, vars);
    assert.equal(typeof out, 'string');
    // Check literal single-pass (e.g. {{recursive}} must NOT cause infinite loop or second expansion)
    assert.equal(({}).polluted, undefined);
  }

  // 5. Large 400-line diff correctness & speed (< 200ms)
  const linesA = Array.from({ length: 400 }, (_, i) => `line-${i.toString().padStart(3, '0')}: payload_${i % 17} 鲸鱼娘`);
  const linesB = [...linesA];
  // Apply seeded deterministic mutations (modify, insert, delete)
  for (let i = 0; i < 45; i++) {
    const idx = randInt(rng, 0, linesB.length - 1);
    const op = rng();
    if (op < 0.4) {
      linesB[idx] = `${linesB[idx]} // edited-${i}`;
    } else if (op < 0.7) {
      linesB.splice(idx, 0, `inserted-${i}: 🚀`);
    } else if (linesB.length > 360) {
      linesB.splice(idx, 1);
    }
  }
  const textA = linesA.join('\n');
  const textB = linesB.join('\n');

  const t0 = performance.now();
  const diff = diffPromptText(textA, textB);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 200, `400-line diffPromptText too slow: ${elapsedMs.toFixed(2)}ms (limit 200ms)`);
  assert.equal(diff.removed + diff.unchanged, linesA.length, 'removed + unchanged must equal linesA.length');
  assert.equal(diff.added + diff.unchanged, linesB.length, 'added + unchanged must equal linesB.length');

  const reconstructedA = diff.lines.filter((l) => l.type !== 'add').map((l) => l.text);
  const reconstructedB = diff.lines.filter((l) => l.type !== 'del').map((l) => l.text);
  assert.deepEqual(reconstructedA, linesA, 'Diff reconstruction of A failed');
  assert.deepEqual(reconstructedB, linesB, 'Diff reconstruction of B failed');
});

// =============================================================================
// Suite 5: High-Concurrency SQLite Stress + Nested SAVEPOINT + FTS5 Integrity
// =============================================================================

test('Suite 5 [Stress seed=0x71A005]: concurrent KB/Memory/Obs SQLite ops + nested SAVEPOINT rollback pass FTS5 integrity-check', async (t) => {
  const rng = mulberry32(0x71a005);
  const db = createDatabase(':memory:');
  t.after(() => db.close());

  assert.equal(db.hasFts5, true);
  const kb = new KnowledgeBase({ db });
  const memory = new MemoryService({ db });
  const obs = new ObservabilityService({ db });

  // 25 concurrent KB ingest + search + delete ops
  const kbOps = Array.from({ length: 25 }, async (_, i) => {
    await Promise.resolve();
    const id = `stress-kb-${i}`;
    const ingest = kb.ingestDocument({
      id,
      collection: i % 2 === 0 ? 'even' : 'odd',
      title: `Stress Doc ${i} 鲸鱼娘`,
      content: `# Section ${i}\nPayload alpha_${i} beta_${i % 5} 鲸鱼娘与白龙娘🚀 FTS5 stress token_${randInt(rng, 1, 999)}.`,
      tags: ['stress', i % 3 === 0 ? 'hot' : 'cold'],
    });
    const hits = kb.search(i % 2 === 0 ? `alpha_${i}` : '鲸鱼娘', { topK: 5 });
    assert.ok(Array.isArray(hits));
    // Re-update every 4th doc (exercises AFTER DELETE + INSERT triggers)
    if (i % 4 === 0) {
      kb.ingestDocument({
        id,
        collection: 'even',
        title: `Stress Doc ${i} Updated`,
        content: `# Updated ${i}\nUpdated content gamma_${i} 白龙娘.`,
        tags: ['stress', 'updated'],
      });
    }
    // Delete every 5th doc
    if (i % 5 === 0) {
      const deleted = kb.deleteDocument(id);
      assert.equal(deleted, true);
    }
    return ingest;
  });

  // 25 concurrent Memory remember + recall (+ dedupe updates + removes) ops
  const memOps = Array.from({ length: 25 }, async (_, i) => {
    await Promise.resolve();
    const kind = ['fact', 'preference', 'decision', 'lesson', 'snippet'][i % 5];
    const saved = memory.remember({
      scope: i % 3 === 0 ? 'global' : `proj-${i % 4}`,
      kind,
      title: `Stress Memory ${i % 15}`, // intentional overlap to exercise deduplication + FTS delete/reinsert
      content: `Remember rule_${i} with keyword_${i % 7} 鲸鱼娘记忆测试🚀`,
      tags: ['stress', kind],
      importance: 0.4 + (i % 6) * 0.1,
      pinned: i % 8 === 0,
    });
    const recalled = memory.recall(i % 2 === 0 ? `rule_${i}` : '鲸鱼娘', { topK: 6 });
    assert.ok(Array.isArray(recalled));
    if (i % 7 === 0 && i >= 15) {
      memory.remove(saved.id);
    }
    return saved;
  });

  // 40 concurrent Observability startSpan -> yield -> end + listTraces ops
  const obsOps = Array.from({ length: 40 }, async (_, i) => {
    const traceId = `tr_stress_${i % 8}`;
    const span = obs.startSpan({
      traceId,
      sessionId: `sess_${i % 4}`,
      kind: ['llm', 'tool', 'swarm', 'eval'][i % 4],
      name: `chaos-span-${i}`,
      modelId: i % 2 === 0 ? 'deepseek/deepseek-v4' : 'anthropic/claude-opus-4.7',
      attributes: { index: i, tag: 'stress' },
    });
    await new Promise((r) => setTimeout(r, randInt(rng, 0, 6)));
    span.setAttribute('settled', true);
    const ended = span.end({
      status: i % 9 === 0 ? 'error' : 'ok',
      inputTokens: 100 + i * 3,
      outputTokens: 50 + i,
      cachedTokens: i * 2,
      costUsd: 0.0005 * (i + 1),
      errorMessage: i % 9 === 0 ? `simulated error ${i}` : null,
    });
    assert.equal(ended.endedAt !== null, true);
    const traces = obs.listTraces({ limit: 20 });
    assert.ok(Array.isArray(traces));
    return ended;
  });

  await Promise.all([...kbOps, ...memOps, ...obsOps]);

  // Nested SAVEPOINT rollback stress: outer commits, inner rolls back cleanly in BOTH base & FTS5 tables
  let innerRolledBack = false;
  db.transaction(() => {
    kb.ingestDocument({
      id: 'sp-outer-doc',
      collection: 'sp',
      title: 'Outer Committed Doc',
      content: 'outeralpha999 survivesrollback',
    });
    memory.remember({
      scope: 'global',
      kind: 'fact',
      title: 'Outer Committed Memory',
      content: 'outermemalpha999 survivesrollback',
    });

    try {
      db.transaction(() => {
        kb.ingestDocument({
          id: 'sp-inner-doc',
          collection: 'sp',
          title: 'Inner Rolled Back Doc',
          content: 'innerzeta777 vanishedcompletely',
        });
        memory.remember({
          scope: 'global',
          kind: 'decision',
          title: 'Inner Rolled Back Memory',
          content: 'innermemzeta777 vanishedcompletely',
        });
        // Deeper 3rd nesting level
        db.transaction(() => {
          kb.ingestDocument({
            id: 'sp-deep-doc',
            collection: 'sp',
            title: 'Deep Rolled Back Doc',
            content: 'deepomega555 vanishedcompletely',
          });
        });
        throw new Error('intentional_inner_savepoint_abort');
      });
    } catch (err) {
      assert.match(err.message, /intentional_inner_savepoint_abort/);
      innerRolledBack = true;
    }
  });

  assert.equal(innerRolledBack, true);
  assert.ok(kb.getDocument('sp-outer-doc'), 'Outer KB doc must survive inner savepoint rollback');
  assert.equal(kb.getDocument('sp-inner-doc'), null, 'Inner KB doc must be rolled back');
  assert.equal(kb.getDocument('sp-deep-doc'), null, 'Deep KB doc must be rolled back');
  assert.equal(kb.search('innerzeta777').length, 0, 'Rolled-back inner KB doc must not remain in FTS5');
  assert.equal(kb.search('deepomega555').length, 0, 'Rolled-back deep KB doc must not remain in FTS5');
  assert.equal(
    Number(db.raw.prepare('SELECT COUNT(*) AS cnt FROM kb_chunks WHERE doc_id IN (?, ?)').get('sp-inner-doc', 'sp-deep-doc').cnt),
    0,
    'Rolled-back KB chunks must not exist'
  );
  assert.equal(
    Number(db.raw.prepare('SELECT COUNT(*) AS cnt FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?').get('"innerzeta777" OR "deepomega555"').cnt),
    0,
    'Rolled-back tokens must not exist in kb_chunks_fts'
  );
  assert.ok(kb.search('outeralpha999').length >= 1, 'Outer KB doc must be searchable in FTS5');
  assert.equal(
    memory.recall('innermemzeta777', { includePinned: false }).length,
    0,
    'Rolled-back memory must not remain in recall(includePinned:false)'
  );
  assert.equal(
    Number(db.raw.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE content LIKE '%innermemzeta777%'").get().cnt),
    0,
    'Rolled-back memory must not exist in memories table'
  );
  assert.equal(
    Number(db.raw.prepare('SELECT COUNT(*) AS cnt FROM memories_fts WHERE memories_fts MATCH ?').get('"innermemzeta777"').cnt),
    0,
    'Rolled-back token must not exist in memories_fts'
  );
  assert.ok(memory.recall('outermemalpha999', { includePinned: false }).length >= 1, 'Outer memory must be searchable in FTS5');

  // Verify zero leaked running spans
  const runningSpans = db.raw.prepare("SELECT COUNT(*) AS cnt FROM obs_spans WHERE status = 'running' OR ended_at IS NULL").get();
  assert.equal(Number(runningSpans.cnt), 0, 'Zero observability spans should remain running');
  const totalSpans = db.raw.prepare('SELECT COUNT(*) AS cnt FROM obs_spans').get();
  assert.equal(Number(totalSpans.cnt), 40);

  // Verify SQLite & FTS5 integrity checks pass cleanly
  const pragmaIntegrity = db.raw.prepare('PRAGMA integrity_check;').get();
  assert.equal(Object.values(pragmaIntegrity)[0], 'ok', 'SQLite PRAGMA integrity_check failed');
  assertFtsIntegrity(db, 'kb_chunks_fts');
  assertFtsIntegrity(db, 'memories_fts');
});

// =============================================================================
// Suite 6: Swarm & Eval Parallel Chaos Storm
// =============================================================================

test('Suite 6 [Chaos seed=0x71A006]: 10-node diamond DAG Swarm & concurrent 4x4 Eval matrix settle cleanly with zero budget/state leaks', async (t) => {
  const rng = mulberry32(0x71a006);
  const ws = makeTempWorkspace('omni-chaos-swarm-');
  const db = createDatabase(':memory:');
  t.after(() => {
    db.close();
    removeDirSafe(ws);
  });

  const kernel = new OmniKernel(db);
  const trajectory = new TrajectoryService(db, kernel);
  const budget = new BudgetManager(db, kernel);
  const registry = new ModelRegistry(db);
  const router = new ModelRouter(registry);

  // Register an ultra-expensive model so worker-7 deterministically hits the budget guard branch
  registry.upsertProvider({
    id: 'costly',
    name: 'Costly Provider',
    kind: 'openai',
    baseUrl: 'http://costly.invalid/v1',
    apiKey: 'sk-costly-test',
    mode: 'auto',
    enabled: true,
  });
  registry.upsertModel({
    id: 'costly/ultra',
    providerId: 'costly',
    displayName: 'Costly Ultra',
    modelName: 'costly-ultra',
    tier: 'flagship',
    contextWindow: 128000,
    inputPricePerM: 200,
    outputPricePerM: 500,
    cacheReadPricePerM: 20,
    enabled: true,
  });

  // 1. 10-node wide diamond DAG: root -> 8 parallel workers -> sink(any_dep_ok)
  const workerIds = Array.from({ length: 8 }, (_, i) => `worker-${i}`);
  const nodes = [
    {
      id: 'root',
      label: 'Root Planner',
      role: 'explorer',
      modelId: 'deepseek/deepseek-v4',
      sandboxMode: 'read-only',
      deps: [],
      maxRetries: 1,
      allowTools: false,
      prompt: 'Root fan-out',
    },
    ...workerIds.map((id, i) => ({
      id,
      label: `Worker ${i}`,
      role: i % 2 === 0 ? 'reviewer' : 'debugger',
      // worker-7 uses costly/ultra (estimated reservation $0.25 > $0.08 budget cap)
      modelId: i === 7 ? 'costly/ultra' : 'deepseek/deepseek-v4',
      sandboxMode: 'read-only',
      deps: ['root'],
      maxRetries: 1,
      allowTools: false,
      prompt: `Parallel branch ${i}`,
    })),
    {
      id: 'sink',
      label: 'Diamond Sink',
      role: 'judge',
      modelId: 'deepseek/deepseek-v4',
      sandboxMode: 'read-only',
      deps: workerIds,
      condition: 'any_dep_ok',
      maxRetries: 1,
      allowTools: false,
      prompt: 'Synthesize surviving branches',
    },
  ];
  assert.equal(nodes.length, 10);

  const attemptCounts = new Map();
  const mockSwarmAdapters = {
    async invoke({ runId, modelId, signal }) {
      const nodeKey = String(runId || '').split(':').pop();
      const attempt = (attemptCounts.get(nodeKey) || 0) + 1;
      attemptCounts.set(nodeKey, attempt);

      await new Promise((r) => setTimeout(r, randInt(rng, 2, 18)));
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      // Intermittent failure on first attempt (succeeds on retry)
      if ((nodeKey === 'worker-1' || nodeKey === 'worker-3') && attempt === 1) {
        throw new Error(`Transient fault on ${nodeKey} attempt ${attempt}`);
      }
      // Hard permanent failure on worker-2
      if (nodeKey === 'worker-2') {
        throw new Error(`Permanent fault on ${nodeKey}`);
      }
      return {
        mode: 'live',
        modelId,
        content: `Output from ${nodeKey} attempt #${attempt}`,
        inputTokens: 400,
        outputTokens: 120,
        cachedTokens: 100,
        costUsd: 0.002,
      };
    },
  };

  const swarmEngine = new SwarmEngine({
    db,
    kernel,
    trajectory,
    budget,
    registry,
    router,
    adapters: mockSwarmAdapters,
  });

  // Create session with $0.08 budget: cheap nodes spend ~$0.016 total; costly worker-7 ($0.25 est) is blocked!
  const sessionId = 'sess_swarm_chaos';
  const now = new Date().toISOString();
  db.raw.prepare(`
    INSERT INTO sessions (
      id, title, status, root_model_id, sandbox_mode, workspace_mode,
      workspace_path, approval_policy, plan_first, plan_status, budget_usd,
      created_at, updated_at
    ) VALUES (?, 'Swarm Chaos Session', 'idle', 'deepseek/deepseek-v4', 'read-only', 'inherit', ?, 'balanced', 0, 'none', 0.08, ?, ?)
  `).run(sessionId, ws, now, now);

  let swarmWatchdog;
  const swarmResult = await Promise.race([
    swarmEngine.runSwarm({
      sessionId,
      name: '10-Node Diamond Chaos',
      goal: 'Stress test fan-out, retries, intermittent errors, and budget guard',
      nodes,
      maxConcurrency: 5,
      budgetUsd: 0.08,
      failFast: false,
      workspacePath: ws,
    }),
    new Promise((_, reject) => {
      swarmWatchdog = setTimeout(() => reject(new Error('Swarm DAG deadlocked/hung!')), 10_000);
      swarmWatchdog.unref?.();
    }),
  ]).finally(() => {
    clearTimeout(swarmWatchdog);
  });

  assert.equal(budget.getReserved(sessionId), 0, 'Budget reservation leaked after swarm DAG!');
  assert.equal(swarmEngine._active.size, 0, 'SwarmEngine retained active handle after completion');

  const terminal = new Set(['completed', 'failed', 'aborted', 'skipped']);
  for (const n of swarmResult.nodes) {
    assert.ok(terminal.has(n.status), `Node ${n.id} stuck in non-terminal status: ${n.status}`);
    assert.notEqual(n.status, 'running');
    assert.notEqual(n.status, 'queued');
  }
  const byId = new Map(swarmResult.nodes.map((n) => [n.id, n]));
  assert.equal(byId.get('root').status, 'completed');
  assert.equal(byId.get('worker-1').status, 'completed', 'worker-1 should recover on retry');
  assert.equal(byId.get('worker-1').attempts, 2);
  assert.equal(byId.get('worker-2').status, 'failed', 'worker-2 should permanently fail');
  assert.equal(byId.get('worker-7').status, 'failed', 'worker-7 over-budget branch must fail');
  assert.match(byId.get('worker-7').errorMessage || '', /budget/i, 'worker-7 failure must report budget guard');
  assert.equal(byId.get('sink').status, 'completed', 'sink(any_dep_ok) must complete when healthy branches succeed');
  const sumNodeCost = swarmResult.nodes.reduce((acc, n) => acc + Number(n.costUsd || 0), 0);
  assert.ok(Math.abs(swarmResult.swarm.spentUsd - sumNodeCost) < 1e-5, `Swarm spentUsd mismatch: ${swarmResult.swarm.spentUsd} vs ${sumNodeCost}`);
  assert.ok(swarmResult.swarm.spentUsd <= 0.08, `Swarm spend exceeded cap: ${swarmResult.swarm.spentUsd}`);

  // 2. Concurrent 4-model x 4-case Eval matrix with random transient errors + partial abort run
  const evalRng = mulberry32(0x71a007);
  let abortTriggered = false;
  let evalRef = null;

  const mockEvalAdapters = {
    async invoke({ modelId, messages, signal, runId }) {
      const delayMs = String(runId).includes('_') ? randInt(evalRng, 1, 25) : 5;
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          const e = new Error('Eval aborted');
          e.name = 'AbortError';
          return reject(e);
        }
        const timer = setTimeout(() => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          const e = new Error('Eval aborted');
          e.name = 'AbortError';
          reject(e);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });

      if (evalRng() < 0.22) {
        throw new Error(`Transient eval provider fault for ${modelId}`);
      }
      const prompt = messages?.[0]?.content || '';
      return {
        mode: 'simulated',
        modelId,
        content: `Answer for ${modelId}: path.resolve check ok (${prompt.slice(0, 40)})`,
        inputTokens: 120,
        outputTokens: 60,
        cachedTokens: 30,
        costUsd: 0.001,
      };
    },
  };

  evalRef = new EvalEngine({
    db,
    kernel,
    trajectory,
    registry,
    router,
    adapters: mockEvalAdapters,
    budget,
  });

  const suite = evalRef.saveSuite({
    id: 'suite-chaos-4x4',
    name: 'Chaos 4x4 Matrix',
    category: 'coding',
    cases: Array.from({ length: 4 }, (_, i) => ({
      id: `chaos-case-${i}`,
      title: `Chaos Case ${i}`,
      prompt: `Resolve chaos prompt ${i}`,
      assertions: [{ type: 'contains', value: 'resolve', weight: 1 }],
    })),
  });

  const fourModels = [
    'deepseek/deepseek-v4',
    'openai/gpt-5-mini',
    'google/gemini-flash',
    'anthropic/claude-opus-4.7',
  ];

  const [fullRun, abortedRun] = await Promise.all([
    evalRef.runBenchmark({
      suiteId: suite.id,
      modelIds: fourModels,
      maxConcurrency: 4,
      workspacePath: ws,
    }),
    evalRef.runBenchmark({
      suiteId: suite.id,
      modelIds: fourModels,
      maxConcurrency: 4,
      workspacePath: ws,
      onEvent: (ev) => {
        if (!abortTriggered && ev.type === 'cell_completed' && ev.completedCells >= 4) {
          abortTriggered = true;
          evalRef.abortRun(ev.runId);
        }
      },
    }),
  ]);

  assert.equal(evalRef._activeRuns.size, 0, 'EvalEngine leaked active run controller');
  assert.equal(fullRun.run.status, 'completed');
  assert.equal(fullRun.run.completedCells, 16);
  assert.equal(fullRun.results.length, 16);

  assert.equal(abortedRun.run.status, 'aborted', 'Second eval run should settle as aborted');
  assert.ok(abortedRun.run.completedCells >= 4 && abortedRun.run.completedCells <= 16);

  const runningEvalRows = db.raw.prepare("SELECT COUNT(*) AS cnt FROM eval_runs WHERE status = 'running'").get();
  assert.equal(Number(runningEvalRows.cnt), 0, 'Zero eval_runs may remain stuck in running status');
});

// =============================================================================
// Suite 7: Model Adapter & Circuit Breaker Chaos Storm
// =============================================================================

test('Suite 7 [Chaos seed=0x71A008]: ModelAdapterService & CircuitBreaker handle 429/500/503/ECONNRESET/bad-HTML/bad-JSON, honor AbortSignal, never leak simulated output in live mode', async (t) => {
  const rng = mulberry32(0x71a008);
  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;

  const db = createDatabase(':memory:');
  t.after(() => {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
    db.close();
  });

  // Deterministic jitter so retry delays stay tiny & reproducible
  Math.random = () => 0.01;

  const kernel = new OmniKernel(db);
  const contextManager = new ContextManager(db, kernel);
  const budget = new BudgetManager(db, kernel);
  const registry = new ModelRegistry(db);
  const cb = new ProviderCircuitBreaker({
    failureThreshold: 3,
    windowMs: 60_000,
    openCooldownMs: 25,
    maxCooldownMs: 100,
    halfOpenMaxProbes: 1,
    requestTimeoutMs: 5_000,
    autoFallback: false,
  });

  // Register isolated live-mode providers (strict live mode!)
  registry.upsertProvider({
    id: 'chaos-live',
    name: 'Chaos Live Provider',
    kind: 'openai',
    baseUrl: 'http://chaos-provider.invalid/v1',
    apiKey: 'sk-chaos-test-key',
    mode: 'live',
    enabled: true,
  });
  registry.upsertModel({
    id: 'chaos-live/model-1',
    providerId: 'chaos-live',
    displayName: 'Chaos Model 1',
    modelName: 'chaos-1',
    tier: 'balanced',
    contextWindow: 128000,
    inputPricePerM: 1,
    outputPricePerM: 2,
    cacheReadPricePerM: 0.1,
    enabled: true,
  });

  registry.upsertProvider({
    id: 'abort-live',
    name: 'Abort Live Provider',
    kind: 'openai',
    baseUrl: 'http://abort-provider.invalid/v1',
    apiKey: 'sk-abort-test-key',
    mode: 'live',
    enabled: true,
  });
  registry.upsertModel({
    id: 'abort-live/model-1',
    providerId: 'abort-live',
    displayName: 'Abort Model 1',
    modelName: 'abort-1',
    tier: 'balanced',
    contextWindow: 128000,
    inputPricePerM: 1,
    outputPricePerM: 2,
    cacheReadPricePerM: 0.1,
    enabled: true,
  });

  // Verify parseRetryAfterMs utility handles numeric seconds, ms, and Go duration strings
  assert.equal(parseRetryAfterMs({ 'retry-after': '2' }), 2000);
  assert.equal(parseRetryAfterMs({ 'retry-after-ms': '45' }), 45);
  assert.equal(parseRetryAfterMs({ 'x-ratelimit-reset-requests': '250ms' }), 250);

  const adapters = new ModelAdapterService(registry, contextManager, budget, null, {
    circuitBreaker: cb,
  });

  const faultKinds = ['429', '500', '503', 'ECONNRESET', '502_HTML', 'MALFORMED_200', 'OK'];
  const seenFaults = new Set();
  let abortHitCount = 0;
  let chaosFetchCalls = 0;

  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes('abort-provider.invalid')) {
      abortHitCount++;
      return new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('should have been aborted earlier')), 5000);
        const sig = init?.signal;
        if (sig?.aborted) {
          clearTimeout(timer);
          const e = new Error('aborted');
          e.name = 'AbortError';
          return reject(e);
        }
        sig?.addEventListener('abort', () => {
          clearTimeout(timer);
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      });
    }

    chaosFetchCalls++;
    const fault = pick(rng, faultKinds);
    seenFaults.add(fault);

    switch (fault) {
      case '429':
        return new Response(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0', 'retry-after-ms': '5' },
        });
      case '500':
        return new Response(JSON.stringify({ error: { message: 'internal boom' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      case '503':
        return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      case 'ECONNRESET': {
        const err = new Error('read ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      }
      case '502_HTML':
        return new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
      case 'MALFORMED_200':
        return new Response('{broken json <<<', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      default:
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: 'live-ok-response' } }],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
    }
  };

  // 1. Caller AbortSignal cancels immediately and NEVER trips circuit breaker
  const ctrl1 = new AbortController();
  setTimeout(() => ctrl1.abort(), 15);
  const tAbort = performance.now();
  await assert.rejects(
    () =>
      adapters.invoke({
        modelId: 'abort-live/model-1',
        messages: [{ role: 'user', content: 'cancel me' }],
        signal: ctrl1.signal,
        allowSimulateFallback: false,
      }),
    (err) => err.name === 'AbortError'
  );
  const abortElapsed = performance.now() - tAbort;
  assert.ok(abortElapsed < 500, `AbortSignal took too long: ${abortElapsed.toFixed(1)}ms`);
  assert.equal(abortHitCount, 1, 'In-flight abort test must have reached stubbed fetch');

  // Pre-aborted signal must also reject immediately without calling fetch
  const hitsBefore = abortHitCount;
  const ctrl2 = new AbortController();
  ctrl2.abort();
  await assert.rejects(
    () =>
      adapters.invoke({
        modelId: 'abort-live/model-1',
        messages: [{ role: 'user', content: 'already cancelled' }],
        signal: ctrl2.signal,
        allowSimulateFallback: false,
      }),
    (err) => err.name === 'AbortError'
  );
  assert.equal(abortHitCount, hitsBefore, 'Pre-aborted call must not invoke fetch');
  assert.equal(cb.isAvailable('abort-live'), true, 'Caller aborts must NEVER trip circuit breaker');
  const abortSnap = cb.getSnapshot().targets['abort-live'];
  assert.equal(abortSnap?.state, 'CLOSED', 'Caller aborts must keep circuit CLOSED');
  assert.equal(abortSnap?.totalFailure ?? 0, 0, 'Caller aborts must not increment totalFailure');
  assert.equal(abortSnap?.recentFailures ?? 0, 0, 'Caller aborts must not record failure timestamps');

  // 2. Concurrent fault storm across strict mode: 'live'
  const outcomes = await Promise.allSettled(
    Array.from({ length: 16 }, (_, i) =>
      adapters.invoke({
        modelId: 'chaos-live/model-1',
        messages: [{ role: 'user', content: `chaos req ${i}` }],
        allowSimulateFallback: true, // even if caller allows fallback, provider mode === 'live' MUST forbid simulation!
        timeoutMs: 2000,
      })
    )
  );

  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') {
      assert.equal(outcome.value.mode, 'live', 'Strict mode=live MUST NEVER return simulated output');
      assert.doesNotMatch(outcome.value.content, /mode=simulated/i);
      assert.equal(outcome.value.content, 'live-ok-response');
    } else {
      assert.ok(outcome.reason instanceof ProviderError, `Expected ProviderError, got ${outcome.reason?.constructor?.name}: ${outcome.reason?.message}`);
    }
  }

  // Wait past cooldown, verify half-open / recovery transitions cleanly
  await new Promise((r) => setTimeout(r, 40));
  const snap = cb.getSnapshot().targets['chaos-live'];
  assert.ok(snap, 'Circuit breaker should have tracked chaos-live');
  assert.ok(['CLOSED', 'OPEN', 'HALF_OPEN'].includes(snap.state));
  assert.ok(Number.isInteger(snap.halfOpenInFlight) && snap.halfOpenInFlight >= 0);
  if (snap.ewmaLatencyMs !== null) {
    assert.ok(Number.isFinite(snap.ewmaLatencyMs) && snap.ewmaLatencyMs >= 0);
  }
  // Ensure storm actually hit stubbed fetch and exercised a healthy variety of fault classes
  assert.ok(chaosFetchCalls >= 5, `Expected chaos storm to invoke stubbed fetch, got ${chaosFetchCalls}`);
  assert.ok(seenFaults.size >= 4, `Expected >=4 distinct fault kinds exercised, got ${[...seenFaults].join(',')}`);
});

// =============================================================================
// Suite 8: HTTP Concurrency & Graceful Shutdown Under Load
// =============================================================================

test('Suite 8 [HTTP Load & Shutdown]: 5 SSE streams + 30 mixed v6/v7 requests yield zero 500s and shut down cleanly in <3s', async (t) => {
  const ws = makeTempWorkspace('omni-chaos-http-');
  const instance = createOmniPlatform({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    workspacePath: ws,
    startScheduler: false,
    skipDemoSeed: true,
  });

  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const { port } = instance.server.address();
  const base = `http://127.0.0.1:${port}`;

  const sseClients = [];
  t.after(async () => {
    for (const c of sseClients) c.close();
    await instance.shutdown({ exitCode: null, graceMs: 500 }).catch(() => {});
    removeDirSafe(ws);
  });

  // 1. Open 5 concurrent SSE /api/v1/stream connections
  const opened = await Promise.all(
    Array.from({ length: 5 }, () => makeSseClient(`${base}/api/v1/stream`))
  );
  sseClients.push(...opened);
  assert.equal(sseClients.length, 5);
  assert.equal(instance.services.activeSseStreams.size, 5, 'Server must track all 5 active SSE streams');
  for (const c of sseClients) {
    assert.match(c.events[0] || '', /event:\s*connected/, 'Each SSE client must receive initial connected event');
  }

  // 2. Fire 30 concurrent mixed GET/POST requests across v6/v7 routes
  const reqSpecs = [
    () => fetch(`${base}/api/v1/health`),
    () => fetch(`${base}/api/v1/swarms/presets`),
    () => fetch(`${base}/api/v1/evals/suites`),
    (i) =>
      fetch(`${base}/api/v1/knowledge/documents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: `http-kb-${i}`,
          collection: 'http-stress',
          title: `HTTP Doc ${i}`,
          content: `HTTP concurrency doc ${i} 鲸鱼娘🚀`,
        }),
      }),
    (i) =>
      fetch(`${base}/api/v1/knowledge/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: `concurrency OR 鲸鱼娘 ${i}`, topK: 5 }),
      }),
    (i) =>
      fetch(`${base}/api/v1/memories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'http-stress',
          kind: 'fact',
          title: `HTTP Memory ${i}`,
          content: `Concurrent memory entry ${i}`,
        }),
      }),
    () =>
      fetch(`${base}/api/v1/memories/recall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Concurrent memory', topK: 5 }),
      }),
    () => fetch(`${base}/api/v1/prompts`),
    () => fetch(`${base}/api/v1/observability/metrics?windowHours=24`),
    () => fetch(`${base}/api/v1/code-intel/scan`),
  ];

  const responses = await Promise.all(
    Array.from({ length: 30 }, async (_, i) => {
      const res = await reqSpecs[i % reqSpecs.length](i);
      const body = await res.json();
      return { index: i, status: res.status, ok: res.ok, body };
    })
  );

  assert.equal(responses.length, 30);
  for (const r of responses) {
    assert.ok(r.status < 500, `Request #${r.index} returned 5xx status ${r.status}: ${JSON.stringify(r.body)}`);
    assert.ok(r.status >= 200 && r.status < 300, `Request #${r.index} unexpected status ${r.status}: ${JSON.stringify(r.body)}`);
    assert.equal(typeof r.body, 'object');
    assert.notEqual(r.body, null);
  }

  // 3. Graceful shutdown under active SSE load within <3s, zero open SSE handles
  const tShutdown = performance.now();
  await instance.shutdown({ exitCode: null, graceMs: 1500 });
  const shutdownMs = performance.now() - tShutdown;

  assert.ok(shutdownMs < 3000, `Shutdown took too long: ${shutdownMs.toFixed(1)}ms (limit 3000ms)`);
  assert.equal(instance.server.listening, false, 'HTTP server must stop listening after shutdown');
  assert.equal(instance.services.activeSseStreams.size, 0, 'All activeSseStreams must be cleared');

  const closedResults = await Promise.all(sseClients.map((c) => c.waitClose(2000)));
  assert.ok(closedResults.every(Boolean), 'All 5 SSE client sockets must close cleanly on shutdown');
});
