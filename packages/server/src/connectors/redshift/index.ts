import pg from 'pg';
import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `-- PulseDBA monitoring user (Amazon Redshift)
CREATE USER pulsedba_monitor PASSWORD '<Choose-A-Strong-Password1>';
-- Allow seeing all queries in system tables/views (not just its own):
ALTER USER pulsedba_monitor SYSLOG ACCESS UNRESTRICTED;
GRANT SELECT ON svv_table_info TO pulsedba_monitor;`;

function client(cfg: ConnectionConfig): pg.Client {
  return new pg.Client({
    host: String(cfg.host ?? ''),
    port: Number(cfg.port ?? 5439),
    database: String(cfg.database ?? 'dev'),
    user: String(cfg.username ?? ''),
    password: String(cfg.password ?? ''),
    ssl: cfg.ssl === false ? undefined : { rejectUnauthorized: cfg.sslVerify !== false },
    connectionTimeoutMillis: 10_000,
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

export const redshiftConnector: Connector = {
  meta: {
    id: 'redshift',
    name: 'Amazon Redshift',
    category: 'warehouse',
    defaultPort: 5439,
    fields: [
      { key: 'host', label: 'Cluster endpoint', type: 'text', required: true, placeholder: 'mycluster.xxxx.us-east-1.redshift.amazonaws.com' },
      { key: 'port', label: 'Port', type: 'number', defaultValue: 5439 },
      { key: 'database', label: 'Database', type: 'text', defaultValue: 'dev' },
      { key: 'username', label: 'Username', type: 'text', required: true, secret: true },
      { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://docs.aws.amazon.com/redshift/latest/dg/cm_chap_system-tables.html',
    completeness: 'basic',
    capabilities: ['metrics', 'sessions', 'top-queries', 'advisors', 'inventory', 'security-audit', 'capacity-forecast'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const v = await withClient(cfg, async (c) => {
        const r = await c.query('SELECT version()');
        return String(r.rows[0].version);
      });
      return { ok: true, message: 'Connected', serverVersion: v };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    return withClient(cfg, async (c) => {
      const metrics: CollectResult['metrics'] = [];
      const findings: Finding[] = [];

      // Disk usage per node
      const disk = await c.query(`
        SELECT SUM(capacity) AS cap, SUM(used) AS used FROM stv_partitions`);
      const usedPct = (Number(disk.rows[0].used) / Math.max(1, Number(disk.rows[0].cap))) * 100;
      metrics.push({ name: 'disk_used_pct', value: usedPct });
      if (usedPct > 80) {
        findings.push({
          severity: usedPct > 90 ? 'critical' : 'warning',
          code: 'rs.disk.high',
          title: `Cluster disk ${usedPct.toFixed(1)}% used`,
          detail: 'High disk usage degrades query performance and can block writes.',
          recommendation:
            'Drop unused tables, run VACUUM DELETE ONLY on churny tables, or resize/enable RA3 managed storage.',
        });
      }

      // WLM queue state
      const wlm = await c.query(`
        SELECT service_class, num_queued_queries, num_executing_queries
        FROM stv_wlm_service_class_state WHERE service_class > 5`);
      let queued = 0;
      for (const w of wlm.rows) queued += Number(w.num_queued_queries);
      metrics.push({ name: 'wlm_queued_queries', value: queued });

      // Connections
      const conns = await c.query(`SELECT COUNT(*) AS n FROM stv_sessions`);
      metrics.push({ name: 'connections', value: Number(conns.rows[0].n) });

      // Table design issues: skew, unsorted, missing stats
      const ti = await c.query(`
        SELECT "table", skew_rows, unsorted, stats_off, tbl_rows, size
        FROM svv_table_info
        WHERE skew_rows > 4 OR unsorted > 20 OR stats_off > 10
        ORDER BY size DESC LIMIT 10`);
      for (const t of ti.rows) {
        const issues: string[] = [];
        if (Number(t.skew_rows) > 4) issues.push(`row skew ${Number(t.skew_rows).toFixed(1)}x`);
        if (Number(t.unsorted) > 20) issues.push(`${Number(t.unsorted).toFixed(0)}% unsorted`);
        if (Number(t.stats_off) > 10) issues.push(`stats ${Number(t.stats_off).toFixed(0)}% stale`);
        findings.push({
          severity: 'warning',
          code: 'rs.table.design',
          title: `Table ${t.table}: ${issues.join(', ')}`,
          detail: `${Number(t.tbl_rows).toLocaleString()} rows, ${t.size} MB.`,
          recommendation:
            'Review DISTKEY/SORTKEY choices; schedule VACUUM and ANALYZE (or rely on auto-vacuum and verify it keeps up).',
        });
      }

      // Capacity: largest tables
      const cap = await c.query(`
        SELECT "table" AS object, size * 1024 * 1024 AS bytes, tbl_rows
        FROM svv_table_info ORDER BY size DESC LIMIT 20`);
      const capacity = cap.rows.map((r) => ({
        object: String(r.object),
        kind: 'table',
        sizeBytes: Number(r.bytes),
        rowEstimate: Number(r.tbl_rows),
      }));

      // Top queries by elapsed time (last 24h), incl. disk-based flag
      let topQueries: CollectResult['topQueries'];
      try {
        const tq = await c.query(`
          SELECT q.query::text AS hash, TRIM(q.querytxt) AS text,
                 DATEDIFF(ms, q.starttime, q.endtime) AS total_ms,
                 MAX(CASE WHEN s.is_diskbased = 't' THEN 1 ELSE 0 END) AS diskbased
          FROM stl_query q
          LEFT JOIN svl_query_summary s ON s.query = q.query
          WHERE q.starttime > DATEADD(hour, -24, GETDATE()) AND q.userid > 1
          GROUP BY q.query, q.querytxt, q.starttime, q.endtime
          ORDER BY total_ms DESC LIMIT 20`);
        topQueries = tq.rows.map((r) => ({
          queryHash: String(r.hash),
          queryText: String(r.text).slice(0, 500),
          database: null,
          execCount: 1,
          totalTimeMs: Number(r.total_ms),
          avgTimeMs: Number(r.total_ms),
          rowsProcessed: null,
          waitInfo: Number(r.diskbased) ? 'DISK-BASED (spilled)' : undefined,
        }));
      } catch {
        /* provisioned-only system tables (serverless uses SYS_ views) */
      }

      return { metrics, findings, capacity, topQueries };
    });
  },

  async inventory(cfg) {
    return withClient(cfg, async (c) => {
      const v = await c.query('SELECT version() AS v');
      let databases: import('../types.js').InventoryDatabase[] = [];
      try {
        const dbs = await c.query(`
          SELECT database_name AS name, database_owner AS owner FROM svv_redshift_databases`);
        databases = dbs.rows.map((d) => ({
          name: String(d.name), owner: d.owner ? String(d.owner) : null, state: 'ONLINE',
        }));
      } catch {
        const dbs = await c.query(`SELECT datname AS name FROM pg_database WHERE datname NOT LIKE 'template%'`);
        databases = dbs.rows.map((d) => ({ name: String(d.name), state: 'ONLINE' }));
      }
      return {
        version: String(v.rows[0].v),
        edition: 'Amazon Redshift',
        properties: {},
        databases,
      };
    });
  },

  async securityAudit(cfg) {
    return withClient(cfg, async (c) => {
      const result: import('../types.js').SecurityAuditResult = {};
      try {
        const r = await c.query(`
          SELECT COUNT(*) AS n FROM stl_connection_log
          WHERE event = 'authentication failure'`);
        result.failedLoginCount = Number(r.rows[0]?.n ?? 0);
        const who = await c.query(`
          SELECT username, remotehost, recordtime FROM stl_connection_log
          WHERE event = 'authentication failure' ORDER BY recordtime DESC LIMIT 5`);
        result.recentFailedLogins = who.rows.map((x) => ({
          ts: x.recordtime ? Math.floor(new Date(x.recordtime).getTime() / 1000) : null,
          user: x.username ? String(x.username).trim() : null,
          host: x.remotehost ? String(x.remotehost).trim() : null,
        }));
      } catch {
        /* needs SYSLOG ACCESS UNRESTRICTED */
      }
      try {
        const a = await c.query(`SELECT usename FROM pg_user WHERE usesuper ORDER BY usename`);
        result.adminPrincipals = a.rows.map((x) => String(x.usename).trim());
      } catch { /* ignore */ }
      return result;
    });
  },

  async sessions(cfg): Promise<SessionInfo[]> {
    return withClient(cfg, async (c) => {
      const r = await c.query(`
        SELECT s.process AS pid, s.user_name, s.db_name,
               DATEDIFF(second, s.starttime, GETDATE()) AS dur,
               i.text AS query_text
        FROM stv_sessions s
        LEFT JOIN stv_inflight i ON i.pid = s.process
        ORDER BY dur DESC`);
      return r.rows.map((row) => ({
        sessionId: String(row.pid),
        user: row.user_name ? String(row.user_name).trim() : null,
        database: row.db_name ? String(row.db_name).trim() : null,
        state: row.query_text ? 'active' : 'idle',
        durationSec: Number(row.dur),
        blockedBy: null,
        waitEvent: null,
        queryText: row.query_text ? String(row.query_text).slice(0, 500) : null,
        host: null,
      }));
    });
  },
};
