import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { openMemoryStore } = await import('../db/index.js');
const { evaluateAlerts, anomalyBounds, seedDefaultRules } = await import('./evaluator.js');
type S = ReturnType<typeof openMemoryStore>;

async function seedSource(s: S, id = 'ds1'): Promise<void> {
  await s.run(
    `INSERT INTO datasources (id, name, engine, config, created_at) VALUES (?, 'test', 'postgres', '{}', 0)`, id,
  );
}

describe('alert evaluator', () => {
  it('opens an event on threshold breach and resolves on recovery', async () => {
    const s = openMemoryStore();
    await seedSource(s);
    await s.run(
      `INSERT INTO alert_rules (name, metric, mode, op, threshold, severity) VALUES ('High CPU', 'cpu_percent', 'threshold', '>', 90, 'warning')`,
    );
    await s.run(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 100, 95)`);
    await evaluateAlerts(s, 'ds1', 100);
    expect(await s.all(`SELECT * FROM alert_events WHERE status = 'open'`)).toHaveLength(1);

    await s.run(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 160, 97)`);
    await evaluateAlerts(s, 'ds1', 160);
    expect(await s.all(`SELECT * FROM alert_events WHERE status = 'open'`)).toHaveLength(1);

    await s.run(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 220, 40)`);
    await evaluateAlerts(s, 'ds1', 220);
    expect(await s.all(`SELECT * FROM alert_events WHERE status = 'open'`)).toHaveLength(0);
    expect(await s.all(`SELECT * FROM alert_events WHERE status = 'resolved'`)).toHaveLength(1);
  });

  it('duration gate suppresses short spikes', async () => {
    const s = openMemoryStore();
    await seedSource(s);
    await s.run(
      `INSERT INTO alert_rules (name, metric, mode, op, threshold, duration_sec, severity)
       VALUES ('Sustained CPU', 'cpu_percent', 'threshold', '>', 90, 300, 'warning')`,
    );
    await s.run(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 800, 50)`);
    await s.run(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 1000, 95)`);
    await evaluateAlerts(s, 'ds1', 1000);
    expect(await s.all('SELECT * FROM alert_events')).toHaveLength(0);
  });

  it('anomaly bounds require history and flag outliers', async () => {
    const s = openMemoryStore();
    await seedSource(s);
    expect(await anomalyBounds(s, 'ds1', 'connections', 3, 1_000_000)).toBeNull();
    for (let i = 0; i < 100; i++) {
      await s.run(
        `INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'connections', ?, ?)`,
        900_000 + i * 60, 100 + (i % 5) - 2,
      );
    }
    const bounds = await anomalyBounds(s, 'ds1', 'connections', 3, 1_000_000);
    expect(bounds).not.toBeNull();
    expect(bounds!.upper).toBeLessThan(120);
    expect(bounds!.lower).toBeGreaterThan(80);
  });

  it('seeds default rules once (additive by name)', async () => {
    const s = openMemoryStore();
    await seedDefaultRules(s);
    const n1 = (await s.all('SELECT * FROM alert_rules')).length;
    await seedDefaultRules(s);
    const n2 = (await s.all('SELECT * FROM alert_rules')).length;
    expect(n1).toBeGreaterThan(0);
    expect(n2).toBe(n1);
  });
});
