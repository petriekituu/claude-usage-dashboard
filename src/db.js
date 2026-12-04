import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export function defaultDbPath() {
  if (process.env.CUD_DB) return process.env.CUD_DB;
  const base = process.env.LOCALAPPDATA || join(homedir(), '.local', 'share');
  return join(base, 'claude-usage-dashboard', 'usage.db');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS code_messages (
  id TEXT PRIMARY KEY,            -- message id + request id, so repeated log lines count once
  session_id TEXT NOT NULL,
  project TEXT NOT NULL,          -- working folder the session ran in
  ts TEXT NOT NULL,               -- ISO timestamp (UTC)
  model TEXT,
  surface TEXT,                   -- cli, desktop, vscode, web, sdk ... from the log's entrypoint
  is_subagent INTEGER DEFAULT 0,
  input INTEGER DEFAULT 0,
  output INTEGER DEFAULT 0,
  cache_write_5m INTEGER DEFAULT 0,
  cache_write_1h INTEGER DEFAULT 0,
  cache_read INTEGER DEFAULT 0,
  cost REAL                       -- API-equivalent dollars, null when the model is unknown
);
CREATE INDEX IF NOT EXISTS code_messages_ts ON code_messages(ts);
CREATE INDEX IF NOT EXISTS code_messages_session ON code_messages(session_id);

-- One row per tool call Claude Code made. output_tokens estimates how much the
-- tool's result added to the conversation (about 4 characters per token).
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  ts TEXT NOT NULL,
  tool TEXT NOT NULL,
  tool_group TEXT NOT NULL,       -- tool name, or "MCP: <server>" for MCP tools
  input_tokens INTEGER DEFAULT 0, -- size of the arguments Claude wrote
  output_tokens INTEGER DEFAULT 0,
  is_error INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tool_calls_ts ON tool_calls(ts);

CREATE TABLE IF NOT EXISTS code_sessions (
  session_id TEXT PRIMARY KEY,
  project TEXT,
  title TEXT
);

CREATE TABLE IF NOT EXISTS imported_files (
  path TEXT PRIMARY KEY,
  size INTEGER,
  mtime_ms REAL
);

CREATE TABLE IF NOT EXISTS chats (
  uuid TEXT PRIMARY KEY,
  name TEXT,
  created_at TEXT,
  updated_at TEXT,
  claude_project TEXT,           -- claude.ai project name, when the export has it
  summary_text TEXT              -- title + first messages, used for topic grouping
);

-- One row per assistant reply in a chat, with estimated tokens.
-- est_input is the whole conversation so far, because every reply re-reads it.
CREATE TABLE IF NOT EXISTS chat_turns (
  id TEXT PRIMARY KEY,
  chat_uuid TEXT NOT NULL,
  ts TEXT NOT NULL,
  est_input INTEGER,
  est_output INTEGER,
  est_cost REAL
);
CREATE INDEX IF NOT EXISTS chat_turns_ts ON chat_turns(ts);
CREATE INDEX IF NOT EXISTS chat_turns_chat ON chat_turns(chat_uuid);

CREATE TABLE IF NOT EXISTS chat_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'auto'   -- auto or user
);

-- status: member (confirmed or auto-created) or suggested (new chat waiting for you)
CREATE TABLE IF NOT EXISTS chat_group_members (
  chat_uuid TEXT PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'member',
  edited_by_user INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS plan_snapshots (
  ts TEXT NOT NULL,
  window TEXT NOT NULL,           -- five_hour or seven_day
  utilization REAL NOT NULL,      -- percent of the plan limit used, 0-100
  resets_at TEXT,
  used_cost REAL NOT NULL         -- API-equivalent $ used inside that window, from local data
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

export function openDb(path = defaultDbPath()) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
