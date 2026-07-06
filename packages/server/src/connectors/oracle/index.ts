import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `-- PulseDBA least-privilege monitoring user (Oracle 12c+)
CREATE USER pulsedba_monitor IDENTIFIED BY "<choose-a-strong-password>";
GRANT CREATE SESSION TO pulsedba_monitor;
GRANT SELECT_CATALOG_ROLE TO pulsedba_monitor;
GRANT SELECT ANY DICTIONARY TO pulsedba_monitor;`;

type OracleDb = typeof import('oracledb');
let oracledbMod: OracleDb | null = null;
async function oracledb(): Promise<OracleDb> {
  if (!oracledbMod) {
    oracledbMod = (await import('oracledb')).default as unknown as OracleDb;
    oracledbMod.outFormat = oracledbMod.OUT_FORMAT_OBJECT;
    // Thin mode (pure JS, no Oracle Client install) is the default in v6.
  }
  return oracledbMod;
}

function connectString(cfg: ConnectionConfig): string {
  return `${cfg.host}:${Number(cfg.port ?? 1521)}/${cfg.service ?? 'ORCLPDB1'}`;
}

async function withConn<T>(
  cfg: ConnectionConfig,
  fn: (c: import('oracledb').Connection) => Promise<T>,
): Promise<T> {
  const ora = await oracledb();
  const conn = await ora.getConnection({
    user: String(cfg.username ?? ''),
    password: String(cfg.password ?? ''),
    connectString: connectString(cfg),
  });
  try {
    return await fn(conn);
  } finally {
    await conn.close();
  }
}

type Row = Record<string, unknown>;
async function q(c: import('oracledb').Connection, sql: string): Promise<Row[]> {
  const r = await c.execute(sql);
  return (r.rows ?? []) as Row[];
}

/**
 * Licensing guard: Diagnostics Pack views (AWR/ASH: dba_hist_*, v$active_session_history)
 * are only queried when control_management_pack_access includes DIAGNOSTIC.
 * Otherwise we stay on always-free v$ views (Statspack-level detail).
 */
async function diagnosticsPackEnabled(c: import('oracledb').Connection): Promise<boolean> {
  try {
    const rows = await q(
      c,
      `SELECT value FROM v$parameter WHERE name = 'control_management_pack_access'`,
    );
    return rows.length > 0 && String(rows[0].VALUE ?? '').includes('DIAGNOSTIC');
  } catch {
    return false;
  }
}

