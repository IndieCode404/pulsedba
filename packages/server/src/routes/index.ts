import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { nowSec } from '../db/index.js';
import type { Store } from '../db/store.js';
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
import { getInventory } from '../inventory/store.js';

type Body = Record<string, unknown>;

export function registerRoutes(app: FastifyInstance, s: Store): void {
  // ---- Connectors (wizard metadata) ----
  app.get('/api/connectors', () => listConnectors().map((c) => c.meta));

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
    return c.createMonitoringUser(b.admin, b.username, b.password);
  });

  // ---- Platforms (organizing principle: never mix engines) ----
  app.get('/api/platforms', async () => {
    const sources = await listDataSources(s);
    const inventory = await getInventory(s);
    const openFindings = await s.all<{ ds_id: string; severity: string; n: number }>(
      'SELECT ds_id, severity, COUNT(*) AS n FROM advisor_findings WHERE resolved = 0 GROUP BY ds_id, severity',
    );
    const openAlerts = await s.all<{ ds_id: string; n: number }>(
      `SELECT ds_id, COUNT(*) AS n FROM alert_events WHERE status = 'open' GROUP BY ds_id`,
    );
    const byEngine = new Map<string, {
      engine: string; name: string; instances: number; healthy: number; errored: number;
      openAlerts: number; critical: number; warnings: number; databases: number; totalBytes: number;
    }>();
    for (const src of sources) {
      const meta = getConnector(src.engine).meta;
      const e = byEngine.get(src.engine) ?? {
        engine: src.engine, name: meta.name, instances: 0, healthy: 0, errored: 0,
        openAlerts: 0, critical: 0, warnings: 0, databases: 0, totalBytes: 0,
      };
      e.instances++;
      if (src.last_status === 'ok') e.healthy++;
      if (src.last_status === 'error') e.errored++;
      e.openAlerts += openAlerts.find((a) => a.ds_id === src.id)?.n ?? 0;
      e.critical += openFindings.filter((f) => f.ds_id === src.id && f.severity === 'critical').reduce((a, f) => a + f.n, 0);
      e.warnings += openFindings.filter((f) => f.ds_id === src.id && f.severity === 'warning').reduce((a, f) => a + f.n, 0);
      const inv = inventory.find((i) => i.ds_id === src.id);
      if (inv) {
        e.databases += inv.databases.length;
        e.totalBytes += inv.databases.reduce((a, d) => a + (d.size_bytes ?? 0), 0);
      }
      byEngine.set(src.engine, e);
    }
    return [...byEngine.values()].sort((a, b) => b.instances - a.instances);
  });

  // ---- Platform Health Center (deep signals: patch/backup/AG/jobs/integrity) ----
  app.get('/api/platforms/:engine/health', async (req) => {
    const { engine } = req.params as { engine: string };
    const sources = (await listDataSources(s)).filter((d) => d.engine === engine);
    const latestMetric = async (dsId: string, name: string): Promise<number | null> => {
      const r = await s.get<{ value: number }>(
        'SELECT value FROM metrics WHERE ds_id = ? AND name = ? AND dims IS NULL ORDER BY ts DESC LIMIT 1',
        dsId, name,
      );
      return r?.value ?? null;
    };
    const instances = [];
    for (const d of sources) {
      instances.push({
        ds_id: d.id,
        name: d.name,
        environment: d.environment,
        patchLagDays: await latestMetric(d.id, 'patch_lag_days'),
        backupAgeHours: await latestMetric(d.id, 'backup_age_hours'),
        dbsWithoutBackup: await latestMetric(d.id, 'backup_dbs_without_full'),
        agentJobFailures: await latestMetric(d.id, 'agent_job_failures'),
        suspectPages: await latestMetric(d.id, 'suspect_pages'),
        checkdbAgeDays: await latestMetric(d.id, 'checkdb_age_days'),
      });
    }
    const ids = sources.map((d) => d.id);
    const inClause = ids.map(() => '?').join(', ') || `'-'`;
    const ag = ids.length
      ? await s.all(`SELECT * FROM ag_replica_state WHERE ds_id IN (${inClause}) ORDER BY ag_name, db_name, replica`, ...ids)
      : [];
    const backups = ids.length
      ? await s.all(`SELECT * FROM backup_status WHERE ds_id IN (${inClause}) ORDER BY full_age_hours DESC`, ...ids)
      : [];
    const jobs = ids.length
      ? await s.all(`SELECT * FROM agent_job_status WHERE ds_id IN (${inClause}) ORDER BY last_outcome, job_name`, ...ids)
      : [];
    return { instances, ag, backups, jobs };
  });

  // ---- Inventory ----
  app.get('/api/inventory', async (req) => {
    const q = req.query as { ds_id?: string };
    return getInventory(s, q.ds_id);
  });

  app.post('/api/inventory/refresh/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = await getDataSource(s, id);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    if (ds.is_demo) return { ok: true, message: 'demo source (static inventory)' };
    const c = getConnector(ds.engine);
    if (!c.inventory) return { ok: false, message: 'connector has no inventory support' };
    const { saveInventory } = await import('../inventory/store.js');
    await saveInventory(s, id, await c.inventory(await getConnectionConfig(s, id)));
    return { ok: true };
  });

  // ---- Data sources ----
  app.get('/api/datasources', () => listDataSources(s));

  app.post('/api/datasources', async (req, reply) => {
    const b = req.body as Body;
    try {
      const ds = await createDataSource(s, b as Parameters<typeof createDataSource>[1]);
      // best-effort immediate inventory
      const c = getConnector(ds.engine);
      if (c.inventory && !ds.is_demo) {
        void (async () => {
          try {
            const { saveInventory } = await import('../inventory/store.js');
            await saveInventory(s, ds.id, await c.inventory!(await getConnectionConfig(s, ds.id)));
          } catch { /* collected later by scheduler */ }
        })();
      }
      reply.code(201);
      return ds;
    } catch (e) {
      reply.code(400);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.patch('/api/datasources/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = await updateDataSource(s, id, req.body as Body);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    return ds;
  });

  app.delete('/api/datasources/:id', async (req, reply) => {
    await deleteDataSource(s, (req.params as { id: string }).id);
    return reply.code(204).send();
  });

  app.post('/api/datasources/:id/collect-now', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = await getDataSource(s, id);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    if (ds.is_demo) return { ok: true, message: 'demo source (static data)' };
    await collectOne(s, ds.id, ds.engine);
    return getDataSource(s, id);
  });

  app.get('/api/datasources/:id/sessions', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ds = await getDataSource(s, id);
    if (!ds) { reply.code(404); return { error: 'not found' }; }
    if (ds.is_demo) return demoSessions();
    try {
      return await getConnector(ds.engine).sessions(await getConnectionConfig(s, id));
    } catch (e) {
      reply.code(502);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ---- Metrics ----
  app.get('/api/metrics', async (req) => {
    const q = req.query as { ds_id?: string; name?: string; from?: string; to?: string; dims?: string };
    const from = Number(q.from ?? nowSec() - 24 * 3600);
    const to = Number(q.to ?? nowSec());
    if (!q.name) return { error: 'name required' };
    if (q.ds_id) {
      return s.all(
        `SELECT ds_id, ts, value, dims FROM metrics
         WHERE name = ? AND ts >= ? AND ts <= ? AND ds_id = ? AND dims IS ${q.dims === 'true' ? 'NOT NULL' : 'NULL'}
         ORDER BY ts`,
        q.name, from, to, q.ds_id,
      );
    }
    return s.all(
      `SELECT ds_id, ts, value, dims FROM metrics
       WHERE name = ? AND ts >= ? AND ts <= ? AND dims IS ${q.dims === 'true' ? 'NOT NULL' : 'NULL'}
       ORDER BY ts`,
      q.name, from, to,
    );
  });

  app.get('/api/metrics/names', async (req) => {
    const q = req.query as { ds_id?: string };
    return q.ds_id
      ? s.all('SELECT DISTINCT name FROM metrics WHERE ds_id = ? ORDER BY name', q.ds_id)
      : s.all('SELECT DISTINCT name FROM metrics ORDER BY name');
  });

  app.get('/api/overview', async () => {
    const sources = await listDataSources(s);
    const openAlerts = await s.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM alert_events WHERE status = 'open'`,
    );
    const openFindings = await s.all<{ severity: string; n: number }>(
      'SELECT severity, COUNT(*) AS n FROM advisor_findings WHERE resolved = 0 GROUP BY severity',
    );
    const latest = await s.all<{ ds_id: string; name: string; value: number }>(
      `SELECT ds_id, name, value FROM metrics m1 WHERE dims IS NULL AND name IN ('cpu_percent','connections','disk_used_pct')
       AND ts = (SELECT MAX(ts) FROM metrics m2 WHERE m2.ds_id = m1.ds_id AND m2.name = m1.name AND m2.dims IS NULL)`,
    );
    return { sources, openAlerts: openAlerts?.n ?? 0, openFindings, latest };
  });

  // ---- Queries / findings / capacity ----
  app.get('/api/query-stats', async (req) => {
    const q = req.query as { ds_id?: string };
    const latestTs = q.ds_id
      ? await s.get<{ t: number | null }>('SELECT MAX(ts) AS t FROM query_stats WHERE ds_id = ?', q.ds_id)
      : await s.get<{ t: number | null }>('SELECT MAX(ts) AS t FROM query_stats');
    if (!latestTs?.t) return [];
    return q.ds_id
      ? s.all('SELECT * FROM query_stats WHERE ts = ? AND ds_id = ? ORDER BY total_time_ms DESC LIMIT 50', latestTs.t, q.ds_id)
      : s.all('SELECT * FROM query_stats WHERE ts = ? ORDER BY total_time_ms DESC LIMIT 50', latestTs.t);
  });

  app.get('/api/findings', async (req) => {
    const q = req.query as { ds_id?: string; resolved?: string; engine?: string };
    const resolved = q.resolved === 'true' ? 1 : 0;
    if (q.ds_id) {
      return s.all('SELECT * FROM advisor_findings WHERE resolved = ? AND ds_id = ? ORDER BY ts DESC LIMIT 200', resolved, q.ds_id);
    }
    if (q.engine) {
      return s.all(
        `SELECT f.* FROM advisor_findings f JOIN datasources d ON d.id = f.ds_id
         WHERE f.resolved = ? AND d.engine = ? ORDER BY f.ts DESC LIMIT 200`,
        resolved, q.engine,
      );
    }
    return s.all('SELECT * FROM advisor_findings WHERE resolved = ? ORDER BY ts DESC LIMIT 200', resolved);
  });

  app.post('/api/findings/:id/resolve', async (req) => {
    await s.run('UPDATE advisor_findings SET resolved = 1 WHERE id = ?', Number((req.params as { id: string }).id));
    return { ok: true };
  });

  app.get('/api/capacity', async (req) => {
    const q = req.query as { ds_id?: string };
    if (q.ds_id) {
      return s.all(
        `SELECT ds_id, ts, value, dims FROM metrics m1
         WHERE name = 'object_size_bytes' AND dims IS NOT NULL AND ds_id = ?
         AND ts = (SELECT MAX(ts) FROM metrics m2 WHERE m2.ds_id = m1.ds_id AND m2.name = m1.name)
         ORDER BY value DESC LIMIT 100`,
        q.ds_id,
      );
    }
    return s.all(
      `SELECT ds_id, ts, value, dims FROM metrics m1
       WHERE name = 'object_size_bytes' AND dims IS NOT NULL
       AND ts = (SELECT MAX(ts) FROM metrics m2 WHERE m2.ds_id = m1.ds_id AND m2.name = m1.name)
       ORDER BY value DESC LIMIT 100`,
    );
  });

  // ---- Alerts ----
  app.get('/api/alerts/rules', () => listRules(s));

  app.post('/api/alerts/rules', async (req, reply) => {
    const b = req.body as Body;
    const r = await s.run(
      `INSERT INTO alert_rules (name, ds_id, metric, mode, op, threshold, sigma, duration_sec, severity, channels, enabled, runbook)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(b.name ?? 'Rule'), (b.ds_id as string) ?? null, String(b.metric),
      b.mode === 'anomaly' ? 'anomaly' : 'threshold',
      ['>', '<', '>=', '<='].includes(String(b.op)) ? String(b.op) : '>',
      b.threshold === null || b.threshold === undefined ? null : Number(b.threshold),
      Number(b.sigma ?? 3), Number(b.duration_sec ?? 0),
      String(b.severity ?? 'warning'), JSON.stringify(b.channels ?? ['ui']),
      b.enabled === false ? 0 : 1, (b.runbook as string) ?? null,
    );
    reply.code(201);
    return { id: r.lastId };
  });

  app.patch('/api/alerts/rules/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const b = req.body as Body;
    if (b.enabled !== undefined) {
      await s.run('UPDATE alert_rules SET enabled = ? WHERE id = ?', b.enabled ? 1 : 0, id);
    }
    if (b.threshold !== undefined) {
      await s.run('UPDATE alert_rules SET threshold = ? WHERE id = ?', Number(b.threshold), id);
    }
    return { ok: true };
  });

  app.delete('/api/alerts/rules/:id', async (req, reply) => {
    await s.run('DELETE FROM alert_rules WHERE id = ?', Number((req.params as { id: string }).id));
    return reply.code(204).send();
  });

  app.get('/api/alerts/events', async (req) => {
    const q = req.query as { status?: string };
    const rows = q.status
      ? await s.all(`SELECT e.*, r.name AS rule_name, r.severity, r.metric, r.runbook FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE e.status = ? ORDER BY e.ts DESC LIMIT 200`, q.status)
      : await s.all(`SELECT e.*, r.name AS rule_name, r.severity, r.metric, r.runbook FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id ORDER BY e.ts DESC LIMIT 200`);
    return rows.map((r) => ({ ...r, runbook: r.runbook ?? defaultRunbook(String(r.metric)) }));
  });

  app.post('/api/alerts/events/:id/ack', async (req) => {
    await s.run(`UPDATE alert_events SET status = 'acked' WHERE id = ?`, Number((req.params as { id: string }).id));
    return { ok: true };
  });

  // ---- Cost ----
  app.get('/api/cost/summary', () => costSummary(s));
  app.get('/api/cost/insights', () => costInsights(s));
  app.get('/api/cost/daily', (req) => {
    const q = req.query as { provider?: string; days?: string };
    return dailyTotals(s, q.provider, Number(q.days ?? 90));
  });

  app.post('/api/cost/import', async (req, reply) => {
    const b = req.body as { csv: string; provider?: string };
    try {
      const records = parseCostCsv(b.csv, b.provider);
      const n = await insertCostRecords(s, records);
      return { imported: n };
    } catch (e) {
      reply.code(400);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.post('/api/cost/pull/aws', async (req, reply) => {
    const b = req.body as { accessKeyId: string; secretAccessKey: string; region?: string; days?: number };
    try {
      const n = await pullAwsCostExplorer(s, b);
      return { imported: n };
    } catch (e) {
      reply.code(502);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.get('/api/cost/budgets', () => s.all('SELECT * FROM budgets'));
  app.post('/api/cost/budgets', async (req, reply) => {
    const b = req.body as Body;
    const r = await s.run(
      'INSERT INTO budgets (name, provider, monthly_limit, currency) VALUES (?, ?, ?, ?)',
      String(b.name), (b.provider as string) ?? null, Number(b.monthly_limit), String(b.currency ?? 'USD'),
    );
    reply.code(201);
    return { id: r.lastId };
  });
  app.delete('/api/cost/budgets/:id', async (req, reply) => {
    await s.run('DELETE FROM budgets WHERE id = ?', Number((req.params as { id: string }).id));
    return reply.code(204).send();
  });

  // ---- Dashboards ----
  app.get('/api/dashboards', () =>
    s.all('SELECT id, name, is_template, created_at, updated_at FROM dashboards ORDER BY name'),
  );
  app.get('/api/dashboards/:id', async (req, reply) => {
    const r = await s.get<{ layout: string } & Record<string, unknown>>(
      'SELECT * FROM dashboards WHERE id = ?', (req.params as { id: string }).id,
    );
    if (!r) { reply.code(404); return { error: 'not found' }; }
    return { ...r, layout: JSON.parse(r.layout) };
  });
  app.post('/api/dashboards', async (req, reply) => {
    const b = req.body as { name: string; layout: unknown; is_template?: boolean };
    const id = randomUUID();
    await s.run(
      'INSERT INTO dashboards (id, name, layout, is_template, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, b.name, JSON.stringify(b.layout ?? { tiles: [] }), b.is_template ? 1 : 0, nowSec(), nowSec(),
    );
    reply.code(201);
    return { id };
  });
  app.put('/api/dashboards/:id', async (req, reply) => {
    const b = req.body as { name?: string; layout?: unknown };
    const id = (req.params as { id: string }).id;
    const existing = await s.get<{ name: string; layout: string }>(
      'SELECT name, layout FROM dashboards WHERE id = ?', id,
    );
    if (!existing) { reply.code(404); return { error: 'not found' }; }
    await s.run(
      'UPDATE dashboards SET name = ?, layout = ?, updated_at = ? WHERE id = ?',
      b.name ?? existing.name, JSON.stringify(b.layout ?? JSON.parse(existing.layout)), nowSec(), id,
    );
    return { ok: true };
  });
  app.delete('/api/dashboards/:id', async (req, reply) => {
    await s.run('DELETE FROM dashboards WHERE id = ?', (req.params as { id: string }).id);
    return reply.code(204).send();
  });

  // ---- Settings ----
  app.get('/api/settings', async () => {
    const rows = await s.all<{ key: string; value: string }>('SELECT [key] AS key, value FROM settings');
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.key.endsWith('.pass') ? '••••••' : r.value;
    out['storage.backend'] = s.dialect === 'mssql' ? 'SQL Server repository' : 'SQLite (embedded)';
    return out;
  });
  app.put('/api/settings', async (req) => {
    const b = req.body as Record<string, string>;
    for (const [k, v] of Object.entries(b)) {
      if (k === 'storage.backend') continue; // read-only display value
      await s.upsert('settings', { '[key]': k } as Record<string, string>, { value: v });
    }
    return { ok: true };
  });

  // ---- Demo mode ----
  app.get('/api/demo', async () => ({ seeded: await isDemoSeeded(s) }));
  app.post('/api/demo/seed', () => seedDemo(s));
  app.post('/api/demo/remove', async () => { await removeDemo(s); return { ok: true }; });

  app.get('/api/health', () => ({ ok: true, version: '0.2.0', storage: s.dialect }));
}

function demoSessions() {
  return [
    { sessionId: '1042', user: 'app_svc', database: 'appdb', state: 'active', durationSec: 342, blockedBy: null, waitEvent: 'CPU', queryText: 'SELECT o.*, c.name FROM orders o JOIN customers c ON c.id = o.customer_id', host: 'app-01' },
    { sessionId: '1077', user: 'app_svc', database: 'appdb', state: 'active', durationSec: 128, blockedBy: '1042', waitEvent: 'LCK_M_X', queryText: 'UPDATE inventory SET qty = qty - 1 WHERE sku = ?', host: 'app-02' },
    { sessionId: '1103', user: 'etl_user', database: 'staging', state: 'active', durationSec: 1490, blockedBy: null, waitEvent: 'PAGEIOLATCH_SH', queryText: 'INSERT INTO fact_sales SELECT * FROM staging_sales', host: 'etl-01' },
    { sessionId: '1121', user: 'analyst', database: 'appdb', state: 'idle in transaction', durationSec: 2210, blockedBy: null, waitEvent: null, queryText: 'SELECT * FROM invoices WHERE status = $1', host: 'vpn-88' },
  ];
}
