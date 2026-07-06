import { nowSec } from '../db/index.js';
import type { Store } from '../db/store.js';
import { getConnector } from '../connectors/registry.js';
import type { CollectResult } from '../connectors/types.js';
import { getConnectionConfig, getDataSource, listDataSources } from '../datasources/store.js';
import { evaluateAlerts } from '../alerts/evaluator.js';
import { auditNewLogins, processSecurityAudit } from '../security/audit.js';
import { runDiskForecasts } from '../capacity/forecast.js';
import { saveInventory } from '../inventory/store.js';
import { RETENTION_RAW_DAYS, RETENTION_ROLLUP_DAYS } from '../config.js';

/**
 * Polling scheduler: one timer tick per second; each enabled data source is
 * collected when its interval elapses. Collections run concurrently across
 * sources but never overlap for the same source (lightweight on targets).
 */
const running = new Set<string>();
let timer: NodeJS.Timeout | null = null;
const INVENTORY_INTERVAL_SEC = 6 * 3600;

export function startScheduler(s: Store): void {
  if (timer) return;
  timer = setInterval(() => void tick(s).catch(() => undefined), 1000);
  timer.unref();
  const maint = setInterval(() => void runMaintenance(s).catch(() => undefined), 3600_000);
  maint.unref();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

async function tick(s: Store): Promise<void> {
  const now = nowSec();
  for (const ds of await listDataSources(s)) {
    if (!ds.enabled || ds.is_demo || running.has(ds.id)) continue;
    const due = (ds.last_collect_at ?? 0) + ds.interval_sec <= now;
    if (!due) continue;
    running.add(ds.id);
    void collectOne(s, ds.id, ds.engine).finally(() => running.delete(ds.id));
  }
}

export async function collectOne(s: Store, dsId: string, engine: string): Promise<void> {
  const ts = nowSec();
  try {
    const cfg = await getConnectionConfig(s, dsId);
    const connector = getConnector(engine);
    const result = await connector.collect(cfg);

    // Security: failed logins + admin-privilege drift (engines that support it)
    if (connector.securityAudit) {
      try {
        const audit = await connector.securityAudit(cfg);
        const { metrics } = await processSecurityAudit(s, dsId, ts, audit);
        result.metrics.push(...metrics);
      } catch {
        /* audit source unavailable — connectors degrade gracefully */
      }
    }
    // Security: first-time (user, host) login detection from live sessions
    try {
      const ds = await getDataSource(s, dsId);
      if (ds) await auditNewLogins(s, dsId, ds.created_at, await connector.sessions(cfg));
    } catch {
      /* sessions unavailable on this poll */
    }
    // Inventory: refresh every ~6h
    if (connector.inventory) {
      try {
        const inv = await s.get<{ collected_at: number }>(
          'SELECT collected_at FROM inventory_instances WHERE ds_id = ?', dsId,
        );
        if (!inv || ts - inv.collected_at > INVENTORY_INTERVAL_SEC) {
          await saveInventory(s, dsId, await connector.inventory(cfg));
        }
      } catch {
        /* inventory optional */
      }
    }

    await storeCollectResult(s, dsId, ts, result);
    await s.run(
      `UPDATE datasources SET last_collect_at = ?, last_status = 'ok', last_error = NULL WHERE id = ?`,
      ts, dsId,
    );
    await evaluateAlerts(s, dsId, ts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await s.run(
      `UPDATE datasources SET last_collect_at = ?, last_status = 'error', last_error = ? WHERE id = ?`,
      ts, msg.slice(0, 500), dsId,
    );
  }
}

export async function storeCollectResult(
  s: Store,
  dsId: string,
  ts: number,
  result: CollectResult,
): Promise<void> {
  for (const m of result.metrics) {
    if (!Number.isFinite(m.value)) continue;
    await s.run(
      'INSERT INTO metrics (ds_id, name, ts, value, dims) VALUES (?, ?, ?, ?, ?)',
      dsId, m.name, ts, m.value, m.dims ? JSON.stringify(m.dims) : null,
    );
  }
  for (const q of result.topQueries ?? []) {
    await s.run(
      `INSERT INTO query_stats (ds_id, ts, query_hash, query_text, db_name, exec_count, total_time_ms, avg_time_ms, rows_processed, wait_info)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      dsId, ts, q.queryHash, q.queryText, q.database,
      q.execCount, q.totalTimeMs, q.avgTimeMs, q.rowsProcessed, q.waitInfo ?? null,
    );
  }
  for (const f of result.findings ?? []) {
    const exists = await s.get(
      'SELECT id FROM advisor_findings WHERE ds_id = ? AND code = ? AND title = ? AND resolved = 0',
      dsId, f.code, f.title,
    );
    if (exists) continue;
    await s.run(
      `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      dsId, ts, f.severity, f.code, f.title, f.detail, f.recommendation,
    );
  }
  for (const c of result.capacity ?? []) {
    await s.run(
      'INSERT INTO metrics (ds_id, name, ts, value, dims) VALUES (?, ?, ?, ?, ?)',
      dsId, 'object_size_bytes', ts, c.sizeBytes,
      JSON.stringify({ object: c.object, kind: c.kind }),
    );
  }

  // Rich current-state grids: replace the previous snapshot for this source
  const snap = result.snapshots;
  if (snap?.agReplicaState) {
    await s.run('DELETE FROM ag_replica_state WHERE ds_id = ?', dsId);
    for (const r of snap.agReplicaState) {
      await s.run(
        `INSERT INTO ag_replica_state (ds_id, ag_name, replica, db_name, role, availability_mode, sync_state, log_send_queue_kb, redo_queue_kb, est_data_loss_sec, suspended, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        dsId, r.agName, r.replica, r.dbName, r.role, r.availabilityMode, r.syncState,
        r.logSendQueueKb, r.redoQueueKb, r.estDataLossSec, r.suspended ? 1 : 0, ts,
      );
    }
  }
  if (snap?.backupStatus) {
    await s.run('DELETE FROM backup_status WHERE ds_id = ?', dsId);
    for (const r of snap.backupStatus) {
      await s.run(
        `INSERT INTO backup_status (ds_id, db_name, recovery_model, last_full_ts, last_diff_ts, last_log_ts, full_age_hours, log_age_hours, chain_ok, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        dsId, r.dbName, r.recoveryModel, r.lastFullTs, r.lastDiffTs, r.lastLogTs,
        r.fullAgeHours, r.logAgeHours, r.chainOk ? 1 : 0, ts,
      );
    }
  }
  if (snap?.agentJobs) {
    await s.run('DELETE FROM agent_job_status WHERE ds_id = ?', dsId);
    for (const r of snap.agentJobs) {
      await s.run(
        `INSERT INTO agent_job_status (ds_id, job_name, enabled, last_run_ts, last_outcome, last_duration_sec, last_message, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        dsId, r.jobName, r.enabled ? 1 : 0, r.lastRunTs, r.lastOutcome, r.lastDurationSec, r.lastMessage, ts,
      );
    }
  }
}

/** Roll raw metrics into hourly aggregates and prune per retention policy. */
export async function runMaintenance(s: Store): Promise<void> {
  const cutoffRaw = nowSec() - RETENTION_RAW_DAYS * 86400;
  const cutoffRollup = nowSec() - RETENTION_ROLLUP_DAYS * 86400;
  const rollups = await s.all<{ ds_id: string; name: string; h: number; a: number; mx: number; mn: number; n: number }>(
    `SELECT ds_id, name, (ts / 3600) * 3600 AS h, AVG(value) AS a, MAX(value) AS mx, MIN(value) AS mn, COUNT(*) AS n
     FROM metrics WHERE dims IS NULL GROUP BY ds_id, name, (ts / 3600) * 3600`,
  );
  for (const r of rollups) {
    await s.upsert(
      'metrics_hourly',
      { ds_id: r.ds_id, name: r.name, hour_ts: r.h },
      { avg_value: r.a, max_value: r.mx, min_value: r.mn, samples: r.n },
    );
  }
  await s.run('DELETE FROM metrics WHERE ts < ?', cutoffRaw);
  await s.run('DELETE FROM metrics_hourly WHERE hour_ts < ?', cutoffRollup);
  await s.run('DELETE FROM query_stats WHERE ts < ?', cutoffRaw);
  await s.run(`DELETE FROM alert_events WHERE status = 'resolved' AND ts < ?`, cutoffRollup);
  // Proactive capacity: "disk full in ~N days" findings with add-X-GB advice
  await runDiskForecasts(s);
}
