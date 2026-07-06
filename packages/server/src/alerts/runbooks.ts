/**
 * Runbook hints attached to alerts: what the signal means and the first
 * actions a DBA should take. Kept deliberately short and practical.
 */
const RUNBOOKS: Record<string, string> = {
  cpu_percent:
    'High CPU: identify top CPU queries (Performance page → Top Queries). Look for missing indexes, ' +
    'plan regressions, or runaway sessions. Confirm whether it is the database process or the host.',
  disk_used_pct:
    'Disk filling up: check Capacity page for fastest-growing objects. Free space (old backups, logs, ' +
    'temp), then plan storage growth. Never let a production database hit 100%.',
  connections_pct:
    'Connection saturation: find idle-in-transaction and leaked connections (Sessions page). ' +
    'Consider a connection pooler before raising max connections.',
  connections:
    'Connection spike: compare with baseline. A sudden jump usually means an app deploy, retry storm, ' +
    'or missing pooling.',
  replication_lag_sec:
    'Replication lag: check replica I/O and long-running queries on the replica blocking apply. ' +
    'Verify network throughput and whether the primary write rate spiked.',
  blocked_sessions:
    'Blocking: open Sessions page and follow the blocking chain to the root blocker. Check for an ' +
    'uncommitted transaction or lock-escalating batch job before considering a kill.',
  cache_hit_ratio:
    'Cache hit dropped: a new scan-heavy query or shrinking memory. Compare Top Queries with yesterday; ' +
    'check for large table scans and recent plan changes.',
  tempdb_used_pct:
    'TempDB pressure (SQL Server): find sessions with heavy tempdb usage (sys.dm_db_session_space_usage), ' +
    'look for sort/hash spills and version store growth from long transactions.',
  wlm_queued_queries:
    'Redshift queue waits: queries are queueing in WLM. Review workload concurrency, enable SQA or ' +
    'concurrency scaling, and check for a runaway query hogging slots.',
  bucket_quota_used_pct:
    'Couchbase bucket near quota: expect ejections and disk fetches (latency). Raise the RAM quota or ' +
    'add data nodes.',
  ag_estimated_data_loss_sec:
    'AG data at risk: this is your RPO exposure on failover. Check the log send queue and network ' +
    'throughput to the secondary; verify the primary is not generating log faster than the link can ship. ' +
    'For sync-commit replicas any sustained value here means they are effectively async.',
  ag_log_send_queue_kb:
    'AG log send queue growing: log blocks are waiting to ship to the secondary — check network and ' +
    'secondary responsiveness. A large queue = data loss on failover.',
  ag_redo_queue_kb:
    'AG redo queue growing: the secondary is receiving but not applying fast enough — failover (RTO) ' +
    'will be slow. Check secondary CPU/IO and long-running queries blocking redo.',
  backup_age_hours:
    'Backup overdue: check the backup job history and destination storage. Until a backup succeeds, ' +
    'your RPO is the age of the last one. Verify newly-created databases are in the schedule.',
  agent_job_failures:
    'Agent job failed: open the failing step in job history — fix the root cause (login, path, timeout) ' +
    'rather than re-running. Watch for maintenance jobs (backups, CHECKDB, index) failing silently.',
  suspect_pages:
    'Suspect pages present: this is active corruption evidence. Run DBCC CHECKDB on the affected ' +
    'database now, check the IO subsystem/event log, and prepare page-level restores from backup.',
  checkdb_age_days:
    'CHECKDB stale: undetected corruption can invalidate every backup taken since it occurred. ' +
    'Schedule weekly CHECKDB (or offload to a restored copy).',
  patch_lag_days:
    'Patch lag: review the missing CU fix list, test on non-production, and schedule the update. ' +
    'Out-of-support builds get no security fixes at all.',
  failed_logins:
    'Failed-login spike: identify the source user/host (Advisors page lists recent failures). A single ' +
    'app user failing repeatedly is usually a rotated password not deployed everywhere; many users or ' +
    'unknown hosts suggests a brute-force attempt — lock the account / block the host.',
  admin_principals:
    'Admin count changed: review the privilege-drift finding for exactly who was added or removed and ' +
    'match it against change management.',
  db_load_avg:
    'High DB load (Performance Insights): inspect top wait events and SQL in the Performance page; ' +
    'correlate with deploys and batch schedules.',
};

export function defaultRunbook(metric: string): string {
  return (
    RUNBOOKS[metric] ??
    'Investigate the metric trend on the Performance page, compare with the 7-day baseline, and ' +
      'correlate with recent deployments or batch jobs.'
  );
}
