import mssql from 'mssql';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from '../config.js';
import { decryptSecret } from '../vault/index.js';
import { translateSql, type Param, type RunResult, type Store } from './store.js';

/**
 * SQL Server repository backend — the primary store when PULSEDBA_STORE=mssql.
 * Configuration (either):
 *  - env: PULSEDBA_REPO_SERVER / _PORT / _DATABASE / _USER / _PASSWORD / _ENCRYPT
 *  - file: ~/.pulsedba/repository.json
 *      { "server": "...", "port": 1433, "database": "PulseDBA",
 *        "user": "...", "password": "<vault-encrypted or plain>", "encrypt": true }
 * The repository is the USER'S OWN SQL Server — the local-first guarantee holds.
 */
export interface RepoConfig {
  server: string;
  port?: number;
  database: string;
  user: string;
  password: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  /** When true, create the repository database if it does not exist (needs dbcreator). */
  autoCreate?: boolean;
}

export function loadRepoConfig(): RepoConfig {
  if (process.env.PULSEDBA_REPO_SERVER) {
    return {
      server: process.env.PULSEDBA_REPO_SERVER,
      port: Number(process.env.PULSEDBA_REPO_PORT ?? 1433),
      database: process.env.PULSEDBA_REPO_DATABASE ?? 'PulseDBA',
      user: process.env.PULSEDBA_REPO_USER ?? '',
      password: process.env.PULSEDBA_REPO_PASSWORD ?? '',
      encrypt: process.env.PULSEDBA_REPO_ENCRYPT !== 'false',
      trustServerCertificate: process.env.PULSEDBA_REPO_TRUST_CERT === 'true',
      autoCreate: process.env.PULSEDBA_REPO_AUTOCREATE === 'true',
    };
  }
  const path = join(HOME, 'repository.json');
  if (!existsSync(path)) {
    throw new Error(
      'PULSEDBA_STORE=mssql but no repository config found. Set PULSEDBA_REPO_* env vars ' +
        `or create ${path} (see README "SQL Server repository").`,
    );
  }
  const cfg = JSON.parse(readFileSync(path, 'utf8')) as RepoConfig & { password: string };
  // password may be vault-encrypted (contains two '.' separators) or plain
  if (/^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/.test(cfg.password)) {
    try {
      cfg.password = (decryptSecret<{ password: string }>(cfg.password)).password;
    } catch {
      /* treat as plain text */
    }
  }
  return cfg;
}

/**
 * Optionally create the repository database before connecting to it.
 * Off by default: the documented norm is to pre-create an empty database and
 * grant the app db_owner on it. Enable only when the repo login has dbcreator.
 */
async function ensureDatabase(cfg: RepoConfig): Promise<void> {
  if (!cfg.autoCreate) return;
  if (!/^[A-Za-z0-9_]+$/.test(cfg.database)) {
    throw new Error(`Refusing to auto-create database with unsafe name: ${cfg.database}`);
  }
  const master = new mssql.ConnectionPool({
    server: cfg.server,
    port: cfg.port ?? 1433,
    database: 'master',
    user: cfg.user,
    password: cfg.password,
    options: { encrypt: cfg.encrypt !== false, trustServerCertificate: cfg.trustServerCertificate ?? false },
    pool: { max: 1, min: 0 },
    requestTimeout: 30_000,
  });
  await master.connect();
  try {
    await master.request().batch(
      `IF DB_ID(N'${cfg.database}') IS NULL BEGIN CREATE DATABASE [${cfg.database}]; END`,
    );
    console.log(`[pulsedba] repository database "${cfg.database}" ensured (autocreate)`);
  } finally {
    await master.close();
  }
}

