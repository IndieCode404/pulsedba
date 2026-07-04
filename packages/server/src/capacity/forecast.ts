import type { DatabaseSync } from 'node:sqlite';
import { nowSec } from '../db/index.js';
import { linearForecast, type DailyTotal } from '../cost/forecast.js';

/**
 * Proactive disk forecasting: fits a linear trend on each disk/tablespace
 * usage metric and produces "days until full" findings, including a concrete
 * "add X GB" recommendation sized for ~6 months of growth headroom.
 */
const DISK_METRICS = ['disk_used_pct', 'tablespace_used_pct', 'bucket_quota_used_pct'];
const HEADROOM_DAYS = 180; // recommend capacity for ~6 months of growth
const WARN_DAYS = 30;
const CRIT_DAYS = 10;

interface SeriesKey {
  metric: string;
  dims: string | null; // e.g. {"tablespace":"USERS"} — one forecast per dimension
}

function dailyAverages(
  db: DatabaseSync,
  dsId: string,
  key: SeriesKey,
  sinceDays: number,
): DailyTotal[] {
  const since = nowSec() - sinceDays * 86400;
  const rows = (
    key.dims === null
      ? db.prepare(
          `SELECT (ts / 86400) * 86400 AS day, AVG(value) AS v FROM metrics
           WHERE ds_id = ? AND name = ? AND dims IS NULL AND ts >= ?
           GROUP BY day ORDER BY day`,
        ).all(dsId, key.metric, since)
      : db.prepare(
          `SELECT (ts / 86400) * 86400 AS day, AVG(value) AS v FROM metrics
           WHERE ds_id = ? AND name = ? AND dims = ? AND ts >= ?
           GROUP BY day ORDER BY day`,
        ).all(dsId, key.metric, key.dims, since)
  ) as { day: number; v: number }[];
  return rows.map((r) => ({ dayTs: r.day, amount: r.v }));
}

/** Latest absolute size (bytes) we can associate with a usage-percent series, if any. */
function knownTotalBytes(db: DatabaseSync, dsId: string, key: SeriesKey): number | null {
  if (key.dims) {
    // tablespace/bucket: capacity rows store total size with matching object name
    const d = JSON.parse(key.dims) as Record<string, string>;
    const object = d.tablespace ?? d.bucket ?? d.instance ?? null;
    if (object) {
      const r = db.prepare(
        `SELECT value FROM metrics WHERE ds_id = ? AND name = 'object_size_bytes'
         AND dims LIKE '%' || ? || '%' ORDER BY ts DESC LIMIT 1`,
      ).get(dsId, `"object":"${object}"`) as { value: number } | undefined;
      return r?.value ?? null;
    }
    return null;
  }
  // whole-instance disk_used_pct: estimate total from db_size when both exist
  const size = db.prepare(
    `SELECT value FROM metrics WHERE ds_id = ? AND name = 'db_size_bytes' ORDER BY ts DESC LIMIT 1`,
  ).get(dsId) as { value: number } | undefined;
  const pct = db.prepare(
    `SELECT value FROM metrics WHERE ds_id = ? AND name = 'disk_used_pct' AND dims IS NULL ORDER BY ts DESC LIMIT 1`,
  ).get(dsId) as { value: number } | undefined;
  if (size && pct && pct.value > 1) return size.value / (pct.value / 100);
  return null;
}

export interface DiskForecast {
  dsId: string;
  metric: string;
  object: string | null;
  currentPct: number;
  growthPctPerDay: number;
  daysUntilFull: number;
  recommendedAddBytes: number | null;
  recommendedAddPct: number;
}

export function computeDiskForecasts(db: DatabaseSync, dsId: string): DiskForecast[] {
  const out: DiskForecast[] = [];
  for (const metric of DISK_METRICS) {
    const dimRows = db.prepare(
      `SELECT DISTINCT dims FROM metrics WHERE ds_id = ? AND name = ?`,
    ).all(dsId, metric) as { dims: string | null }[];
    for (const { dims } of dimRows) {
      const series = dailyAverages(db, dsId, { metric, dims }, 21);
      if (series.length < 5) continue; // need history to trust a trend
      const current = series[series.length - 1].amount;
      const { slopePerDay } = linearForecast(series, 1);
      if (slopePerDay <= 0.01 || current >= 100) continue; // flat/shrinking or already handled by threshold alerts
      const daysUntilFull = (100 - current) / slopePerDay;
      if (daysUntilFull > 120) continue; // far out — not actionable yet
      const totalBytes = knownTotalBytes(db, dsId, { metric, dims });
      const addPct = Math.ceil(slopePerDay * HEADROOM_DAYS);
      out.push({
        dsId,
        metric,
        object: dims ? Object.values(JSON.parse(dims) as Record<string, string>)[0] : null,
        currentPct: Math.round(current * 10) / 10,
        growthPctPerDay: Math.round(slopePerDay * 100) / 100,
        daysUntilFull: Math.round(daysUntilFull),
        recommendedAddBytes: totalBytes ? Math.ceil((totalBytes * addPct) / 100) : null,
        recommendedAddPct: addPct,
      });
    }
  }
  return out;
}

function fmtGb(bytes: number): string {
  return bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : `${Math.ceil(bytes / 1e9)} GB`;
}

/** Insert/update advisor findings for at-risk disks. Returns findings created. */
export function diskForecastFindings(db: DatabaseSync, dsId: string): number {
  const forecasts = computeDiskForecasts(db, dsId);
  let created = 0;
  const exists = db.prepare(
    `SELECT id FROM advisor_findings WHERE ds_id = ? AND code = ? AND title = ? AND resolved = 0`,
  );
  const ins = db.prepare(
    `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const f of forecasts) {
    const scope = f.object ? `${f.object}` : 'storage';
    const severity = f.daysUntilFull <= CRIT_DAYS ? 'critical' : f.daysUntilFull <= WARN_DAYS ? 'warning' : 'info';
    const title = `${scope}: full in ~${f.daysUntilFull} days at current growth`;
    if (exists.get(dsId, 'capacity.disk.forecast', title)) continue;
    const add = f.recommendedAddBytes
      ? `Add at least ${fmtGb(f.recommendedAddBytes)} (+${f.recommendedAddPct}%)`
      : `Add at least +${f.recommendedAddPct}% capacity`;
    ins.run(
      dsId,
      nowSec(),
      severity,
      'capacity.disk.forecast',
      title,
      `${scope} is at ${f.currentPct}% and growing ~${f.growthPctPerDay}%/day (21-day linear trend).`,
      `${add} to secure ~6 months of headroom — or free space (archives, old backups, logs) and re-check the trend. Acting now avoids an emergency resize at ${severity === 'critical' ? 'any moment' : '100%'}.`,
    );
    created++;
  }
  return created;
}

/** Run forecasting for every data source (called from scheduled maintenance). */
export function runDiskForecasts(db: DatabaseSync): number {
  const ids = (db.prepare('SELECT id FROM datasources').all() as { id: string }[]).map((r) => r.id);
  let n = 0;
  for (const id of ids) n += diskForecastFindings(db, id);
  return n;
}
