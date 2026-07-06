import type mssql from 'mssql';
import type {
  AgReplicaState, AgentJobRow, BackupStatusRow, CollectResult, Finding, MetricPoint,
} from '../connectors/types.js';
import { computePatchStatus } from './patchReference.js';

/**
 * Deep SQL Server health collection — the "Complete" tier:
 * patch status, AG sync & data-loss (RPO), backup chain freshness,
 * SQL Agent job health, integrity (CHECKDB / suspect pages), per-DB growth.
 * Every check degrades gracefully when a privilege or feature is absent.
 */
export async function deepCollectMssql(p: mssql.ConnectionPool): Promise<Partial<CollectResult>> {
  const metrics: MetricPoint[] = [];
  const findings: Finding[] = [];
  const snapshots: NonNullable<CollectResult['snapshots']> = {};

  await patchStatus(p, metrics, findings);
  await agStatus(p, metrics, findings, snapshots);
  await backupStatus(p, metrics, findings, snapshots);
  await agentJobs(p, metrics, findings, snapshots);
  await integrity(p, metrics, findings);
  await dbGrowth(p, metrics);

  return { metrics, findings, snapshots };
}

// ---------- patch compliance ----------
async function patchStatus(p: mssql.ConnectionPool, metrics: MetricPoint[], findings: Finding[]): Promise<void> {
  try {
    const r = await p.request().query(
      `SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(32)) AS v,
              CAST(SERVERPROPERTY('ProductUpdateLevel') AS varchar(32)) AS cu`,
    );
    const version = String(r.recordset[0].v);
    const status = computePatchStatus(version);
    if (!status) return;
    metrics.push({ name: 'patch_lag_days', value: status.patchLagDays });
    if (status.outOfSupport) {
      findings.push({
        severity: 'critical',
        code: 'mssql.patch.unsupported',
        title: `${status.productName} is out of extended support`,
        detail: `Build ${status.currentBuild}; extended support ended ${status.extendedEnds}. No further security fixes.`,
        recommendation: 'Plan an upgrade to a supported SQL Server version as a priority.',
      });
    } else if (status.buildsBehind) {
      findings.push({
        severity: status.patchLagDays > 120 ? 'warning' : 'info',
        code: 'mssql.patch.behind',
        title: `${status.productName} build ${status.currentBuild} is behind ${status.latestLabel} (${status.latestBuild})`,
        detail: `The latest update was released ${status.patchLagDays} days ago (${r.recordset[0].cu ? `current level ${r.recordset[0].cu}` : 'update level unknown'}).`,
        recommendation:
          'Schedule the latest Cumulative Update in the next patch window. Review the CU fix list for issues relevant to your workload; patch a non-production instance first.',
      });
    }
  } catch { /* SERVERPROPERTY always available; keep guard anyway */ }
}

