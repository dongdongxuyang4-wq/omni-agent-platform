const RISKY_SHELL_RE = /\b(?:rm\s+-[a-zA-Z]*r[a-zA-Z]*f|git\s+reset\s+--hard|git\s+push\s+--force|git\s+push\s+-f|git\s+clean\s+-[a-zA-Z]*f|DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE|del\s+\/[sfq]|Remove-Item\s+.*-Recurse)\b/i;

/**
 * Built-in Git & Checkpoint Safety Guard Plugin.
 * Automatically captures a workspace checkpoint before destructive shell commands
 * or high-risk file operations.
 */
export function createGitGuardPlugin() {
  return {
    id: 'builtin.git-guard',
    name: 'Auto-Checkpoint & Git Guard',
    version: '1.1.0',
    category: 'safety',
    description: 'Automatically takes lightweight workspace snapshots before risky commands or refactors.',
    enabled: true,
    isBuiltin: true,
    config: { autoCheckpointOnShell: true, autoCheckpointOnHighRiskWrite: true },
    hooks: {
      pre_tool(ctx, { kernel, config } = {}) {
        if (!ctx?.sessionId || !ctx?.workspacePath) return;
        const checkpoints = kernel.get('checkpoints');
        if (!checkpoints) return;

        const isShell = ctx.toolName === 'run_shell';
        const isWrite = ['write_file', 'edit_file', 'apply_patch', 'delete_file'].includes(ctx.toolName);
        const cmdText = String(ctx.args?.command || '');
        const shellRisky = isShell && (ctx.riskLevel === 'high' || RISKY_SHELL_RE.test(cmdText));
        const writeRisky = isWrite && ctx.riskLevel === 'high';

        if ((config?.autoCheckpointOnShell !== false && shellRisky) || (config?.autoCheckpointOnHighRiskWrite !== false && writeRisky)) {
          const detail = isShell
            ? `shell command: ${cmdText.slice(0, 60)}`
            : `${ctx.toolName}: ${String(ctx.args?.path || '').slice(0, 60)}`;
          const ckpt = checkpoints.capture({
            sessionId: ctx.sessionId,
            label: `auto-before-${Date.now().toString().slice(-5)}`,
            description: `Auto-snapshot before ${detail}`,
            workspacePath: ctx.workspacePath,
          });
          return { checkpointId: ckpt.id, note: `Auto-checkpoint captured before ${ctx.toolName}` };
        }
      },
    },
  };
}
