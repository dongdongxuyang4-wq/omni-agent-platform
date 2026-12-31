/**
 * Example: Multi-model orchestration + cross-subscription CLI bridge + v6.0 swarm execution.
 * Run: node examples/node_multi_agent.mjs
 * Env: OMNI_BASE_URL (default http://127.0.0.1:3880), OMNI_API_KEY (optional)
 */
const BASE = (process.env.OMNI_BASE_URL || 'http://127.0.0.1:3880').replace(/\/+$/, '');
const API_KEY = (process.env.OMNI_API_KEY || '').trim();

async function post(path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (API_KEY) {
    headers.Authorization = `Bearer ${API_KEY}`;
  }
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on POST ${path}: ${payload.error?.message || payload.error || text}`);
  }
  return payload;
}

try {
  const { session } = await post('/api/v1/sessions', {
    title: 'SDK Multi-Agent Demo',
    rootModelId: 'anthropic/claude-opus-4.7',
  });

  // 1. Orchestrate with explicit per-subagent model choices
  const run = await post(`/api/v1/sessions/${session.id}/run`, {
    workflow: 'orchestrated',
    rootModelId: 'anthropic/claude-opus-4.7',
    subagentModels: {
      explorer: 'google/gemini-flash',
      coder: 'openai/codex-gpt-5',
      reviewer: 'xai/grok-4.7-build',
    },
    prompt: 'Design a rate limiter middleware with unit tests.',
  });
  console.log('Orchestration status:', run.status, 'Artifact:', run.output?.artifactId);

  // 2. Call DeepSeek Harness through the cross-subscription bridge (with loop guard)
  const bridge = await post('/api/v1/bridges/deepseek-harness/invoke', {
    caller: 'codex',
    callChain: ['antigravity', 'codex'],
    targetSubModel: 'deepseek-v4-reasoner',
    prompt: 'Check concurrency safety of token bucket refill.',
  });
  console.log('Bridge call chain:', bridge.callChain, 'Mode:', bridge.mode);
} catch (err) {
  console.error('Demo failed:', err.message);
  process.exitCode = 1;
}
