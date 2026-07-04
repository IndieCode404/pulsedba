import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { openMemoryDb } = await import('../db/index.js');
const { seedDemo, removeDemo, isDemoSeeded } = await import('./generator.js');
const { parseDuration } = await import('../connectors/couchbase/index.js');

describe('demo mode', () => {
  it('seeds all 8 engines with metric history, findings, and cost data', () => {
    const db = openMemoryDb();
    const result = seedDemo(db, 7);
    expect(result.datasources).toBe(8);
    expect(isDemoSeeded(db)).toBe(true);

    const engines = (db.prepare('SELECT DISTINCT engine FROM datasources WHERE is_demo = 1').all() as { engine: string }[])
      .map((r) => r.engine).sort();
    expect(engines).toEqual(['aurora', 'couchbase', 'db2', 'mssql', 'oracle', 'postgres', 'rds', 'redshift']);

    const metrics = (db.prepare('SELECT COUNT(*) AS n FROM metrics').get() as { n: number }).n;
    expect(metrics).toBeGreaterThan(1000);
    const findings = (db.prepare('SELECT COUNT(*) AS n FROM advisor_findings').get() as { n: number }).n;
    expect(findings).toBeGreaterThan(3);
    const costs = (db.prepare('SELECT COUNT(*) AS n FROM cost_records').get() as { n: number }).n;
    expect(costs).toBeGreaterThan(500);
  });

  it('removeDemo cleans everything demo-related', () => {
    const db = openMemoryDb();
    seedDemo(db, 3);
    removeDemo(db);
    expect(isDemoSeeded(db)).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM metrics').get() as { n: number }).n).toBe(0);
  });

  it('re-seeding is idempotent (no duplicates)', () => {
    const db = openMemoryDb();
    seedDemo(db, 3);
    seedDemo(db, 3);
    expect((db.prepare('SELECT COUNT(*) AS n FROM datasources WHERE is_demo = 1').get() as { n: number }).n).toBe(8);
  });
});

describe('couchbase duration parsing', () => {
  it('parses Go-style durations', () => {
    expect(parseDuration('1.5s')).toBe(1500);
    expect(parseDuration('230ms')).toBe(230);
    expect(parseDuration('2m10s')).toBe(130_000);
    expect(parseDuration(undefined)).toBe(0);
  });
});
