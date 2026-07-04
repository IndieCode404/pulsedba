import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { openMemoryStore, nowSec } = await import('../db/index.js');
const { auditNewLogins, processSecurityAudit } = await import('./audit.js');
const { computeDiskForecasts, diskForecastFindings } = await import('../capacity/forecast.js');
type S = ReturnType<typeof openMemoryStore>;

const session = (user: string, host: string) => ({
  sessionId: '1', user, host, database: null, state: 'active',
  durationSec: 1, blockedBy: null, waitEvent: null, queryText: null,
});

async function seedSource(s: S, createdAt: number, id = 'ds1'): Promise<void> {
  await s.run(
    `INSERT INTO datasources (id, name, engine, config, created_at) VALUES (?, 'test', 'postgres', '{}', ?)`,
    id, createdAt,
  );
}

describe('new-login detection', () => {
  it('suppresses findings during the 24h learning window, then flags new pairs', async () => {
    const s = openMemoryStore();
    await seedSource(s, nowSec());
    await auditNewLogins(s, 'ds1', nowSec(), [session('app', 'host-a')]);
    expect(await s.all(`SELECT * FROM advisor_findings WHERE code = 'security.login.new'`)).toHaveLength(0);

    const s2 = openMemoryStore();
    const old = nowSec() - 3 * 86400;
    await seedSource(s2, old);
    await auditNewLogins(s2, 'ds1', old, [session('app', 'host-a')]);
    await auditNewLogins(s2, 'ds1', old, [session('app', 'host-a')]);
    expect(await s2.all(`SELECT * FROM advisor_findings WHERE code = 'security.login.new'`)).toHaveLength(1);
    await auditNewLogins(s2, 'ds1', old, [session('app', 'host-B')]);
    expect(await s2.all(`SELECT * FROM advisor_findings WHERE code = 'security.login.new'`)).toHaveLength(2);
  });
});

describe('failed-login and privilege drift', () => {
  it('computes failed-login deltas and flags spikes', async () => {
    const s = openMemoryStore();
    await seedSource(s, 0);
    let r = await processSecurityAudit(s, 'ds1', 100, { failedLoginCount: 40 });
    expect(r.metrics.find((m) => m.name === 'failed_logins')?.value).toBe(0);
    r = await processSecurityAudit(s, 'ds1', 200, { failedLoginCount: 43 });
    expect(r.metrics.find((m) => m.name === 'failed_logins')?.value).toBe(3);
    expect(await s.all(`SELECT * FROM advisor_findings WHERE code = 'security.login.failed_spike'`)).toHaveLength(0);
    await processSecurityAudit(s, 'ds1', 300, {
      failedLoginCount: 52,
      recentFailedLogins: [{ ts: 300, user: 'sa', host: '203.0.113.9' }],
    });
    const f = await s.all<{ detail: string }>(`SELECT * FROM advisor_findings WHERE code = 'security.login.failed_spike'`);
    expect(f).toHaveLength(1);
    expect(f[0].detail).toContain('sa@203.0.113.9');
  });

  it('flags admin privilege drift (added and removed)', async () => {
    const s = openMemoryStore();
    await seedSource(s, 0);
    await processSecurityAudit(s, 'ds1', 100, { adminPrincipals: ['sa', 'dba_team'] });
    expect(await s.all(`SELECT * FROM advisor_findings WHERE code = 'security.privilege.drift'`)).toHaveLength(0);
    await processSecurityAudit(s, 'ds1', 200, { adminPrincipals: ['sa', 'dba_team', 'intruder'] });
    const f = await s.all<{ title: string }>(`SELECT * FROM advisor_findings WHERE code = 'security.privilege.drift'`);
    expect(f).toHaveLength(1);
    expect(f[0].title).toContain('+intruder');
    await processSecurityAudit(s, 'ds1', 300, { adminPrincipals: ['sa', 'dba_team'] });
    const f2 = await s.all<{ detail: string }>(`SELECT * FROM advisor_findings WHERE code = 'security.privilege.drift'`);
    expect(f2).toHaveLength(2);
    expect(f2[1].detail).toContain('Removed: [intruder]');
  });
});

describe('disk days-until-full forecasting', () => {
  async function seedGrowth(s: S, startPct: number, pctPerDay: number, days = 14): Promise<void> {
    const now = nowSec();
    for (let d = days; d >= 0; d--) {
      await s.run(
        `INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'disk_used_pct', ?, ?)`,
        now - d * 86400, startPct + (days - d) * pctPerDay,
      );
    }
  }

  it('projects days until full and recommends capacity in GB when size is known', async () => {
    const s = openMemoryStore();
    await seedSource(s, 0);
    await seedGrowth(s, 70, 1);
    await s.run(`INSERT INTO metrics (ds_id, name, ts, value) VALUES ('ds1', 'db_size_bytes', ?, ?)`, nowSec(), 84 * 1e9);
    const forecasts = await computeDiskForecasts(s, 'ds1');
    expect(forecasts).toHaveLength(1);
    expect(forecasts[0].daysUntilFull).toBeGreaterThan(10);
    expect(forecasts[0].daysUntilFull).toBeLessThan(22);
    expect(forecasts[0].recommendedAddBytes).toBeGreaterThan(100e9);
    expect(await diskForecastFindings(s, 'ds1')).toBe(1);
    const f = await s.all<{ severity: string; recommendation: string }>(
      `SELECT * FROM advisor_findings WHERE code = 'capacity.disk.forecast'`,
    );
    expect(f[0].severity).toBe('warning');
    expect(f[0].recommendation).toMatch(/Add at least \d+.*(GB|TB)/);
    expect(await diskForecastFindings(s, 'ds1')).toBe(0);
  });

  it('stays quiet for flat or slowly-growing disks', async () => {
    const s = openMemoryStore();
    await seedSource(s, 0);
    await seedGrowth(s, 50, 0.005);
    expect(await computeDiskForecasts(s, 'ds1')).toHaveLength(0);
  });
});
