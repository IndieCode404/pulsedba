import mssql from 'mssql';
import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `-- PulseDBA least-privilege monitoring login (SQL Server 2016+)
USE master;
CREATE LOGIN pulsedba_monitor WITH PASSWORD = '<choose-a-strong-password>';
GRANT VIEW SERVER STATE TO pulsedba_monitor;
GRANT VIEW ANY DEFINITION TO pulsedba_monitor;
-- Azure SQL Database instead: CREATE USER + GRANT VIEW DATABASE STATE per database.`;

function poolConfig(cfg: ConnectionConfig): mssql.config {
  return {
    server: String(cfg.host ?? 'localhost'),
    port: Number(cfg.port ?? 1433),
    database: String(cfg.database ?? 'master'),
    user: String(cfg.username ?? ''),
    password: String(cfg.password ?? ''),
    options: {
      encrypt: cfg.ssl !== false,
      trustServerCertificate: cfg.sslVerify === false,
    },
    connectionTimeout: 10_000,
    requestTimeout: 15_000,
    pool: { max: 2, min: 0 },
  };
}

async function withPool<T>(
  cfg: ConnectionConfig,
  fn: (p: mssql.ConnectionPool) => Promise<T>,
): Promise<T> {
  const pool = new mssql.ConnectionPool(poolConfig(cfg));
  await pool.connect();
  try {
    return await fn(pool);
  } finally {
    await pool.close();
  }
}

