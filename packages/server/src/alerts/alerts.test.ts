import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { openMemoryDb } = await import('../db/index.js');
const { evaluateAlerts, anomalyBounds, seedDefaultRules } = await import('./evaluator.js');

function seedSource(db: ReturnType<typeof openMemoryDb>, id = 'ds1'): void {
  db.prepare(
    `INSERT INTO datasources (id, name, engine, config, created_at) VALUES (?, 'test', 'postgres', '{}', 0)`,
  ).run(id);
}

describe('alert evaluator', () => {
  it('opens an event on threshold breach and resolves on recovery', () => {
    const db = openMemoryDb();
    seedSource(db);
    db.prepare(
      `INSERT INTO alert_rules (name, metric, mode, op, threshold, severity) VALUES ('High CPU', 'cpu_percent', 'threshold', '>', 90, 'warning')`,
    ).run();

    db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 100, 95)`).run();
    evaluateAlerts(db, 'ds1', 100);
    let open = db.prepare(`SELECT * FROM alert_events WHERE status = 'open'`).all();
    expect(open).toHaveLength(1);

    // second breach must not duplicate
    db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 160, 97)`).run();
    evaluateAlerts(db, 'ds1', 160);
    open = db.prepare(`SELECT * FROM alert_events WHERE status = 'open'`).all();
    expect(open).toHaveLength(1);

    // recovery resolves
    db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 220, 40)`).run();
    evaluateAlerts(db, 'ds1', 220);
    expect(db.prepare(`SELECT * FROM alert_events WHERE status = 'open'`).all()).toHaveLength(0);
    expect(db.prepare(`SELECT * FROM alert_events WHERE status = 'resolved'`).all()).toHaveLength(1);
  });

  it('duration gate suppresses short spikes', () => {
    const db = openMemoryDb();
    seedSource(db);
    db.prepare(
      `INSERT INTO alert_rules (name, metric, mode, op, threshold, duration_sec, severity)
       VALUES ('Sustained CPU', 'cpu_percent', 'threshold', '>', 90, 300, 'warning')`,
    ).run();
    // only latest sample breaches; earlier in window does not
    db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 800, 50)`).run();
    db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'cpu_percent', 1000, 95)`).run();
    evaluateAlerts(db, 'ds1', 1000);
    expect(db.prepare(`SELECT * FROM alert_events`).all()).toHaveLength(0);
  });

  it('anomaly bounds require history and flag outliers', () => {
    const db = openMemoryDb();
    seedSource(db);
    // thin history → null
    expect(anomalyBounds(db, 'ds1', 'connections', 3, 1_000_000)).toBeNull();
    // stable history around 100 ± small noise
    const ins = db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'connections', ?, ?)`);
    for (let i = 0; i < 100; i++) ins.run(900_000 + i * 60, 100 + (i % 5) - 2);
    const bounds = anomalyBounds(db, 'ds1', 'connections', 3, 1_000_000);
    expect(bounds).not.toBeNull();
    expect(bounds!.upper).toBeLessThan(120);
    expect(bounds!.lower).toBeGreaterThan(80);
  });

  it('seeds default rules once', () => {
    const db = openMemoryDb();
    seedDefaultRules(db);
    const n1 = (db.prepare('SELECT COUNT(*) AS n FROM alert_rules').get() as { n: number }).n;
    seedDefaultRules(db);
    const n2 = (db.prepare('SELECT COUNT(*) AS n FROM alert_rules').get() as { n: number }).n;
    expect(n1).toBeGreaterThan(0);
    expect(n2).toBe(n1);
  });
});
