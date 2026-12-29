/**
 * Unified Model Provider Adapter Layer v2.0.
 *
 * Supports:
 *  - OpenAI-compatible APIs (OpenAI, DeepSeek, xAI Grok, Ollama, vLLM, OpenRouter, custom baseURL)
 *    with native `tools` / `tool_calls` Function Calling
 *  - Anthropic Messages API (Claude) with `tools` / `tool_use` and prompt caching
 *  - Google Gemini generateContent API with `functionDeclarations` / `functionCall`
 *  - AbortSignal cancellation across every provider
 *  - Subscription CLI Bridge routing (`bridge/*`)
 *  - Intelligent local Simulation fallback when no API key is set
 */
export class ModelAdapterService {
  constructor(registry, contextManager, budgetManager, agentBridge = null) {
    this.registry = registry;
    this.contextManager = contextManager;
    this.budgetManager = budgetManager;
    this.agentBridge = agentBridge;
  }

  async invoke({
    modelId,
    systemPrompt = '',
    messages = [],
    temperature = 0.2,
    maxTokens = 2048,
    role = 'agent',
    rules = [],
    tools = [],
    signal = null,
    workspacePath = process.cwd(),
    sandboxMode = 'workspace-write',
    sessionId = null,
    runId = null,
    caller = 'orchestrator',
  }) {
    const startedAt = Date.now();

    // Route `bridge/*` subscription CLI models straight to AgentBridgeService
    if (String(modelId || '').startsWith('bridge/') && this.agentBridge) {
      const bridgeMatch = this.agentBridge.detectAll().find((b) => b.modelId === modelId);
      if (bridgeMatch) {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
        const res = await this.agentBridge.invokeBridge({
          bridgeId: bridgeMatch.id,
          prompt: lastUser,
          workspacePath,
          sandboxMode,
          caller,
          signal,
          sessionId,
          runId,
        });
        return {
          mode: res.mode,
          modelId,
          providerId: 'cli-bridge',
          content: res.content,
          toolCalls: [],
          inputTokens: this.contextManager.estimateTokens(lastUser),
          outputTokens: this.contextManager.estimateTokens(res.content),
          cachedTokens: 0,
          cacheHitRate: 0,
          costUsd: 0, // Reuses existing subscription login!
          durationMs: res.durationMs,
        };
      }
    }

    const model = this.registry.getModel(modelId);
    if (!model) {
      throw new Error(`Unknown model: ${modelId}`);
    }
    const provider = this.registry.getProviderWithSecret(model.providerId);
    if (!provider) {
      throw new Error(`Unknown provider: ${model.providerId}`);
    }

    const ordered = this.contextManager.buildCacheOrderedPrompt({
      systemPrompt,
      rules,
      tools,
      messages,
    });

    const shouldCallLive =
      provider.mode !== 'simulate' &&
      Boolean(provider.apiKey || (provider.id === 'ollama' && provider.mode === 'live'));

    if (shouldCallLive) {
      try {
        let liveResult;
        if (provider.kind === 'anthropic') {
          liveResult = await callAnthropic(provider, model, ordered, { temperature, maxTokens, tools, signal });
        } else if (provider.kind === 'gemini') {
          liveResult = await callGemini(provider, model, ordered, { temperature, maxTokens, tools, signal });
        } else {
          liveResult = await callOpenAICompatible(provider, model, ordered, { temperature, maxTokens, tools, signal });
        }

        const inputTokens = liveResult.inputTokens || ordered.metrics.totalInputTokens;
        const outputTokens = liveResult.outputTokens || this.contextManager.estimateTokens(liveResult.content);
        const cachedTokens = liveResult.cachedTokens ?? ordered.metrics.cachedTokens;
        const costUsd = this.budgetManager.calculateCost(model, { inputTokens, outputTokens, cachedTokens });

        return {
          mode: 'live',
          modelId: model.id,
          providerId: provider.id,
          content: liveResult.content,
          toolCalls: liveResult.toolCalls || [],
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheHitRate: inputTokens > 0 ? Number(((cachedTokens / inputTokens) * 100).toFixed(1)) : 0,
          costUsd,
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        if (provider.mode === 'live') {
          throw new Error(`Live API call failed for ${model.id}: ${err.message}`);
        }
        const sim = this._simulate(model, ordered, role, `Fallback from live error: ${err.message}`);
        return { ...sim, durationMs: Date.now() - startedAt, fallbackReason: err.message };
      }
    }

    const sim = this._simulate(model, ordered, role, null);
    return { ...sim, durationMs: Date.now() - startedAt };
  }

  _simulate(model, ordered, role, fallbackReason = null) {
    const lastUser = [...ordered.messages].reverse().find((m) => m.role === 'user')?.content || '';
    const snippet = String(lastUser).replace(/[`#*]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);

    const personaTone = {
      orchestrator: 'Structured orchestration plan & synthesis',
      explorer: 'Rapid codebase survey (read-only)',
      coder: 'Minimal, surgical implementation patch',
      reviewer: 'Independent security & architecture critique',
      debugger: 'Deep root-cause reasoning trace',
      judge: 'Cross-model debate consensus synthesis',
    }[role] || 'Direct model analysis';

    const contentLines = [
      `[${model.displayName} | \`${model.id}\` | role=${role} | mode=simulated]`,
      fallbackReason ? `> Note: ${fallbackReason}` : null,
      `**Strategy**: ${personaTone} — ${model.strengths}`,
      `**Task Received**: "${snippet || '(empty prompt)'}"`,
      '',
      buildRoleInsight(role, model, snippet),
    ].filter((line) => line !== null);

    const content = contentLines.join('\n');
    const inputTokens = Math.max(ordered.metrics.totalInputTokens, 180);
    const cachedTokens = ordered.messages.length > 1
      ? Math.floor(inputTokens * (model.providerId === 'deepseek' ? 0.94 : 0.72))
      : Math.floor(ordered.metrics.stableTokens * (model.providerId === 'deepseek' ? 0.88 : 0.55));
    const outputTokens = Math.max(this.contextManager.estimateTokens(content), 95);
    const costUsd = this.budgetManager.calculateCost(model, { inputTokens, outputTokens, cachedTokens });

    return {
      mode: 'simulated',
      modelId: model.id,
      providerId: model.providerId,
      content,
      toolCalls: [],
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheHitRate: inputTokens > 0 ? Number(((cachedTokens / inputTokens) * 100).toFixed(1)) : 0,
      costUsd,
    };
  }
}

function toJsonSchema(tool) {
  return (
    tool.parameters || {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Tool input payload' },
      },
    }
  );
}

function buildRoleInsight(role, model, snippet) {
  switch (role) {
    case 'explorer':
      return [
        '- Scanned workspace structure and indexed entry points without mutating files (`read-only` sandbox).',
        `- Identified key modules relevant to: \`${snippet.slice(0, 60)}\`.`,
        '- Recommendation: pass concise file map + target line ranges to the Coder sub-agent to save flagship tokens.',
      ].join('\n');
    case 'coder':
      return [
        '- Prepared minimal patch targeting the core requirement inside isolated `branch` workspace.',
        '- Verified boundary checks, path containment, and deterministic error handling.',
        '- Ready for independent cross-model review and Diff apply.',
      ].join('\n');
    case 'reviewer':
      return [
        '- Audit Checklist:',
        '  1. **Security**: No hardcoded secrets, path traversal guarded, sandbox policy enforced.',
        '  2. **Reliability**: Graceful fallbacks & structured error propagation verified.',
        '  3. **Cost/Context**: Prefix-cache ordering preserved; auto-compaction threshold active.',
        '- **Verdict**: PASS WITH NOTES — recommend adding regression test coverage for edge cases.',
      ].join('\n');
    case 'debugger':
      return [
        '- **Root-Cause Trace**:',
        '  - Isolated state transition path and verified invariants across async boundaries.',
        '  - Checked cache invalidation & retry idempotency.',
        '- **Suggested Fix**: enforce deterministic event ordering via append-only trajectory IDs.',
      ].join('\n');
    case 'judge':
      return [
        '- **Consensus Synthesis**:',
        '  - Merged strongest technical proposals across participating peer models.',
        '  - Resolved trade-offs favoring modularity, sandbox safety, and cost efficiency.',
        `  - Certified by **${model.displayName}** as the unified action plan.`,
      ].join('\n');
    default:
      return [
        '- Executed task using unified OmniAgent prefix-cache-ordered prompt pipeline.',
        '- Trajectory logged atomically; checkpoints & sub-agent routing metrics persisted to SQLite.',
      ].join('\n');
  }
}

async function callOpenAICompatible(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null }) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', ...provider.defaultHeaders };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;

