import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_RULE_FILE_BYTES = 256 * 1024;
const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
      { file: path.join('.antigravity', 'rules.md'), type: 'antigravity', priority: 96 },
      { file: path.join('.claude', 'CLAUDE.md'), type: 'claude-code', priority: 98 },
      { file: path.join('.codex', 'AGENTS.md'), type: 'codex', priority: 88 },
      { file: path.join('.grok', 'GROK.md'), type: 'grok-build', priority: 85 },
      { file: '.dshrc.json', type: 'deepseek-harness', priority: 80 },
    ];

    const importedRules = [];
    const importedMcp = [];
    const skipped = [];

    for (const c of candidates) {
      const full = path.join(root, c.file);
      if (fs.existsSync(full)) {
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          if (stat.size > MAX_RULE_FILE_BYTES) {
            skipped.push({ file: c.file, reason: `Exceeds ${MAX_RULE_FILE_BYTES} byte limit (${stat.size} bytes)` });
            continue;
          }
          const content = fs.readFileSync(full, 'utf8');
          importedRules.push(this.addRule({ sourceType: c.type, sourcePath: full, content, priority: c.priority }));
        } catch (err) {
          skipped.push({ file: c.file, reason: err.message });
        }
      }
    }

    // Import .mcp.json if present
    const mcpPath = path.join(root, '.mcp.json');
    if (fs.existsSync(mcpPath)) {
      try {
        const stat = fs.statSync(mcpPath);
        if (stat.size > MAX_RULE_FILE_BYTES) {
          importedMcp.push({ error: `.mcp.json exceeds ${MAX_RULE_FILE_BYTES} byte limit` });
        } else {
          const parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
          const servers = parsed.mcpServers || parsed.servers || {};
          for (const [name, cfg] of Object.entries(servers)) {
            importedMcp.push(this.upsertMcpServer(name, cfg));
          }
        }
      } catch (err) {
        importedMcp.push({ error: `Failed to parse .mcp.json: ${err.message}` });
      }
    }

    return {
      directory: root,
      importedRules,
      importedMcp,
      ...(skipped.length ? { skipped } : {}),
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
      content: String(content || '').slice(0, MAX_RULE_FILE_BYTES),
      priority: 100,
    });
    return { type: sourceType, importedRules: [rule] };
  }

  /**
   * Deduplicated upsert keyed on `(source_type, source_path)` so re-importing
   * never duplicates rule tokens in the stable prompt prefix.
   */
  addRule({ sourceType, sourcePath, content, priority = 100 }) {
    const safeType = String(sourceType || 'custom');
    const safePath = String(sourcePath || 'manual');
    const safeContent = String(content || '');
    const existing = this.db.raw
      .prepare('SELECT id, enabled, created_at FROM imported_rules WHERE source_type = ? AND source_path = ?')
      .get(safeType, safePath);

    if (existing) {
      this.db.raw.prepare(`
        UPDATE imported_rules SET content = ?, priority = ?, enabled = 1 WHERE id = ?
      `).run(safeContent, priority, existing.id);
      return {
        id: existing.id,
        sourceType: safeType,
        sourcePath: safePath,
        content: safeContent,
        enabled: true,
        priority,
        createdAt: existing.created_at,
        updated: true,
      };
    }

    const id = `rule_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO imported_rules (id, source_type, source_path, content, enabled, priority, created_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(id, safeType, safePath, safeContent, priority, now);

    return { id, sourceType: safeType, sourcePath: safePath, content: safeContent, enabled: true, priority, createdAt: now };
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
    const rawName = String(name || 'server');
    const slug = rawName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    const needsHash = !slug || /[^\x20-\x7e]/.test(rawName);
    const id = needsHash
      ? `mcp_${slug || 'srv'}_${crypto.createHash('sha1').update(rawName).digest('hex').slice(0, 8)}`
      : `mcp_${slug}`;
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
    `).run(id, rawName, transport, endpoint, args, env, tools, now);

    return { id, name: rawName, transport, endpoint, args: cfg.args || [], status: 'configured' };
  }
}

function parseTomlValue(rawVal) {
  const val = rawVal.trim();
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = '';
    let quote = null;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        current += ch;
        escaped = true;
        continue;
      }
      if (quote) {
        current += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === ',') {
        const piece = current.trim();
        if (piece) items.push(parseTomlValue(piece));
        current = '';
        continue;
      }
      current += ch;
    }
    const tail = current.trim();
    if (tail) items.push(parseTomlValue(tail));
    return items;
  }
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    return val
      .slice(1, -1)
      .replace(/\\(["\\ntr])/g, (_, esc) => {
        if (esc === 'n') return '\n';
        if (esc === 't') return '\t';
        if (esc === 'r') return '\r';
        return esc;
      });
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1);
  }
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (val !== '' && !Number.isNaN(Number(val))) return Number(val);
  return val;
}

function stripTomlInlineComment(rawVal) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < rawVal.length; i++) {
    const ch = rawVal[i];
    if (escaped) { escaped = false; continue; }
    if (quote === '"' && ch === '\\') { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return rawVal.slice(0, i).trim();
  }
  return rawVal.trim();
}

function parseSimpleToml(raw) {
  const result = Object.create(null);
  let section = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      const secName = secMatch[1].trim();
      const parts = secName.split('.');
      if (FORBIDDEN_TOML_KEYS.has(secName) || parts.some((p) => FORBIDDEN_TOML_KEYS.has(p.trim()))) {
        section = null;
        continue;
      }
      section = secName;
      if (!result[section]) result[section] = Object.create(null);
      continue;
    }
    const kv = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/);
    if (kv) {
      const key = kv[1].trim();
      if (FORBIDDEN_TOML_KEYS.has(key) || key.split('.').some((p) => FORBIDDEN_TOML_KEYS.has(p))) {
        continue;
      }
      const val = parseTomlValue(stripTomlInlineComment(kv[2]));
      if (section) result[section][key] = val;
      else result[key] = val;
    }
  }
  return result;
}
