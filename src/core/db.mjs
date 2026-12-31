import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../data');

/**
 * Persistent SQLite store powered by Node's native `node:sqlite`.
 * Stores sessions, append-only trajectory events, sub-agent trees,
 * checkpoints, providers/models, plugins, MCP servers, rules, budgets,
 * swarms, eval suites/runs, and scheduled automations with zero external dependencies.
 */
export function createDatabase(dbPath = null) {
  const dataDir = process.env.OMNI_DATA_DIR ? path.resolve(process.env.OMNI_DATA_DIR) : DEFAULT_DATA_DIR;
  const resolvedPath = dbPath || path.join(dataDir, 'omni-agent.sqlite');
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  if (resolvedPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }

  let txDepth = 0;
  function transaction(fn) {
    if (txDepth === 0) {
      db.exec('BEGIN IMMEDIATE;');
      txDepth++;
      try {
        const result = fn();
        db.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure if connection aborted
        }
        throw err;
      } finally {
        txDepth--;
      }
    }

    const spName = `sp_${txDepth}`;
    db.exec(`SAVEPOINT ${spName};`);
    txDepth++;
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${spName};`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
        db.exec(`RELEASE SAVEPOINT ${spName};`);
      } catch {
        // Ignore savepoint rollback failure
      }
      throw err;
    } finally {
      txDepth--;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key_env TEXT,
      api_key_value TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      mode TEXT NOT NULL DEFAULT 'auto',
      default_headers TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      model_name TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'balanced',
      context_window INTEGER NOT NULL DEFAULT 128000,
      input_price_per_m REAL NOT NULL DEFAULT 1.0,
      output_price_per_m REAL NOT NULL DEFAULT 3.0,
      cache_read_price_per_m REAL NOT NULL DEFAULT 0.1,
      capabilities TEXT NOT NULL DEFAULT '[]',
      strengths TEXT NOT NULL DEFAULT '',
      latency_ms INTEGER NOT NULL DEFAULT 800,
      enabled INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS agent_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL,
      fallback_model_id TEXT,
      sandbox_mode TEXT NOT NULL DEFAULT 'workspace-write',
      workspace_mode TEXT NOT NULL DEFAULT 'inherit',
      approval_policy TEXT NOT NULL DEFAULT 'balanced',
      system_prompt TEXT NOT NULL DEFAULT '',
      allowed_tools TEXT NOT NULL DEFAULT '[]',
      max_steps INTEGER NOT NULL DEFAULT 12,
      budget_usd REAL NOT NULL DEFAULT 1.0,
      compact_threshold REAL NOT NULL DEFAULT 0.48,
      plan_first INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      parent_session_id TEXT,
      fork_from_event_id INTEGER,
      root_model_id TEXT NOT NULL,
      profile_id TEXT,
      sandbox_mode TEXT NOT NULL DEFAULT 'workspace-write',
      workspace_mode TEXT NOT NULL DEFAULT 'inherit',
      workspace_path TEXT NOT NULL,
      approval_policy TEXT NOT NULL DEFAULT 'balanced',
      plan_first INTEGER NOT NULL DEFAULT 0,
      plan_status TEXT NOT NULL DEFAULT 'none',
      plan_json TEXT,
      budget_usd REAL NOT NULL DEFAULT 2.0,
      spent_usd REAL NOT NULL DEFAULT 0.0,
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      context_used_ratio REAL NOT NULL DEFAULT 0.0,
      compaction_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_run_id TEXT,
      role TEXT NOT NULL,
      model_id TEXT NOT NULL,
      workspace_mode TEXT NOT NULL DEFAULT 'inherit',
      sandbox_mode TEXT NOT NULL DEFAULT 'workspace-write',
      task_prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      result_summary TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0.0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS trajectory_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      run_id TEXT,
      parent_event_id INTEGER,
      event_type TEXT NOT NULL,
      model_id TEXT,
      actor TEXT NOT NULL DEFAULT 'system',
      summary TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0.0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      label TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      trajectory_event_id INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      run_id TEXT,
      kind TEXT NOT NULL,
      risk_level TEXT NOT NULL DEFAULT 'medium',
      title TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '1.0.0',
      category TEXT NOT NULL DEFAULT 'hook',
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      hooks TEXT NOT NULL DEFAULT '[]',
      config TEXT NOT NULL DEFAULT '{}',
      source_code TEXT,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      transport TEXT NOT NULL DEFAULT 'http',
      endpoint TEXT NOT NULL,
      args TEXT NOT NULL DEFAULT '[]',
      env TEXT NOT NULL DEFAULT '{}',
      tools TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'configured',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS imported_rules (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_path TEXT NOT NULL,
      content TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      priority INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      prompt TEXT NOT NULL,
      model_id TEXT NOT NULL,
      sandbox_mode TEXT NOT NULL DEFAULT 'read-only',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT,
      run_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'markdown',
      content TEXT NOT NULL,
      created_by_model TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS run_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      model_id TEXT,
      content TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      nodes_json TEXT NOT NULL DEFAULT '[]',
      edges_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL DEFAULT '["chat"]',
      rpm_limit INTEGER NOT NULL DEFAULT 60,
      usage_count INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_trajectory_session ON trajectory_events(session_id, id);
    CREATE INDEX IF NOT EXISTS idx_runs_session ON agent_runs(session_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_session ON approvals(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_session ON run_messages(session_id, id);
  `);

  const addColumnIfMissing = (table, col, def) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
    }
  };

  const applyMigration = (version, name, fn) => {
    const applied = db.prepare('SELECT version FROM schema_migrations WHERE version = ?').get(version);
    if (applied) return;
    transaction(() => {
      fn();
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        version,
        name,
        new Date().toISOString()
      );
    });
  };

  // Migration 1: Baseline additive columns & hot-path indexes
  applyMigration(1, 'v1_baseline_indexes', () => {
    addColumnIfMissing('sessions', 'system_prompt', "TEXT DEFAULT ''");
    addColumnIfMissing('sessions', 'isolated_workspace', 'TEXT');
    addColumnIfMissing('sessions', 'pending_diff_json', 'TEXT');
    addColumnIfMissing('agent_runs', 'tool_calls_json', "TEXT DEFAULT '[]'");
    addColumnIfMissing('agent_runs', 'diff_json', 'TEXT');
    addColumnIfMissing('agent_runs', 'workspace_path', 'TEXT');
    addColumnIfMissing('agent_runs', 'error_message', 'TEXT');
    addColumnIfMissing('checkpoints', 'file_count', 'INTEGER NOT NULL DEFAULT 0');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_model ON agent_runs(model_id);
      CREATE INDEX IF NOT EXISTS idx_runs_role ON agent_runs(role);
      CREATE INDEX IF NOT EXISTS idx_trajectory_run ON trajectory_events(run_id);
      CREATE INDEX IF NOT EXISTS idx_trajectory_session_type ON trajectory_events(session_id, event_type);
    `);
  });

  // Migration 2: v6.0 Ω Swarm orchestration & Eval arena tables
  applyMigration(2, 'v2_v6_swarm_and_eval', () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS swarm_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        goal TEXT NOT NULL,
        preset_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        dag_json TEXT NOT NULL DEFAULT '{}',
        max_concurrency INTEGER NOT NULL DEFAULT 3,
        budget_usd REAL NOT NULL DEFAULT 2.0,
        spent_usd REAL NOT NULL DEFAULT 0.0,
        blackboard_json TEXT NOT NULL DEFAULT '{}',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT,
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS swarm_nodes (
        swarm_id TEXT NOT NULL,
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'worker',
        model_id TEXT NOT NULL,
        strategy TEXT NOT NULL DEFAULT 'balanced',
        sandbox_mode TEXT NOT NULL DEFAULT 'read-only',
        deps_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 1,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0.0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        output_text TEXT,
        error_message TEXT,
        started_at TEXT,
        finished_at TEXT,
        PRIMARY KEY (swarm_id, id),
        FOREIGN KEY (swarm_id) REFERENCES swarm_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS swarm_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        swarm_id TEXT NOT NULL,
        from_node TEXT NOT NULL,
        to_node TEXT,
        topic TEXT NOT NULL DEFAULT 'finding',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (swarm_id) REFERENCES swarm_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eval_suites (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'general',
        cases_json TEXT NOT NULL DEFAULT '[]',
        judge_model_id TEXT,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        suite_id TEXT NOT NULL,
        session_id TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        models_json TEXT NOT NULL DEFAULT '[]',
        judge_model_id TEXT,
        max_concurrency INTEGER NOT NULL DEFAULT 4,
        total_cells INTEGER NOT NULL DEFAULT 0,
        completed_cells INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0.0,
        leaderboard_json TEXT NOT NULL DEFAULT '[]',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (suite_id) REFERENCES eval_suites(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS eval_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'simulated',
        status TEXT NOT NULL DEFAULT 'completed',
        output_text TEXT,
        passed INTEGER NOT NULL DEFAULT 0,
        deterministic_score REAL NOT NULL DEFAULT 0.0,
        judge_score REAL,
        final_score REAL NOT NULL DEFAULT 0.0,
        assertions_json TEXT NOT NULL DEFAULT '[]',
        judge_rationale_json TEXT,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0.0,
        error_message TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES eval_runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_swarm_runs_session ON swarm_runs(session_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_swarm_nodes_swarm ON swarm_nodes(swarm_id, status);
      CREATE INDEX IF NOT EXISTS idx_swarm_messages_swarm ON swarm_messages(swarm_id, id);
      CREATE INDEX IF NOT EXISTS idx_eval_runs_suite ON eval_runs(suite_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_eval_results_run_model ON eval_results(run_id, model_id);
    `);
  });

  const probeFts5 = () => {
    try {
      db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp._fts5_probe USING fts5(x);');
      db.exec('DROP TABLE IF EXISTS temp._fts5_probe;');
      return true;
    } catch {
      return false;
    }
  };

  let hasFts5 = probeFts5();

  // Migration 3: v7.0 Ω Knowledge Base, Long-Term Memory, Prompt Registry & Observability Spans
  applyMigration(3, 'v3_v7_knowledge_memory_prompts_obs', () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kb_documents (
        id TEXT PRIMARY KEY,
        collection TEXT NOT NULL DEFAULT 'default',
        title TEXT NOT NULL,
        source_path TEXT,
        content_hash TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        char_count INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        collection TEXT NOT NULL DEFAULT 'default',
        chunk_index INTEGER NOT NULL,
        heading TEXT DEFAULT '',
        content TEXT NOT NULL,
        char_count INTEGER NOT NULL DEFAULT 0,
        token_est INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (doc_id) REFERENCES kb_documents(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'global',
        kind TEXT NOT NULL DEFAULT 'fact', -- preference|fact|decision|lesson|snippet
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        importance REAL NOT NULL DEFAULT 0.6,
        pinned INTEGER NOT NULL DEFAULT 0,
        source_session_id TEXT,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prompt_templates (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        description TEXT NOT NULL DEFAULT '',
        active_version INTEGER NOT NULL DEFAULT 1,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prompt_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        template_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        system_prompt TEXT NOT NULL DEFAULT '',
        user_template TEXT NOT NULL DEFAULT '',
        variables_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(template_id, version),
        FOREIGN KEY (template_id) REFERENCES prompt_templates(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS obs_spans (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        session_id TEXT,
        kind TEXT NOT NULL DEFAULT 'internal', -- http|model|tool|swarm|eval|workflow|rag
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ok', -- ok|error|aborted
        model_id TEXT,
        provider_id TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0.0,
        error_message TEXT,
        attributes_json TEXT NOT NULL DEFAULT '{}',
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_kb_docs_collection ON kb_documents(collection, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id, chunk_index);
      CREATE INDEX IF NOT EXISTS idx_memories_kind_pinned ON memories(pinned DESC, importance DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prompt_versions_tpl ON prompt_versions(template_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_obs_spans_trace ON obs_spans(trace_id, started_at ASC);
      CREATE INDEX IF NOT EXISTS idx_obs_spans_started ON obs_spans(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_obs_spans_session ON obs_spans(session_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_obs_spans_kind_status ON obs_spans(kind, status);
    `);

    if (hasFts5) {
      db.exec('SAVEPOINT fts5_init;');
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
            content, heading, collection UNINDEXED,
            content='kb_chunks',
            content_rowid='id',
            tokenize='unicode61'
          );

          CREATE TRIGGER IF NOT EXISTS kb_chunks_ai AFTER INSERT ON kb_chunks BEGIN
            INSERT INTO kb_chunks_fts(rowid, content, heading, collection) VALUES (new.id, new.content, new.heading, new.collection);
          END;
          CREATE TRIGGER IF NOT EXISTS kb_chunks_ad AFTER DELETE ON kb_chunks BEGIN
            INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, content, heading, collection) VALUES('delete', old.id, old.content, old.heading, old.collection);
          END;
          CREATE TRIGGER IF NOT EXISTS kb_chunks_au AFTER UPDATE ON kb_chunks BEGIN
            INSERT INTO kb_chunks_fts(kb_chunks_fts, rowid, content, heading, collection) VALUES('delete', old.id, old.content, old.heading, old.collection);
            INSERT INTO kb_chunks_fts(rowid, content, heading, collection) VALUES (new.id, new.content, new.heading, new.collection);
          END;

          CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
            title, content, kind,
            content='memories',
            tokenize='unicode61'
          );

          CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
            INSERT INTO memories_fts(rowid, title, content, kind) VALUES (new.rowid, new.title, new.content, new.kind);
          END;
          CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
            INSERT INTO memories_fts(memories_fts, rowid, title, content, kind) VALUES('delete', old.rowid, old.title, old.content, old.kind);
          END;
          CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF title, content, kind ON memories BEGIN
            INSERT INTO memories_fts(memories_fts, rowid, title, content, kind) VALUES('delete', old.rowid, old.title, old.content, old.kind);
            INSERT INTO memories_fts(rowid, title, content, kind) VALUES (new.rowid, new.title, new.content, new.kind);
          END;
        `);
        db.exec('RELEASE fts5_init;');
      } catch {
        try {
          db.exec('ROLLBACK TO fts5_init;');
          db.exec('RELEASE fts5_init;');
        } catch {
          // Ignore savepoint rollback failure
        }
        hasFts5 = false;
      }
    }
  });

  // Ensure obs_spans session index exists even on already-migrated v3 databases
  try {
    const obsTable = db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'obs_spans'"
    ).get();
    if (obsTable) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_obs_spans_session ON obs_spans(session_id, started_at DESC);');
    }
  } catch {
    // Non-fatal if database is read-only or table unavailable
  }

  if (hasFts5) {
    try {
      const ftsTables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('kb_chunks_fts', 'memories_fts')"
      ).all();
      if (ftsTables.length < 2) {
        hasFts5 = false;
      }
    } catch {
      hasFts5 = false;
    }
  }

  return {
    raw: db,
    path: resolvedPath,
    dataDir: resolvedPath === ':memory:' ? null : path.dirname(resolvedPath),
    hasFts5,
    transaction,
    close() {
      db.close();
    },
    getSetting(key, fallback = null) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      if (!row) return fallback;
      try {
        return JSON.parse(row.value);
      } catch {
        return row.value;
      }
    },
    setSetting(key, value) {
      const now = new Date().toISOString();
      const serialized = value === undefined ? 'null' : JSON.stringify(value);
      db.prepare(`
        INSERT INTO settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, serialized, now);
    },
  };
}
