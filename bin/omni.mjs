#!/usr/bin/env node
/**
 * OmniAgent Platform v7.0 Ω Headless CLI (`omni`)
 *
 * Examples:
 *   node bin/omni.mjs --help
 *   node bin/omni.mjs --version
 *   node bin/omni.mjs models
 *   node bin/omni.mjs bridges
 *   node bin/omni.mjs doctor
 *   node bin/omni.mjs run --root anthropic/claude-opus-4.7 --explorer google/gemini-flash --coder openai/codex-gpt-5 --reviewer xai/grok-4.7-build "设计缓存网关"
 *   node bin/omni.mjs swarm --preset full-stack-architecture "评审网关架构与安全边界"
 *   node bin/omni.mjs eval --suite suite-coding-security --models deepseek/deepseek-v4,openai/gpt-5-mini
 *   node bin/omni.mjs debate --judge google/gemini-pro "微服务还是模块化单体？"
 *   node bin/omni.mjs diff <leftSessionId> <rightSessionId>
 *   node bin/omni.mjs import ./my-project
 *   node bin/omni.mjs rag index . --collection=workspace
 *   node bin/omni.mjs rag search "circuit breaker" --topK=6
 *   node bin/omni.mjs memory add --title="Rule" --content="Zero deps" --kind=preference --pin
 *   node bin/omni.mjs prompts render arch-review --version=1
 *   node bin/omni.mjs code-intel hotspots .
 *   node bin/omni.mjs traces metrics --hours=24
 *   node bin/omni.mjs serve --port 3880
 */
import fs from 'node:fs';
import path from 'node:path';
import { PLATFORM_VERSION } from '../src/core/version.mjs';

const CLI_VERSION = PLATFORM_VERSION;
const BOOLEAN_FLAGS = new Set([
  'no-checkpoint',
  'plan-first',
  'help',
  'version',
  'react',
  'pin',
  'unpin',
  'archive',
  'unarchive',
  'probe',
  'include-archived',
  'markdown',
  'json',
  'include-tests',
]);
const KNOWN_COMMANDS = new Set([
  'models',
  'run',
  'debate',
  'import',
  'swarm',
  'eval',
  'doctor',
  'security',
  'diff',
  'bridges',
  'antigravity',
  'mcp',
  'rag',
  'memory',
  'prompts',
  'code-intel',
  'traces',
  'serve',
  'help',
]);

function printHelp() {
  console.log(`OmniAgent Platform CLI (omni) v${CLI_VERSION}
Commands:
  models                                 List all registered models & live/sim status
  bridges                                List detected subscription CLI bridges
  antigravity <subcmd>                   Google Antigravity ConversationService interface
      status [--probe]
      list [--pageSize=20] [--include-archived]
      get <conversationId>
      create [--title="..."] [--model=flash] [--prompt="..."]
      update <conversationId> [--title="..."] [--pin|--unpin] [--archive|--unarchive]
      delete <conversationId>
      send [--title="..."] [--model=flash] "<prompt>"
  mcp <stdio|tools>                      Launch stdio MCP server or inspect available tools
  doctor                                 Run platform health & security diagnostics
  security [options]                     Run live security posture audit & secret scan
      [--json] [--include-tests] [--markdown] [--root <dir>]
  run [options] "<prompt>"               Run orchestrated / debate / single task
      --root M --explorer M --coder M --reviewer M
      --workflow orchestrated|debate|single
      --sandbox read-only|workspace-write|full-access
      --policy autopilot|balanced|strict
      --plan-first --no-checkpoint
  swarm [options] "<goal>"               Launch a multi-agent DAG swarm run
      --preset ID --concurrency N --budget USD --strategy balanced|fast|quality|cost --react
  eval [suites|leaderboard] [options]    Run or query Multi-Model Eval Arena benchmarks
      --suite ID --models m1,m2 --judge M --concurrency N --budget USD
  debate [--judge M] [--models m1,m2] "<question>"
  diff <leftSessionId> <rightSessionId>  Compare two session trajectories side-by-side
  import [dir]                           Import CLAUDE.md, AGENTS.md, GEMINI.md, .mcp.json
  rag <index|search|stats> [arg]         Hybrid RAG knowledge base (FTS5 + CJK bigrams)
      index [dir] [--collection=workspace]
      search "<query>" [--collection=] [--topK=6]
      stats
  memory <list|add|recall|extract> [arg] Long-term agent memory management
      list [--kind=]
      add --title="..." --content="..." [--kind=fact] [--pin]
      recall "<query>" [--topK=6]
      extract <sessionId>
  prompts <list|render|ab> [arg]         Prompt Studio templates, versioning & A/B tests
      list
      render <slug> [--version=1]
      ab <slug> --versionA=1 --versionB=2 [--model=...]
  code-intel <scan|hotspots|cycles|symbols> [arg]
      scan [dir] [--markdown]
      hotspots [dir]
      cycles [dir]
      symbols "<query>" [dir]
  traces <list|metrics|anomalies|otlp>   OpenTelemetry spans, metrics & anomaly detection
      list [--limit=20]
      metrics [--hours=24]
      anomalies [--hours=24]
      otlp [--traceId=]
  serve [--port P] [--host H]            Start the OmniAgent HTTP & Web UI server
Options:
  -h, --help                             Show this help message
  -v, --version                          Show CLI version`);
}