// ---------- availability groups: sync state & data loss ----------
async function agStatus(
  p: mssql.ConnectionPool, metrics: MetricPoint[], findings: Finding[],
  snapshots: NonNullable<CollectResult['snapshots']>,
): Promise<void> {
  try {
    const r = await p.request().query(`
      SELECT ag.name AS ag_name, ar.replica_server_name AS replica,
             DB_NAME(drs.database_id) AS db_name,
             ars.role_desc AS role, ar.availability_mode_desc AS mode,
             drs.synchronization_state_desc AS sync_state,
             drs.log_send_queue_size AS log_send_kb,
             drs.redo_queue_size AS redo_kb,
             drs.suspend_reason_desc AS suspend_reason,
             drs.is_suspended,
             drs.last_commit_time
      FROM sys.dm_hadr_database_replica_states drs
      JOIN sys.availability_replicas ar ON ar.replica_id = drs.replica_id
      JOIN sys.availability_groups ag ON ag.group_id = drs.group_id
      JOIN sys.dm_hadr_availability_replica_states ars ON ars.replica_id = drs.replica_id`);
    if (!r.recordset.length) return;

    // estimated data loss: primary last_commit_time minus secondary last_commit_time per db
    const primaryCommit = new Map<string, number>();
    for (const row of r.recordset) {
      if (row.role === 'PRIMARY' && row.last_commit_time) {
        primaryCommit.set(`${row.ag_name}|${row.db_name}`, new Date(row.last_commit_time).getTime());
      }
    }

    const rows: AgReplicaState[] = [];
    for (const row of r.recordset) {
      const key = `${row.ag_name}|${row.db_name}`;
      let estLossSec: number | null = null;
      if (row.role === 'SECONDARY' && row.last_commit_time && primaryCommit.has(key)) {
        estLossSec = Math.max(0, Math.round((primaryCommit.get(key)! - new Date(row.last_commit_time).getTime()) / 1000));
      }
      const state: AgReplicaState = {
        agName: String(row.ag_name),
        replica: String(row.replica),
        dbName: String(row.db_name),
        role: String(row.role),
        availabilityMode: String(row.mode),
        syncState: String(row.sync_state),
        logSendQueueKb: row.log_send_kb === null ? null : Number(row.log_send_kb),
        redoQueueKb: row.redo_kb === null ? null : Number(row.redo_kb),
        estDataLossSec: estLossSec,
        suspended: Boolean(row.is_suspended),
      };
      rows.push(state);
      const dims = { ag: state.agName, replica: state.replica, database: state.dbName };
      if (state.logSendQueueKb !== null) metrics.push({ name: 'ag_log_send_queue_kb', value: state.logSendQueueKb, dims });
      if (state.redoQueueKb !== null) metrics.push({ name: 'ag_redo_queue_kb', value: state.redoQueueKb, dims });
      if (state.estDataLossSec !== null) metrics.push({ name: 'ag_estimated_data_loss_sec', value: state.estDataLossSec, dims });

      if (state.suspended) {
        findings.push({
          severity: 'critical',
          code: 'mssql.ag.suspended',
          title: `AG ${state.agName}: data movement SUSPENDED for ${state.dbName} on ${state.replica}`,
          detail: `Suspend reason: ${row.suspend_reason ?? 'unknown'}. Log is accumulating on the primary while suspended.`,
          recommendation: 'Resume data movement (ALTER DATABASE ... SET HADR RESUME) after resolving the cause; watch log growth on the primary.',
        });
      }
      if (state.role === 'SECONDARY' && state.syncState === 'NOT SYNCHRONIZING') {
        findings.push({
          severity: 'critical',
          code: 'mssql.ag.not_synchronizing',
          title: `AG ${state.agName}: ${state.dbName} NOT SYNCHRONIZING on ${state.replica}`,
          detail: 'The secondary is not receiving/applying log blocks — failover would lose data.',
          recommendation: 'Check connectivity, endpoint health, and the AG dashboard; review errorlog on both replicas.',
        });
      }
      if (state.availabilityMode === 'SYNCHRONOUS_COMMIT' && state.role === 'SECONDARY' && state.syncState !== 'SYNCHRONIZED') {
        findings.push({
          severity: 'warning',
          code: 'mssql.ag.sync_degraded',
          title: `AG ${state.agName}: sync-commit replica ${state.replica} is ${state.syncState} for ${state.dbName}`,
          detail: 'A synchronous replica that is not SYNCHRONIZED means automatic failover is not currently possible without data loss.',
          recommendation: 'Investigate replica latency/network; verify the replica is not resource-starved (redo backlog).',
        });
      }
      if (state.estDataLossSec !== null && state.estDataLossSec > 30) {
        findings.push({
          severity: state.estDataLossSec > 300 ? 'critical' : 'warning',
          code: 'mssql.ag.data_at_risk',
          title: `AG ${state.agName}: ~${state.estDataLossSec}s of data at risk for ${state.dbName} on ${state.replica}`,
          detail: `Estimated data loss on failover (last_commit delta): ${state.estDataLossSec}s; log send queue ${state.logSendQueueKb ?? '?'} KB.`,
          recommendation: 'For async replicas this is your RPO exposure — verify it is within the agreed RPO. Check network throughput and primary log generation rate.',
        });
      }
    }
    snapshots.agReplicaState = rows;
    metrics.push({ name: 'ag_databases_total', value: rows.filter((x) => x.role === 'SECONDARY').length });
  } catch { /* no AG configured or no VIEW SERVER STATE on HADR DMVs */ }
}