export async function mssqlStore(cfg: RepoConfig): Promise<Store> {
  await ensureDatabase(cfg);
  const pool = new mssql.ConnectionPool({
    server: cfg.server,
    port: cfg.port ?? 1433,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    options: {
      encrypt: cfg.encrypt !== false,
      trustServerCertificate: cfg.trustServerCertificate ?? false,
    },
    pool: { max: 10, min: 1 },
    requestTimeout: 30_000,
  });
  await pool.connect();

  const bind = (req: mssql.Request, params: Param[]) => {
    params.forEach((p, i) => req.input(`p${i}`, p === undefined ? null : p));
    return req;
  };

  const store: Store = {
    dialect: 'mssql',
    async all<T>(sql: string, ...params: Param[]): Promise<T[]> {
      const r = await bind(pool.request(), params).query(translateSql(sql));
      return r.recordset as T[];
    },
    async get<T>(sql: string, ...params: Param[]): Promise<T | undefined> {
      const r = await bind(pool.request(), params).query(translateSql(sql));
      return (r.recordset as T[])[0];
    },
    async run(sql: string, ...params: Param[]): Promise<RunResult> {
      const t = translateSql(sql);
      const withId = /^\s*insert\b/i.test(t) ? `${t}; SELECT SCOPE_IDENTITY() AS lastId;` : t;
      const r = await bind(pool.request(), params).query(withId);
      const lastId = (r.recordset as { lastId?: unknown }[] | undefined)?.[0]?.lastId;
      return { lastId: lastId === undefined || lastId === null ? undefined : Number(lastId) };
    },
    async exec(sql: string): Promise<void> {
      await pool.request().batch(sql);
    },
    async tx(fn: () => Promise<void>): Promise<void> {
      // simple sequential batch — statements already run on one pool
      await fn();
    },
    async upsert(table, keys, values): Promise<void> {
      const keyCols = Object.keys(keys);
      const valCols = Object.keys(values);
      const params = [...Object.values(keys), ...Object.values(values)];
      const where = keyCols.map((c, i) => `${c} = @p${i}`).join(' AND ');
      const sets = valCols.map((c, i) => `${c} = @p${keyCols.length + i}`).join(', ');
      const allCols = [...keyCols, ...valCols];
      const inserts = allCols.map((_, i) => `@p${i}`).join(', ');
      const sql = `
        IF EXISTS (SELECT 1 FROM ${table} WITH (UPDLOCK, SERIALIZABLE) WHERE ${where})
          ${valCols.length ? `UPDATE ${table} SET ${sets} WHERE ${where}` : 'SELECT 1'}
        ELSE
          INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${inserts});`;
      await bind(pool.request(), params).query(sql);
    },
    async insertIfAbsent(table, keys, values): Promise<void> {
      const keyCols = Object.keys(keys);
      const allCols = [...keyCols, ...Object.keys(values)];
      const params = [...Object.values(keys), ...Object.values(values)];
      const where = keyCols.map((c, i) => `${c} = @p${i}`).join(' AND ');
      const sql = `
        IF NOT EXISTS (SELECT 1 FROM ${table} WHERE ${where})
          INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${allCols.map((_, i) => `@p${i}`).join(', ')});`;
      await bind(pool.request(), params).query(sql);
    },
    async close(): Promise<void> {
      await pool.close();
    },
  };

  await migrateMssql(store);
  return store;
}

