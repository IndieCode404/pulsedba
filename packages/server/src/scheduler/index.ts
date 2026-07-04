import type { DatabaseSync } from 'node:sqlite';
import { nowSec } from '../db/index.js';
import { getConnector } from '../connectors/registry.js';
import type { CollectResult } from '../connectors/types.js';
import { getConnectionConfig, listDataSources } from '../datasources/store.js';
import { evaluateAlerts } from '../alerts/evaluator.js';
import { RETENTION_RAW_DAYS, RETENTION_ROLLUP_DAYS } from '../config.js';
import { auditNewLogins, processSecurityAudit } from '../security/audit.js';
import { runDiskForecasts } from '../capacity/forecast.js';
import { getDataSource } from '../datasources/store.js';

/**
 * Polling scheduler: one timer tick per second; each enabled data source is
 * collected when its interval elapses. Collections run concurrently across
 * sources but never overlap for the same source (lightweight on targets).
 */
const running = new Set<string>();
let timer: NodeJS.Timeout | null = null;

export function startScheduler(db: DatabaseSync): void {
  if (timer) return;
  timer = setInterval(() => void tick(db), 1000);
  timer.unref();
  // hourly maintenance
  const maint = setInterval(() => runMaintenance(db), 3600_000);
  maint.unref();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

async function tick(db: DatabaseSync): Promise<void> {
  const now = nowSec();
  for (const ds of listDataSources(db)) {
    if (!ds.enabled || ds.is_demo || running.has(ds.id)) continue;
    const due = (ds.last_collect_at ?? 0) + ds.interval_sec <= now;
    if (!due) continue;
    running.add(ds.id);
    void collectOne(db, ds.id, ds.engine).finally(() => running.delete(ds.id));
  }
}

export async function collectOne(db: DatabaseSync, dsId: string, engine: string): Promise<void> {
  const ts = nowSec();
  try {
    const cfg = getConnectionConfig(db, dsId);
    const connector = getConnector(engine);
    const result = await connector.collect(cfg);

    // Security: failed logins + admin-privilege drift (engines that support it)
    if (connector.securityAudit) {
      try {
        const audit = await connector.securityAudit(cfg);
        const { metrics } = processSecurityAudit(db, dsId, ts, audit);
        result.metrics.push(...metrics);
      } catch {
        /* audit source unavailable — connectors degrade gracefully */
      }
    }
    // Security: first-time (user, host) login detection from live sessions
    try {
      const ds = getDataSource(db, dsId);
      if (ds) auditNewLogins(db, dsId, ds.created_at, await connector.sessions(cfg));
    } catch {
      /* sessions unavailable on this poll */
    }

    storeCollectResult(db, dsId, ts, result);
    db.prepare(
      `UPDATE datasources SET last_collect_at = ?, last_status = 'ok', last_error = NULL WHERE id = ?`,
    ).run(ts, dsId);
    evaluateAlerts(db, dsId, ts);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    db.prepare(
      `UPDATE datasources SET last_collect_at = ?, last_status = 'error', last_error = ? WHERE id = ?`,
    ).run(ts, msg.slice(0, 500), dsId);
  }
}

export function storeCollectResult(
  db: DatabaseSync,
  dsId: string,
  ts: number,
  result: CollectResult,
): void {
  const insMetric = db.prepare(
    'INSERT INTO metrics (ds_id, name, ts, value, dims) VALUES (?, ?, ?, ?, ?)',
  );
  for (const m of result.metrics) {
    if (!Number.isFinite(m.value)) continue;
    insMetric.run(dsId, m.name, ts, m.value, m.dims ? JSON.stringify(m.dims) : null);
  }
  if (result.topQueries?.length) {
    const ins = db.prepare(
      `INSERT INTO query_stats (ds_id, ts, query_hash, query_text, db_name, exec_count, total_time_ms, avg_time_ms, rows_processed, wait_info)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const q of result.topQueries) {
      ins.run(
        dsId, ts, q.queryHash, q.queryText, q.database,
        q.execCount, q.totalTimeMs, q.avgTimeMs, q.rowsProcessed, q.waitInfo ?? null,
      );
    }
  }
  if (result.findings?.length) {
    const ins = db.prepare(
      `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    // De-duplicate: keep one open finding per (ds, code, title)
    const exists = db.prepare(
      `SELECT id FROM advisor_findings WHERE ds_id = ? AND code = ? AND title = ? AND resolved = 0`,
    );
    for (const f of result.findings) {
      if (exists.get(dsId, f.code, f.title)) continue;
      ins.run(dsId, ts, f.severity, f.code, f.title, f.detail, f.recommendation);
    }
  }
  if (result.capacity?.length) {
    const ins = db.prepare(
      'INSERT INTO metrics (ds_id, name, ts, value, dims) VALUES (?, ?, ?, ?, ?)',
    );
    for (const c of result.capacity) {
      ins.run(dsId, 'object_size_bytes', ts, c.sizeBytes,
        JSON.stringify({ object: c.object, kind: c.kind }));
    }
  }
}

/** Roll raw metrics into hourly aggregates and prune per retention policy. */
export function runMaintenance(db: DatabaseSync): void {
  const cutoffRaw = nowSec() - RETENTION_RAW_DAYS * 86400;
  const cutoffRollup = nowSec() - RETENTION_ROLLUP_DAYS * 86400;
  db.exec(`
    INSERT OR REPLACE INTO metrics_hourly (ds_id, name, hour_ts, avg_value, max_value, min_value, samples)
    SELECT ds_id, name, (ts / 3600) * 3600, AVG(value), MAX(value), MIN(value), COUNT(*)
    FROM metrics WHERE dims IS NULL
    GROUP BY ds_id, name, (ts / 3600) * 3600;
  `);
  db.prepare('DELETE FROM metrics WHERE ts < ?').run(cutoffRaw);
  db.prepare('DELETE FROM metrics_hourly WHERE hour_ts < ?').run(cutoffRollup);
  db.prepare('DELETE FROM query_stats WHERE ts < ?').run(cutoffRaw);
  db.prepare("DELETE FROM alert_events WHERE status = 'resolved' AND ts < ?").run(cutoffRollup);
  // Proactive capacity: "disk full in ~N days" findings with add-X-GB advice
  runDiskForecasts(db);
}
