import { createCodeReviewPlugin } from './builtins/code-review.plugin.mjs';
import { createGitGuardPlugin } from './builtins/git-guard.plugin.mjs';
import { createCostSaverPlugin } from './builtins/cost-saver.plugin.mjs';

/**
 * Loads built-in plugins and restores persisted enabled/config states from SQLite.
 * Also supports registering custom declarative hook plugins at runtime ("Creator Mode").
 */
export function loadPlugins(kernel, db) {
  const builtins = [
    createCodeReviewPlugin(),
    createGitGuardPlugin(),
    createCostSaverPlugin(),
  ];

  const savedRows = new Map(
    db.raw.prepare('SELECT id, enabled, config FROM plugins').all().map((r) => [r.id, r])
  );

  for (const plugin of builtins) {
    const saved = savedRows.get(plugin.id);
    if (saved) {
      plugin.enabled = Boolean(saved.enabled);
      try {
        plugin.config = { ...plugin.config, ...JSON.parse(saved.config || '{}') };
      } catch {
        // Ignore malformed config
      }
    }
    kernel.registerPlugin(plugin);
  }

  // Register custom declarative hook plugins stored in DB
  const customRows = db.raw.prepare('SELECT * FROM plugins WHERE is_builtin = 0').all();
  for (const row of customRows) {
    try {
      const hookNames = JSON.parse(row.hooks || '[]');
      const cfg = JSON.parse(row.config || '{}');
      const hooks = {};
      for (const h of hookNames) {
        hooks[h] = (ctx) => ({
          plugin: row.id,
          hook: h,
          note: cfg.message || `Custom plugin "${row.name}" observed ${h}`,
          actor: ctx.actor || ctx.model?.id,
        });
      }
      kernel.registerPlugin({
        id: row.id,
        name: row.name,
        version: row.version,
        category: row.category,
        description: row.description,
        enabled: Boolean(row.enabled),
        config: cfg,
        isBuiltin: false,
        hooks,
      });
    } catch {
      // Skip invalid custom plugin metadata
    }
  }
}

export function registerCustomDeclarativePlugin(kernel, { id, name, category = 'custom', description = '', hooks = ['pre_run'], config = {} }) {
  const cleanId = id || `custom.${String(name || 'plugin').toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
  const hookMap = {};
  for (const h of hooks) {
    hookMap[h] = (ctx) => ({
      plugin: cleanId,
      hook: h,
      note: config.message || `Custom plugin "${name}" triggered on ${h}`,
      target: ctx.toolName || ctx.model?.id || ctx.role,
    });
  }
  const entry = kernel.registerPlugin({
    id: cleanId,
    name: name || cleanId,
    version: '1.0.0',
    category,
    description,
    enabled: true,
    isBuiltin: false,
    config,
    hooks: hookMap,
  });
  return kernel.serializePlugin(entry);
}