/** T-SQL schema — mirrors the SQLite DDL in db/index.ts. */
async function migrateMssql(s: Store): Promise<void> {
  const tables: [string, string][] = [
    ['datasources', `
      id NVARCHAR(64) NOT NULL PRIMARY KEY,
      name NVARCHAR(256) NOT NULL,
      engine NVARCHAR(32) NOT NULL,
      environment NVARCHAR(64) NOT NULL DEFAULT 'production',
      tags NVARCHAR(MAX) NOT NULL DEFAULT '[]',
      config NVARCHAR(MAX) NOT NULL DEFAULT '{}',
      secret NVARCHAR(MAX) NULL,
      enabled INT NOT NULL DEFAULT 1,
      interval_sec INT NOT NULL DEFAULT 60,
      is_demo INT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      last_collect_at BIGINT NULL,
      last_status NVARCHAR(16) NULL,
      last_error NVARCHAR(MAX) NULL`],
    ['metrics', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      ds_id NVARCHAR(64) NOT NULL,
      name NVARCHAR(128) NOT NULL,
      ts BIGINT NOT NULL,
      value FLOAT NOT NULL,
      dims NVARCHAR(900) NULL`],
    ['metrics_hourly', `
      ds_id NVARCHAR(64) NOT NULL,
      name NVARCHAR(128) NOT NULL,
      hour_ts BIGINT NOT NULL,
      avg_value FLOAT NOT NULL,
      max_value FLOAT NOT NULL,
      min_value FLOAT NOT NULL,
      samples INT NOT NULL,
      PRIMARY KEY (ds_id, name, hour_ts)`],
    ['query_stats', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      ds_id NVARCHAR(64) NOT NULL,
      ts BIGINT NOT NULL,
      query_hash NVARCHAR(128) NOT NULL,
      query_text NVARCHAR(MAX) NOT NULL,
      db_name NVARCHAR(256) NULL,
      exec_count FLOAT NULL,
      total_time_ms FLOAT NULL,
      avg_time_ms FLOAT NULL,
      rows_processed FLOAT NULL,
      wait_info NVARCHAR(512) NULL`],
    ['advisor_findings', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      ds_id NVARCHAR(64) NOT NULL,
      ts BIGINT NOT NULL,
      severity NVARCHAR(16) NOT NULL,
      code NVARCHAR(128) NOT NULL,
      title NVARCHAR(512) NOT NULL,
      detail NVARCHAR(MAX) NOT NULL,
      recommendation NVARCHAR(MAX) NOT NULL,
      resolved INT NOT NULL DEFAULT 0`],
    ['alert_rules', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      name NVARCHAR(256) NOT NULL,
      ds_id NVARCHAR(64) NULL,
      metric NVARCHAR(128) NOT NULL,
      mode NVARCHAR(16) NOT NULL DEFAULT 'threshold',
      op NVARCHAR(4) NOT NULL DEFAULT '>',
      threshold FLOAT NULL,
      sigma FLOAT DEFAULT 3,
      duration_sec INT NOT NULL DEFAULT 0,
      severity NVARCHAR(16) NOT NULL DEFAULT 'warning',
      channels NVARCHAR(MAX) NOT NULL DEFAULT '["ui"]',
      enabled INT NOT NULL DEFAULT 1,
      runbook NVARCHAR(MAX) NULL`],
    ['alert_events', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      rule_id BIGINT NOT NULL,
      ds_id NVARCHAR(64) NOT NULL,
      ts BIGINT NOT NULL,
      status NVARCHAR(16) NOT NULL DEFAULT 'open',
      value FLOAT NULL,
      message NVARCHAR(MAX) NOT NULL,
      resolved_ts BIGINT NULL`],
    ['dashboards', `
      id NVARCHAR(64) NOT NULL PRIMARY KEY,
      name NVARCHAR(256) NOT NULL,
      layout NVARCHAR(MAX) NOT NULL,
      is_template INT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL`],
    ['cost_records', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      provider NVARCHAR(64) NOT NULL,
      service NVARCHAR(256) NOT NULL,
      resource NVARCHAR(512) NULL,
      environment NVARCHAR(64) NULL,
      tag NVARCHAR(256) NULL,
      period_start BIGINT NOT NULL,
      period_end BIGINT NOT NULL,
      amount FLOAT NOT NULL,
      currency NVARCHAR(8) NOT NULL DEFAULT 'USD',
      usage_qty FLOAT NULL,
      usage_unit NVARCHAR(32) NULL,
      meta NVARCHAR(MAX) NULL`],
    ['budgets', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      name NVARCHAR(256) NOT NULL,
      provider NVARCHAR(64) NULL,
      monthly_limit FLOAT NOT NULL,
      currency NVARCHAR(8) NOT NULL DEFAULT 'USD'`],
    ['settings', `
      [key] NVARCHAR(128) NOT NULL PRIMARY KEY,
      value NVARCHAR(MAX) NOT NULL`],
    ['login_seen', `
      ds_id NVARCHAR(64) NOT NULL,
      login_user NVARCHAR(256) NOT NULL,
      host NVARCHAR(256) NOT NULL,
      first_seen BIGINT NOT NULL,
      PRIMARY KEY (ds_id, login_user, host)`],
    ['security_snapshots', `
      ds_id NVARCHAR(64) NOT NULL,
      kind NVARCHAR(64) NOT NULL,
      snapshot NVARCHAR(MAX) NOT NULL,
      ts BIGINT NOT NULL,
      PRIMARY KEY (ds_id, kind)`],
    ['failed_login_cursor', `
      ds_id NVARCHAR(64) NOT NULL PRIMARY KEY,
      last_count FLOAT NOT NULL,
      ts BIGINT NOT NULL`],
    ['inventory_instances', `
      ds_id NVARCHAR(64) NOT NULL PRIMARY KEY,
      collected_at BIGINT NOT NULL,
      version NVARCHAR(512) NULL,
      edition NVARCHAR(256) NULL,
      host_os NVARCHAR(256) NULL,
      uptime_sec BIGINT NULL,
      properties NVARCHAR(MAX) NULL`],
    ['ag_replica_state', `
      ds_id NVARCHAR(64) NOT NULL,
      ag_name NVARCHAR(256) NOT NULL,
      replica NVARCHAR(256) NOT NULL,
      db_name NVARCHAR(256) NOT NULL,
      role NVARCHAR(32) NOT NULL,
      availability_mode NVARCHAR(64) NOT NULL,
      sync_state NVARCHAR(64) NOT NULL,
      log_send_queue_kb FLOAT NULL,
      redo_queue_kb FLOAT NULL,
      est_data_loss_sec FLOAT NULL,
      suspended INT NOT NULL DEFAULT 0,
      ts BIGINT NOT NULL`],
    ['backup_status', `
      ds_id NVARCHAR(64) NOT NULL,
      db_name NVARCHAR(256) NOT NULL,
      recovery_model NVARCHAR(64) NULL,
      last_full_ts BIGINT NULL,
      last_diff_ts BIGINT NULL,
      last_log_ts BIGINT NULL,
      full_age_hours FLOAT NULL,
      log_age_hours FLOAT NULL,
      chain_ok INT NOT NULL DEFAULT 0,
      ts BIGINT NOT NULL`],
    ['agent_job_status', `
      ds_id NVARCHAR(64) NOT NULL,
      job_name NVARCHAR(256) NOT NULL,
      enabled INT NOT NULL DEFAULT 1,
      last_run_ts BIGINT NULL,
      last_outcome NVARCHAR(32) NOT NULL,
      last_duration_sec INT NULL,
      last_message NVARCHAR(512) NULL,
      ts BIGINT NOT NULL`],
    ['inventory_databases', `
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      ds_id NVARCHAR(64) NOT NULL,
      name NVARCHAR(256) NOT NULL,
      size_bytes FLOAT NULL,
      state NVARCHAR(64) NULL,
      recovery_model NVARCHAR(64) NULL,
      owner NVARCHAR(256) NULL,
      created NVARCHAR(64) NULL,
      compat_level NVARCHAR(32) NULL,
      last_backup BIGINT NULL,
      extra NVARCHAR(MAX) NULL`],
  ];
  for (const [name, cols] of tables) {
    await s.exec(`IF OBJECT_ID(N'dbo.${name}', N'U') IS NULL CREATE TABLE dbo.${name} (${cols});`);
  }
  await s.exec(`
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_metrics_lookup')
      CREATE INDEX idx_metrics_lookup ON dbo.metrics(ds_id, name, ts);
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_query_stats')
      CREATE INDEX idx_query_stats ON dbo.query_stats(ds_id, ts);
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_findings')
      CREATE INDEX idx_findings ON dbo.advisor_findings(ds_id, resolved, ts);
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_alert_events')
      CREATE INDEX idx_alert_events ON dbo.alert_events(status, ts);
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_cost')
      CREATE INDEX idx_cost ON dbo.cost_records(provider, period_start);
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_inventory_db')
      CREATE INDEX idx_inventory_db ON dbo.inventory_databases(ds_id);
  `);
}
