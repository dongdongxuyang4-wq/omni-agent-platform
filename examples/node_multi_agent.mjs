/**
 * Example: Multi-model orchestration + cross-subscription CLI bridge + visual workflow execution.
 * Run: node examples/node_multi_agent.mjs
 */
const BASE = 'http://127.0.0.1:3880';

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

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
