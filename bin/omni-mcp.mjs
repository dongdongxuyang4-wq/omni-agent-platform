#!/usr/bin/env node
/**
 * OmniAgent Platform v7.0 Ω — Standalone Stdio MCP Server (`omni-mcp`)
 *
 * Designed for OpenAI Codex Desktop / CLI, Claude Code, and other MCP hosts.
 * Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout (ZERO non-JSON output on stdout).
 *
 * Dual-mode routing:
 *  - Local workspace tools (`omni_code_intel`, `omni_security_audit`, `omni_rag_index`)
 *    operate directly on `args.workspacePath || process.cwd()` in-process so Codex can
 *    analyze any project folder without weakening HTTP server workspace containment.
 *  - Orchestration / model / memory / RAG-search tools try the running OmniAgent HTTP
 *    gateway (`${OMNI_URL}/api/v1/mcp/gateway`) first, and transparently fall back to a
 *    lazy in-process `createOmniPlatform` instance if the daemon is offline (or when
 *    `OMNI_MCP_OFFLINE=1`).
 */
import path from 'node:path';
import readline from 'node:readline';

// Guarantee stdout purity for MCP JSON-RPC 2.0 framing.
const writeStdout = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.warn = (...args) => console.error(...args);

import { PLATFORM_VERSION } from '../src/core/version.mjs';
import { CodeIntelService } from '../src/core/code-intel.mjs';
import { SecurityAuditService } from '../src/core/security-audit.mjs';
import { createOmniPlatform } from '../src/server.mjs';

const SERVER_NAME = 'omniagent-mcp';
const SERVER_VERSION = PLATFORM_VERSION;
const OMNI_URL = (process.env.OMNI_URL || 'http://127.0.0.1:3880').replace(/\/+$/, '');
const OMNI_CALLER = (process.env.OMNI_CALLER || 'codex').trim() || 'codex';
const OMNI_OFFLINE = process.env.OMNI_MCP_OFFLINE === '1';

