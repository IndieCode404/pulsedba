import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { nowSec } from '../db/index.js';
import { listConnectors, getConnector } from '../connectors/registry.js';
import {
  createDataSource, deleteDataSource, getConnectionConfig, getDataSource,
  listDataSources, updateDataSource,
} from '../datasources/store.js';
import { collectOne } from '../scheduler/index.js';
import { listRules } from '../alerts/evaluator.js';
import { defaultRunbook } from '../alerts/runbooks.js';
import { parseCostCsv, insertCostRecords } from '../cost/importers.js';
import { costSummary, costInsights, dailyTotals, pullAwsCostExplorer } from '../cost/insights.js';
import { seedDemo, removeDemo, isDemoSeeded } from '../demo/generator.js';

type Body = Record<string, unknown>;

export function registerRoutes(app: FastifyInstance, db: DatabaseSync): void {
  // ---- Connectors (wizard metadata) ----
  app.get('/api/connectors', () =>
    listConnectors().map((c) => c.meta),
  );

  app.post('/api/connectors/:id/test', async (req) => {
    const { id } = req.params as { id: string };
    return getConnector(id).testConnection(req.body as Body);
  });

  app.post('/api/connectors/:id/create-monitoring-user', async (req) => {
    const { id } = req.params as { id: string };
    const c = getConnector(id);
    if (!c.createMonitoringUser) {
      return { ok: false, message: 'This connector does not support automated user creation. Use the provided script.' };
    }
    const b = req.body as { admin: Body; username: string; password: string };
    // Admin credentials are used once, in memory, and never persisted.
    return c.createMonitoringUser(b.admin, b.username, b.password);
  });

  // ---- Data sources ----
  app.get('/api/datasources', () => listDataSources(db));

  app.post('/api/datasources', async (req, reply) => {
    const b = req.body as Body;
    try {
      const ds = createDataSource(db, b as Parameters<typeof createDataSource>[1]);
      reply.code(201);
      return ds;
    } catch (e) {
      reply.code(400);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.patch('/api/datasources/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = updateDataSource(db, id, req.body as Body);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    return ds;
  });

  app.delete('/api/datasources/:id', async (req, reply) => {
    deleteDataSource(db, (req.params as { id: string }).id);
    return reply.code(204).send();
  });

  app.post('/api/datasources/:id/collect-now', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = getDataSource(db, id);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    if (ds.is_demo) return { ok: true, message: 'demo source (static data)' };
    await collectOne(db, ds.id, ds.engine);
    return getDataSource(db, id);
  });

  app.get('/api/datasources/:id/sessions', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = getDataSource(db, id);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    if (ds.is_demo) return demoSessions();
    try {
      return await getConnector(ds.engine).sessions(getConnectionConfig(db, id));
    } catch (e) {
      reply.code(502);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ---- Metrics ----
  app.get('/api/metrics', (req) => {
    const q = req.query as { ds_id?: string; name?: string; from?: string; to?: string; dims?: string };
    const from = Number(q.from ?? nowSec() - 24 * 3600);
    const to = Number(q.to ?? nowSec());
    if (!q.name) return { error: 'name required' };
    const params: unknown[] = [q.name, from, to];
    let where = 'name = ? AND ts >= ? AND ts <= ?';
    if (q.ds_id) { where += ' AND ds_id = ?'; params.push(q.ds_id); }
    where += q.dims === 'true' ? ' AND dims IS NOT NULL' : ' AND dims IS NULL';
    return db.prepare(
      `SELECT ds_id, ts, value, dims FROM metrics WHERE ${where} ORDER BY ts`,
    ).all(...(params as [string, number, number]));
  });

  app.get('/api/metrics/names', (req) => {
    const q = req.query as { ds_id?: string };
    return (q.ds_id
      ? db.prepare('SELECT DISTINCT name FROM metrics WHERE ds_id = ? ORDER BY name').all(q.ds_id)
      : db.prepare('SELECT DISTINCT name FROM metrics ORDER BY name').all()
    ) as { name: string }[];
  });

  app.get('/api/overview', () => {
    const sources = listDataSources(db);
    const openAlerts = db.prepare(
      `SELECT COUNT(*) AS n FROM alert_events WHERE status = 'open'`,
    ).get() as { n: number };
    const openFindings = db.prepare(
      `SELECT severity, COUNT(*) AS n FROM advisor_findings WHERE resolved = 0 GROUP BY severity`,
    ).all() as { severity: string; n: number }[];
    const latest = db.prepare(
      `SELECT ds_id, name, value FROM metrics m1 WHERE dims IS NULL AND name IN ('cpu_percent','connections','disk_used_pct')
       AND ts = (SELECT MAX(ts) FROM metrics m2 WHERE m2.ds_id = m1.ds_id AND m2.name = m1.name AND m2.dims IS NULL)`,
    ).all() as { ds_id: string; name: string; value: number }[];
    return { sources, openAlerts: openAlerts.n, openFindings, latest };
  });

  // ---- Queries / findings / capacity ----
  app.get('/api/query-stats', (req) => {
    const q = req.query as { ds_id?: string };
    const latestTs = db.prepare(
      q.ds_id ? 'SELECT MAX(ts) AS t FROM query_stats WHERE ds_id = ?' : 'SELECT MAX(ts) AS t FROM query_stats',
    ).get(...(q.ds_id ? [q.ds_id] : [])) as { t: number | null };
    if (!latestTs.t) return [];
    const params: unknown[] = [latestTs.t];
    let where = 'ts = ?';
    if (q.ds_id) { where += ' AND ds_id = ?'; params.push(q.ds_id); }
    return db.prepare(
      `SELECT * FROM query_stats WHERE ${where} ORDER BY total_time_ms DESC LIMIT 50`,
    ).all(...(params as [number]));
  });

  app.get('/api/findings', (req) => {
    const q = req.query as { ds_id?: string; resolved?: string };
    const resolved = q.resolved === 'true' ? 1 : 0;
    return (q.ds_id
      ? db.prepare('SELECT * FROM advisor_findings WHERE resolved = ? AND ds_id = ? ORDER BY ts DESC LIMIT 200').all(resolved, q.ds_id)
      : db.prepare('SELECT * FROM advisor_findings WHERE resolved = ? ORDER BY ts DESC LIMIT 200').all(resolved));
  });

  app.post('/api/findings/:id/resolve', (req) => {
    db.prepare('UPDATE advisor_findings SET resolved = 1 WHERE id = ?')
      .run(Number((req.params as { id: string }).id));
    return { ok: true };
  });

  app.get('/api/capacity', (req) => {
    const q = req.query as { ds_id?: string };
    const params: unknown[] = [];
    let where = "name = 'object_size_bytes' AND dims IS NOT NULL";
    if (q.ds_id) { where += ' AND ds_id = ?'; params.push(q.ds_id); }
    return db.prepare(
      `SELECT ds_id, ts, value, dims FROM metrics m1 WHERE ${where}
       AND ts = (SELECT MAX(ts) FROM metrics m2 WHERE m2.ds_id = m1.ds_id AND m2.name = m1.name)
       ORDER BY value DESC LIMIT 100`,
    ).all(...(params as string[]));
  });

  // ---- Alerts ----
  app.get('/api/alerts/rules', () => listRules(db));

  app.post('/api/alerts/rules', (req, reply) => {
    const b = req.body as Body;
    const r = db.prepare(
      `INSERT INTO alert_rules (name, ds_id, metric, mode, op, threshold, sigma, duration_sec, severity, channels, enabled, runbook)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      String(b.name ?? 'Rule'), (b.ds_id as string) ?? null, String(b.metric),
      b.mode === 'anomaly' ? 'anomaly' : 'threshold',
      ['>', '<', '>=', '<='].includes(String(b.op)) ? String(b.op) : '>',
      b.threshold === null || b.threshold === undefined ? null : Number(b.threshold),
      Number(b.sigma ?? 3), Number(b.duration_sec ?? 0),
      String(b.severity ?? 'warning'), JSON.stringify(b.channels ?? ['ui']),
      b.enabled === false ? 0 : 1, (b.runbook as string) ?? null,
    );
    reply.code(201);
    return { id: Number(r.lastInsertRowid) };
  });

  app.patch('/api/alerts/rules/:id', (req) => {
    const id = Number((req.params as { id: string }).id);
    const b = req.body as Body;
    if (b.enabled !== undefined) {
      db.prepare('UPDATE alert_rules SET enabled = ? WHERE id = ?').run(b.enabled ? 1 : 0, id);
    }
    if (b.threshold !== undefined) {
      db.prepare('UPDATE alert_rules SET threshold = ? WHERE id = ?').run(Number(b.threshold), id);
    }
    return { ok: true };
  });

  app.delete('/api/alerts/rules/:id', (req, reply) => {
    db.prepare('DELETE FROM alert_rules WHERE id = ?').run(Number((req.params as { id: string }).id));
    return reply.code(204).send();
  });

  app.get('/api/alerts/events', (req) => {
    const q = req.query as { status?: string; since?: string };
    const rows = (q.status
      ? db.prepare(`SELECT e.*, r.name AS rule_name, r.severity, r.metric, r.runbook FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE e.status = ? ORDER BY e.ts DESC LIMIT 200`).all(q.status)
      : db.prepare(`SELECT e.*, r.name AS rule_name, r.severity, r.metric, r.runbook FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id ORDER BY e.ts DESC LIMIT 200`).all()
    ) as Record<string, unknown>[];
    return rows.map((r) => ({ ...r, runbook: r.runbook ?? defaultRunbook(String(r.metric)) }));
  });

  app.post('/api/alerts/events/:id/ack', (req) => {
    db.prepare(`UPDATE alert_events SET status = 'acked' WHERE id = ?`)
      .run(Number((req.params as { id: string }).id));
    return { ok: true };
  });

  // ---- Cost ----
  app.get('/api/cost/summary', () => costSummary(db));
  app.get('/api/cost/insights', () => costInsights(db));
  app.get('/api/cost/daily', (req) => {
    const q = req.query as { provider?: string; days?: string };
    return dailyTotals(db, q.provider, Number(q.days ?? 90));
  });

  app.post('/api/cost/import', async (req, reply) => {
    const b = req.body as { csv: string; provider?: string };
    try {
      const records = parseCostCsv(b.csv, b.provider);
      const n = insertCostRecords(db, records);
      return { imported: n };
    } catch (e) {
      reply.code(400);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.post('/api/cost/pull/aws', async (req, reply) => {
    const b = req.body as { accessKeyId: string; secretAccessKey: string; region?: string; days?: number };
    try {
      const n = await pullAwsCostExplorer(db, b);
      return { imported: n };
    } catch (e) {
      reply.code(502);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.get('/api/cost/budgets', () => db.prepare('SELECT * FROM budgets').all());
  app.post('/api/cost/budgets', (req, reply) => {
    const b = req.body as Body;
    const r = db.prepare('INSERT INTO budgets (name, provider, monthly_limit, currency) VALUES (?, ?, ?, ?)')
      .run(String(b.name), (b.provider as string) ?? null, Number(b.monthly_limit), String(b.currency ?? 'USD'));
    reply.code(201);
    return { id: Number(r.lastInsertRowid) };
  });
  app.delete('/api/cost/budgets/:id', (req, reply) => {
    db.prepare('DELETE FROM budgets WHERE id = ?').run(Number((req.params as { id: string }).id));
    return reply.code(204).send();
  });

  // ---- Dashboards ----
  app.get('/api/dashboards', () =>
    db.prepare('SELECT id, name, is_template, created_at, updated_at FROM dashboards ORDER BY name').all(),
  );
  app.get('/api/dashboards/:id', (req, reply) => {
    const r = db.prepare('SELECT * FROM dashboards WHERE id = ?').get((req.params as { id: string }).id) as
      | { layout: string } & Record<string, unknown> | undefined;
    if (!r) { reply.code(404); return { error: 'not found' }; }
    return { ...r, layout: JSON.parse(r.layout) };
  });
  app.post('/api/dashboards', (req, reply) => {
    const b = req.body as { name: string; layout: unknown; is_template?: boolean };
    const id = randomUUID();
    db.prepare('INSERT INTO dashboards (id, name, layout, is_template, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, b.name, JSON.stringify(b.layout ?? { tiles: [] }), b.is_template ? 1 : 0, nowSec(), nowSec());
    reply.code(201);
    return { id };
  });
  app.put('/api/dashboards/:id', (req, reply) => {
    const b = req.body as { name?: string; layout?: unknown };
    const id = (req.params as { id: string }).id;
    const existing = db.prepare('SELECT name, layout FROM dashboards WHERE id = ?').get(id) as
      | { name: string; layout: string } | undefined;
    if (!existing) { reply.code(404); return { error: 'not found' }; }
    db.prepare('UPDATE dashboards SET name = ?, layout = ?, updated_at = ? WHERE id = ?')
      .run(b.name ?? existing.name, JSON.stringify(b.layout ?? JSON.parse(existing.layout)), nowSec(), id);
    return { ok: true };
  });
  app.delete('/api/dashboards/:id', (req, reply) => {
    db.prepare('DELETE FROM dashboards WHERE id = ?').run((req.params as { id: string }).id);
    return reply.code(204).send();
  });

  // ---- Settings (notification endpoints etc.) ----
  app.get('/api/settings', () => {
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const out: Record<string, string> = {};
    for (const r of rows) {
      // never return SMTP password to the UI
      out[r.key] = r.key.endsWith('.pass') ? '••••••' : r.value;
    }
    return out;
  });
  app.put('/api/settings', (req) => {
    const b = req.body as Record<string, string>;
    const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [k, v] of Object.entries(b)) up.run(k, v);
    return { ok: true };
  });

  // ---- Demo mode ----
  app.get('/api/demo', () => ({ seeded: isDemoSeeded(db) }));
  app.post('/api/demo/seed', () => seedDemo(db));
  app.post('/api/demo/remove', () => { removeDemo(db); return { ok: true }; });

  app.get('/api/health', () => ({ ok: true, version: '0.1.0' }));
}

function demoSessions() {
  return [
    { sessionId: '1042', user: 'app_svc', database: 'appdb', state: 'active', durationSec: 342, blockedBy: null, waitEvent: 'CPU', queryText: 'SELECT o.*, c.name FROM orders o JOIN customers c ON c.id = o.customer_id', host: 'app-01' },
    { sessionId: '1077', user: 'app_svc', database: 'appdb', state: 'active', durationSec: 128, blockedBy: '1042', waitEvent: 'LCK_M_X', queryText: 'UPDATE inventory SET qty = qty - 1 WHERE sku = ?', host: 'app-02' },
    { sessionId: '1103', user: 'etl_user', database: 'staging', state: 'active', durationSec: 1490, blockedBy: null, waitEvent: 'PAGEIOLATCH_SH', queryText: 'INSERT INTO fact_sales SELECT * FROM staging_sales', host: 'etl-01' },
    { sessionId: '1121', user: 'analyst', database: 'appdb', state: 'idle in transaction', durationSec: 2210, blockedBy: null, waitEvent: null, queryText: 'SELECT * FROM invoices WHERE status = $1', host: 'vpn-88' },
  ];
}
