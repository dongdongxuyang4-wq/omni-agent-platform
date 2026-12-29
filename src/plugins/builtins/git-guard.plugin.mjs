/**
 * Built-in Git & Checkpoint Safety Guard Plugin.
 * Automatically captures a workspace checkpoint before destructive or multi-file operations.
 */
export function createGitGuardPlugin() {
  return {
    id: 'builtin.git-guard',
    name: 'Auto-Checkpoint & Git Guard',
    version: '1.0.0',
    category: 'safety',
    description: 'Automatically takes lightweight workspace snapshots before risky commands or refactors.',
    enabled: true,
    isBuiltin: true,
    config: { autoCheckpointOnShell: true },
    hooks: {
      pre_tool(ctx, { kernel, config }) {
        if (config?.autoCheckpointOnShell && ctx.toolName === 'run_shell' && ctx.sessionId && ctx.workspacePath) {
          const checkpoints = kernel.get('checkpoints');
          if (checkpoints && ctx.riskLevel === 'high') {
            checkpoints.capture({
              sessionId: ctx.sessionId,
              label: `auto-before-${Date.now().toString().slice(-5)}`,
              description: `Auto-snapshot before shell command: ${String(ctx.args?.command || '').slice(0, 60)}`,
              workspacePath: ctx.workspacePath,
            });
          }
        }
      },
    },
  };
}