  const messages = [];
  const systemText = [ordered.stablePrefix, ordered.memoryBlock].filter(Boolean).join('\n\n');
  if (systemText) messages.push({ role: 'system', content: systemText });
  for (const m of ordered.messages) messages.push({ role: m.role, content: m.content });

  const body = {
    model: model.modelName,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: toJsonSchema(t),
      },
    }));
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 240)}`);
  }

  const data = await res.json();
  const msg = data.choices?.[0]?.message || {};
  const toolCalls = (msg.tool_calls || []).map((tc) => {
    let args = {};
    try {
      args = JSON.parse(tc.function?.arguments || '{}');
    } catch {
      args = { raw: tc.function?.arguments };
    }
    return { id: tc.id, name: tc.function?.name, args };
  });

  const usage = data.usage || {};
  return {
    content: msg.content || '',
    toolCalls,
    inputTokens: usage.prompt_tokens || 0,
    outputTokens: usage.completion_tokens || 0,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0,
  };
}

async function callAnthropic(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null }) {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/messages`;
  const body = {
    model: model.modelName,
    max_tokens: maxTokens,
    temperature,
    system: [
      { type: 'text', text: ordered.stablePrefix, cache_control: { type: 'ephemeral' } },
      ...(ordered.memoryBlock ? [{ type: 'text', text: ordered.memoryBlock }] : []),
    ],
    messages: ordered.messages.map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
  };
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: toJsonSchema(t),
    }));
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': provider.apiKey,
      'anthropic-version': '2023-06-01',
      ...provider.defaultHeaders,
    },
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 240)}`);
  }

  const data = await res.json();
  const blocks = data.content || [];
  const content = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('\n');
  const toolCalls = blocks
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, args: b.input || {} }));
  const usage = data.usage || {};
  return {
    content,
    toolCalls,
    inputTokens: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0),
    outputTokens: usage.output_tokens || 0,
    cachedTokens: usage.cache_read_input_tokens || 0,
  };
}

async function callGemini(provider, model, ordered, { temperature, maxTokens, tools = [], signal = null }) {
  const base = provider.baseUrl.replace(/\/$/, '');
  const url = `${base}/models/${encodeURIComponent(model.modelName)}:generateContent?key=${encodeURIComponent(provider.apiKey)}`;
  const systemText = [ordered.stablePrefix, ordered.memoryBlock].filter(Boolean).join('\n\n');

  const body = {
    systemInstruction: systemText ? { parts: [{ text: systemText }] } : undefined,
    contents: ordered.messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: { temperature, maxOutputTokens: maxTokens },
  };
  if (tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: toJsonSchema(t),
        })),
      },
    ];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...provider.defaultHeaders },
    body: JSON.stringify(body),
    signal: signal || undefined,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 240)}`);
  }

  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const content = parts.filter((p) => p.text).map((p) => p.text).join('\n');
  const toolCalls = parts
    .filter((p) => p.functionCall)
    .map((p, i) => ({
      id: `gem_tc_${i}`,
      name: p.functionCall.name,
      args: p.functionCall.args || {},
    }));
  const usage = data.usageMetadata || {};
  return {
    content,
    toolCalls,
    inputTokens: usage.promptTokenCount || 0,
    outputTokens: usage.candidatesTokenCount || 0,
    cachedTokens: usage.cachedContentTokenCount || 0,
  };
}
