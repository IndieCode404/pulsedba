import pg from 'pg';
import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `-- PulseDBA least-privilege monitoring user (PostgreSQL 10+)
CREATE USER pulsedba_monitor WITH PASSWORD '<choose-a-strong-password>';
GRANT pg_monitor TO pulsedba_monitor;
-- Optional, for query analysis (run in each database):
-- CREATE EXTENSION IF NOT EXISTS pg_stat_statements;`;

function client(cfg: ConnectionConfig): pg.Client {
  return new pg.Client({
    host: String(cfg.host ?? 'localhost'),
    port: Number(cfg.port ?? 5432),
    database: String(cfg.database ?? 'postgres'),
    user: String(cfg.username ?? ''),
    password: String(cfg.password ?? ''),
    ssl: cfg.ssl ? { rejectUnauthorized: cfg.sslVerify !== false } : undefined,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });
}

async function withClient<T>(cfg: ConnectionConfig, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = client(cfg);
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export const postgresConnector: Connector = {
  meta: {
    id: 'postgres',
    name: 'PostgreSQL',
    category: 'relational',
    defaultPort: 5432,
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true, placeholder: 'localhost' },
      { key: 'port', label: 'Port', type: 'number', defaultValue: 5432 },
      { key: 'database', label: 'Database', type: 'text', defaultValue: 'postgres' },
      { key: 'username', label: 'Username', type: 'text', required: true, secret: true },
      { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
      { key: 'ssl', label: 'Use SSL', type: 'boolean', defaultValue: false },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://www.postgresql.org/docs/current/monitoring-stats.html',
    completeness: 'basic',
    capabilities: ['metrics', 'sessions', 'blocking', 'top-queries', 'advisors', 'inventory', 'security-audit', 'capacity-forecast'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const version = await withClient(cfg, async (c) => {
        const r = await c.query('SELECT version()');
        return String(r.rows[0].version);
      });
      return { ok: true, message: 'Connected', serverVersion: version };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    return withClient(cfg, async (c) => {
      const metrics: CollectResult['metrics'] = [];
      const findings: Finding[] = [];

      const act = await c.query(`
        SELECT count(*) FILTER (WHERE state = 'active') AS active,
               count(*) FILTER (WHERE state = 'idle in transaction') AS idle_in_tx,
               count(*) AS total,
               (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS max_conn
        FROM pg_stat_activity WHERE backend_type = 'client backend'`);
      const a = act.rows[0];
      metrics.push(
        { name: 'connections', value: Number(a.total) },
        { name: 'connections_active', value: Number(a.active) },
        { name: 'connections_idle_in_tx', value: Number(a.idle_in_tx) },
        { name: 'connections_pct', value: (Number(a.total) / Number(a.max_conn)) * 100 },
      );
      if (Number(a.total) / Number(a.max_conn) > 0.85) {
        findings.push({
          severity: 'warning',
          code: 'pg.connections.saturation',
          title: 'Connection saturation',
          detail: `${a.total}/${a.max_conn} connections in use (>85%).`,
          recommendation:
            'Investigate connection leaks or introduce a pooler (pgbouncer). Raising max_connections alone increases memory pressure.',
        });
      }

      const hit = await c.query(`
        SELECT CASE WHEN blks_hit + blks_read = 0 THEN 100
               ELSE round(100.0 * blks_hit / (blks_hit + blks_read), 2) END AS ratio,
               xact_commit, xact_rollback, deadlocks, temp_bytes
        FROM pg_stat_database WHERE datname = current_database()`);
      const h = hit.rows[0];
      metrics.push(
        { name: 'cache_hit_ratio', value: Number(h.ratio) },
        { name: 'deadlocks_total', value: Number(h.deadlocks) },
        { name: 'temp_bytes', value: Number(h.temp_bytes) },
      );

      const dbsize = await c.query(`SELECT pg_database_size(current_database()) AS s`);
      metrics.push({ name: 'db_size_bytes', value: Number(dbsize.rows[0].s) });

      // Replication lag (primary side): max lag across replicas
      try {
        const lag = await c.query(`
          SELECT COALESCE(MAX(EXTRACT(EPOCH FROM replay_lag)), 0) AS lag
          FROM pg_stat_replication`);
        metrics.push({ name: 'replication_lag_sec', value: Number(lag.rows[0].lag ?? 0) });
      } catch {
        /* not a primary or no privilege */
      }

      // Autovacuum recency + dead tuple bloat estimate
      const vac = await c.query(`
        SELECT relname, n_dead_tup, n_live_tup,
               GREATEST(COALESCE(last_autovacuum, 'epoch'), COALESCE(last_vacuum, 'epoch')) AS last_vac
        FROM pg_stat_user_tables
        WHERE n_dead_tup > 10000 AND n_dead_tup > n_live_tup * 0.2
        ORDER BY n_dead_tup DESC LIMIT 5`);
      for (const row of vac.rows) {
        findings.push({
          severity: 'warning',
          code: 'pg.bloat.dead_tuples',
          title: `Table bloat: ${row.relname}`,
          detail: `${row.n_dead_tup} dead tuples vs ${row.n_live_tup} live; last vacuum ${row.last_vac}.`,
          recommendation:
            'Check autovacuum settings for this table (autovacuum_vacuum_scale_factor) or run VACUUM ANALYZE in a maintenance window.',
        });
      }

      // Top queries via pg_stat_statements when available
      let topQueries: CollectResult['topQueries'];
      try {
        const tq = await c.query(`
          SELECT queryid::text AS hash, LEFT(query, 500) AS query, calls,
                 total_exec_time AS total_ms, mean_exec_time AS mean_ms, rows
          FROM pg_stat_statements
          ORDER BY total_exec_time DESC LIMIT 20`);
        topQueries = tq.rows.map((r) => ({
          queryHash: String(r.hash),
          queryText: String(r.query),
          database: null,
          execCount: Number(r.calls),
          totalTimeMs: Number(r.total_ms),
          avgTimeMs: Number(r.mean_ms),
          rowsProcessed: Number(r.rows),
        }));
      } catch {
        findings.push({
          severity: 'info',
          code: 'pg.pgss.missing',
          title: 'pg_stat_statements not available',
          detail: 'Query-level analysis is disabled without the pg_stat_statements extension.',
          recommendation:
            "Add pg_stat_statements to shared_preload_libraries and run CREATE EXTENSION pg_stat_statements.",
        });
      }

      // Capacity: largest relations
      const cap = await c.query(`
        SELECT relname AS object, pg_total_relation_size(c.oid) AS bytes, reltuples AS rows
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE relkind = 'r' AND n.nspname NOT IN ('pg_catalog','information_schema')
        ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 20`);
      const capacity = cap.rows.map((r) => ({
        object: String(r.object),
        kind: 'table',
        sizeBytes: Number(r.bytes),
        rowEstimate: Number(r.rows),
      }));

      return { metrics, findings, topQueries, capacity };
    });
  },

  async sessions(cfg): Promise<SessionInfo[]> {
    return withClient(cfg, async (c) => {
      const r = await c.query(`
        SELECT pid, usename, datname, state,
               EXTRACT(EPOCH FROM (now() - query_start)) AS dur,
               pg_blocking_pids(pid) AS blockers,
               wait_event_type || ':' || wait_event AS wait_event,
               LEFT(query, 500) AS query, client_addr::text AS host
        FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
        ORDER BY dur DESC NULLS LAST`);
      return r.rows.map((row) => ({
        sessionId: String(row.pid),
        user: row.usename,
        database: row.datname,
        state: row.state ?? 'unknown',
        durationSec: row.dur === null ? null : Number(row.dur),
        blockedBy: Array.isArray(row.blockers) && row.blockers.length ? String(row.blockers[0]) : null,
        waitEvent: row.wait_event,
        queryText: row.query,
        host: row.host,
      }));
    });
  },

  async inventory(cfg) {
    return withClient(cfg, async (c) => {
      const v = await c.query(`SELECT version() AS v,
        EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint AS uptime`);
      const dbs = await c.query(`
        SELECT d.datname AS name, pg_database_size(d.datname) AS bytes,
               pg_get_userbyid(d.datdba) AS owner
        FROM pg_database d WHERE NOT d.datistemplate ORDER BY d.datname`);
      return {
        version: String(v.rows[0].v).split(' on ')[0],
        edition: 'Community',
        uptimeSec: Number(v.rows[0].uptime),
        properties: {},
        databases: dbs.rows.map((d) => ({
          name: String(d.name),
          sizeBytes: Number(d.bytes),
          state: 'ONLINE',
          owner: d.owner ? String(d.owner) : null,
        })),
      };
    });
  },

  async securityAudit(cfg) {
    return withClient(cfg, async (c) => {
      // Failed logins live in server logs (not SQL-queryable) — we cover
      // privilege drift here; new-login detection is handled generically.
      try {
        const r = await c.query(
          `SELECT rolname FROM pg_roles WHERE rolsuper OR rolcreaterole ORDER BY rolname`,
        );
        return { adminPrincipals: r.rows.map((x) => String(x.rolname)) };
      } catch {
        return {};
      }
    });
  },

  async createMonitoringUser(adminCfg, user, password) {
    // Identifier sanitized (no quoting API for CREATE USER params in pg).
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(user)) {
      return { ok: false, message: 'Invalid username (lowercase letters, digits, underscore).' };
    }
    try {
      await withClient(adminCfg, async (c) => {
        const esc = password.replace(/'/g, "''");
        await c.query(`CREATE USER ${user} WITH PASSWORD '${esc}'`);
        await c.query(`GRANT pg_monitor TO ${user}`);
      });
      return { ok: true, message: `User ${user} created with pg_monitor role.` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
};
