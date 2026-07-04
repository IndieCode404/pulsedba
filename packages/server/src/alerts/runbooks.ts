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