function parseArgs(argv) {
  const flags = Object.create(null);
  const positional = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (endOfFlags) {
      positional.push(a);
      continue;
    }
    if (a === '--') {
      endOfFlags = true;
      continue;
    }
    if (a === '-h' || a === '--help') {
      flags.help = true;
      continue;
    }
    if (a === '-v' || a === '--version') {
      if (a === '--version' && positional[0] === 'prompts') {
        const next = argv[i + 1];
        if (next !== undefined && /^\d+$/.test(next)) {
          flags.version = next;
          i++;
          continue;
        }
      }
      flags.version = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx !== -1) {
        const key = a.slice(2, eqIdx);
        if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new Error(`Invalid flag name: "${a}"`);
        }
        flags[key] = a.slice(eqIdx + 1);
        continue;
      }
      const key = a.slice(2);
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Invalid flag name: "${a}"`);
      }
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value for flag --${key}`);
      }
      flags[key] = next;
      i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      throw new Error(`Unknown short flag: "${a}"`);
    }
    positional.push(a);
  }
  return { command: positional[0] || 'help', rest: positional.slice(1), flags };
}

let parsedArgs;
try {
  parsedArgs = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
const { command, rest, flags } = parsedArgs;

// Handle help, version, and unknown commands BEFORE touching SQLite or spawning anything
if (flags.version === true) {
  console.log(`omni v${CLI_VERSION}`);
  process.exit(0);
}

if (flags.help || command === 'help') {
  printHelp();
  process.exit(0);
}

if (!KNOWN_COMMANDS.has(command)) {
  console.error(`Unknown command: "${command}". Run "omni --help" for usage.`);
  process.exit(1);
}

async function runServe(flags) {
  const port = Number(flags.port || process.env.PORT || 3880);
  const host = String(flags.host || process.env.HOST || '127.0.0.1');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${flags.port}`);
  }

  const { createOmniPlatform } = await import('../src/server.mjs');
  let instance;
  instance = createOmniPlatform({
    port,
    host,
    startScheduler: true,
    onShutdown: () => instance?.shutdown({ exitCode: 0 }),
  });

  const { server, services, shutdown } = instance;

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const bridges = services.agentBridge.detectAll().filter((b) => b.installed).map((b) => b.id);
        console.log(`OmniAgent Platform v${CLI_VERSION} listening on http://${host}:${port}`);
        console.log(`Models: ${services.registry.listModels().length} | Bridges: [${bridges.join(', ') || 'none'}]`);
        resolve();
      });
    });
  } catch (err) {
    await instance.shutdown({ exitCode: null }).catch(() => {});
    throw err;
  }

  process.on('SIGINT', () => {
    shutdown({ exitCode: 0 }).catch(() => process.exit(1));
  });
  process.on('SIGTERM', () => {
    shutdown({ exitCode: 0 }).catch(() => process.exit(1));
  });
}

