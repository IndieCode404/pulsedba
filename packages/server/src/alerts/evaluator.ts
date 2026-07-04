import type { DatabaseSync } from 'node:sqlite';
import { nowSec } from '../db/index.js';
import { dispatchNotifications } from './notify.js';
import { defaultRunbook } from './runbooks.js';

export interface AlertRule {
  id: number;
  name: string;
  ds_id: string | null;
  metric: string;
  mode: 'threshold' | 'anomaly';
  op: '>' | '<' | '>=' | '<=';
  threshold: number | null;
  sigma: number;
  duration_sec: number;
  severity: string;
  channels: string[];
  enabled: boolean;
  runbook: string | null;
}

export function listRules(db: DatabaseSync, dsId?: string): AlertRule[] {
  const rows = (
    dsId
      ? db.prepare('SELECT * FROM alert_rules WHERE enabled = 1 AND (ds_id IS NULL OR ds_id = ?)').all(dsId)
      : db.prepare('SELECT * FROM alert_rules').all()
  ) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    ds_id: r.ds_id === null ? null : String(r.ds_id),
    metric: String(r.metric),
    mode: (r.mode === 'anomaly' ? 'anomaly' : 'threshold') as 'threshold' | 'anomaly',
    op: String(r.op) as AlertRule['op'],
    threshold: r.threshold === null ? null : Number(r.threshold),
    sigma: Number(r.sigma ?? 3),
    duration_sec: Number(r.duration_sec ?? 0),
    severity: String(r.severity),
    channels: JSON.parse(String(r.channels ?? '[]')) as string[],
    enabled: Number(r.enabled) === 1,
    runbook: r.runbook === null ? null : String(r.runbook),
  }));
}

function compare(value: number, op: AlertRule['op'], threshold: number): boolean {
  switch (op) {
    case '>': return value > threshold;
    case '<': return value < threshold;
    case '>=': return value >= threshold;
    case '<=': return value <= threshold;
  }
}

/**
 * Anomaly baseline: rolling mean ± k·σ over the trailing 7 days of the same
 * metric (excluding the newest sample). Returns null when history is too thin
 * to judge (fewer than 30 samples) — no alert in that case.
 */
export function anomalyBounds(
  db: DatabaseSync,
  dsId: string,
  metric: string,
  sigma: number,
  beforeTs: number,
): { lower: number; upper: number } | null {
  const r = db
    .prepare(
      `SELECT AVG(value) AS mean, COUNT(*) AS n,
              AVG(value * value) - AVG(value) * AVG(value) AS variance
       FROM metrics
       WHERE ds_id = ? AND name = ? AND dims IS NULL AND ts >= ? AND ts < ?`,
    )
    .get(dsId, metric, beforeTs - 7 * 86400, beforeTs) as {
    mean: number | null;
    n: number;
    variance: number | null;
  };
  if (!r || r.n < 30 || r.mean === null) return null;
  const sd = Math.sqrt(Math.max(0, r.variance ?? 0));
  return { lower: r.mean - sigma * sd, upper: r.mean + sigma * sd };
}

/** Evaluate all rules applying to a data source after a collection at `ts`. */
export function evaluateAlerts(db: DatabaseSync, dsId: string, ts: number): void {
  for (const rule of listRules(db, dsId)) {
    const latest = db
      .prepare(
        `SELECT value FROM metrics WHERE ds_id = ? AND name = ? AND dims IS NULL
         ORDER BY ts DESC LIMIT 1`,
      )
      .get(dsId, rule.metric) as { value: number } | undefined;
    if (!latest) continue;

    let breach = false;
    let message = '';
    if (rule.mode === 'threshold' && rule.threshold !== null) {
      breach = compare(latest.value, rule.op, rule.threshold);
      message = `${rule.metric} = ${round(latest.value)} (${rule.op} ${rule.threshold})`;
    } else if (rule.mode === 'anomaly') {
      const bounds = anomalyBounds(db, dsId, rule.metric, rule.sigma, ts);
      if (bounds) {
        breach = latest.value > bounds.upper || latest.value < bounds.lower;
        message = `${rule.metric} = ${round(latest.value)} outside baseline [${round(bounds.lower)}, ${round(bounds.upper)}] (±${rule.sigma}σ)`;
      }
    }

    // duration gate: value must have breached for the whole window
    if (breach && rule.duration_sec > 0 && rule.mode === 'threshold' && rule.threshold !== null) {
      const th = rule.threshold;
      const window = db
        .prepare(
          `SELECT MIN(CASE WHEN ${opSql(rule.op)} THEN 1 ELSE 0 END) AS all_breach
           FROM metrics WHERE ds_id = ? AND name = ? AND dims IS NULL AND ts >= ?`,
        )
        .get(th, dsId, rule.metric, ts - rule.duration_sec) as { all_breach: number | null };
      breach = window.all_breach === 1;
    }

    const open = db
      .prepare(`SELECT id FROM alert_events WHERE rule_id = ? AND ds_id = ? AND status = 'open'`)
      .get(rule.id, dsId) as { id: number } | undefined;

    if (breach && !open) {
      db.prepare(
        `INSERT INTO alert_events (rule_id, ds_id, ts, status, value, message) VALUES (?, ?, ?, 'open', ?, ?)`,
      ).run(rule.id, dsId, ts, latest.value, `${rule.name}: ${message}`);
      void dispatchNotifications(db, {
        rule,
        dsId,
        value: latest.value,
        message: `${rule.name}: ${message}`,
        runbook: rule.runbook ?? defaultRunbook(rule.metric),
      });
    } else if (!breach && open) {
      db.prepare(
        `UPDATE alert_events SET status = 'resolved', resolved_ts = ? WHERE id = ?`,
      ).run(nowSec(), open.id);
    }
  }
}

function opSql(op: AlertRule['op']): string {
  // interpolates only a fixed, validated operator; threshold is bound as a parameter
  return `value ${op} ?`;
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Sensible starter rules; each is added once by name so upgrades gain new defaults. */
export function seedDefaultRules(db: DatabaseSync): void {
  const exists = db.prepare('SELECT 1 FROM alert_rules WHERE name = ?');
  const ins = db.prepare(
    `INSERT INTO alert_rules (name, ds_id, metric, mode, op, threshold, sigma, duration_sec, severity, channels, enabled)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, '["ui"]', 1)`,
  );
  const seed = (
    name: string, metric: string, mode: string, op: string,
    threshold: number | null, sigma: number, duration: number, severity: string,
  ) => { if (!exists.get(name)) ins.run(name, metric, mode, op, threshold, sigma, duration, severity); };

  seed('High CPU', 'cpu_percent', 'threshold', '>', 90, 3, 300, 'warning');
  seed('Disk almost full', 'disk_used_pct', 'threshold', '>', 85, 3, 0, 'critical');
  seed('Connection saturation', 'connections_pct', 'threshold', '>', 90, 3, 0, 'warning');
  seed('Replication lag', 'replication_lag_sec', 'threshold', '>', 60, 3, 0, 'critical');
  seed('Blocked sessions', 'blocked_sessions', 'threshold', '>', 5, 3, 120, 'warning');
  seed('Cache hit anomaly', 'cache_hit_ratio', 'anomaly', '<', null, 3, 0, 'info');
  seed('Failed login spike', 'failed_logins', 'threshold', '>=', 5, 3, 0, 'warning');
}
