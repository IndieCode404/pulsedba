import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';

// isolated home + db file for this suite
process.env.PULSEDBA_HOME = mkdtempSync(join(tmpdir(), 'pulsedba-smoke-'));
process.env.PULSEDBA_DB = join(process.env.PULSEDBA_HOME, 'smoke.sqlite');

const { getStore, closeStore } = await import('./db/index.js');
const { registerRoutes } = await import('./routes/index.js');
const { seedDefaultRules } = await import('./alerts/evaluator.js');

let app: FastifyInstance;

beforeAll(async () => {
  const db = await getStore();
  await seedDefaultRules(db);
  app = Fastify();
  registerRoutes(app, db);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeStore();
});

describe('API smoke (E2E over demo data)', () => {
  it('health + connectors list all 8 engines', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    const connectors = (await app.inject({ method: 'GET', url: '/api/connectors' })).json() as { id: string }[];
    const ids = connectors.map((c) => c.id).sort();
    expect(ids).toEqual(['aurora', 'couchbase', 'db2', 'mssql', 'oracle', 'postgres', 'rds', 'redshift']);
    // every connector ships a monitoring-user script for the wizard
    const metas = (await app.inject({ method: 'GET', url: '/api/connectors' })).json() as { monitoringUserScript: string }[];
    for (const m of metas) expect(m.monitoringUserScript.length).toBeGreaterThan(20);
  });

  it('seeds demo mode and serves overview, metrics, queries, findings, sessions', { timeout: 60_000 }, async () => {
    const seed = await app.inject({ method: 'POST', url: '/api/demo/seed' });
    expect(seed.statusCode).toBe(200);
    expect(seed.json().datasources).toBe(8);

    const overview = (await app.inject({ method: 'GET', url: '/api/overview' })).json();
    expect(overview.sources).toHaveLength(8);

    const dsId = overview.sources[0].id as string;
    const metrics = (await app.inject({
      method: 'GET',
      url: `/api/metrics?ds_id=${dsId}&name=cpu_percent&from=0`,
    })).json();
    expect(Array.isArray(metrics)).toBe(true);
    expect(metrics.length).toBeGreaterThan(100);

    const queries = (await app.inject({ method: 'GET', url: `/api/query-stats?ds_id=${dsId}` })).json();
    expect(queries.length).toBeGreaterThan(0);

    const findings = (await app.inject({ method: 'GET', url: '/api/findings' })).json();
    expect(findings.length).toBeGreaterThan(0);

    const sessions = (await app.inject({ method: 'GET', url: `/api/datasources/${dsId}/sessions` })).json();
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.some((s: { blockedBy: string | null }) => s.blockedBy !== null)).toBe(true);
  });

  it('platforms rollup and inventory are populated from demo data', async () => {
    const platforms = (await app.inject({ method: 'GET', url: '/api/platforms' })).json() as {
      engine: string; instances: number; databases: number;
    }[];
    expect(platforms).toHaveLength(8); // one card per engine — never mixed
    for (const p of platforms) {
      expect(p.instances).toBeGreaterThan(0);
      expect(p.databases).toBeGreaterThan(0);
    }
    const inventory = (await app.inject({ method: 'GET', url: '/api/inventory' })).json() as {
      ds_id: string; version: string; databases: unknown[];
    }[];
    expect(inventory).toHaveLength(8);
    expect(inventory.every((i) => i.databases.length > 0)).toBe(true);
  });

  it('MSSQL Health Center: patch, AG data-loss, backups, agent jobs over demo data', async () => {
    const h = (await app.inject({ method: 'GET', url: '/api/platforms/mssql/health' })).json();
    expect(h.instances).toHaveLength(1);
    const inst = h.instances[0];
    expect(inst.patchLagDays).toBeGreaterThan(0);
    expect(inst.backupAgeHours).toBeGreaterThan(36);
    expect(inst.agentJobFailures).toBe(1);

    // AG matrix: 3 replicas × 2 databases, with data-at-risk on the async DR node
    expect(h.ag).toHaveLength(6);
    const atRisk = h.ag.find((r: { est_data_loss_sec: number | null }) => (r.est_data_loss_sec ?? 0) > 30);
    expect(atRisk).toBeTruthy();
    expect(atRisk.availability_mode).toBe('ASYNCHRONOUS_COMMIT');

    // backups: broken log chain detected
    const broken = h.backups.filter((b: { chain_ok: number }) => !b.chain_ok);
    expect(broken.length).toBeGreaterThan(0);

    // jobs: the failed log-backup job is surfaced
    const failed = h.jobs.find((j: { last_outcome: string }) => j.last_outcome === 'Failed');
    expect(failed.job_name).toContain('LOG');

    // completeness manifest exposed via connectors
    const metas = (await app.inject({ method: 'GET', url: '/api/connectors' })).json() as {
      id: string; completeness: string; capabilities: string[];
    }[];
    const mssql = metas.find((m) => m.id === 'mssql')!;
    expect(mssql.completeness).toBe('complete');
    expect(mssql.capabilities).toContain('ag-data-loss');
    expect(metas.filter((m) => m.completeness === 'basic')).toHaveLength(7);
  });

  it('cost dashboard: summary, daily series, insights, budgets, CSV import', async () => {
    const summary = (await app.inject({ method: 'GET', url: '/api/cost/summary' })).json();
    expect(summary.monthToDate).toBeGreaterThan(0);
    expect(summary.byProvider.length).toBeGreaterThan(2);
    expect(summary.budgets.length).toBeGreaterThan(0);

    const daily = (await app.inject({ method: 'GET', url: '/api/cost/daily' })).json();
    expect(daily.length).toBeGreaterThan(30);

    const imp = await app.inject({
      method: 'POST',
      url: '/api/cost/import',
      payload: { csv: 'provider,service,resource,environment,date,amount\ndatadog,APM,,prod,2026-06-01,99\n' },
    });
    expect(imp.json().imported).toBe(1);

    const bad = await app.inject({ method: 'POST', url: '/api/cost/import', payload: { csv: 'x,y\n1,2\n' } });
    expect(bad.statusCode).toBe(400);
  });

  it('alert rules CRUD and events endpoint', async () => {
    const rules = (await app.inject({ method: 'GET', url: '/api/alerts/rules' })).json();
    expect(rules.length).toBeGreaterThan(0);

    const created = await app.inject({
      method: 'POST',
      url: '/api/alerts/rules',
      payload: { name: 'Test rule', metric: 'connections', op: '>', threshold: 500 },
    });
    expect(created.statusCode).toBe(201);

    const events = (await app.inject({ method: 'GET', url: '/api/alerts/events' })).json();
    expect(Array.isArray(events)).toBe(true);
  });

  it('dashboards CRUD round-trip', async () => {
    const layout = { tiles: [{ id: 't1', type: 'timeseries', metric: 'cpu_percent', x: 0, y: 0, w: 6, h: 3 }] };
    const created = (await app.inject({ method: 'POST', url: '/api/dashboards', payload: { name: 'My board', layout } })).json();
    const fetched = (await app.inject({ method: 'GET', url: `/api/dashboards/${created.id}` })).json();
    expect(fetched.layout.tiles).toHaveLength(1);
    const del = await app.inject({ method: 'DELETE', url: `/api/dashboards/${created.id}` });
    expect(del.statusCode).toBe(204);
  });

  it('never exposes secrets through the API', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/datasources',
      payload: {
        name: 'secret-test', engine: 'postgres',
        connection: { host: 'db.internal', username: 'dba', password: 'SuperSecret123' },
      },
    });
    expect(create.statusCode).toBe(201);
    const body = JSON.stringify(create.json());
    expect(body).not.toContain('SuperSecret123');
    expect(body).not.toContain('dba');
    const list = JSON.stringify((await app.inject({ method: 'GET', url: '/api/datasources' })).json());
    expect(list).not.toContain('SuperSecret123');
  });
});
