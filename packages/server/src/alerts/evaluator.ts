import { nowSec } from '../db/index.js';
import type { Store } from '../db/store.js';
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

export async function listRules(s: Store, dsId?: string): Promise<AlertRule[]> {
  const rows = dsId
    ? await s.all('SELECT * FROM alert_rules WHERE enabled = 1 AND (ds_id IS NULL OR ds_id = ?)', dsId)
    : await s.all('SELECT * FROM alert_rules');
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
    runbook: r.runbook === null || r.runbook === undefined ? null : String(r.runbook),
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
 * metric. Returns null when history is too thin to judge (< 30 samples).
 */
export async function anomalyBounds(
  s: Store,
  dsId: string,
  metric: string,
  sigma: number,
  beforeTs: number,
): Promise<{ lower: number; upper: number } | null> {
  const r = await s.get<{ mean: number | null; n: number; variance: number | null }>(
    `SELECT AVG(value) AS mean, COUNT(*) AS n,
            AVG(value * value) - AVG(value) * AVG(value) AS variance
     FROM metrics
     WHERE ds_id = ? AND name = ? AND dims IS NULL AND ts >= ? AND ts < ?`,
    dsId, metric, beforeTs - 7 * 86400, beforeTs,
  );
  if (!r || r.n < 30 || r.mean === null) return null;
  const sd = Math.sqrt(Math.max(0, r.variance ?? 0));
  return { lower: r.mean - sigma * sd, upper: r.mean + sigma * sd };
}

/** Evaluate all rules applying to a data source after a collection at `ts`. */
export async function evaluateAlerts(s: Store, dsId: string, ts: number): Promise<void> {
  for (const rule of await listRules(s, dsId)) {
    const latest = await s.get<{ value: number }>(
      `SELECT value FROM metrics WHERE ds_id = ? AND name = ? AND dims IS NULL
       ORDER BY ts DESC LIMIT 1`,
      dsId, rule.metric,
    );
    if (!latest) continue;

    let breach = false;
    let message = '';
    if (rule.mode === 'threshold' && rule.threshold !== null) {
      breach = compare(latest.value, rule.op, rule.threshold);
      message = `${rule.metric} = ${round(latest.value)} (${rule.op} ${rule.threshold})`;
    } else if (rule.mode === 'anomaly') {
      const bounds = await anomalyBounds(s, dsId, rule.metric, rule.sigma, ts);
      if (bounds) {
        breach = latest.value > bounds.upper || latest.value < bounds.lower;
        message = `${rule.metric} = ${round(latest.value)} outside baseline [${round(bounds.lower)}, ${round(bounds.upper)}] (±${rule.sigma}σ)`;
      }
    }

    // duration gate: value must have breached for the whole window
    if (breach && rule.duration_sec > 0 && rule.mode === 'threshold' && rule.threshold !== null) {
      const window = await s.get<{ all_breach: number | null }>(
        `SELECT MIN(CASE WHEN value ${rule.op} ? THEN 1 ELSE 0 END) AS all_breach
         FROM metrics WHERE ds_id = ? AND name = ? AND dims IS NULL AND ts >= ?`,
        rule.threshold, dsId, rule.metric, ts - rule.duration_sec,
      );
      breach = window?.all_breach === 1;
    }

    const open = await s.get<{ id: number }>(
      `SELECT id FROM alert_events WHERE rule_id = ? AND ds_id = ? AND status = 'open'`,
      rule.id, dsId,
    );

    if (breach && !open) {
      await s.run(
        `INSERT INTO alert_events (rule_id, ds_id, ts, status, value, message) VALUES (?, ?, ?, 'open', ?, ?)`,
        rule.id, dsId, ts, latest.value, `${rule.name}: ${message}`,
      );
      void dispatchNotifications(s, {
        rule,
        dsId,
        value: latest.value,
        message: `${rule.name}: ${message}`,
        runbook: rule.runbook ?? defaultRunbook(rule.metric),
      });
    } else if (!breach && open) {
      await s.run(`UPDATE alert_events SET status = 'resolved', resolved_ts = ? WHERE id = ?`, nowSec(), open.id);
    }
  }
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Sensible starter rules; each is added once by name so upgrades gain new defaults. */
export async function seedDefaultRules(s: Store): Promise<void> {
  const seed = async (
    name: string, metric: string, mode: string, op: string,
    threshold: number | null, sigma: number, duration: number, severity: string,
  ) => {
    const exists = await s.get('SELECT 1 AS x FROM alert_rules WHERE name = ?', name);
    if (exists) return;
    await s.run(
      `INSERT INTO alert_rules (name, ds_id, metric, mode, op, threshold, sigma, duration_sec, severity, channels, enabled)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, '["ui"]', 1)`,
      name, metric, mode, op, threshold, sigma, duration, severity,
    );
  };
  await seed('High CPU', 'cpu_percent', 'threshold', '>', 90, 3, 300, 'warning');
  await seed('Disk almost full', 'disk_used_pct', 'threshold', '>', 85, 3, 0, 'critical');
  await seed('Connection saturation', 'connections_pct', 'threshold', '>', 90, 3, 0, 'warning');
  await seed('Replication lag', 'replication_lag_sec', 'threshold', '>', 60, 3, 0, 'critical');
  await seed('Blocked sessions', 'blocked_sessions', 'threshold', '>', 5, 3, 120, 'warning');
  await seed('Cache hit anomaly', 'cache_hit_ratio', 'anomaly', '<', null, 3, 0, 'info');
  await seed('Failed login spike', 'failed_logins', 'threshold', '>=', 5, 3, 0, 'warning');
  await seed('AG data at risk', 'ag_estimated_data_loss_sec', 'threshold', '>', 30, 3, 0, 'critical');
  await seed('Backup overdue', 'backup_age_hours', 'threshold', '>', 36, 3, 0, 'warning');
  await seed('Agent job failures', 'agent_job_failures', 'threshold', '>=', 1, 3, 0, 'warning');
  await seed('Suspect pages (corruption)', 'suspect_pages', 'threshold', '>=', 1, 3, 0, 'critical');
}
