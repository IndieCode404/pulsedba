import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DB_PATH } from '../config.js';
import type { Store } from './store.js';
import { sqliteStore } from './sqlite.js';

/**
 * Storage entry point. Backend is selected by PULSEDBA_STORE:
 *  - 'sqlite' (default): embedded node:sqlite — zero setup.
 *  - 'mssql': the user's own SQL Server as the primary repository.
 */
let store: Store | null = null;

export async function getStore(): Promise<Store> {
  if (store) return store;
  if ((process.env.PULSEDBA_STORE ?? 'sqlite') === 'mssql') {
    const { loadRepoConfig, mssqlStore } = await import('./mssqlStore.js');
    store = await mssqlStore(loadRepoConfig());
    console.log('[pulsedba] storage backend: SQL Server repository');
  } else {
    mkdirSync(dirname(DB_PATH), { recursive: true });
    const db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    migrateSqlite(db);
    store = sqliteStore(db);
  }
  return store;
}

/** For tests: isolated in-memory SQLite store. */
export function openMemoryStore(): Store {
  const mem = new DatabaseSync(':memory:');
  mem.exec('PRAGMA foreign_keys = ON');
  migrateSqlite(mem);
  return sqliteStore(mem);
}

export async function closeStore(): Promise<void> {
  await store?.close();
  store = null;
}

function migrateSqlite(d: DatabaseSync): void {
  d.exec(`
CREATE TABLE IF NOT EXISTS datasources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production',
  tags TEXT NOT NULL DEFAULT '[]',
  config TEXT NOT NULL DEFAULT '{}',
  secret TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_sec INTEGER NOT NULL DEFAULT 60,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_collect_at INTEGER,
  last_status TEXT,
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
  severity TEXT NOT NULL,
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
  ds_id TEXT,
  metric TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'threshold',
  op TEXT NOT NULL DEFAULT '>',
  threshold REAL,
  sigma REAL DEFAULT 3,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  severity TEXT NOT NULL DEFAULT 'warning',
  channels TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  runbook TEXT
);
CREATE TABLE IF NOT EXISTS alert_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL,
  ds_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  value REAL,
  message TEXT NOT NULL,
  resolved_ts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_alert_events ON alert_events(status, ts);
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  layout TEXT NOT NULL,
  is_template INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cost_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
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
  provider TEXT,
  monthly_limit REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD'
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_seen (
  ds_id TEXT NOT NULL,
  login_user TEXT NOT NULL,
  host TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  PRIMARY KEY (ds_id, login_user, host)
);
CREATE TABLE IF NOT EXISTS security_snapshots (
  ds_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (ds_id, kind)
);
CREATE TABLE IF NOT EXISTS failed_login_cursor (
  ds_id TEXT PRIMARY KEY,
  last_count REAL NOT NULL,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inventory_instances (
  ds_id TEXT PRIMARY KEY,
  collected_at INTEGER NOT NULL,
  version TEXT,
  edition TEXT,
  host_os TEXT,
  uptime_sec INTEGER,
  properties TEXT
);
CREATE TABLE IF NOT EXISTS inventory_databases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ds_id TEXT NOT NULL,
  name TEXT NOT NULL,
  size_bytes REAL,
  state TEXT,
  recovery_model TEXT,
  owner TEXT,
  created TEXT,
  compat_level TEXT,
  last_backup INTEGER,
  extra TEXT
);
CREATE INDEX IF NOT EXISTS idx_inventory_db ON inventory_databases(ds_id);
CREATE TABLE IF NOT EXISTS ag_replica_state (
  ds_id TEXT NOT NULL,
  ag_name TEXT NOT NULL,
  replica TEXT NOT NULL,
  db_name TEXT NOT NULL,
  role TEXT NOT NULL,
  availability_mode TEXT NOT NULL,
  sync_state TEXT NOT NULL,
  log_send_queue_kb REAL,
  redo_queue_kb REAL,
  est_data_loss_sec REAL,
  suspended INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ag_state ON ag_replica_state(ds_id);
CREATE TABLE IF NOT EXISTS backup_status (
  ds_id TEXT NOT NULL,
  db_name TEXT NOT NULL,
  recovery_model TEXT,
  last_full_ts INTEGER,
  last_diff_ts INTEGER,
  last_log_ts INTEGER,
  full_age_hours REAL,
  log_age_hours REAL,
  chain_ok INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backup_status ON backup_status(ds_id);
CREATE TABLE IF NOT EXISTS agent_job_status (
  ds_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_ts INTEGER,
  last_outcome TEXT NOT NULL,
  last_duration_sec INTEGER,
  last_message TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_jobs ON agent_job_status(ds_id);
`);
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