export const mssqlConnector: Connector = {
  meta: {
    id: 'mssql',
    name: 'Microsoft SQL Server',
    category: 'relational',
    defaultPort: 1433,
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true, placeholder: 'localhost' },
      { key: 'port', label: 'Port', type: 'number', defaultValue: 1433 },
      { key: 'database', label: 'Database', type: 'text', defaultValue: 'master' },
      { key: 'username', label: 'Username', type: 'text', required: true, secret: true },
      { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
      { key: 'ssl', label: 'Encrypt connection', type: 'boolean', defaultValue: true },
      {
        key: 'sslVerify',
        label: 'Verify server certificate',
        type: 'boolean',
        defaultValue: false,
        help: 'Disable for self-signed certs (common on-prem).',
      },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl:
      'https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-views/',
    completeness: 'complete',
    capabilities: [
      'metrics', 'waits', 'sessions', 'blocking', 'top-queries', 'advisors', 'inventory',
      'security-audit', 'patch-status', 'backups-rpo', 'ag-data-loss', 'db-growth',
      'agent-jobs', 'integrity', 'capacity-forecast',
    ],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const v = await withPool(cfg, async (p) => {
        const r = await p.request().query('SELECT @@VERSION AS v');
        return String(r.recordset[0].v).split('\n')[0];
      });
      return { ok: true, message: 'Connected', serverVersion: v };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    return withPool(cfg, async (p) => {
      const metrics: CollectResult['metrics'] = [];
      const findings: Finding[] = [];

      // CPU from ring buffer (last minute)
      try {
        const cpu = await p.request().query(`
          SELECT TOP 1
            record.value('(./Record/SchedulerMonitorEvent/SystemHealth/ProcessUtilization)[1]','int') AS sql_cpu,
            record.value('(./Record/SchedulerMonitorEvent/SystemHealth/SystemIdle)[1]','int') AS idle
          FROM (SELECT CONVERT(xml, record) AS record
                FROM sys.dm_os_ring_buffers
                WHERE ring_buffer_type = 'RING_BUFFER_SCHEDULER_MONITOR'
                  AND record LIKE '%<SystemHealth>%') x
          ORDER BY record.value('(./Record/@time)[1]','bigint') DESC`);
        if (cpu.recordset.length) {
          metrics.push({ name: 'cpu_percent', value: Number(cpu.recordset[0].sql_cpu) });
        }
      } catch {
        /* Azure SQL DB may not expose ring buffers */
      }

      const sess = await p.request().query(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS active
        FROM sys.dm_exec_sessions WHERE is_user_process = 1`);
      metrics.push(
        { name: 'connections', value: Number(sess.recordset[0].total) },
        { name: 'connections_active', value: Number(sess.recordset[0].active ?? 0) },
      );

      // Page life expectancy & cache hit
      const ple = await p.request().query(`
        SELECT cntr_value FROM sys.dm_os_performance_counters
        WHERE counter_name = 'Page life expectancy'
          AND object_name LIKE '%Buffer Manager%'`);
      if (ple.recordset.length) {
        const v = Number(ple.recordset[0].cntr_value);
        metrics.push({ name: 'page_life_expectancy_sec', value: v });
        if (v < 300) {
          findings.push({
            severity: 'warning',
            code: 'mssql.ple.low',
            title: 'Low page life expectancy',
            detail: `PLE is ${v}s (<300s) — buffer pool pages are being evicted quickly.`,
            recommendation:
              'Look for memory pressure: large scans from missing indexes, or undersized max server memory.',
          });
        }
      }

      // Blocking
      const blk = await p.request().query(`
        SELECT COUNT(*) AS blocked FROM sys.dm_exec_requests WHERE blocking_session_id <> 0`);
      metrics.push({ name: 'blocked_sessions', value: Number(blk.recordset[0].blocked) });

      // TempDB usage
      try {
        const tempdb = await p.request().query(`
          SELECT SUM(unallocated_extent_page_count) * 8.0 / 1024 AS free_mb,
                 SUM(total_page_count) * 8.0 / 1024 AS total_mb
          FROM tempdb.sys.dm_db_file_space_usage`);
        const t = tempdb.recordset[0];
        const usedPct = 100 - (Number(t.free_mb) / Number(t.total_mb)) * 100;
        metrics.push({ name: 'tempdb_used_pct', value: usedPct });
        if (usedPct > 90) {
          findings.push({
            severity: 'critical',
            code: 'mssql.tempdb.pressure',
            title: 'TempDB nearly full',
            detail: `TempDB is ${usedPct.toFixed(1)}% used.`,
            recommendation:
              'Find sessions with heavy tempdb usage via sys.dm_db_session_space_usage; check for spills and version-store growth.',
          });
        }
      } catch {
        /* insufficient privilege on tempdb */
      }

      // Top wait stats (excluding benign waits)
      const waits = await p.request().query(`
        SELECT TOP 10 wait_type, wait_time_ms
        FROM sys.dm_os_wait_stats
        WHERE wait_type NOT IN ('CLR_SEMAPHORE','LAZYWRITER_SLEEP','RESOURCE_QUEUE','SLEEP_TASK',
          'SLEEP_SYSTEMTASK','SQLTRACE_BUFFER_FLUSH','WAITFOR','LOGMGR_QUEUE','CHECKPOINT_QUEUE',
          'REQUEST_FOR_DEADLOCK_SEARCH','XE_TIMER_EVENT','BROKER_TO_FLUSH','BROKER_TASK_STOP',
          'CLR_MANUAL_EVENT','CLR_AUTO_EVENT','DISPATCHER_QUEUE_SEMAPHORE','FT_IFTS_SCHEDULER_IDLE_WAIT',
          'XE_DISPATCHER_WAIT','XE_DISPATCHER_JOIN','BROKER_EVENTHANDLER','TRACEWRITE','SQLTRACE_INCREMENTAL_FLUSH_SLEEP',
          'HADR_FILESTREAM_IOMGR_IOCOMPLETION','DIRTY_PAGE_POLL','SP_SERVER_DIAGNOSTICS_SLEEP')
        ORDER BY wait_time_ms DESC`);
      for (const w of waits.recordset) {
        metrics.push({
          name: 'wait_time_ms',
          value: Number(w.wait_time_ms),
          dims: { wait_type: String(w.wait_type) },
        });
      }

      // Top queries from plan cache
      const tq = await p.request().query(`
        SELECT TOP 20
          CONVERT(varchar(64), qs.query_hash, 1) AS hash,
          SUBSTRING(st.text, (qs.statement_start_offset/2)+1,
            ((CASE qs.statement_end_offset WHEN -1 THEN DATALENGTH(st.text)
              ELSE qs.statement_end_offset END - qs.statement_start_offset)/2)+1) AS query_text,
          DB_NAME(st.dbid) AS dbname,
          qs.execution_count,
          qs.total_elapsed_time / 1000.0 AS total_ms,
          qs.total_elapsed_time / 1000.0 / NULLIF(qs.execution_count,0) AS avg_ms,
          qs.total_rows
        FROM sys.dm_exec_query_stats qs
        CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
        ORDER BY qs.total_elapsed_time DESC`);
      const topQueries = tq.recordset.map((r) => ({
        queryHash: String(r.hash),
        queryText: String(r.query_text ?? '').slice(0, 500),
        database: r.dbname ? String(r.dbname) : null,
        execCount: Number(r.execution_count),
        totalTimeMs: Number(r.total_ms),
        avgTimeMs: Number(r.avg_ms ?? 0),
        rowsProcessed: Number(r.total_rows ?? 0),
      }));

      // AG health, if any
      try {
        const ag = await p.request().query(`
          SELECT ag.name, rs.synchronization_health_desc
          FROM sys.dm_hadr_availability_group_states rs
          JOIN sys.availability_groups ag ON ag.group_id = rs.group_id`);
        for (const g of ag.recordset) {
          if (g.synchronization_health_desc !== 'HEALTHY') {
            findings.push({
              severity: 'critical',
              code: 'mssql.ag.unhealthy',
              title: `Availability group ${g.name} is ${g.synchronization_health_desc}`,
              detail: 'One or more replicas are not synchronizing correctly.',
              recommendation:
                'Check sys.dm_hadr_database_replica_states for suspended databases and review AG dashboard/redo queues.',
            });
          }
        }
      } catch {
        /* no AG configured */
      }

      // Deep health tier: patch status, AG data-loss, backups, agent jobs, integrity, growth
      const { deepCollectMssql } = await import('../../mssqlHealth/deepCollect.js');
      const deep = await deepCollectMssql(p);
      metrics.push(...(deep.metrics ?? []));
      findings.push(...(deep.findings ?? []));

      // Capacity: database sizes
      const cap = await p.request().query(`
        SELECT d.name AS object, CAST(SUM(mf.size) * 8192.0 AS bigint) AS bytes
        FROM sys.master_files mf JOIN sys.databases d ON d.database_id = mf.database_id
        GROUP BY d.name ORDER BY bytes DESC`);
      const capacity = cap.recordset.map((r) => ({
        object: String(r.object),
        kind: 'database',
        sizeBytes: Number(r.bytes),
      }));

      return { metrics, findings, topQueries, capacity, snapshots: deep.snapshots };
    });
  },

  async sessions(cfg): Promise<SessionInfo[]> {
    return withPool(cfg, async (p) => {
      const r = await p.request().query(`
        SELECT s.session_id, s.login_name, DB_NAME(r.database_id) AS dbname,
               COALESCE(r.status, s.status) AS state,
               DATEDIFF(SECOND, COALESCE(r.start_time, s.last_request_start_time), GETDATE()) AS dur,
               NULLIF(r.blocking_session_id, 0) AS blocked_by,
               r.wait_type,
               SUBSTRING(t.text, 1, 500) AS query_text,
               s.host_name
        FROM sys.dm_exec_sessions s
        LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
        OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
        WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
        ORDER BY dur DESC`);
      return r.recordset.map((row) => ({
        sessionId: String(row.session_id),
        user: row.login_name,
        database: row.dbname,
        state: String(row.state ?? 'unknown'),
        durationSec: row.dur === null ? null : Number(row.dur),
        blockedBy: row.blocked_by ? String(row.blocked_by) : null,
        waitEvent: row.wait_type,
        queryText: row.query_text,
        host: row.host_name,
      }));
    });
  },

  async inventory(cfg) {
    // dbatools enrichment when available (auto-detected), pure SQL otherwise
    const { dbatoolsInventory } = await import('../../integrations/dbatools.js');
    const viaDbatools = await dbatoolsInventory(
      String(cfg.host ?? 'localhost'), Number(cfg.port ?? 1433),
      String(cfg.username ?? ''), String(cfg.password ?? ''),
    );

    return withPool(cfg, async (p) => {
      const props = await p.request().query(`
        SELECT @@VERSION AS v,
               SERVERPROPERTY('Edition') AS edition,
               SERVERPROPERTY('ProductLevel') AS level,
               SERVERPROPERTY('IsHadrEnabled') AS hadr,
               SERVERPROPERTY('Collation') AS collation,
               (SELECT DATEDIFF(SECOND, sqlserver_start_time, GETDATE()) FROM sys.dm_os_sys_info) AS uptime,
               (SELECT host_platform + ' ' + host_distribution FROM sys.dm_os_host_info) AS host_os`);
      const r = props.recordset[0];

      let databases: import('../types.js').InventoryDatabase[];
      if (viaDbatools) {
        databases = viaDbatools.map((d) => ({
          name: d.Name,
          sizeBytes: d.SizeMB ? d.SizeMB * 1024 * 1024 : null,
          state: d.Status ?? null,
          recoveryModel: d.RecoveryModel ?? null,
          owner: d.Owner ?? null,
          created: d.CreateDate ?? null,
          compatLevel: d.CompatibilityLevel?.replace(/\D/g, '') ?? null,
          lastBackup: d.LastFullBackup ? Math.floor(new Date(d.LastFullBackup).getTime() / 1000) : null,
          extra: { source: 'dbatools' },
        }));
      } else {
        const dbs = await p.request().query(`
          SELECT d.name, d.state_desc, d.recovery_model_desc, d.compatibility_level,
                 SUSER_SNAME(d.owner_sid) AS owner, CONVERT(varchar(10), d.create_date, 120) AS created,
                 (SELECT SUM(CAST(size AS bigint)) * 8192 FROM sys.master_files mf WHERE mf.database_id = d.database_id) AS bytes,
                 (SELECT MAX(backup_finish_date) FROM msdb.dbo.backupset b
                  WHERE b.database_name = d.name AND b.type = 'D') AS last_backup
          FROM sys.databases d ORDER BY d.name`);
        databases = dbs.recordset.map((d) => ({
          name: String(d.name),
          sizeBytes: d.bytes === null ? null : Number(d.bytes),
          state: d.state_desc ? String(d.state_desc) : null,
          recoveryModel: d.recovery_model_desc ? String(d.recovery_model_desc) : null,
          owner: d.owner ? String(d.owner) : null,
          created: d.created ? String(d.created) : null,
          compatLevel: d.compatibility_level ? String(d.compatibility_level) : null,
          lastBackup: d.last_backup ? Math.floor(new Date(d.last_backup).getTime() / 1000) : null,
        }));
      }

      return {
        version: String(r.v).split('\n')[0],
        edition: r.edition ? String(r.edition) : null,
        hostOs: r.host_os ? String(r.host_os) : null,
        uptimeSec: r.uptime === null ? null : Number(r.uptime),
        properties: {
          productLevel: String(r.level ?? ''),
          collation: String(r.collation ?? ''),
          alwaysOn: Number(r.hadr) === 1 ? 'enabled' : 'disabled',
          inventorySource: viaDbatools ? 'dbatools' : 'sql',
        },
        databases,
      };
    });
  },

  async securityAudit(cfg) {
    return withPool(cfg, async (p) => {
      const result: import('../types.js').SecurityAuditResult = {};
      // Failed logins from the default trace (event_class 20 = Login Failed)
      try {
        const r = await p.request().query(`
          DECLARE @trc nvarchar(500);
          SELECT @trc = REVERSE(SUBSTRING(REVERSE(path), CHARINDEX('\\', REVERSE(path)), 500)) + 'log.trc'
          FROM sys.traces WHERE is_default = 1;
          SELECT COUNT(*) AS cnt FROM sys.fn_trace_gettable(@trc, DEFAULT) WHERE EventClass = 20;`);
        result.failedLoginCount = Number(r.recordset[0]?.cnt ?? 0);
        const who = await p.request().query(`
          DECLARE @trc nvarchar(500);
          SELECT @trc = REVERSE(SUBSTRING(REVERSE(path), CHARINDEX('\\', REVERSE(path)), 500)) + 'log.trc'
          FROM sys.traces WHERE is_default = 1;
          SELECT TOP 5 LoginName, HostName, StartTime FROM sys.fn_trace_gettable(@trc, DEFAULT)
          WHERE EventClass = 20 ORDER BY StartTime DESC;`);
        result.recentFailedLogins = who.recordset.map((x) => ({
          ts: x.StartTime ? Math.floor(new Date(x.StartTime).getTime() / 1000) : null,
          user: x.LoginName ?? null,
          host: x.HostName ?? null,
        }));
      } catch {
        /* default trace disabled or no permission */
      }
      // sysadmin members
      try {
        const a = await p.request().query(`
          SELECT m.name FROM sys.server_role_members rm
          JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id AND r.name = 'sysadmin'
          JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id
          WHERE m.type IN ('S','U','G')`);
        result.adminPrincipals = a.recordset.map((x) => String(x.name));
      } catch {
        /* needs VIEW ANY DEFINITION */
      }
      return result;
    });
  },

  async createMonitoringUser(adminCfg, user, password) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(user)) {
      return { ok: false, message: 'Invalid username.' };
    }
    try {
      await withPool(adminCfg, async (p) => {
        const esc = password.replace(/'/g, "''");
        await p.request().query(`CREATE LOGIN [${user}] WITH PASSWORD = '${esc}'`);
        await p.request().query(`GRANT VIEW SERVER STATE TO [${user}]`);
        await p.request().query(`GRANT VIEW ANY DEFINITION TO [${user}]`);
      });
      return { ok: true, message: `Login ${user} created with VIEW SERVER STATE.` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
};
