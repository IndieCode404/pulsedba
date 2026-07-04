import type { DatabaseSync } from 'node:sqlite';
import { GetCostAndUsageCommand, CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { insertCostRecords, type CostRecord } from './importers.js';
import { projectMonthEnd, type DailyTotal } from './forecast.js';

/** Daily spend totals, optionally filtered by provider. */
export function dailyTotals(db: DatabaseSync, provider?: string, sinceDays = 90): DailyTotal[] {
  const since = Math.floor(Date.now() / 1000) - sinceDays * 86400;
  const rows = (
    provider
      ? db.prepare(
          `SELECT (period_start / 86400) * 86400 AS day, SUM(amount) AS amt
           FROM cost_records WHERE provider = ? AND period_start >= ? GROUP BY day ORDER BY day`,
        ).all(provider, since)
      : db.prepare(
          `SELECT (period_start / 86400) * 86400 AS day, SUM(amount) AS amt
           FROM cost_records WHERE period_start >= ? GROUP BY day ORDER BY day`,
        ).all(since)
  ) as { day: number; amt: number }[];
  return rows.map((r) => ({ dayTs: r.day, amount: r.amt }));
}

export interface CostSummary {
  monthToDate: number;
  projectedTotal: number;
  lastMonth: number;
  momDeltaPct: number | null;
  byProvider: { provider: string; amount: number }[];
  byService: { provider: string; service: string; amount: number }[];
  budgets: { id: number; name: string; provider: string | null; monthly_limit: number; spent: number; projected: number }[];
}

export function costSummary(db: DatabaseSync, now = new Date()): CostSummary {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const prevStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) / 1000;

  const proj = projectMonthEnd(dailyTotals(db), now);
  const lastMonth = (db.prepare(
    'SELECT COALESCE(SUM(amount),0) AS s FROM cost_records WHERE period_start >= ? AND period_start < ?',
  ).get(prevStart, monthStart) as { s: number }).s;

  const byProvider = db.prepare(
    `SELECT provider, SUM(amount) AS amount FROM cost_records
     WHERE period_start >= ? GROUP BY provider ORDER BY amount DESC`,
  ).all(monthStart) as { provider: string; amount: number }[];

  const byService = db.prepare(
    `SELECT provider, service, SUM(amount) AS amount FROM cost_records
     WHERE period_start >= ? GROUP BY provider, service ORDER BY amount DESC LIMIT 25`,
  ).all(monthStart) as { provider: string; service: string; amount: number }[];

  const budgets = (db.prepare('SELECT * FROM budgets').all() as {
    id: number; name: string; provider: string | null; monthly_limit: number;
  }[]).map((b) => {
    const spent = (db.prepare(
      b.provider
        ? 'SELECT COALESCE(SUM(amount),0) AS s FROM cost_records WHERE period_start >= ? AND provider = ?'
        : 'SELECT COALESCE(SUM(amount),0) AS s FROM cost_records WHERE period_start >= ?',
    ).get(...(b.provider ? [monthStart, b.provider] : [monthStart])) as { s: number }).s;
    const p = b.provider ? projectMonthEnd(dailyTotals(db, b.provider), now).projectedTotal : proj.projectedTotal;
    return { ...b, spent, projected: p };
  });

  return {
    monthToDate: proj.monthToDate,
    projectedTotal: proj.projectedTotal,
    lastMonth,
    momDeltaPct: lastMonth > 0 ? ((proj.monthToDate - lastMonth) / lastMonth) * 100 : null,
    byProvider,
    byService,
    budgets,
  };
}

export interface CostInsight {
  severity: 'info' | 'warning';
  title: string;
  detail: string;
  estimatedMonthlySavings: number | null;
}

/**
 * Performance↔cost linkage: join monitored data sources' utilization with
 * cost records to flag money going to idle or oversized resources.
 */
