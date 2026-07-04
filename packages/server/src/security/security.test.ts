import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { openMemoryDb, nowSec } = await import('../db/index.js');
const { auditNewLogins, processSecurityAudit, ensureSecuritySchema } = await import('./audit.js');
const { computeDiskForecasts, diskForecastFindings } = await import('../capacity/forecast.js');

const session = (user: string, host: string) => ({
  sessionId: '1', user, host, database: null, state: 'active',
  durationSec: 1, blockedBy: null, waitEvent: null, queryText: null,
});

function seedSource(db: ReturnType<typeof openMemoryDb>, createdAt: number, id = 'ds1'): void {
  db.prepare(`INSERT INTO datasources (id, name, engine, config, created_at) VALUES (?, 'test', 'postgres', '{}', ?)`)
    .run(id, createdAt);
}

describe('new-login detection', () => {
  it('suppresses findings during the 24h learning window, then flags new pairs', () => {
    const db = openMemoryDb();
    seedSource(db, nowSec()); // just created → learning
    auditNewLogins(db, 'ds1', nowSec(), [session('app', 'host-a')]);
    expect(db.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.login.new'`).all()).toHaveLength(0);

    const db2 = openMemoryDb();
    const old = nowSec() - 3 * 86400;
    seedSource(db2, old);
    auditNewLogins(db2, 'ds1', old, [session('app', 'host-a')]);
    // known pair again → no duplicate
    auditNewLogins(db2, 'ds1', old, [session('app', 'host-a')]);
    const f = db2.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.login.new'`).all();
    expect(f).toHaveLength(1);
    // different host → new finding
    auditNewLogins(db2, 'ds1', old, [session('app', 'host-B')]);
    expect(db2.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.login.new'`).all()).toHaveLength(2);
  });
});

describe('failed-login and privilege drift', () => {
  it('computes failed-login deltas and flags spikes', () => {
    const db = openMemoryDb();
    seedSource(db, 0);
    ensureSecuritySchema(db);
    // first observation establishes the cursor (delta 0)
    let r = processSecurityAudit(db, 'ds1', 100, { failedLoginCount: 40 });
    expect(r.metrics.find((m) => m.name === 'failed_logins')?.value).toBe(0);
    // +3 → below spike threshold
    r = processSecurityAudit(db, 'ds1', 200, { failedLoginCount: 43 });
    expect(r.metrics.find((m) => m.name === 'failed_logins')?.value).toBe(3);
    expect(db.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.login.failed_spike'`).all()).toHaveLength(0);
    // +9 → spike finding
    processSecurityAudit(db, 'ds1', 300, {
      failedLoginCount: 52,
      recentFailedLogins: [{ ts: 300, user: 'sa', host: '203.0.113.9' }],
    });
    const f = db.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.login.failed_spike'`).all() as { detail: string }[];
    expect(f).toHaveLength(1);
    expect(f[0].detail).toContain('sa@203.0.113.9');
  });

  it('flags admin privilege drift (added and removed)', () => {
    const db = openMemoryDb();
    seedSource(db, 0);
    processSecurityAudit(db, 'ds1', 100, { adminPrincipals: ['sa', 'dba_team'] });
    expect(db.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.privilege.drift'`).all()).toHaveLength(0);
    processSecurityAudit(db, 'ds1', 200, { adminPrincipals: ['sa', 'dba_team', 'intruder'] });
    const f = db.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.privilege.drift'`).all() as { title: string; detail: string }[];
    expect(f).toHaveLength(1);
    expect(f[0].title).toContain('+intruder');
    processSecurityAudit(db, 'ds1', 300, { adminPrincipals: ['sa', 'dba_team'] });
    const f2 = db.prepare(`SELECT * FROM advisor_findings WHERE code = 'security.privilege.drift'`).all() as { detail: string }[];
    expect(f2).toHaveLength(2);
    expect(f2[1].detail).toContain('Removed: [intruder]');
  });
});

describe('disk days-until-full forecasting', () => {
  function seedGrowth(db: ReturnType<typeof openMemoryDb>, startPct: number, pctPerDay: number, days = 14): void {
    const ins = db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'disk_used_pct', ?, ?)`);
    const now = nowSec();
    for (let d = days; d >= 0; d--) {
      ins.run(now - d * 86400, startPct + (days - d) * pctPerDay);
    }
  }

  it('projects days until full and recommends capacity in GB when size is known', () => {
    const db = openMemoryDb();
    seedSource(db, 0);
    seedGrowth(db, 70, 1); // 1%/day from 70% → ~16 days to full
    db.prepare(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'db_size_bytes', ?, ?)`)
      .run(nowSec(), 84 * 1e9); // 84 GB used at ~84% → total ≈ 100 GB
    const forecasts = computeDiskForecasts(db, 'ds1');
    expect(forecasts).toHaveLength(1);
    expect(forecasts[0].daysUntilFull).toBeGreaterThan(10);
    expect(forecasts[0].daysUntilFull).toBeLessThan(22);
    expect(forecasts[0].recommendedAddBytes).toBeGreaterThan(100e9); // 180% of ~100GB total
    const created = diskForecastFindings(db, 'ds1');
    expect(created).toBe(1);
    const f = db.prepare(`SELECT * FROM advisor_findings WHERE code = 'capacity.disk.forecast'`).all() as { severity: string; recommendation: string; title: string }[];
    expect(f[0].severity).toBe('warning'); // ≤30 days
    expect(f[0].recommendation).toMatch(/Add at least \d+.*(GB|TB)/);
    // idempotent: no duplicate open finding
    expect(diskForecastFindings(db, 'ds1')).toBe(0);
  });

  it('stays quiet for flat or slowly-growing disks', () => {
    const db = openMemoryDb();
    seedSource(db, 0);
    seedGrowth(db, 50, 0.005); // ~0.005%/day → decades away
    expect(computeDiskForecasts(db, 'ds1')).toHaveLength(0);
  });
});
