/**
 * Built-in Code Review & Security Audit Plugin.
 * Hooks into `post_tool` to flag or block risky patterns introduced in file writes/patches.
 */
export function createCodeReviewPlugin() {
  const patterns = [
    { label: 'Hardcoded Secret Risk', re: /(api[_-]?key|secret|password|auth[_-]?token)\s*[:=]\s*['"][A-Za-z0-9_\-.]{12,}['"]/i },
    { label: 'Provider API Key Pattern', re: /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/ },
    { label: 'Hardcoded JWT Token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
    { label: 'Unsafe eval()', re: /\beval\s*\(/ },
    { label: 'Unbounded SQL concatenation', re: /\b(?:SELECT|DELETE|UPDATE|INSERT)\b[\s\S]{0,160}?\$\{/i },
  ];

  return {
    id: 'builtin.code-review',
    name: 'Code & Security Review Guard',
    version: '1.1.0',
    category: 'security',
    description: 'Scans file edits and patches in post_tool for hardcoded secrets, JWT/API keys, eval(), and multiline SQL injection risks.',
    enabled: true,
    isBuiltin: true,
    config: { warnOnly: true },
    hooks: {
      post_tool(ctx, { config } = {}) {
        if (!['write_file', 'edit_file', 'apply_patch'].includes(ctx.toolName)) return;
        const text = [
          ctx.args?.content,
          ctx.args?.replacement,
          ctx.args?.newContent,
          ctx.args?.patch,
          ctx.args?.diff,
        ]
          .filter((v) => typeof v === 'string' && v.length > 0)
          .join('\n');
        if (!text) return;

        const findings = patterns.filter((p) => p.re.test(text)).map((p) => p.label);
        if (findings.length > 0) {
          const warnOnly = config?.warnOnly !== false;
          const note = `Security review flagged: ${findings.join(', ')}`;
          if (!warnOnly) {
            return { block: true, findings, reason: note, note };
          }
          return { findings, note };
        }
      },
    },
  };
}