const TOOL_DEFINITIONS = [
  {
    name: 'omni_list_models',
    description: 'List all registered API models, local Ollama models (e.g. ollama/qwen3:14b), and detected subscription CLI bridges (codex, claude, ollama, etc.).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'omni_call_model',
    description: 'Directly invoke any registered API model, local Ollama model (e.g. ollama/qwen3:14b), or bridge model (e.g. bridge/claude-code, bridge/antigravity) via OmniAgent.',
    inputSchema: {
      type: 'object',
      properties: {
        modelId: { type: 'string', description: 'Model ID (alias: model), e.g. ollama/qwen3:14b, deepseek/deepseek-v4, bridge/claude-code.' },
        model: { type: 'string', description: 'Optional alias for modelId.' },
        prompt: { type: 'string', description: 'Prompt text to send to the model.' },
        systemPrompt: { type: 'string', description: 'Optional system prompt.' },
        temperature: { type: 'number', description: 'Optional sampling temperature.' },
        maxTokens: { type: 'integer', description: 'Optional maximum output tokens.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'omni_invoke_bridge',
    description: 'Invoke another subscription CLI / local agent (claude, deepseek-harness, antigravity, grok-build, gemini-cli, ollama, codex) with anti-loop call-chain protection.',
    inputSchema: {
      type: 'object',
      properties: {
        bridgeId: { type: 'string', description: 'claude | deepseek-harness | antigravity | grok-build | gemini-cli | ollama | codex' },
        prompt: { type: 'string' },
        targetSubModel: { type: 'string', description: 'Optional nested model name (e.g. qwen3:14b for ollama or deepseek-v4-reasoner for dsh).' },
        caller: { type: 'string', description: 'Defaults to OMNI_CALLER (codex) for loop prevention.' },
        callChain: { type: 'array', items: { type: 'string' } },
        sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'] },
      },
      required: ['bridgeId', 'prompt'],
    },
  },
  {
    name: 'omni_debate',
    description: 'Run a multi-model debate across distinct AI models and synthesize a consensus verdict via a Judge model.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Technical question, architecture choice, or code review topic.' },
        models: { type: 'array', items: { type: 'string' }, description: 'Optional list of participating model IDs.' },
        judgeModelId: { type: 'string', description: 'Optional Judge model ID to synthesize consensus.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'omni_swarm',
    description: 'Launch a parallel multi-agent DAG swarm (e.g. full-stack-architecture, security-audit, bug-triage) to assist with complex tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'High-level goal for the multi-agent swarm.' },
        presetId: { type: 'string', description: 'Swarm preset ID (defaults to first available preset).' },
        budgetUsd: { type: 'number', description: 'Max USD budget cap.' },
      },
      required: ['goal'],
    },
  },
  {
    name: 'omni_memory_save',
    description: 'Save a durable cross-agent long-term memory (project rule, architectural decision, user preference) shared across Codex, Claude, Gemini, and OmniAgent.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        content: { type: 'string' },
        kind: { type: 'string', enum: ['preference', 'fact', 'decision', 'lesson', 'snippet'], description: 'Memory kind.' },
        scope: { type: 'string', description: 'Optional project or global scope.' },
        tags: { type: 'array', items: { type: 'string' } },
        pin: { type: 'boolean' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'omni_memory_recall',
    description: 'Recall relevant cross-agent long-term memories using hybrid FTS5 + pinned search.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        scope: { type: 'string' },
        topK: { type: 'integer' },
      },
      required: ['query'],
    },
  },
  {
    name: 'omni_rag_index',
    description: 'Index a local workspace directory into OmniAgent hybrid FTS5 + CJK Knowledge Base for grounded code/doc search.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: 'Directory to index (defaults to current working directory).' },
        collection: { type: 'string', description: 'Collection name (defaults to workspace).' },
        maxFiles: { type: 'integer' },
      },
    },
  },
  {
    name: 'omni_rag_search',
    description: 'Search OmniAgent hybrid FTS5 + CJK Knowledge Base for indexed documentation or codebase snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        collection: { type: 'string' },
        topK: { type: 'integer' },
      },
      required: ['query'],
    },
  },
  {
    name: 'omni_code_intel',
    description: 'Run static code intelligence on a local workspace: scan overview, complexity hotspots, circular dependency cycles, or symbol search.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'hotspots', 'cycles', 'symbols'] },
        workspacePath: { type: 'string', description: 'Optional local workspace path (defaults to current working directory).' },
        query: { type: 'string', description: 'Symbol search query (when action=symbols).' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'omni_security_audit',
    description: 'Run OmniAgent live security posture audit and workspace secret scanner on a local workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: 'Optional local workspace path (defaults to current working directory).' },
        includeTests: { type: 'boolean' },
      },
    },
  },
  {
    name: 'omni_antigravity_status',
    description: 'Check Google Antigravity ConversationService (Connect HTTP+JSON) and agy CLI status.',
    inputSchema: {
      type: 'object',
      properties: {
        probe: { type: 'boolean', description: 'Perform a live read-only ListConversations health probe.' },
      },
    },
  },
  {
    name: 'omni_antigravity_conversations',
    description: 'Manage local Google Antigravity conversations (list, get, create, update, delete) via documented ConversationService.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'delete'] },
        conversationId: { type: 'string' },
        title: { type: 'string' },
        model: { type: 'string' },
        prompt: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        annotations: { type: 'object' },
        pageSize: { type: 'integer' },
        includeArchived: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'omni_antigravity_send',
    description: 'Submit a task prompt to Google Antigravity via ConversationService (or agy CLI fallback) with anti-loop safety.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        title: { type: 'string' },
        model: { type: 'string' },
        caller: { type: 'string' },
        callChain: { type: 'array', items: { type: 'string' } },
      },
      required: ['prompt'],
    },
  },
];

let localPlatform = null;
function getLocalPlatform() {
  if (!localPlatform) {
    localPlatform = createOmniPlatform({
      dbPath: process.env.OMNI_DB_PATH || null,
      startScheduler: false,
      skipDemoSeed: true,
    });
  }
  return localPlatform;
}

function closeLocalPlatform() {
  if (!localPlatform) return;
  try { localPlatform.services?.mcp?.shutdownAll?.(); } catch { /* ignore */ }
  try { localPlatform.services?.scheduler?.stop?.(); } catch { /* ignore */ }
  try { localPlatform.services?.db?.close?.(); } catch { /* ignore */ }
  localPlatform = null;
}

function textResult(data, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function isNetworkUnavailableError(err) {
  if (!err) return false;
  // Never treat request timeouts / aborts as "daemon offline" (would duplicate expensive side effects).
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  const code = err.cause?.code || err.code || '';
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
    return true;
  }
  const msg = String(err.message || '');
  return err.name === 'TypeError' && /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(msg);
}

