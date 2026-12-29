import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Grok-Build-inspired Unified Config Importer.
 * Eliminates ecosystem fragmentation by importing configurations from:
 *  - CLAUDE.md (Claude Code)
 *  - AGENTS.md (OpenAI Codex CLI)
 *  - GEMINI.md / .antigravity/rules.md (Google Antigravity)
 *  - .mcp.json (Model Context Protocol servers)
 *  - ~/.grok/config.toml or raw TOML snippet (Grok Build)
 */
export class ConfigImporter {
  constructor(db, kernel) {
    this.db = db;
    this.kernel = kernel;
  }

  importFromDirectory(dirPath) {
    const root = path.resolve(dirPath);
    if (!fs.existsSync(root)) {
      throw new Error(`Directory does not exist: ${root}`);
    }

    const candidates = [
      { file: 'CLAUDE.md', type: 'claude-code', priority: 100 },
      { file: 'AGENTS.md', type: 'codex', priority: 90 },
      { file: 'GEMINI.md', type: 'antigravity', priority: 95 },
      { file: path.join('.claude', 'CLAUDE.md'), type: 'claude-code', priority: 98 },
      { file: path.join('.codex', 'AGENTS.md'), type: 'codex', priority: 88 },
      { file: path.join('.grok', 'GROK.md'), type: 'grok-build', priority: 85 },
      { file: '.dshrc.json', type: 'deepseek-harness', priority: 80 },
    ];

    const importedRules = [];
    const importedMcp = [];

    for (const c of candidates) {
      const full = path.join(root, c.file);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const content = fs.readFileSync(full, 'utf8');
        importedRules.push(this.addRule({ sourceType: c.type, sourcePath: full, content, priority: c.priority }));
      }
    }

    // Import .mcp.json if present
    const mcpPath = path.join(root, '.mcp.json');
    if (fs.existsSync(mcpPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
        const servers = parsed.mcpServers || parsed.servers || {};
        for (const [name, cfg] of Object.entries(servers)) {
          importedMcp.push(this.upsertMcpServer(name, cfg));
        }
      } catch (err) {
        importedMcp.push({ error: `Failed to parse .mcp.json: ${err.message}` });
      }
    }

    return {
      directory: root,
      importedRules,
      importedMcp,
    };
  }

  importRaw({ sourceType, name = 'manual-import', content }) {
    if (sourceType === 'mcp-json') {
      const parsed = JSON.parse(content);
      const servers = parsed.mcpServers || parsed.servers || { [name]: parsed };
      const added = [];
      for (const [srvName, cfg] of Object.entries(servers)) {
        added.push(this.upsertMcpServer(srvName, cfg));
      }
      return { type: 'mcp-json', importedMcp: added };
    }

    if (sourceType === 'grok-toml') {
      // Lightweight TOML key/value parser for ~/.grok/config.toml
      const parsed = parseSimpleToml(content);
      const summary = JSON.stringify(parsed, null, 2);
      const rule = this.addRule({
        sourceType: 'grok-build',
        sourcePath: name || '~/.grok/config.toml',
        content: `Imported Grok Build configuration:\n\`\`\`json\n${summary}\n\`\`\``,
        priority: 85,
      });
      return { type: 'grok-toml', parsed, importedRules: [rule] };
    }

    const rule = this.addRule({
      sourceType: sourceType || 'custom',
      sourcePath: name,
      content: String(content || ''),
      priority: 100,
    });
    return { type: sourceType, importedRules: [rule] };
  }

  addRule({ sourceType, sourcePath, content, priority = 100 }) {
    const id = `rule_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO imported_rules (id, source_type, source_path, content, enabled, priority, created_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(id, sourceType, sourcePath, content, priority, now);

    return { id, sourceType, sourcePath, content, enabled: true, priority, createdAt: now };
  }

  listRules() {
    return this.db.raw
      .prepare('SELECT * FROM imported_rules ORDER BY priority DESC, created_at DESC')
      .all()
      .map((r) => ({
        id: r.id,
        sourceType: r.source_type,
        sourcePath: r.source_path,
        content: r.content,
        enabled: Boolean(r.enabled),
        priority: r.priority,
        createdAt: r.created_at,
      }));
  }

  toggleRule(id, enabled) {
    this.db.raw.prepare('UPDATE imported_rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    return this.listRules().find((r) => r.id === id);
  }

  deleteRule(id) {
    this.db.raw.prepare('DELETE FROM imported_rules WHERE id = ?').run(id);
    return { deleted: true, id };
  }

  upsertMcpServer(name, cfg) {
    const id = `mcp_${name.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
    const transport = cfg.url || cfg.endpoint ? 'http' : 'stdio';
    const endpoint = cfg.url || cfg.endpoint || cfg.command || '';
    const args = JSON.stringify(cfg.args || []);
    const env = JSON.stringify(cfg.env || {});
    const tools = JSON.stringify(cfg.tools || []);
    const now = new Date().toISOString();

    this.db.raw.prepare(`
      INSERT INTO mcp_servers (id, name, transport, endpoint, args, env, tools, enabled, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'configured', ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        endpoint = excluded.endpoint,
        args = excluded.args,
        env = excluded.env
    `).run(id, name, transport, endpoint, args, env, tools, now);

    return { id, name, transport, endpoint, args: cfg.args || [], status: 'configured' };
  }
}

function parseSimpleToml(raw) {
  const result = {};
  let section = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim();
      if (!result[section]) result[section] = {};
      continue;
    }
    const kv = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/);
    if (kv) {
      const key = kv[1].trim();
      let val = kv[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else if (val === 'true') val = true;
      else if (val === 'false') val = false;
      else if (!Number.isNaN(Number(val))) val = Number(val);
      if (section) result[section][key] = val;
      else result[key] = val;
    }
  }
  return result;
}
