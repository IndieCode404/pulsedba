import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `-- PulseDBA monitoring user (Db2 LUW 11.1+)
-- 1. Create the OS user 'pulsedba' on the Db2 server (Db2 authenticates via OS/LDAP).
-- 2. Grant monitor authorities:
GRANT DATAACCESS ON DATABASE TO USER pulsedba;   -- or narrower SELECT grants
GRANT SQLADM ON DATABASE TO USER pulsedba;        -- MON_GET_* table functions
-- SQLADM includes EXPLAIN; DATAACCESS can be replaced with per-view SELECT grants.`;

/**
 * Db2 uses the ibm_db driver, which downloads IBM's clidriver at install time.
 * It is an OPTIONAL dependency so PulseDBA installs cleanly without it; the
 * connector reports clear guidance when the driver is absent.
 */
type IbmDb = {
  open(connStr: string, cb: (err: Error | null, conn: IbmConn) => void): void;
};
type IbmConn = {
  query(sql: string, cb: (err: Error | null, rows: Record<string, unknown>[]) => void): void;
  close(cb: (err: Error | null) => void): void;
};

let ibmdb: IbmDb | null | undefined;
async function loadDriver(): Promise<IbmDb | null> {
  if (ibmdb !== undefined) return ibmdb;
  try {
    ibmdb = (await import('ibm_db' as string)) as unknown as IbmDb;
  } catch {
    ibmdb = null;
  }
  return ibmdb;
}

const DRIVER_MISSING =
  'Db2 driver (ibm_db) is not installed. Run: npm install ibm_db --workspace=packages/server ' +
  '(downloads the IBM CLI driver; requires internet once).';

function connStr(cfg: ConnectionConfig): string {
  return (
    `DATABASE=${cfg.database};HOSTNAME=${cfg.host};PORT=${Number(cfg.port ?? 50000)};` +
    `PROTOCOL=TCPIP;UID=${cfg.username};PWD=${cfg.password};` +
    (cfg.ssl ? 'SECURITY=SSL;' : '')
  );
}

async function withConn<T>(cfg: ConnectionConfig, fn: (c: IbmConn) => Promise<T>): Promise<T> {
  const drv = await loadDriver();
  if (!drv) throw new Error(DRIVER_MISSING);
  const conn = await new Promise<IbmConn>((res, rej) =>
    drv.open(connStr(cfg), (err, c) => (err ? rej(err) : res(c))),
  );
  try {
    return await fn(conn);
  } finally {
    await new Promise<void>((res) => conn.close(() => res()));
  }
}

function q(c: IbmConn, sql: string): Promise<Record<string, unknown>[]> {
  return new Promise((res, rej) => c.query(sql, (err, rows) => (err ? rej(err) : res(rows))));
}