async function callHttpGateway(rpcId, toolName, args) {
  const headers = { 'Content-Type': 'application/json' };
  const apiKey = (process.env.OMNI_API_KEY || '').trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${OMNI_URL}/api/v1/mcp/gateway`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });

  if (!res.ok) {
    throw new Error(`OmniAgent gateway HTTP ${res.status}`);
  }
  return await res.json();
}

async function executeLocalTool(toolName, args) {
  const targetDir = path.resolve(
    typeof args.workspacePath === 'string' && args.workspacePath.trim()
      ? args.workspacePath.trim()
      : process.cwd()
  );

  if (toolName === 'omni_code_intel') {
    const ci = new CodeIntelService({ workspacePath: targetDir });
    const action = String(args.action || 'scan').toLowerCase();
    if (action === 'symbols') {
      return { workspacePath: targetDir, symbols: ci.searchSymbols(args.query || '', { workspacePath: targetDir, limit: args.limit || 25 }) };
    }
    const scan = ci.scan({ workspacePath: targetDir });
    if (action === 'hotspots') return { workspacePath: targetDir, hotspots: scan.hotspots, stats: scan.stats };
    if (action === 'cycles') return { workspacePath: targetDir, cycles: scan.cycles, stats: scan.stats };
    return { workspacePath: targetDir, stats: scan.stats, hotspots: scan.hotspots?.slice(0, 10), cycles: scan.cycles };
  }

  if (toolName === 'omni_security_audit') {
    const { services } = getLocalPlatform();
    const auditSvc = new SecurityAuditService({
      workspacePath: targetDir,
      db: services.db,
      registry: services.registry,
      auth: services.tokenService,
      mcp: services.mcp,
      webhooks: services.webhooks,
      vault: services.vault,
      agentBridge: services.agentBridge,
    });
    return {
      workspacePath: targetDir,
      ...auditSvc.runFullAudit({ workspacePath: targetDir, includeTests: Boolean(args.includeTests) }),
    };
  }

  if (toolName === 'omni_rag_index') {
    const { services } = getLocalPlatform();
    return {
      workspacePath: targetDir,
      ...services.knowledge.indexWorkspace({
        workspacePath: targetDir,
        collection: args.collection || 'workspace',
        maxFiles: args.maxFiles || 200,
      }),
    };
  }

  // Fallback execution for all other tools using in-process OmniAgent platform
  const { services } = getLocalPlatform();
  if (toolName === 'omni_list_models') {
    return { apiModels: services.registry.listModels(), bridges: services.agentBridge.detectAll() };
  }
  if (toolName === 'omni_call_model') {
    const effectiveModelId = typeof args.modelId === 'string' && args.modelId.trim()
      ? args.modelId.trim()
      : (typeof args.model === 'string' && args.model.trim() ? args.model.trim() : '');
    if (!effectiveModelId || typeof args.prompt !== 'string') {
      throw new Error('Invalid params: modelId (or model) and prompt strings are required');
    }
    return await services.adapters.invoke({
      modelId: effectiveModelId,
      systemPrompt: typeof args.systemPrompt === 'string' ? args.systemPrompt : '',
      messages: [{ role: 'user', content: args.prompt }],
      temperature: Number.isFinite(Number(args.temperature)) ? Number(args.temperature) : 0.2,
      maxTokens: Number.isFinite(Number(args.maxTokens)) ? Math.max(1, Math.min(128000, Math.floor(Number(args.maxTokens)))) : 2048,
      rules: services.configImporter.listRules(),
      caller: OMNI_CALLER,
    });
  }
  if (toolName === 'omni_invoke_bridge') {
    if (typeof args.bridgeId !== 'string' || typeof args.prompt !== 'string') {
      throw new Error('Invalid params: bridgeId and prompt strings are required');
    }
    return await services.agentBridge.invokeBridge({
      ...args,
      caller: args.caller || OMNI_CALLER,
      workspacePath: targetDir,
    });
  }
  if (toolName === 'omni_debate') {
    if (typeof args.question !== 'string' || !args.question.trim()) {
      throw new Error('Invalid params: question string is required');
    }
    const sess = services.engine.createSession({
      title: `MCP Debate: ${args.question.slice(0, 40)}`,
      rootModelId: args.judgeModelId || 'google/gemini-pro',
      workspacePath: targetDir,
    });
    return await services.coordinator.debateSynthesize({
      sessionId: sess.id,
      question: args.question,
      models: Array.isArray(args.models) ? args.models : undefined,
      judgeModelId: args.judgeModelId || 'google/gemini-pro',
    });
  }
  if (toolName === 'omni_swarm') {
    if (typeof args.goal !== 'string' || !args.goal.trim()) {
      throw new Error('Invalid params: goal string is required');
    }
    const presets = services.swarmEngine.getPresets?.() || [];
    const chosen = presets.find((p) => p.id === args.presetId) || presets[0];
    if (!chosen) throw new Error('No swarm preset available');
    const sess = services.engine.createSession({
      title: `MCP Swarm: ${args.goal.slice(0, 40)}`,
      workspacePath: targetDir,
    });
    return await services.swarmEngine.runSwarm({
      sessionId: sess.id,
      goal: args.goal,
      presetId: chosen.id,
      nodes: chosen.nodes,
      budgetUsd: Number.isFinite(Number(args.budgetUsd)) ? Number(args.budgetUsd) : 2.0,
    });
  }
  if (toolName === 'omni_memory_save') {
    return services.memory.remember({
      title: args.title,
      content: args.content,
      kind: args.kind || 'fact',
      scope: args.scope || 'global',
      tags: Array.isArray(args.tags) ? args.tags : [],
      pinned: Boolean(args.pin),
    });
  }
  if (toolName === 'omni_memory_recall') {
    return services.memory.recall(args.query ?? '', {
      scope: args.scope ?? null,
      topK: args.topK ?? 6,
      includePinned: true,
    });
  }
  if (toolName === 'omni_rag_search') {
    return services.knowledge.search(args.query ?? '', {
      collection: args.collection ?? null,
      topK: args.topK ?? 6,
    });
  }
  if (toolName === 'omni_antigravity_status') {
    return await services.antigravity.getStatus({ probe: Boolean(args.probe) });
  }
  if (toolName === 'omni_antigravity_conversations') {
    const action = String(args.action || 'list').toLowerCase();
    if (action === 'list') {
      return await services.antigravity.listConversations({
        pageSize: args.pageSize || 20,
        tags: Array.isArray(args.tags) ? args.tags : null,
        includeArchived: Boolean(args.includeArchived),
      });
    }
    if (action === 'get') return await services.antigravity.getConversation(args.conversationId);
    if (action === 'create') {
      return await services.antigravity.createConversation({
        title: args.title || '',
        model: args.model || null,
        tags: Array.isArray(args.tags) ? args.tags : null,
        prompt: args.prompt ?? null,
      });
    }
    if (action === 'update') return await services.antigravity.updateConversation(args.conversationId, args.annotations || {});
    if (action === 'delete') return await services.antigravity.deleteConversation(args.conversationId);
    throw new Error(`Invalid action: ${action}`);
  }
  if (toolName === 'omni_antigravity_send') {
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
      throw new Error('Invalid params: prompt string is required');
    }
    return await services.agentBridge.invokeBridge({
      bridgeId: 'antigravity',
      prompt: args.prompt,
      targetSubModel: args.model || null,
      caller: args.caller || OMNI_CALLER,
      callChain: Array.isArray(args.callChain) ? args.callChain : null,
      workspacePath: targetDir,
    });
  }

  const unknownErr = new Error(`Unknown tool: ${toolName}`);
  unknownErr.code = -32601;
  throw unknownErr;
}

const LOCAL_ONLY_TOOLS = new Set(['omni_code_intel', 'omni_security_audit', 'omni_rag_index']);

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const rpcId = hasId ? msg.id : null;
  const method = typeof msg.method === 'string' ? msg.method.trim() : '';

  // Notifications require no response.
  if (method.startsWith('notifications/') || (!hasId && method === 'initialized')) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: rpcId, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: rpcId, result: { tools: TOOL_DEFINITIONS } };
  }

  if (method === 'tools/call') {
    const params = msg.params;
    if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
      return { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid params: tools/call requires params.name' } };
    }
    const toolName = params.name;
    const rawArgs = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};
    if (toolName === 'omni_invoke_bridge' && !rawArgs.caller) {
      rawArgs.caller = OMNI_CALLER;
    }

    // Prefer live HTTP gateway for shared state/memory/orchestration unless offline or local-only workspace tool.
    if (!OMNI_OFFLINE && !LOCAL_ONLY_TOOLS.has(toolName)) {
      try {
        const remote = await callHttpGateway(rpcId, toolName, rawArgs);
        if (remote && typeof remote === 'object') {
          return { jsonrpc: '2.0', id: rpcId, ...(remote.error ? { error: remote.error } : { result: remote.result }) };
        }
      } catch (err) {
        if (!isNetworkUnavailableError(err)) {
          return { jsonrpc: '2.0', id: rpcId, result: textResult(String(err?.message || err), true) };
        }
        // Daemon unreachable -> fall back transparently to in-process OmniAgent
      }
    }

    try {
      const output = await executeLocalTool(toolName, rawArgs);
      return { jsonrpc: '2.0', id: rpcId, result: textResult(output) };
    } catch (err) {
      if (err?.code === -32601) {
        return { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: err.message } };
      }
      return { jsonrpc: '2.0', id: rpcId, result: textResult(String(err?.message || err), true) };
    }
  }

  return hasId
    ? { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unsupported method: ${method}` } }
    : null;
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Serialize requests cleanly so responses never interleave unexpectedly.
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeStdout({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  chain = chain
    .then(() => handleRpcMessage(parsed))
    .then((response) => {
      if (response) writeStdout(response);
    })
    .catch((err) => {
      console.error('[omni-mcp] unhandled error:', err?.message || err);
    });
});

const shutdown = () => {
  chain.finally(() => {
    closeLocalPlatform();
    process.exit(0);
  });
};

rl.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
