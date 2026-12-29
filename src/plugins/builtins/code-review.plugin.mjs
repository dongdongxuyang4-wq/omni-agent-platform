/**
 * Built-in Code Review & Security Audit Plugin.
 * Hooks into `post_tool` to flag risky patterns introduced in file writes/patches.
 */
export function createCodeReviewPlugin() {
  const patterns = [
    { label: 'Hardcoded Secret Risk', re: /(api[_-]?key|secret|password)\s*[:=]\s*['"][A-Za-z0-9_\-]{12,}['"]/i },
    { label: 'Unsafe eval()', re: /\beval\s*\(/ },
    { label: 'Unbounded SQL concatenation', re: /(SELECT|DELETE|UPDATE).*?\$\{/i },
  ];

  return {
    id: 'builtin.code-review',
    name: 'Code & Security Review Guard',
    version: '1.0.0',
    category: 'security',
    description: 'Scans file edits and patches in post_tool for hardcoded secrets, eval(), and SQL injection risks.',
    enabled: true,
    isBuiltin: true,
    config: { warnOnly: true },
    hooks: {
      post_tool(ctx) {
        if (!['write_file', 'edit_file', 'apply_patch'].includes(ctx.toolName)) return;
        const text = String(ctx.args?.content || ctx.args?.replacement || '');
        const findings = patterns.filter((p) => p.re.test(text)).map((p) => p.label);
        if (findings.length > 0) {
          return { findings, note: `Security review flagged: ${findings.join(', ')}` };
        }
      },
    },
  };
}