export const oracleConnector: Connector = {
  meta: {
    id: 'oracle',
    name: 'Oracle Database',
    category: 'relational',
    defaultPort: 1521,
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true },
      { key: 'port', label: 'Port', type: 'number', defaultValue: 1521 },
      { key: 'service', label: 'Service name', type: 'text', required: true, placeholder: 'ORCLPDB1' },
      { key: 'username', label: 'Username', type: 'text', required: true, secret: true },
      { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://docs.oracle.com/en/database/oracle/oracle-database/',
    completeness: 'basic',
    capabilities: ['metrics', 'sessions', 'top-queries', 'advisors', 'inventory', 'security-audit', 'backups-rpo', 'capacity-forecast'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const v = await withConn(cfg, async (c) => {
        const rows = await q(c, `SELECT banner_full AS v FROM v$version FETCH FIRST 1 ROWS ONLY`);
        return String(rows[0]?.V ?? 'Oracle');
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
      const diag = await diagnosticsPackEnabled(c);

      const sess = await q(
        c,
        `SELECT COUNT(*) AS total, SUM(CASE WHEN status='ACTIVE' THEN 1 ELSE 0 END) AS active
         FROM v$session WHERE type='USER'`,
      );
      metrics.push(
        { name: 'connections', value: Number(sess[0].TOTAL) },
        { name: 'connections_active', value: Number(sess[0].ACTIVE ?? 0) },
      );

      // System metrics from v$sysmetric (free)
      const sysm = await q(
        c,
        `SELECT metric_name, value FROM v$sysmetric
         WHERE group_id = 2 AND metric_name IN
           ('Host CPU Utilization (%)','Buffer Cache Hit Ratio','Executions Per Sec',
            'Current OS Load','Database Wait Time Ratio')`,
      );
      const nameMap: Record<string, string> = {
        'Host CPU Utilization (%)': 'cpu_percent',
        'Buffer Cache Hit Ratio': 'cache_hit_ratio',
        'Executions Per Sec': 'executions_per_sec',
        'Current OS Load': 'os_load',
        'Database Wait Time Ratio': 'wait_time_ratio',
      };
      for (const m of sysm) {
        const key = nameMap[String(m.METRIC_NAME)];
        if (key) metrics.push({ name: key, value: Number(m.VALUE) });
      }

      // Tablespace usage
      const ts = await q(
        c,
        `SELECT t.tablespace_name,
                ROUND(100 * (1 - NVL(f.free_bytes,0) / NULLIF(d.total_bytes,0)), 1) AS used_pct,
                d.total_bytes
         FROM (SELECT tablespace_name, SUM(bytes) total_bytes FROM dba_data_files GROUP BY tablespace_name) d
         JOIN dba_tablespaces t ON t.tablespace_name = d.tablespace_name
         LEFT JOIN (SELECT tablespace_name, SUM(bytes) free_bytes FROM dba_free_space GROUP BY tablespace_name) f
           ON f.tablespace_name = d.tablespace_name
         WHERE t.contents = 'PERMANENT'`,
      );
      const capacity: CollectResult['capacity'] = [];
      for (const row of ts) {
        const used = Number(row.USED_PCT ?? 0);
        metrics.push({
          name: 'tablespace_used_pct',
          value: used,
          dims: { tablespace: String(row.TABLESPACE_NAME) },
        });
        capacity.push({
          object: String(row.TABLESPACE_NAME),
          kind: 'tablespace',
          sizeBytes: Number(row.TOTAL_BYTES ?? 0),
        });
        if (used > 90) {
          findings.push({
            severity: used > 97 ? 'critical' : 'warning',
            code: 'ora.tablespace.full',
            title: `Tablespace ${row.TABLESPACE_NAME} at ${used}%`,
            detail: 'Autoextend headroom may be exhausted soon.',
            recommendation: 'Add a datafile or enable/raise AUTOEXTEND MAXSIZE.',
          });
        }
      }

      // RMAN backup recency
      try {
        const rman = await q(
          c,
          `SELECT MAX(end_time) AS last_bkp FROM v$rman_backup_job_details WHERE status LIKE 'COMPLETED%'`,
        );
        const last = rman[0]?.LAST_BKP ? new Date(String(rman[0].LAST_BKP)).getTime() : null;
        if (!last || Date.now() - last > 48 * 3600 * 1000) {
          findings.push({
            severity: 'critical',
            code: 'ora.backup.stale',
            title: 'No recent RMAN backup',
            detail: last
              ? `Last completed backup: ${new Date(last).toISOString()}`
              : 'No completed RMAN backup found in v$rman_backup_job_details.',
            recommendation: 'Verify the RMAN backup job schedule and its logs.',
          });
        }
      } catch {
        /* view not accessible */
      }

      // Top SQL: ASH-based when Diagnostics Pack is licensed, else v$sqlstats
      let topQueries: CollectResult['topQueries'];
      if (diag) {
        const rows = await q(
          c,
          `SELECT sql_id, COUNT(*) AS samples
           FROM v$active_session_history
           WHERE sample_time > SYSDATE - INTERVAL '15' MINUTE AND sql_id IS NOT NULL
           GROUP BY sql_id ORDER BY samples DESC FETCH FIRST 20 ROWS ONLY`,
        );
        topQueries = [];
        for (const row of rows) {
          const txt = await q(
            c,
            `SELECT SUBSTR(sql_text,1,500) AS t, executions, elapsed_time/1000 AS total_ms, rows_processed
             FROM v$sqlstats WHERE sql_id = '${String(row.SQL_ID).replace(/'/g, '')}'`,
          );
          topQueries.push({
            queryHash: String(row.SQL_ID),
            queryText: String(txt[0]?.T ?? ''),
            database: null,
            execCount: Number(txt[0]?.EXECUTIONS ?? 0),
            totalTimeMs: Number(txt[0]?.TOTAL_MS ?? 0),
            avgTimeMs:
              Number(txt[0]?.TOTAL_MS ?? 0) / Math.max(1, Number(txt[0]?.EXECUTIONS ?? 1)),
            rowsProcessed: Number(txt[0]?.ROWS_PROCESSED ?? 0),
            waitInfo: `${row.SAMPLES} ASH samples (15m)`,
          });
        }
      } else {
        findings.push({
          severity: 'info',
          code: 'ora.diag.unlicensed',
          title: 'Diagnostics Pack not enabled — using free v$ views',
          detail:
            'control_management_pack_access does not include DIAGNOSTIC, so AWR/ASH views are not queried (license compliance).',
          recommendation:
            'This is informational. Statspack-level analysis via v$sqlstats/v$system_event is in use.',
        });
        const rows = await q(
          c,
          `SELECT sql_id, SUBSTR(sql_text,1,500) AS t, executions,
                  elapsed_time/1000 AS total_ms, rows_processed
           FROM v$sqlstats ORDER BY elapsed_time DESC FETCH FIRST 20 ROWS ONLY`,
        );
        topQueries = rows.map((r) => ({
          queryHash: String(r.SQL_ID),
          queryText: String(r.T ?? ''),
          database: null,
          execCount: Number(r.EXECUTIONS ?? 0),
          totalTimeMs: Number(r.TOTAL_MS ?? 0),
          avgTimeMs: Number(r.TOTAL_MS ?? 0) / Math.max(1, Number(r.EXECUTIONS ?? 1)),
          rowsProcessed: Number(r.ROWS_PROCESSED ?? 0),
        }));
      }

      // Top system waits (free)
      const waits = await q(
        c,
        `SELECT event, time_waited_micro/1000 AS ms FROM v$system_event
         WHERE wait_class NOT IN ('Idle') ORDER BY time_waited_micro DESC FETCH FIRST 10 ROWS ONLY`,
      );
      for (const w of waits) {
        metrics.push({
          name: 'wait_time_ms',
          value: Number(w.MS),
          dims: { wait_type: String(w.EVENT) },
        });
      }

      return { metrics, findings, topQueries, capacity };
    });
  },

  async inventory(cfg) {
    return withConn(cfg, async (c) => {
      const inst = await q(
        c,
        `SELECT i.version_full AS v, i.host_name AS host,
                (SYSDATE - i.startup_time) * 86400 AS uptime,
                d.name AS dbname, d.open_mode, d.database_role
         FROM v$instance i, v$database d`,
      );
      const r = inst[0] ?? {};
      const databases: import('../types.js').InventoryDatabase[] = [];
      // PDBs when multitenant; otherwise the single database
      try {
        const pdbs = await q(c, `SELECT pdb_name, status FROM dba_pdbs`);
        for (const p of pdbs) {
          databases.push({ name: String(p.PDB_NAME), state: String(p.STATUS ?? 'UNKNOWN') });
        }
      } catch { /* not CDB */ }
      if (!databases.length && r.DBNAME) {
        databases.push({ name: String(r.DBNAME), state: String(r.OPEN_MODE ?? 'OPEN') });
      }
      try {
        const size = await q(c, `SELECT SUM(bytes) AS b FROM dba_data_files`);
        if (databases.length && size[0]?.B) databases[0].sizeBytes = Number(size[0].B);
      } catch { /* no access */ }
      return {
        version: r.V ? `Oracle ${r.V}` : null,
        edition: null,
        hostOs: r.HOST ? String(r.HOST) : null,
        uptimeSec: r.UPTIME === undefined ? null : Math.round(Number(r.UPTIME)),
        properties: { role: String(r.DATABASE_ROLE ?? '') },
        databases,
      };
    });
  },

  async securityAudit(cfg) {
    return withConn(cfg, async (c) => {
      const result: import('../types.js').SecurityAuditResult = {};
      // Failed logins (return code ORA-01017) from unified or traditional audit trail
      try {
        const u = await q(
          c,
          `SELECT COUNT(*) AS N FROM unified_audit_trail
           WHERE action_name = 'LOGON' AND return_code = 1017`,
        );
        result.failedLoginCount = Number(u[0]?.N ?? 0);
      } catch {
        try {
          const t = await q(
            c,
            `SELECT COUNT(*) AS N FROM dba_audit_trail WHERE returncode = 1017`,
          );
          result.failedLoginCount = Number(t[0]?.N ?? 0);
        } catch {
          /* auditing not enabled / no access */
        }
      }
      try {
        const a = await q(
          c,
          `SELECT grantee FROM dba_role_privs WHERE granted_role = 'DBA'
           UNION SELECT grantee FROM dba_sys_privs WHERE privilege = 'SYSDBA'`,
        );
        result.adminPrincipals = a.map((x) => String(x.GRANTEE));
      } catch {
        /* needs SELECT_CATALOG_ROLE */
      }
      return result;
    });
  },

  async sessions(cfg): Promise<SessionInfo[]> {
    return withConn(cfg, async (c) => {
      const rows = await q(
        c,
        `SELECT s.sid || ',' || s.serial# AS sid, s.username, s.status,
                s.last_call_et AS dur, s.blocking_session, s.event,
                SUBSTR(sq.sql_text, 1, 500) AS query_text, s.machine
         FROM v$session s LEFT JOIN v$sqlstats sq ON sq.sql_id = s.sql_id
         WHERE s.type = 'USER' AND s.audsid <> USERENV('SESSIONID')
         ORDER BY s.last_call_et DESC`,
      );
      return rows.map((r) => ({
        sessionId: String(r.SID),
        user: r.USERNAME ? String(r.USERNAME) : null,
        database: null,
        state: String(r.STATUS ?? 'unknown'),
        durationSec: r.DUR === null ? null : Number(r.DUR),
        blockedBy: r.BLOCKING_SESSION ? String(r.BLOCKING_SESSION) : null,
        waitEvent: r.EVENT ? String(r.EVENT) : null,
        queryText: r.QUERY_TEXT ? String(r.QUERY_TEXT) : null,
        host: r.MACHINE ? String(r.MACHINE) : null,
      }));
    });
  },
};
