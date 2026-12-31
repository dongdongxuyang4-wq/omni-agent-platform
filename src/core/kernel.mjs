import { EventEmitter } from 'node:events';

/**
 * DeepSeek-Harness-inspired "Everything is a Plugin" micro-kernel.
 * Provides lifecycle hook pipelines, service registry, dynamic plugin
 * mounting/unmounting, and live event broadcasting for SSE/WebSocket clients.
 */
export class OmniKernel extends EventEmitter {
  constructor(db) {
    super();
    this.setMaxListeners(100);
    this.db = db;
    this.services = new Map();
    this.plugins = new Map();
    this.hooks = new Map([
      ['pre_run', []],
      ['post_run', []],
      ['pre_tool', []],
      ['post_tool', []],
      ['pre_model_call', []],
      ['post_model_call', []],
      ['pre_subagent', []],
      ['post_subagent', []],
      ['on_plan', []],
      ['on_compact', []],
      ['on_checkpoint', []],
      ['on_budget_alert', []],
      ['on_error', []],
    ]);
  }

  provide(name, service) {
    this.services.set(name, service);
    return service;
  }

  get(name) {
    return this.services.get(name);
  }

  registerPlugin(plugin) {
    if (!plugin || !plugin.id) {
      throw new Error('Plugin must define an id');
    }
    if (this.plugins.has(plugin.id)) {
      this.unregisterPlugin(plugin.id, { persist: false });
    }

    const entry = {
      id: plugin.id,
      name: plugin.name || plugin.id,
      version: plugin.version || '1.0.0',
      category: plugin.category || 'hook',
      description: plugin.description || '',
      enabled: plugin.enabled !== false,
      hooks: Object.keys(plugin.hooks || {}),
      config: plugin.config || {},
      isBuiltin: Boolean(plugin.isBuiltin),
      handlers: plugin.hooks || {},
    };

    this.plugins.set(entry.id, entry);

    if (entry.enabled) {
      this._attachHooks(entry);
    }

    this.persistPluginMeta(entry);
    this.emit('kernel:plugin_changed', { action: 'registered', plugin: this.serializePlugin(entry) });
    return entry;
  }

  unregisterPlugin(id, { persist = true } = {}) {
    const entry = this.plugins.get(id);
    if (!entry) return false;
    this._detachHooks(id);
    this.plugins.delete(id);
    if (persist) {
      try {
        if (entry.isBuiltin) {
          this.db.raw.prepare('UPDATE plugins SET enabled = 0 WHERE id = ?').run(id);
        } else {
          this.db.raw.prepare('DELETE FROM plugins WHERE id = ?').run(id);
        }
      } catch {
        // Ignore persistence error if DB is closing
      }
    }
    this.emit('kernel:plugin_changed', { action: 'unregistered', id });
    return true;
  }

  setPluginEnabled(id, enabled) {
    const entry = this.plugins.get(id);
    if (!entry) {
      throw new Error(`Plugin not found: ${id}`);
    }
    entry.enabled = Boolean(enabled);
    this._detachHooks(id);
    if (entry.enabled) {
      this._attachHooks(entry);
    }
    this.persistPluginMeta(entry);
    this.emit('kernel:plugin_changed', { action: 'toggled', plugin: this.serializePlugin(entry) });
    return this.serializePlugin(entry);
  }

  updatePluginConfig(id, configPatch) {
    const entry = this.plugins.get(id);
    if (!entry) throw new Error(`Plugin not found: ${id}`);
    entry.config = { ...entry.config, ...configPatch };
    this.persistPluginMeta(entry);
    this.emit('kernel:plugin_changed', { action: 'configured', plugin: this.serializePlugin(entry) });
    return this.serializePlugin(entry);
  }

  _attachHooks(entry) {
    for (const [hookName, fn] of Object.entries(entry.handlers || {})) {
      if (typeof fn !== 'function') continue;
      if (!this.hooks.has(hookName)) {
        this.hooks.set(hookName, []);
      }
      this.hooks.get(hookName).push({ pluginId: entry.id, fn, entry });
    }
  }

  _detachHooks(pluginId) {
    for (const [hookName, list] of this.hooks.entries()) {
      this.hooks.set(
        hookName,
        list.filter((item) => item.pluginId !== pluginId)
      );
    }
  }

  /**
   * Run all active plugin handlers for a lifecycle hook.
   * Shallow-copies the hook list before iterating so handlers can safely
   * register/unregister plugins mid-hook without mutating the iterator.
   */
  async runHook(hookName, ctx = {}) {
    const list = [...(this.hooks.get(hookName) || [])];
    const results = [];
    for (const item of list) {
      try {
        const res = await item.fn(ctx, { kernel: this, config: item.entry.config });
        if (res !== undefined) {
          results.push({ pluginId: item.pluginId, result: res });
          if (res && typeof res === 'object' && res.block) {
            return { blocked: true, by: item.pluginId, reason: res.reason || 'Blocked by plugin', ctx, results };
          }
        }
      } catch (err) {
        results.push({ pluginId: item.pluginId, error: err.message });
        this.emit('kernel:error', { hookName, pluginId: item.pluginId, error: err.message });
      }
    }
    return { blocked: false, ctx, results };
  }

  persistPluginMeta(entry) {
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO plugins (id, name, version, category, description, enabled, hooks, config, is_builtin, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        version = excluded.version,
        category = excluded.category,
        description = excluded.description,
        enabled = excluded.enabled,
        hooks = excluded.hooks,
        config = excluded.config
    `).run(
      entry.id,
      entry.name,
      entry.version,
      entry.category,
      entry.description,
      entry.enabled ? 1 : 0,
      JSON.stringify(entry.hooks),
      JSON.stringify(entry.config),
      entry.isBuiltin ? 1 : 0,
      now
    );
  }

  serializePlugin(entry) {
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      category: entry.category,
      description: entry.description,
      enabled: entry.enabled,
      hooks: entry.hooks,
      config: entry.config,
      isBuiltin: entry.isBuiltin,
    };
  }

  listPlugins() {
    return Array.from(this.plugins.values()).map((p) => this.serializePlugin(p));
  }
}