async function runCodeIntel(rest, flags) {
  const { CodeIntelService } = await import('../src/core/code-intel.mjs');
  const sub = rest[0];
  const codeIntel = new CodeIntelService();
  const assertDir = (d) => {
    const resolved = path.resolve(d || process.cwd());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist: ${resolved}`);
    }
    return resolved;
  };
  if (sub === 'scan') {
    const dir = assertDir(rest[1] || process.cwd());
    const result = codeIntel.scan({ workspacePath: dir });
    if (flags.markdown) {
      console.log(codeIntel.toMarkdownReport(result));
      return;
    }
    console.log(JSON.stringify({
      workspacePath: result.workspacePath,
      scannedAt: result.scannedAt,
      stats: result.stats,
      hotspots: result.hotspots.slice(0, 10),
      cycles: result.cycles,
    }, null, 2));
    return;
  }
  if (sub === 'hotspots') {
    const dir = assertDir(rest[1] || process.cwd());
    const result = codeIntel.scan({ workspacePath: dir });
    if (!result.hotspots.length) {
      console.log('No hotspots detected.');
      return;
    }
    console.table(result.hotspots.map((h) => ({
      path: h.path,
      lines: h.lines,
      complexity: h.complexity,
      inDegree: h.inDegree,
      outDegree: h.outDegree,
      hotspotScore: h.hotspotScore,
    })));
    return;
  }
  if (sub === 'cycles') {
    const dir = assertDir(rest[1] || process.cwd());
    const result = codeIntel.scan({ workspacePath: dir });
    console.log(JSON.stringify({
      workspacePath: result.workspacePath,
      cycleCount: result.cycles.length,
      cycles: result.cycles,
    }, null, 2));
    return;
  }
  if (sub === 'symbols') {
    const query = rest[1];
    if (!query) throw new Error('Usage: omni code-intel symbols "<query>" [dir]');
    const dir = assertDir(rest[2] || process.cwd());
    const matches = codeIntel.searchSymbols(query, { workspacePath: dir });
    if (!matches.length) {
      console.log(`No symbols matching "${query}".`);
      return;
    }
    console.table(matches);
    return;
  }
  throw new Error('Usage: omni code-intel <scan|hotspots|cycles|symbols> [arg]');
}

function parsePositiveInt(raw, fallback, flagName = null) {
  if (raw === undefined || raw === null || raw === true || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    if (flagName) throw new Error(`Invalid value for --${flagName}: "${raw}" (expected positive integer)`);
    return fallback;
  }
  return Math.floor(n);
}

async function main() {
  if (command === 'serve') {
    await runServe(flags);
    return;
  }

  if (command === 'code-intel') {
    await runCodeIntel(rest, flags);
    return;
  }

  if (command === 'mcp') {
    const sub = rest[0] || 'tools';
    if (sub === 'stdio') {
      await import('./omni-mcp.mjs');
      return;
    }
    if (sub === 'tools') {
      const mcpBinSrc = fs.readFileSync(new URL('./omni-mcp.mjs', import.meta.url), 'utf8');
      const names = [...new Set([...mcpBinSrc.matchAll(/name:\s*'(omni_[a-z_]+)'/g)].map((m) => m[1]))];
      console.log(JSON.stringify({ server: 'omniagent-mcp', version: CLI_VERSION, count: names.length, tools: names }, null, 2));
      return;
    }
    throw new Error('Usage: omni mcp <stdio|tools>');
  }

  const { createOmniPlatform } = await import('../src/server.mjs');
  const rootDir = command === 'security' && typeof flags.root === 'string' && flags.root.trim()
    ? flags.root.trim()
    : undefined;
  const { services, shutdown } = createOmniPlatform({
    startScheduler: false,
    skipDemoSeed: true,
    ...(rootDir ? { workspacePath: rootDir } : {}),
  });
  try {
    if (command === 'security') {
      const targetRoot = rootDir || process.cwd();
      const includeTests = Boolean(flags['include-tests']);
      const audit = services.securityAudit.runFullAudit({
        workspacePath: targetRoot,
        includeTests,
      });
      if (flags.markdown) {
        console.log(services.securityAudit.toMarkdownReport(audit));
        return;
      }
      if (flags.json) {
        console.log(JSON.stringify(audit, null, 2));
        return;
      }
      console.log(`OmniAgent Security Audit — Score: ${audit.score}/100 (Grade ${audit.grade})`);
      console.log(`Scanned: ${audit.secrets.scannedFiles} files | Critical: ${audit.summary.critical} | High: ${audit.summary.high} | Warn: ${audit.summary.warn} | Pass: ${audit.summary.pass} | Secret hits: ${audit.summary.secretHits}`);
      if (audit.posture.checks.length) {
        console.table(audit.posture.checks.map((c) => ({
          severity: String(c.severity || '').toUpperCase(),
          category: c.category,
          title: c.title,
        })));
      }
      if (audit.secrets.findings.length) {
        console.table(audit.secrets.findings.map((f) => ({
          severity: String(f.severity || '').toUpperCase(),
          rule: f.ruleId,
          location: `${f.file}:${f.line}`,
          preview: f.previewRedacted,
        })));
      }
      return;
    }

    if (command === 'models') {
      console.table(
        services.registry.listModels().map((m) => ({
          id: m.id,
          tier: m.tier,
          ctx: `${Math.round(m.contextWindow / 1000)}K`,
          inOutPrice: `$${m.inputPricePerM}/$${m.outputPricePerM}`,
          mode: m.liveReady ? 'LIVE' : 'SIM',
        }))
      );
      return;
    }

    if (command === 'bridges') {
      console.table(
        services.agentBridge.detectAll().map((b) => ({
          id: b.id,
          modelId: b.modelId,
          binary: b.binary,
          mode: b.mode,
          installed: b.installed ? 'YES' : 'no',
          enabled: b.enabled ? 'YES' : 'no',
        }))
      );
      return;
    }

    if (command === 'antigravity') {
      const sub = rest[0] || 'status';
      if (sub === 'status') {
        const status = await services.antigravity.getStatus({ probe: Boolean(flags.probe) });
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      if (sub === 'list') {
        const pageSize = parsePositiveInt(flags.pageSize ?? flags.pagesize, 20, 'pageSize');
        const res = await services.antigravity.listConversations({
          pageSize,
          includeArchived: Boolean(flags['include-archived']),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'get') {
        const convId = rest[1];
        if (!convId) throw new Error('Usage: omni antigravity get <conversationId>');
        console.log(JSON.stringify(await services.antigravity.getConversation(convId), null, 2));
        return;
      }
      if (sub === 'create') {
        const res = await services.antigravity.createConversation({
          title: typeof flags.title === 'string' ? flags.title : '',
          model: typeof flags.model === 'string' ? flags.model : null,
          prompt: typeof flags.prompt === 'string' ? flags.prompt : null,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'update') {
        const convId = rest[1];
        if (!convId) throw new Error('Usage: omni antigravity update <conversationId> [--title="..."] [--pin|--unpin] [--archive|--unarchive]');
        const annotations = {};
        if (typeof flags.title === 'string') annotations.title = flags.title;
        if (flags.pin) annotations.pinned = true;
        if (flags.unpin) annotations.pinned = false;
        if (flags.archive) annotations.archived = true;
        if (flags.unarchive) annotations.archived = false;
        console.log(JSON.stringify(await services.antigravity.updateConversation(convId, annotations), null, 2));
        return;
      }
      if (sub === 'delete') {
        const convId = rest[1];
        if (!convId) throw new Error('Usage: omni antigravity delete <conversationId>');
        console.log(JSON.stringify(await services.antigravity.deleteConversation(convId), null, 2));
        return;
      }
      if (sub === 'send') {
        const prompt = rest.slice(1).join(' ').trim();
        if (!prompt) throw new Error('Usage: omni antigravity send [--title="..."] [--model=flash] "<prompt>"');
        const res = await services.agentBridge.invokeBridge({
          bridgeId: 'antigravity',
          prompt,
          targetSubModel: typeof flags.model === 'string' ? flags.model : null,
          caller: 'omni-cli',
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Usage: omni antigravity <status|list|get|create|update|delete|send> [args]');
    }

    if (command === 'doctor') {
      const checks = [];
      const [maj, min] = process.versions.node.split('.').map(Number);
      checks.push({
        id: 'node_version',
        status: maj > 22 || (maj === 22 && min >= 5) ? 'pass' : 'fail',
        detail: `Node v${process.versions.node}`,
      });
      try {
        services.db.raw.prepare('SELECT 1').get();
        checks.push({ id: 'database', status: 'pass', detail: services.db.path });
      } catch (err) {
        checks.push({ id: 'database', status: 'fail', detail: err.message });
      }
      try {
        const probe = 'omni-cli-doctor';
        const enc = services.vault.encrypt(probe);
        const ok = services.vault.decrypt(enc) === probe && services.vault.isEncrypted(enc);
        checks.push({ id: 'secret_vault', status: ok ? 'pass' : 'fail', detail: ok ? 'AES-256-GCM OK' : 'Mismatch' });
      } catch (err) {
        checks.push({ id: 'secret_vault', status: 'fail', detail: err.message });
      }
      const models = services.registry.listModels();
      checks.push({
        id: 'models_registry',
        status: models.length > 0 ? 'pass' : 'warn',
        detail: `${models.length} models (${models.filter((m) => m.liveReady).length} live-ready)`,
      });
      const bridges = services.agentBridge.detectAll();
      checks.push({
        id: 'cli_bridges',
        status: 'pass',
        detail: `${bridges.filter((b) => b.installed).length}/${bridges.length} installed`,
      });
      const mcpList = services.mcp.list();
      checks.push({
        id: 'mcp_servers',
        status: 'pass',
        detail: `${mcpList.filter((s) => s.enabled).length}/${mcpList.length} enabled`,
      });
      console.table(checks);
      if (checks.some((c) => c.status === 'fail')) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'run') {
      const prompt = rest.join(' ').trim();
      if (!prompt) throw new Error('Usage: omni run [options] "<prompt>"');
      const session = services.engine.createSession({
        title: `CLI: ${prompt.slice(0, 40)}`,
        rootModelId: flags.root || 'anthropic/claude-opus-4.7',
        sandboxMode: flags.sandbox || 'workspace-write',
        approvalPolicy: flags.policy || 'balanced',
        planFirst: Boolean(flags['plan-first']),
      });
      const result = await services.engine.executeTask({
        sessionId: session.id,
        prompt,
        workflow: flags.workflow || 'orchestrated',
        subagentModels: {
          explorer: flags.explorer,
          coder: flags.coder,
          reviewer: flags.reviewer,
        },
        createCheckpoint: !flags['no-checkpoint'],
      });
      console.log(JSON.stringify({ status: result.status, sessionId: result.sessionId, output: result.output }, null, 2));
      return;
    }

    if (command === 'swarm') {
      if (rest[0] === 'presets') {
        console.table(
          services.swarmEngine.getPresets().map((p) => ({
            id: p.id,
            name: p.name,
            nodes: p.nodes.length,
            strategy: p.strategy,
          }))
        );
        return;
      }
      const goal = rest.join(' ').trim();
      if (!goal) throw new Error('Usage: omni swarm [presets] [--preset ID] [--concurrency N] [--budget USD] "<goal>"');
      const result = await services.swarmEngine.runSwarm({
        presetId: flags.preset || null,
        goal,
        maxConcurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        budgetUsd: flags.budget ? Number(flags.budget) : undefined,
        strategy: flags.strategy || 'balanced',
        useReAct: Boolean(flags.react),
      });
      console.log(JSON.stringify({
        swarmId: result.swarm.id,
        status: result.swarm.status,
        spentUsd: result.swarm.spentUsd,
        nodes: result.nodes.map((n) => ({ id: n.id, modelId: n.modelId, status: n.status, costUsd: n.costUsd })),
        artifacts: result.artifacts.length,
      }, null, 2));
      return;
    }

    if (command === 'eval') {
      const sub = rest[0];
      if (sub === 'suites') {
        console.table(
          services.evalEngine.listSuites().map((s) => ({
            id: s.id,
            name: s.name,
            category: s.category,
            cases: s.cases.length,
            builtin: s.isBuiltin ? 'YES' : 'no',
          }))
        );
        return;
      }
      if (sub === 'leaderboard') {
        console.table(services.evalEngine.getGlobalLeaderboard({ suiteId: flags.suite || null, category: flags.category || null }));
        return;
      }
      const suiteId = flags.suite || 'suite-coding-security';
      const modelIds = flags.models
        ? String(flags.models).split(',').map((s) => s.trim()).filter(Boolean)
        : ['deepseek/deepseek-v4', 'openai/gpt-5-mini'];
      const result = await services.evalEngine.runBenchmark({
        suiteId,
        modelIds,
        judgeModelId: flags.judge || null,
        maxConcurrency: flags.concurrency ? Number(flags.concurrency) : 4,
        budgetUsd: flags.budget ? Number(flags.budget) : null,
      });
      console.log(JSON.stringify({ run: result.run, leaderboard: result.leaderboard }, null, 2));
      return;
    }

    if (command === 'debate') {
      const question = rest.join(' ').trim();
      if (!question) throw new Error('Usage: omni debate [--judge <model>] [--models m1,m2] "<question>"');
      const session = services.engine.createSession({
        title: `Debate: ${question.slice(0, 40)}`,
        rootModelId: flags.judge || 'google/gemini-pro',
      });
      const res = await services.coordinator.debateSynthesize({
        sessionId: session.id,
        question,
        models: flags.models ? String(flags.models).split(',').map((s) => s.trim()) : undefined,
        judgeModelId: flags.judge || 'google/gemini-pro',
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === 'diff') {
      const [leftSessionId, rightSessionId] = rest;
      if (!leftSessionId || !rightSessionId) {
        throw new Error('Usage: omni diff <leftSessionId> <rightSessionId>');
      }
      const diff = services.trajectory.diffSessions(leftSessionId, rightSessionId);
      console.log(JSON.stringify(diff, null, 2));
      return;
    }

    if (command === 'import') {
      const dir = rest[0] || process.cwd();
      const res = services.configImporter.importFromDirectory(dir);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === 'rag') {
      const sub = rest[0];
      const kb = services.knowledge || new (await import('../src/core/knowledge.mjs')).KnowledgeBase({
        db: services.db,
        kernel: services.kernel,
        logger: services.logger,
      });
      if (sub === 'index') {
        const dir = rest[1] || process.cwd();
        const collection = typeof flags.collection === 'string' && flags.collection.trim()
          ? flags.collection.trim()
          : 'workspace';
        const res = kb.indexWorkspace({ workspacePath: dir, collection });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'search') {
        const query = rest.slice(1).join(' ').trim();
        if (!query) throw new Error('Usage: omni rag search "<query>" [--collection=] [--topK=6]');
        const collection = typeof flags.collection === 'string' && flags.collection.trim()
          ? flags.collection.trim()
          : null;
        const topK = parsePositiveInt(flags.topK ?? flags.topk, 6);
        const results = kb.search(query, { collection, topK });
        console.log(JSON.stringify(results, null, 2));
        return;
      }
      if (sub === 'stats') {
        console.log(JSON.stringify(kb.getStats(), null, 2));
        return;
      }
      throw new Error('Usage: omni rag <index|search|stats> [arg]');
    }

    if (command === 'memory') {
      const sub = rest[0];
      const mem = services.memory || new (await import('../src/core/memory.mjs')).MemoryService({
        db: services.db,
        kernel: services.kernel,
        logger: services.logger,
      });
      if (sub === 'list') {
        const kind = typeof flags.kind === 'string' && flags.kind.trim() ? flags.kind.trim() : null;
        const items = mem.list({ kind });
        if (!items.length) {
          console.log('[]');
          return;
        }
        console.table(items.map((m) => ({
          id: m.id,
          kind: m.kind,
          scope: m.scope,
          pinned: m.pinned ? 'YES' : 'no',
          importance: m.importance,
          title: m.title.length > 48 ? `${m.title.slice(0, 47)}…` : m.title,
        })));
        return;
      }
      if (sub === 'add') {
        const title = typeof flags.title === 'string' ? flags.title.trim() : '';
        const content = typeof flags.content === 'string' ? flags.content.trim() : '';
        if (!title || !content) {
          throw new Error('Usage: omni memory add --title="..." --content="..." [--kind=fact] [--pin]');
        }
        const kind = typeof flags.kind === 'string' && flags.kind.trim() ? flags.kind.trim() : 'fact';
        const res = mem.remember({
          title,
          content,
          kind,
          pinned: Boolean(flags.pin),
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'recall') {
        const query = rest.slice(1).join(' ').trim();
        if (!query) throw new Error('Usage: omni memory recall "<query>" [--topK=6]');
        const topK = parsePositiveInt(flags.topK ?? flags.topk, 6);
        const results = mem.recall(query, { topK });
        console.log(JSON.stringify(results, null, 2));
        return;
      }
      if (sub === 'extract') {
        const sessionId = rest[1];
        if (!sessionId) throw new Error('Usage: omni memory extract <sessionId>');
        const res = mem.extractFromSession(sessionId);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Usage: omni memory <list|add|recall|extract> [arg]');
    }

    if (command === 'prompts') {
      const sub = rest[0];
      const promptStudio = services.prompts || new (await import('../src/core/prompts.mjs')).PromptStudio({
        db: services.db,
        adapters: services.adapters,
        router: services.router,
        registry: services.registry,
        kernel: services.kernel,
        logger: services.logger,
      });
      if (sub === 'list') {
        const templates = promptStudio.listTemplates();
        console.table(templates.map((t) => ({
          slug: t.slug,
          category: t.category,
          activeVersion: `v${t.activeVersion}`,
          versions: t.versionCount,
          builtin: t.isBuiltin ? 'YES' : 'no',
          variables: t.variables.join(', '),
        })));
        return;
      }
      if (sub === 'render') {
        const slug = rest[1];
        if (!slug) throw new Error('Usage: omni prompts render <slug> [--version=1]');
        const hasVersion = flags.version !== undefined && flags.version !== true && flags.version !== '';
        const version = hasVersion ? Number(flags.version) : null;
        if (hasVersion && (!Number.isInteger(version) || version < 1)) {
          throw new Error(`Invalid --version value: ${flags.version}`);
        }
        const rendered = promptStudio.render(slug, { version });
        console.log(JSON.stringify(rendered, null, 2));
        return;
      }
      if (sub === 'ab') {
        const slug = rest[1];
        const rawA = flags.versionA ?? flags.versiona;
        const rawB = flags.versionB ?? flags.versionb;
        const versionA = Number(rawA);
        const versionB = Number(rawB);
        if (!slug || !Number.isInteger(versionA) || versionA < 1 || !Number.isInteger(versionB) || versionB < 1) {
          throw new Error('Usage: omni prompts ab <slug> --versionA=1 --versionB=2 [--model=...]');
        }
        const modelId = typeof flags.model === 'string' && flags.model.trim() ? flags.model.trim() : null;
        const res = await promptStudio.runAbTest({
          templateId: slug,
          versionA,
          versionB,
          modelId,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Usage: omni prompts <list|render|ab> [arg]');
    }

    if (command === 'traces') {
      const sub = rest[0];
      const obs = services.observability || new (await import('../src/core/observability.mjs')).ObservabilityService({
        db: services.db,
        kernel: services.kernel,
        logger: services.logger,
      });
      if (sub === 'list') {
        const limit = parsePositiveInt(flags.limit, 20);
        const traces = obs.listTraces({ limit });
        if (!traces.length) {
          console.log('[]');
          return;
        }
        console.table(traces.map((t) => ({
          traceId: t.traceId,
          sessionId: t.sessionId || '',
          name: t.rootName || t.name || '',
          status: t.status,
          spans: t.spanCount,
          totalDurationMs: t.totalDurationMs,
          costUsd: t.totalCostUsd,
        })));
        return;
      }
      if (sub === 'metrics') {
        const windowHours = parsePositiveInt(flags.hours, 24, 'hours');
        console.log(JSON.stringify(obs.getMetrics({ windowHours }), null, 2));
        return;
      }
      if (sub === 'anomalies') {
        const windowHours = parsePositiveInt(flags.hours, 24, 'hours');
        console.log(JSON.stringify(obs.detectAnomalies({ windowHours }), null, 2));
        return;
      }
      if (sub === 'otlp') {
        const traceId = typeof flags.traceId === 'string' && flags.traceId.trim()
          ? flags.traceId.trim()
          : (typeof flags.traceid === 'string' && flags.traceid.trim() ? flags.traceid.trim() : null);
        console.log(JSON.stringify(obs.exportOtlpJson({ traceId }), null, 2));
        return;
      }
      throw new Error('Usage: omni traces <list|metrics|anomalies|otlp>');
    }
  } finally {
    await shutdown({ exitCode: null });
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
