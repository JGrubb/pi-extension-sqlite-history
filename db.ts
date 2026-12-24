import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SCHEMA_VERSION = 2;

export function resolveDbPath(): string {
  if (process.env.PI_HISTORY_DB_PATH) {
    return process.env.PI_HISTORY_DB_PATH;
  }
  const agentDir =
    process.env.PI_CODING_AGENT_DIR ??
    process.env.PRIME_CODING_AGENT_DIR ??
    join(homedir(), ".pi", "agent");
  for (const dir of [agentDir, join(homedir(), ".pi", "agent")]) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
      if (typeof raw?.sqliteHistory?.dbPath === "string" && raw.sqliteHistory.dbPath.trim()) {
        return raw.sqliteHistory.dbPath.trim();
      }
    } catch {
      // ignore missing/invalid settings.json
    }
  }
  return join(homedir(), ".pi", "agent", "history", "history.db");
}

export function resolveSessionsDir(): string {
  if (process.env.PI_HISTORY_SESSIONS_DIR) {
    return process.env.PI_HISTORY_SESSIONS_DIR;
  }
  return join(homedir(), ".pi", "agent", "sessions");
}

export function openDb(dbPath: string, opts: { readOnly?: boolean } = {}): DatabaseSync {
  if (!opts.readOnly) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { readOnly: !!opts.readOnly });
  if (!opts.readOnly) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
    `);
  } else {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA query_only = ON;
    `);
  }
  return db;
}

export function ensureSchema(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const currentVersion = row?.user_version ?? 0;

  if (currentVersion >= SCHEMA_VERSION) {
    return;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ingest_files (
      file_path TEXT PRIMARY KEY,
      session_id TEXT,
      mtime_ms REAL NOT NULL,
      size_bytes INTEGER NOT NULL,
      entry_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      session_file TEXT,
      cwd TEXT,
      project TEXT,
      actor TEXT NOT NULL DEFAULT 'human',
      name TEXT,
      model_provider TEXT,
      model_id TEXT,
      thinking_level TEXT,
      parent_session TEXT,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions(actor, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      entry_id TEXT NOT NULL,
      parent_id TEXT,
      seq INTEGER NOT NULL,
      turn_index INTEGER NOT NULL DEFAULT 0,
      entry_type TEXT NOT NULL,
      role TEXT NOT NULL,
      custom_type TEXT,
      model TEXT,
      stop_reason TEXT,
      is_boilerplate INTEGER NOT NULL DEFAULT 0,
      text_content TEXT NOT NULL,
      fts_body TEXT NOT NULL,
      thinking_text TEXT,
      tool_call_id TEXT,
      tool_name TEXT,
      is_error INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_total REAL NOT NULL DEFAULT 0,
      timestamp TEXT NOT NULL,
      UNIQUE(session_id, entry_id)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn_index, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_role_ts ON messages(role, timestamp DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      fts_body,
      role UNINDEXED,
      custom_type UNINDEXED,
      content='messages',
      content_rowid='id',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, fts_body, role, custom_type)
      VALUES (new.id, new.fts_body, new.role, new.custom_type);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, fts_body, role, custom_type)
      VALUES ('delete', old.id, old.fts_body, old.role, old.custom_type);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, fts_body, role, custom_type)
      VALUES ('delete', old.id, old.fts_body, old.role, old.custom_type);
      INSERT INTO messages_fts(rowid, fts_body, role, custom_type)
      VALUES (new.id, new.fts_body, new.role, new.custom_type);
    END;

    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      assistant_entry_id TEXT NOT NULL,
      result_entry_id TEXT,
      turn_index INTEGER NOT NULL DEFAULT 0,
      tool_call_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      args_json TEXT NOT NULL,
      target_path TEXT,
      command TEXT,
      result_text TEXT,
      result_chars INTEGER NOT NULL DEFAULT 0,
      result_truncated INTEGER NOT NULL DEFAULT 0,
      is_error INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER,
      timestamp TEXT NOT NULL,
      UNIQUE(session_id, tool_call_id)
    );

    CREATE INDEX IF NOT EXISTS idx_tool_calls_session_turn ON tool_calls(session_id, turn_index);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_name_ts ON tool_calls(tool_name, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_target_path ON tool_calls(target_path) WHERE target_path IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_tool_calls_error ON tool_calls(is_error, timestamp DESC) WHERE is_error = 1;

    CREATE VIRTUAL TABLE IF NOT EXISTS tool_calls_fts USING fts5(
      tool_name,
      target_path,
      command,
      args_json,
      result_text,
      content='tool_calls',
      content_rowid='id',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS tool_calls_ai AFTER INSERT ON tool_calls BEGIN
      INSERT INTO tool_calls_fts(rowid, tool_name, target_path, command, args_json, result_text)
      VALUES (new.id, new.tool_name, new.target_path, new.command, new.args_json, new.result_text);
    END;

    CREATE TRIGGER IF NOT EXISTS tool_calls_ad AFTER DELETE ON tool_calls BEGIN
      INSERT INTO tool_calls_fts(tool_calls_fts, rowid, tool_name, target_path, command, args_json, result_text)
      VALUES ('delete', old.id, old.tool_name, old.target_path, old.command, old.args_json, old.result_text);
    END;

    CREATE TRIGGER IF NOT EXISTS tool_calls_au AFTER UPDATE ON tool_calls BEGIN
      INSERT INTO tool_calls_fts(tool_calls_fts, rowid, tool_name, target_path, command, args_json, result_text)
      VALUES ('delete', old.id, old.tool_name, old.target_path, old.command, old.args_json, old.result_text);
      INSERT INTO tool_calls_fts(rowid, tool_name, target_path, command, args_json, result_text)
      VALUES (new.id, new.tool_name, new.target_path, new.command, new.args_json, new.result_text);
    END;

    CREATE VIEW IF NOT EXISTS recent_sessions AS
    SELECT
      s.id,
      s.name,
      s.project,
      s.actor,
      s.cwd,
      s.model_id,
      s.turn_count,
      s.message_count,
      s.tool_call_count,
      s.total_tokens,
      ROUND(s.total_cost, 4) AS total_cost,
      s.started_at,
      s.updated_at,
      (
        SELECT substr(m.text_content, 1, 200)
        FROM messages m
        WHERE m.session_id = s.id AND m.role = 'user' AND m.is_boilerplate = 0
        ORDER BY m.seq ASC
        LIMIT 1
      ) AS first_prompt
    FROM sessions s
    ORDER BY s.updated_at DESC;
  `);

  if (currentVersion < 2) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS turn_embeddings (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_index INTEGER NOT NULL,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        preview TEXT NOT NULL,
        embedding BLOB NOT NULL,
        timestamp TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_index)
      );

      CREATE INDEX IF NOT EXISTS idx_turn_embeddings_ts ON turn_embeddings(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_turn_embeddings_model ON turn_embeddings(model);
    `);
  }

  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure if already rolled back
    }
    throw err;
  }
}
