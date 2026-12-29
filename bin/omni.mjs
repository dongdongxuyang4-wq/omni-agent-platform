#!/usr/bin/env node
/**
 * OmniAgent Headless CLI (`omni`)
 * Combines Codex CLI, Claude Code `-p`, Grok Build `-p`, and DeepSeek Harness `dsh` ergonomics.
 *
 * Examples:
 *   node bin/omni.mjs models
 *   node bin/omni.mjs run --root anthropic/claude-opus-4.7 --explorer google/gemini-flash --coder openai/codex-gpt-5 --reviewer xai/grok-4.7-build "设计缓存网关"
 *   node bin/omni.mjs debate --judge google/gemini-pro "微服务还是模块化单体？"
 *   node bin/omni.mjs import ./my-project
 */
import { createOmniPlatform } from '../src/server.mjs';

const BOOLEAN_FLAGS = new Set(['no-checkpoint', 'plan-first']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { command: positional[0] || 'help', rest: positional.slice(1), flags };
}

const { command, rest, flags } = parseArgs(process.argv.slice(2));
const { services } = createOmniPlatform({ startScheduler: false });

async function main() {
  try {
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

    if (command === 'import') {
      const dir = rest[0] || process.cwd();
      const res = services.configImporter.importFromDirectory(dir);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log(`OmniAgent CLI (omni)
Commands:
  models                                 List all registered models & live/sim status
  run [--root M] [--explorer M] [--coder M] [--reviewer M] [--workflow orchestrated|debate|single] [--sandbox read-only|workspace-write|full-access] [--plan-first] "<prompt>"
  debate [--judge M] [--models m1,m2] "<question>"
  import [dir]                           Import CLAUDE.md, AGENTS.md, GEMINI.md, .mcp.json`);
  } finally {
    services.db.close();
  }
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
