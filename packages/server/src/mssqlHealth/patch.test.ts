import { describe, expect, it } from 'vitest';
import { computePatchStatus, MSSQL_PATCH_REFERENCE } from './patchReference.js';

describe('MSSQL patch compliance', () => {
  const now = new Date('2026-07-01T00:00:00Z');

  it('flags builds behind the latest CU with a lag in days', () => {
    const s = computePatchStatus('16.0.4115.5', MSSQL_PATCH_REFERENCE, now)!;
    expect(s.productName).toBe('SQL Server 2022');
    expect(s.buildsBehind).toBe(true);
    expect(s.patchLagDays).toBeGreaterThan(30);
    expect(s.outOfSupport).toBe(false);
  });

  it('reports current builds as lag 0', () => {
    const s = computePatchStatus('16.0.4185.3', MSSQL_PATCH_REFERENCE, now)!;
    expect(s.buildsBehind).toBe(false);
    expect(s.patchLagDays).toBe(0);
  });

  it('treats newer-than-reference builds as current (reference may age)', () => {
    const s = computePatchStatus('16.0.9999.1', MSSQL_PATCH_REFERENCE, now)!;
    expect(s.buildsBehind).toBe(false);
  });

  it('flags out-of-extended-support versions', () => {
    const s = computePatchStatus('12.0.6000.0', MSSQL_PATCH_REFERENCE, now)!;
    expect(s.outOfSupport).toBe(true);
  });

  it('returns null for unknown version prefixes', () => {
    expect(computePatchStatus('9.0.5000.0', MSSQL_PATCH_REFERENCE, now)).toBeNull();
  });

  it('compares builds numerically, not lexically', () => {
    // 16.0.4185.3 vs 16.0.999.9 — numeric compare: 4185 > 999
    const s = computePatchStatus('16.0.999.9', MSSQL_PATCH_REFERENCE, now)!;
    expect(s.buildsBehind).toBe(true);
  });
});