export function costInsights(db: DatabaseSync): CostInsight[] {
  const insights: CostInsight[] = [];
  const monthStart = (() => { const n = new Date(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1) / 1000; })();

  // Idle/oversized: average CPU < 15% over 7 days on a source we can price
  const sources = db.prepare(
    `SELECT d.id, d.name, d.engine, AVG(m.value) AS avg_cpu
     FROM datasources d JOIN metrics m ON m.ds_id = d.id AND m.name = 'cpu_percent'
     WHERE m.ts >= ? GROUP BY d.id HAVING COUNT(*) >= 24`,
  ).all(Math.floor(Date.now() / 1000) - 7 * 86400) as { id: string; name: string; engine: string; avg_cpu: number }[];

  for (const s of sources) {
    if (s.avg_cpu < 15) {
      const spend = (db.prepare(
        `SELECT COALESCE(SUM(amount),0) AS s FROM cost_records
         WHERE period_start >= ? AND (resource LIKE '%' || ? || '%' OR service LIKE '%' || ? || '%')`,
      ).get(monthStart, s.name, s.engine) as { s: number }).s;
      insights.push({
        severity: 'warning',
        title: `${s.name} averages ${s.avg_cpu.toFixed(1)}% CPU over 7 days`,
        detail: spend > 0
          ? `This instance appears oversized or idle and is linked to ~$${spend.toFixed(2)} of month-to-date spend.`
          : 'This instance appears oversized or idle. Consider downsizing.',
        estimatedMonthlySavings: spend > 0 ? spend * 0.4 : null,
      });
    }
  }

  // Fast-growing services (>50% MoM)
  const growth = db.prepare(
    `SELECT provider, service,
       SUM(CASE WHEN period_start >= ? THEN amount ELSE 0 END) AS cur,
       SUM(CASE WHEN period_start < ? THEN amount ELSE 0 END) AS prev
     FROM cost_records WHERE period_start >= ?
     GROUP BY provider, service HAVING prev > 10 AND cur > prev * 1.5
     ORDER BY cur - prev DESC LIMIT 10`,
  ).all(monthStart, monthStart,
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1) / 1000,
  ) as { provider: string; service: string; cur: number; prev: number }[];
  for (const g of growth) {
    insights.push({
      severity: 'warning',
      title: `${g.provider}/${g.service} spend up ${(((g.cur - g.prev) / g.prev) * 100).toFixed(0)}% vs last month`,
      detail: `$${g.prev.toFixed(2)} → $${g.cur.toFixed(2)} month-to-date. Verify this growth is expected.`,
      estimatedMonthlySavings: null,
    });
  }
  return insights;
}

/**
 * Optional AWS Cost Explorer API pull (user-initiated, read-only key).
 * The only outbound call is to AWS's billing API with the user's own account.
 */
export async function pullAwsCostExplorer(
  db: DatabaseSync,
  cfg: { accessKeyId: string; secretAccessKey: string; region?: string; days?: number },
): Promise<number> {
  const ce = new CostExplorerClient({
    region: cfg.region ?? 'us-east-1',
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
  const days = cfg.days ?? 30;
  const end = new Date();
  const start = new Date(end.getTime() - days * 86400_000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const r = await ce.send(
    new GetCostAndUsageCommand({
      TimePeriod: { Start: fmt(start), End: fmt(end) },
      Granularity: 'DAILY',
      Metrics: ['UnblendedCost'],
      GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
    }),
  );
  const records: CostRecord[] = [];
  for (const day of r.ResultsByTime ?? []) {
    const dayStart = new Date(`${day.TimePeriod?.Start}T00:00:00Z`).getTime() / 1000;
    for (const g of day.Groups ?? []) {
      records.push({
        provider: 'aws',
        service: g.Keys?.[0] ?? 'unknown',
        resource: null, environment: null, tag: null,
        periodStart: dayStart, periodEnd: dayStart + 86400,
        amount: parseFloat(g.Metrics?.UnblendedCost?.Amount ?? '0'),
        currency: g.Metrics?.UnblendedCost?.Unit ?? 'USD',
        usageQty: null, usageUnit: null, meta: null,
      });
    }
  }
  // replace overlapping API-sourced rows to keep idempotent pulls
  db.prepare(`DELETE FROM cost_records WHERE provider = 'aws' AND resource IS NULL AND meta IS NULL AND period_start >= ?`)
    .run(new Date(`${fmt(start)}T00:00:00Z`).getTime() / 1000);
  return insertCostRecords(db, records);
}
