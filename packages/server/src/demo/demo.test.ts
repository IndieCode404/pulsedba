import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { openMemoryStore } = await import('../db/index.js');
const { seedDemo, removeDemo, isDemoSeeded } = await import('./generator.js');
const { getInventory } = await import('../inventory/store.js');
const { parseDuration } = await import('../connectors/couchbase/index.js');

describe('demo mode', () => {
  it('seeds all 8 engines with metrics, findings, inventory, and cost data', async () => {
    const s = openMemoryStore();
    const result = await seedDemo(s, 7);
    expect(result.datasources).toBe(8);
    expect(await isDemoSeeded(s)).toBe(true);

    const engines = (await s.all<{ engine: string }>('SELECT DISTINCT engine FROM datasources WHERE is_demo = 1'))
      .map((r) => r.engine).sort();
    expect(engines).toEqual(['aurora', 'couchbase', 'db2', 'mssql', 'oracle', 'postgres', 'rds', 'redshift']);

    expect((await s.all('SELECT id FROM metrics LIMIT 1001')).length).toBeGreaterThan(1000);
    expect((await s.all('SELECT id FROM advisor_findings')).length).toBeGreaterThan(3);
    expect((await s.all('SELECT id FROM cost_records LIMIT 501')).length).toBeGreaterThan(500);

    // inventory seeded for every engine, with databases
    const inv = await getInventory(s);
    expect(inv).toHaveLength(8);
    for (const i of inv) {
      expect(i.version).toBeTruthy();
      expect(i.databases.length).toBeGreaterThan(2);
    }
  });

  it('removeDemo cleans everything demo-related', async () => {
    const s = openMemoryStore();
    await seedDemo(s, 3);
    await removeDemo(s);
    expect(await isDemoSeeded(s)).toBe(false);
    expect(await s.all('SELECT id FROM metrics LIMIT 1')).toHaveLength(0);
    expect(await getInventory(s)).toHaveLength(0);
  });

  it('re-seeding is idempotent (no duplicates)', async () => {
    const s = openMemoryStore();
    await seedDemo(s, 3);
    await seedDemo(s, 3);
    expect(await s.all('SELECT id FROM datasources WHERE is_demo = 1')).toHaveLength(8);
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