export const db2Connector: Connector = {
  meta: {
    id: 'db2',
    name: 'IBM Db2 (LUW)',
    category: 'relational',
    defaultPort: 50000,
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true },
      { key: 'port', label: 'Port', type: 'number', defaultValue: 50000 },
      { key: 'database', label: 'Database', type: 'text', required: true, placeholder: 'SAMPLE' },
      { key: 'username', label: 'Username', type: 'text', required: true, secret: true },
      { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
      { key: 'ssl', label: 'Use SSL', type: 'boolean', defaultValue: false },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://www.ibm.com/docs/en/db2/11.5?topic=functions-mon-get',
    completeness: 'basic',
    capabilities: ['metrics', 'sessions', 'top-queries', 'advisors', 'inventory', 'security-audit', 'capacity-forecast'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const v = await withConn(cfg, async (c) => {
        const rows = await q(c, `SELECT service_level AS V FROM TABLE(SYSPROC.ENV_GET_INST_INFO())`);
        return String(rows[0]?.V ?? 'Db2');
      });
      return { ok: true, message: 'Connected', serverVersion: v };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    return withConn(cfg, async (c) => {
      const metrics: CollectResult['metrics'] = [];
      const findings: Finding[] = [];

      // Connections
      const conns = await q(
        c,
        `SELECT COUNT(*) AS N FROM TABLE(MON_GET_CONNECTION(NULL, -2))`,
      );
      metrics.push({ name: 'connections', value: Number(conns[0]?.N ?? 0) });

      // Bufferpool hit ratio
      const bp = await q(
        c,
        `SELECT SUM(pool_data_l_reads + pool_index_l_reads) AS LREADS,
                SUM(pool_data_p_reads + pool_index_p_reads) AS PREADS
         FROM TABLE(MON_GET_BUFFERPOOL(NULL, -2))`,
      );
      const lr = Number(bp[0]?.LREADS ?? 0);
      const pr = Number(bp[0]?.PREADS ?? 0);
      const ratio = lr > 0 ? ((lr - pr) / lr) * 100 : 100;
      metrics.push({ name: 'cache_hit_ratio', value: Math.max(0, ratio) });
      if (ratio < 90 && lr > 10_000) {
        findings.push({
          severity: 'warning',
          code: 'db2.bufferpool.low_hit',
          title: `Bufferpool hit ratio ${ratio.toFixed(1)}%`,
          detail: 'Physical reads are high relative to logical reads.',
          recommendation:
            'Check MON_GET_BUFFERPOOL per bufferpool; consider larger bufferpools or STMM, and look for scan-heavy SQL.',
        });
      }

      // Lock stats
      const locks = await q(
        c,
        `SELECT SUM(lock_waits) AS WAITS, SUM(lock_escals) AS ESCALS, SUM(deadlocks) AS DLKS
         FROM TABLE(MON_GET_WORKLOAD(NULL, -2))`,
      );
      metrics.push(
        { name: 'lock_waits_total', value: Number(locks[0]?.WAITS ?? 0) },
        { name: 'lock_escalations_total', value: Number(locks[0]?.ESCALS ?? 0) },
        { name: 'deadlocks_total', value: Number(locks[0]?.DLKS ?? 0) },
      );
      if (Number(locks[0]?.ESCALS ?? 0) > 0) {
        findings.push({
          severity: 'warning',
          code: 'db2.lock.escalation',
          title: 'Lock escalations detected',
          detail: `${locks[0]?.ESCALS} lock escalations since activation.`,
          recommendation:
            'Increase LOCKLIST/MAXLOCKS (or use STMM), and review transactions holding many row locks.',
        });
      }

      // Tablespace states + capacity
      const ts = await q(
        c,
        `SELECT tbsp_name, tbsp_state, tbsp_used_pages, tbsp_total_pages, tbsp_page_size
         FROM TABLE(MON_GET_TABLESPACE(NULL, -2))`,
      );
      const capacity: CollectResult['capacity'] = [];
      for (const t of ts) {
        const usedPct =
          (Number(t.TBSP_USED_PAGES) / Math.max(1, Number(t.TBSP_TOTAL_PAGES))) * 100;
        metrics.push({
          name: 'tablespace_used_pct',
          value: usedPct,
          dims: { tablespace: String(t.TBSP_NAME) },
        });
        capacity.push({
          object: String(t.TBSP_NAME),
          kind: 'tablespace',
          sizeBytes: Number(t.TBSP_TOTAL_PAGES) * Number(t.TBSP_PAGE_SIZE),
        });
        if (String(t.TBSP_STATE) !== 'NORMAL') {
          findings.push({
            severity: 'critical',
            code: 'db2.tablespace.state',
            title: `Tablespace ${t.TBSP_NAME} state: ${t.TBSP_STATE}`,
            detail: 'Tablespace is not in NORMAL state.',
            recommendation: 'Check db2diag.log; a BACKUP PENDING/ROLLFORWARD state blocks writes.',
          });
        }
      }

      // Top SQL by total activity time
      const tq = await q(
        c,
        `SELECT SUBSTR(stmt_text, 1, 500) AS TXT, executable_id,
                num_exec_with_metrics AS EXECS, total_act_time AS TOTAL_MS,
                rows_read AS ROWS_READ
         FROM TABLE(MON_GET_PKG_CACHE_STMT(NULL, NULL, NULL, -2))
         ORDER BY total_act_time DESC FETCH FIRST 20 ROWS ONLY`,
      );
      const topQueries = tq.map((r) => ({
        queryHash: Buffer.isBuffer(r.EXECUTABLE_ID)
          ? (r.EXECUTABLE_ID as Buffer).toString('hex').slice(0, 32)
          : String(r.EXECUTABLE_ID).slice(0, 32),
        queryText: String(r.TXT ?? ''),
        database: String(cfg.database ?? ''),
        execCount: Number(r.EXECS ?? 0),
        totalTimeMs: Number(r.TOTAL_MS ?? 0),
        avgTimeMs: Number(r.TOTAL_MS ?? 0) / Math.max(1, Number(r.EXECS ?? 1)),
        rowsProcessed: Number(r.ROWS_READ ?? 0),
      }));

      // RUNSTATS recency on large tables
      try {
        const stale = await q(
          c,
          `SELECT tabname FROM syscat.tables
           WHERE type='T' AND tabschema NOT LIKE 'SYS%' AND card > 100000
             AND (stats_time IS NULL OR stats_time < CURRENT TIMESTAMP - 14 DAYS)
           FETCH FIRST 5 ROWS ONLY`,
        );
        for (const s of stale) {
          findings.push({
            severity: 'warning',
            code: 'db2.runstats.stale',
            title: `Stale statistics: ${s.TABNAME}`,
            detail: 'Statistics older than 14 days on a large table.',
            recommendation: `RUNSTATS ON TABLE ${s.TABNAME} WITH DISTRIBUTION AND INDEXES ALL;`,
          });
        }
      } catch {
        /* catalog access limited */
      }

      return { metrics, findings, topQueries, capacity };
    });
  },

  async inventory(cfg) {
    return withConn(cfg, async (c) => {
      const inst = await q(c, `SELECT service_level AS V, host_name AS HOST FROM TABLE(SYSPROC.ENV_GET_INST_INFO())`);
      let sizeBytes: number | null = null;
      try {
        const ts = await q(c, `SELECT SUM(tbsp_total_pages * tbsp_page_size) AS B FROM TABLE(MON_GET_TABLESPACE(NULL, -2))`);
        sizeBytes = ts[0]?.B === undefined ? null : Number(ts[0].B);
      } catch { /* ignore */ }
      return {
        version: inst[0]?.V ? `Db2 ${String(inst[0].V)}` : null,
        edition: null,
        hostOs: inst[0]?.HOST ? String(inst[0].HOST) : null,
        properties: {},
        databases: [{ name: String(cfg.database ?? 'DB'), sizeBytes, state: 'ONLINE' }],
      };
    });
  },

  async securityAudit(cfg) {
    return withConn(cfg, async (c) => {
      // Failed logins require the external db2audit facility; we cover
      // admin-authority drift, which is SQL-queryable.
      try {
        const rows = await q(
          c,
          `SELECT grantee FROM syscat.dbauth
           WHERE dbadmauth = 'Y' OR securityadmauth = 'Y'`,
        );
        return { adminPrincipals: rows.map((r) => String(r.GRANTEE).trim()) };
      } catch {
        return {};
      }
    });
  },

  async sessions(cfg): Promise<SessionInfo[]> {
    return withConn(cfg, async (c) => {
      const rows = await q(
        c,
        `SELECT application_handle AS H, session_auth_id AS U, workload_occurrence_state AS ST,
                total_rqst_time / 1000 AS DUR, client_hostname AS HOST
         FROM TABLE(MON_GET_CONNECTION(NULL, -2))`,
      );
      return rows.map((r) => ({
        sessionId: String(r.H),
        user: r.U ? String(r.U).trim() : null,
        database: String(cfg.database ?? ''),
        state: String(r.ST ?? 'unknown'),
        durationSec: Number(r.DUR ?? 0),
        blockedBy: null,
        waitEvent: null,
        queryText: null,
        host: r.HOST ? String(r.HOST) : null,
      }));
    });
  },
};
