import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

/**
 * Unified Tool Registry exposing:
 *  - Workspace file & search tools (sandboxed by Codex-style policy)
 *  - Shell execution tool (approval-gated)
 *  - Checkpoint capture/restore tools (Grok-Build style)
 *  - Cross-model multi-agent collaboration tools (invoke_subagent, call_model, parallel_fanout, debate_synthesize, handoff_agent)
 *  - MCP bridge tool
 */
export function createToolRegistry({ sandbox, checkpoints, mcp, coordinator, agentBridge = null }) {
  const tools = new Map();

  const register = (def) => tools.set(def.name, def);

  register({
    name: 'list_files',
    description: 'List files inside the workspace directory.',
    category: 'workspace',
    async execute(args, ctx) {
      const root = path.resolve(ctx.workspacePath);
      const target = path.resolve(root, args.dir || '.');
      if (!fs.existsSync(target)) return { error: `Directory not found: ${args.dir || '.'}` };
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 100).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file',
      }));
      return { dir: path.relative(root, target) || '.', entries };
    },
  });

  register({
    name: 'read_file',
    description: 'Read UTF-8 contents of a file within the workspace.',
    category: 'workspace',
    async execute(args, ctx) {
      const target = path.resolve(ctx.workspacePath, args.path);
      if (!fs.existsSync(target)) return { error: `File not found: ${args.path}` };
      const content = fs.readFileSync(target, 'utf8');
      return { path: args.path, size: content.length, content: content.slice(0, 16000) };
    },
  });

  register({
    name: 'write_file',
    description: 'Create or overwrite a file inside the workspace (requires workspace-write or full-access).',
    category: 'workspace',
    async execute(args, ctx) {
      const target = path.resolve(ctx.workspacePath, args.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(args.content ?? ''), 'utf8');
      return { written: true, path: args.path, bytes: Buffer.byteLength(String(args.content ?? '')) };
    },
  });

  register({
    name: 'edit_file',
    description: 'Replace an exact snippet in a workspace file.',
    category: 'workspace',
    async execute(args, ctx) {
      const target = path.resolve(ctx.workspacePath, args.path);
      if (!fs.existsSync(target)) return { error: `File not found: ${args.path}` };
      const current = fs.readFileSync(target, 'utf8');
      if (!current.includes(args.target)) return { error: 'Target snippet not found in file' };
      const next = current.replace(args.target, String(args.replacement ?? ''));
      fs.writeFileSync(target, next, 'utf8');
      return { edited: true, path: args.path };
    },
  });

  register({
    name: 'grep_search',
    description: 'Search text across workspace files.',
    category: 'workspace',
    async execute(args, ctx) {
      const root = path.resolve(ctx.workspacePath);
      const needle = String(args.query || '').toLowerCase();
      if (!needle) return { matches: [] };
      const matches = [];
      const walk = (dir) => {
        if (matches.length >= 40) return;
        let items = [];
        try {
          items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const item of items) {
          if (['node_modules', '.git', 'data'].includes(item.name)) continue;
          const full = path.join(dir, item.name);
          if (item.isDirectory()) walk(full);
          else if (item.isFile()) {
            try {
              const stat = fs.statSync(full);
              if (stat.size > 128 * 1024) continue;
              const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
              lines.forEach((line, idx) => {
                if (matches.length < 40 && line.toLowerCase().includes(needle)) {
                  matches.push({
                    file: path.relative(root, full).replace(/\\/g, '/'),
                    line: idx + 1,
                    preview: line.trim().slice(0, 140),
                  });
                }
              });
            } catch {
              // ignore binary
            }
          }
        }
      };
      walk(root);
      return { query: args.query, matches };
    },
  });

  register({
    name: 'run_shell',
    description: 'Execute a shell command inside the workspace (sandbox & approval gated).',
    category: 'workspace',
    async execute(args, ctx) {
      const output = execSync(String(args.command), {
        cwd: path.resolve(ctx.workspacePath),
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 256 * 1024,
      });
      return { ok: true, command: args.command, output: output.slice(0, 8000) };
    },
  });

  register({
    name: 'checkpoint_create',
    description: 'Capture a lightweight workspace snapshot for instant rewind.',
    category: 'safety',
    async execute(args, ctx) {
      return checkpoints.capture({
        sessionId: ctx.sessionId,
        label: args.label || `ckpt-${Date.now().toString().slice(-4)}`,
        description: args.description || '',
        workspacePath: ctx.workspacePath,
      });
    },
  });

  register({
    name: 'checkpoint_restore',
    description: 'Rewind workspace files back to a previous checkpoint.',
    category: 'safety',
    async execute(args) {
      return checkpoints.restore(args.checkpointId, { dryRun: Boolean(args.dryRun) });
    },
  });

  register({
    name: 'invoke_subagent',
    description: 'Spawn a sub-agent pinned to a specific model, role, workspace mode, and sandbox tier.',
    category: 'orchestration',
    async execute(args, ctx) {
      return coordinator.invokeSubagent({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        role: args.role || 'coder',
        modelId: args.model || args.modelId,
        prompt: args.prompt,
        workspaceMode: args.workspaceMode || 'inherit',
        sandboxMode: args.sandboxMode || 'workspace-write',
      });
    },
  });

  register({
    name: 'call_model',
    description: 'Directly invoke another peer model for consultation, critique, or specialized analysis.',
    category: 'orchestration',
    async execute(args, ctx) {
      return coordinator.callModel({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        callerModelId: ctx.modelId,
        targetModelId: args.model || args.modelId,
        prompt: args.prompt,
        systemPrompt: args.systemPrompt || '',
        role: args.role || 'consultant',
      });
    },
  });

  register({
    name: 'parallel_fanout',
    description: 'Run multiple sub-agents concurrently across different models and collect results.',
    category: 'orchestration',
    async execute(args, ctx) {
      return coordinator.parallelFanout({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        tasks: args.tasks || [],
      });
    },
  });

  register({
    name: 'debate_synthesize',
    description: 'Ask multiple models to independently answer/critique, then synthesize via a judge model.',
    category: 'orchestration',
    async execute(args, ctx) {
      return coordinator.debateSynthesize({
        sessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        question: args.question,
        models: args.models,
        judgeModelId: args.judgeModel || args.judgeModelId,
      });
    },
  });

  register({
    name: 'handoff_agent',
    description: 'Hand off an active run to another model while preserving compacted context.',
    category: 'orchestration',
    async execute(args, ctx) {
      return coordinator.handoff({
        sessionId: ctx.sessionId,
        fromRunId: ctx.runId,
        fromModelId: ctx.modelId,
        toModelId: args.toModel || args.modelId,
        reason: args.reason || 'Specialized capability handoff',
        summary: args.summary || '',
      });
    },
  });

  register({
    name: 'mcp_call',
    description: 'Invoke a tool on a registered MCP server.',
    category: 'mcp',
    parameters: {
      type: 'object',
      properties: {
        serverId: { type: 'string' },
        toolName: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['serverId', 'toolName'],
    },
    async execute(args) {
      return mcp.callTool(args.serverId, args.toolName, args.arguments || {});
    },
  });

  register({
    name: 'call_bridge',
    description: 'Invoke a subscription CLI / local agent (antigravity, codex, claude, deepseek-harness, grok-build, gemini-cli, ollama) with anti-loop call-chain safety.',
    category: 'bridge',
    parameters: {
      type: 'object',
      properties: {
        bridgeId: { type: 'string', description: 'e.g. codex, claude, deepseek-harness, antigravity, grok-build, ollama' },
        prompt: { type: 'string' },
        targetSubModel: { type: 'string', description: 'Optional nested model name (e.g. inside DeepSeek Harness or Ollama)' },
        sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'] },
      },
      required: ['bridgeId', 'prompt'],
    },
    async execute(args, ctx) {
      if (!agentBridge) throw new Error('AgentBridgeService is not configured');
      return agentBridge.invokeBridge({
        bridgeId: args.bridgeId,
        prompt: args.prompt,
        workspacePath: ctx.workspacePath,
        sandboxMode: args.sandboxMode || ctx.sandboxMode,
        targetSubModel: args.targetSubModel || null,
        caller: ctx.modelId || 'omniagent',
        callChain: ctx.callChain || [],
        signal: ctx.signal || null,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
      });
    },
  });

  return {
    list() {
      return Array.from(tools.values()).map((t) => ({
        name: t.name,
        description: t.description,
        category: t.category,
        parameters: t.parameters || null,
      }));
    },
    get(name) {
      return tools.get(name) || null;
    },
    async execute(toolName, args, ctx) {
      const tool = tools.get(toolName);
      if (!tool) throw new Error(`Unknown tool: ${toolName}`);

      const policy = sandbox.evaluate({
        sandboxMode: ctx.sandboxMode,
        approvalPolicy: ctx.approvalPolicy,
        toolName,
        args,
        workspacePath: ctx.workspacePath,
      });

      if (!policy.allowed) {
        return { blocked: true, reason: policy.reason, riskLevel: policy.riskLevel };
      }

      if (policy.needsApproval && !ctx.approvalGranted) {
        const approval = sandbox.createApproval({
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          kind: `tool:${toolName}`,
          riskLevel: policy.riskLevel,
          title: `Approve ${toolName} (${policy.riskLevel} risk)`,
          details: { toolName, args, reason: policy.reason },
        });
        return { awaitingApproval: true, approval };
      }

      const preHook = await ctx.kernel.runHook('pre_tool', {
        ...ctx,
        toolName,
        args,
        riskLevel: policy.riskLevel,
      });
      if (preHook.blocked) {
        return { blocked: true, reason: preHook.reason, by: preHook.by };
      }

      const result = await tool.execute(args, ctx);
      const postHook = await ctx.kernel.runHook('post_tool', {
        ...ctx,
        toolName,
        args,
        result,
      });

      return {
        ...result,
        _hooks: postHook.results.length ? postHook.results : undefined,
      };
    },
  };
}