// ---------- backups: chain freshness & RPO ----------
async function backupStatus(
  p: mssql.ConnectionPool, metrics: MetricPoint[], findings: Finding[],
  snapshots: NonNullable<CollectResult['snapshots']>,
): Promise<void> {
  try {
    const r = await p.request().query(`
      SELECT d.name AS db_name, d.recovery_model_desc,
             MAX(CASE WHEN b.type = 'D' THEN b.backup_finish_date END) AS last_full,
             MAX(CASE WHEN b.type = 'I' THEN b.backup_finish_date END) AS last_diff,
             MAX(CASE WHEN b.type = 'L' THEN b.backup_finish_date END) AS last_log
      FROM sys.databases d
      LEFT JOIN msdb.dbo.backupset b ON b.database_name = d.name
      WHERE d.database_id > 4 AND d.state = 0
      GROUP BY d.name, d.recovery_model_desc`);
    const now = Date.now();
    const rows: BackupStatusRow[] = [];
    let worstFullAge = 0;
    for (const row of r.recordset) {
      const lastFull = row.last_full ? new Date(row.last_full).getTime() : null;
      const lastLog = row.last_log ? new Date(row.last_log).getTime() : null;
      const fullAge = lastFull === null ? null : (now - lastFull) / 3600_000;
      const isFullRecovery = row.recovery_model_desc !== 'SIMPLE';
      const logAge = !isFullRecovery ? null : lastLog === null ? null : (now - lastLog) / 3600_000;
      const chainOk = lastFull !== null && (!isFullRecovery || lastLog !== null);
      const b: BackupStatusRow = {
        dbName: String(row.db_name),
        recoveryModel: row.recovery_model_desc ? String(row.recovery_model_desc) : null,
        lastFullTs: lastFull === null ? null : Math.floor(lastFull / 1000),
        lastDiffTs: row.last_diff ? Math.floor(new Date(row.last_diff).getTime() / 1000) : null,
        lastLogTs: lastLog === null ? null : Math.floor(lastLog / 1000),
        fullAgeHours: fullAge === null ? null : Math.round(fullAge * 10) / 10,
        logAgeHours: logAge === null ? null : Math.round(logAge * 10) / 10,
        chainOk,
      };
      rows.push(b);
      if (b.fullAgeHours !== null) worstFullAge = Math.max(worstFullAge, b.fullAgeHours);

      if (b.lastFullTs === null) {
        findings.push({
          severity: 'critical',
          code: 'mssql.backup.none',
          title: `${b.dbName}: no full backup on record`,
          detail: 'msdb has no completed full backup for this online database.',
          recommendation: 'Take a full backup now and add the database to the backup schedule.',
        });
      } else if (b.fullAgeHours! > 26 && b.lastDiffTs === null) {
        findings.push({
          severity: b.fullAgeHours! > 78 ? 'critical' : 'warning',
          code: 'mssql.backup.stale',
          title: `${b.dbName}: last full backup ${Math.round(b.fullAgeHours!)}h ago (no diff since)`,
          detail: `Recovery model ${b.recoveryModel}; full backups appear overdue vs a daily policy.`,
          recommendation: 'Check the backup job history and storage target; verify the schedule covers this database.',
        });
      }
      if (isFullRecovery && b.lastFullTs !== null && b.lastLogTs === null) {
        findings.push({
          severity: 'critical',
          code: 'mssql.backup.log_chain',
          title: `${b.dbName}: FULL recovery but no log backups`,
          detail: 'The transaction log cannot be truncated and point-in-time recovery is impossible; the log file will grow until full.',
          recommendation: 'Start scheduled log backups (e.g. every 15 min) or switch to SIMPLE recovery if PITR is not required.',
        });
      } else if (isFullRecovery && b.logAgeHours !== null && b.logAgeHours > 4) {
        findings.push({
          severity: 'warning',
          code: 'mssql.backup.log_stale',
          title: `${b.dbName}: last log backup ${Math.round(b.logAgeHours)}h ago`,
          detail: 'Your point-in-time RPO equals the log-backup gap.',
          recommendation: 'Verify the log-backup job is running; typical cadence is 5–30 minutes.',
        });
      }
    }
    snapshots.backupStatus = rows;
    metrics.push({ name: 'backup_age_hours', value: Math.round(worstFullAge * 10) / 10 });
    metrics.push({ name: 'backup_dbs_without_full', value: rows.filter((x) => x.lastFullTs === null).length });
  } catch { /* msdb not readable with current grants */ }
}

