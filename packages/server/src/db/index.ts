import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DB_PATH } from '../config.js';

/**
 * Embedded storage using Node's built-in SQLite (zero native npm deps).
 * WAL mode for concurrent reads while the collector writes.
 */
let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (!db) {
    mkdirSync(dirname(DB_PATH), { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
  }
  return db;
}

/** For tests: open an isolated in-memory database. */
export function openMemoryDb(): DatabaseSync {
  const mem = new DatabaseSync(':memory:');
  mem.exec('PRAGMA foreign_keys = ON');
  migrate(mem);
  return mem;
}

export function closeDb(): void {
  db?.close();
  db = null;
}

function migrate(d: DatabaseSync): void {
  d.exec(`
CREATE TABLE IF NOT EXISTS datasources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production',
  tags TEXT NOT NULL DEFAULT '[]',
  config TEXT NOT NULL DEFAULT '{}',      -- non-secret connection config (host, port, database...)
  secret TEXT,                            -- AES-256-GCM encrypted JSON (username/password/keys)
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_sec INTEGER NOT NULL DEFAULT 60,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_collect_at INTEGER,
  last_status TEXT,                       -- 'ok' | 'error'
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ds_id TEXT NOT NULL,
  name TEXT NOT NULL,
  ts INTEGER NOT NULL,
  value REAL NOT NULL,
  dims TEXT
);
CREATE INDEX IF NOT EXISTS idx_metrics_lookup ON metrics(ds_id, name, ts);
CREATE TABLE IF NOT EXISTS metrics_hourly (
  ds_id TEXT NOT NULL,
  name TEXT NOT NULL,
  hour_ts INTEGER NOT NULL,
  avg_value REAL NOT NULL,
  max_value REAL NOT NULL,
  min_value REAL NOT NULL,
  samples INTEGER NOT NULL,
  PRIMARY KEY (ds_id, name, hour_ts)
);
CREATE TABLE IF NOT EXISTS query_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ds_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  query_hash TEXT NOT NULL,
  query_text TEXT NOT NULL,
  db_name TEXT,
  exec_count REAL,
  total_time_ms REAL,
  avg_time_ms REAL,
  rows_processed REAL,
  wait_info TEXT
);
CREATE INDEX IF NOT EXISTS idx_query_stats ON query_stats(ds_id, ts);
CREATE TABLE IF NOT EXISTS advisor_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ds_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  severity TEXT NOT NULL,                 -- 'info' | 'warning' | 'critical'
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_findings ON advisor_findings(ds_id, resolved, ts);
CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  ds_id TEXT,                             -- NULL = applies to all sources
  metric TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'threshold', -- 'threshold' | 'anomaly'
  op TEXT NOT NULL DEFAULT '>',           -- '>' | '<' | '>=' | '<='
  threshold REAL,
  sigma REAL DEFAULT 3,                   -- anomaly sensitivity (k in mean ± k·σ)
  duration_sec INTEGER NOT NULL DEFAULT 0,
  severity TEXT NOT NULL DEFAULT 'warning',
  channels TEXT NOT NULL DEFAULT '[]',    -- e.g. ["ui","webhook"]
  enabled INTEGER NOT NULL DEFAULT 1,
  runbook TEXT
);
CREATE TABLE IF NOT EXISTS alert_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL,
  ds_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',    -- 'open' | 'resolved' | 'acked'
  value REAL,
  message TEXT NOT NULL,
  resolved_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_alert_events ON alert_events(status, ts);
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  layout TEXT NOT NULL,                   -- JSON: tiles, positions, slicers
  is_template INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cost_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,                 -- aws | azure | gcp | openai | anthropic | manual | ...
  service TEXT NOT NULL,
  resource TEXT,
  environment TEXT,
  tag TEXT,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  usage_qty REAL,
  usage_unit TEXT,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_cost ON cost_records(provider, period_start);
CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  provider TEXT,                          -- NULL = all providers
  monthly_limit REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD'
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