// ---------- SQL Agent jobs ----------
async function agentJobs(
  p: mssql.ConnectionPool, metrics: MetricPoint[], findings: Finding[],
  snapshots: NonNullable<CollectResult['snapshots']>,
): Promise<void> {
  try {
    const r = await p.request().query(`
      SELECT j.name, j.enabled,
             h.run_date, h.run_time, h.run_status, h.run_duration, h.message
      FROM msdb.dbo.sysjobs j
      OUTER APPLY (
        SELECT TOP 1 run_date, run_time, run_status, run_duration, message
        FROM msdb.dbo.sysjobhistory h
        WHERE h.job_id = j.job_id AND h.step_id = 0
        ORDER BY h.instance_id DESC
      ) h`);
    const rows: AgentJobRow[] = [];
    let failures = 0;
    const outcomes = ['Failed', 'Succeeded', 'Retry', 'Canceled', 'In progress'];
    for (const row of r.recordset) {
      let lastRunTs: number | null = null;
      if (row.run_date) {
        const d = String(row.run_date); // yyyymmdd
        const t = String(row.run_time ?? 0).padStart(6, '0'); // hhmmss
        lastRunTs = Math.floor(new Date(
          `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`,
        ).getTime() / 1000);
      }
      const dur = row.run_duration === null ? null
        : Math.floor(Number(row.run_duration) / 10000) * 3600 +
          Math.floor((Number(row.run_duration) % 10000) / 100) * 60 +
          (Number(row.run_duration) % 100);
      const outcome = row.run_status === null ? 'Unknown' : (outcomes[Number(row.run_status)] ?? 'Unknown');
      const job: AgentJobRow = {
        jobName: String(row.name),
        enabled: Number(row.enabled) === 1,
        lastRunTs,
        lastOutcome: outcome,
        lastDurationSec: dur,
        lastMessage: row.message ? String(row.message).slice(0, 300) : null,
      };
      rows.push(job);
      if (job.enabled && outcome === 'Failed') {
        failures++;
        findings.push({
          severity: 'warning',
          code: 'mssql.agent.job_failed',
          title: `Agent job failed: ${job.jobName}`,
          detail: job.lastMessage ?? 'Last outcome was Failed.',
          recommendation: 'Open the job history for the failing step; fix the root cause rather than just re-running.',
        });
      }
    }
    snapshots.agentJobs = rows;
    metrics.push({ name: 'agent_job_failures', value: failures });
    metrics.push({ name: 'agent_jobs_total', value: rows.length });
  } catch { /* Agent not present (Express/Azure SQL DB) or msdb not readable */ }
}

// ---------- integrity: CHECKDB recency + suspect pages ----------
async function integrity(p: mssql.ConnectionPool, metrics: MetricPoint[], findings: Finding[]): Promise<void> {
  try {
    const r = await p.request().query(`
      SELECT name, CAST(DATABASEPROPERTYEX(name, 'LastGoodCheckDbTime') AS datetime) AS last_good
      FROM sys.databases WHERE database_id > 4 AND state = 0`);
    let worstDays = 0;
    for (const row of r.recordset) {
      const last = row.last_good ? new Date(row.last_good).getTime() : 0;
      // 1900-01-01 means never checked
      const days = last <= 0 || new Date(row.last_good).getFullYear() <= 1900
        ? 9999
        : (Date.now() - last) / 86400_000;
      worstDays = Math.max(worstDays, days);
      if (days > 14) {
        findings.push({
          severity: days > 35 ? 'critical' : 'warning',
          code: 'mssql.integrity.checkdb_stale',
          title: `${row.name}: DBCC CHECKDB ${days > 9000 ? 'never run' : `last clean ${Math.round(days)} days ago`}`,
          detail: 'Undetected corruption can silently invalidate backups taken since it occurred.',
          recommendation: 'Schedule DBCC CHECKDB (or PHYSICAL_ONLY on very large DBs) at least weekly, ideally on a restored copy.',
        });
      }
    }
    metrics.push({ name: 'checkdb_age_days', value: Math.min(9999, Math.round(worstDays)) });

    const sp = await p.request().query(`SELECT COUNT(*) AS n FROM msdb.dbo.suspect_pages WHERE event_type IN (1,2,3)`);
    const n = Number(sp.recordset[0]?.n ?? 0);
    metrics.push({ name: 'suspect_pages', value: n });
    if (n > 0) {
      findings.push({
        severity: 'critical',
        code: 'mssql.integrity.suspect_pages',
        title: `${n} suspect page(s) recorded`,
        detail: 'msdb.dbo.suspect_pages has unresolved bad-page events — active corruption indicators.',
        recommendation: 'Run DBCC CHECKDB on the affected database(s) immediately and review IO subsystem errors; plan page restores from backup.',
      });
    }
  } catch { /* DATABASEPROPERTYEX LastGoodCheckDbTime needs SQL 2016 SP2+; msdb access */ }
}

// ---------- per-database growth (dimensioned size series for trending/forecast) ----------
async function dbGrowth(p: mssql.ConnectionPool, metrics: MetricPoint[]): Promise<void> {
  try {
    const r = await p.request().query(`
      SELECT d.name, SUM(CAST(mf.size AS bigint)) * 8192.0 AS bytes
      FROM sys.master_files mf JOIN sys.databases d ON d.database_id = mf.database_id
      WHERE d.database_id > 4 GROUP BY d.name`);
    for (const row of r.recordset) {
      metrics.push({ name: 'database_size_bytes', value: Number(row.bytes), dims: { database: String(row.name) } });
    }
  } catch { /* ignore */ }
}
