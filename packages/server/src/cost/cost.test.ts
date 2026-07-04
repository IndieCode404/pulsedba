import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PULSEDBA_HOME ??= mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { parseCsv, parseCostCsv, detectFormat, insertCostRecords } = await import('./importers.js');
const { tokenCost } = await import('./pricing.js');
const { linearForecast, projectMonthEnd } = await import('./forecast.js');
const { openMemoryStore } = await import('../db/index.js');
const { costSummary } = await import('./insights.js');

describe('CSV parsing', () => {
  it('handles quotes, commas, and CRLF', () => {
    const rows = parseCsv('a,"b,1","say ""hi"""\r\nx,y,z\n');
    expect(rows).toEqual([
      ['a', 'b,1', 'say "hi"'],
      ['x', 'y', 'z'],
    ]);
  });
});

describe('cost importers', () => {
  it('imports AWS Cost Explorer exports', () => {
    const csv = 'Service,Date,Amortized cost ($)\nAmazon RDS,2026-06-01,12.34\nAmazon Redshift,2026-06-01,45.00\n';
    const recs = parseCostCsv(csv);
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ provider: 'aws', service: 'Amazon RDS', amount: 12.34 });
  });

  it('imports Azure exports', () => {
    const csv = 'MeterCategory,Date,CostInBillingCurrency,BillingCurrencyCode\nAzure SQL Database,2026-06-02,99.5,USD\n';
    const recs = parseCostCsv(csv);
    expect(recs[0]).toMatchObject({ provider: 'azure', service: 'Azure SQL Database', amount: 99.5 });
  });

  it('imports LLM usage and computes token cost from the price table', () => {
    const csv = 'date,model,input_tokens,output_tokens\n2026-06-03,claude-sonnet-5,1000000,200000\n';
    const recs = parseCostCsv(csv, 'anthropic');
    // 1M in @$3 + 0.2M out @$15 = 3 + 3 = 6
    expect(recs[0].amount).toBeCloseTo(6, 5);
    expect(recs[0].usageUnit).toBe('tokens');
  });

  it('imports the generic manual format', () => {
    const csv = 'provider,service,resource,environment,date,amount,currency\ndatadog,APM,,production,2026-06-04,150,USD\n';
    const recs = parseCostCsv(csv);
    expect(recs[0]).toMatchObject({ provider: 'datadog', amount: 150 });
  });

  it('rejects unknown formats with a helpful error', () => {
    expect(() => parseCostCsv('foo,bar\n1,2\n')).toThrow(/Unrecognized/);
  });

  it('detects formats from headers', () => {
    expect(detectFormat(['Service', 'Date', 'Amortized cost ($)'])).toBe('aws-ce');
    expect(detectFormat(['MeterCategory', 'Date', 'Cost'])).toBe('azure');
    expect(detectFormat(['date', 'model', 'input_tokens'])).toBe('llm-usage');
  });
});

describe('token pricing', () => {
  it('prices known models and returns null for unknown', () => {
    expect(tokenCost('anthropic', 'claude-sonnet-5', 1_000_000, 0)).toBe(3);
    expect(tokenCost('acme', 'unknown-model-x', 1000, 1000)).toBeNull();
  });
});

describe('forecasting', () => {
  it('projects a linear trend', () => {
    const hist = Array.from({ length: 10 }, (_, i) => ({ dayTs: i * 86400, amount: 100 + i * 10 }));
    const f = linearForecast(hist, 1);
    expect(f.slopePerDay).toBeCloseTo(10, 3);
    expect(f.projectedDaily).toBeCloseTo(200, 1);
  });

  it('projects month-end = MTD + forecast of remaining days', () => {
    const now = new Date(Date.UTC(2026, 5, 15)); // June 15
    const monthStart = Date.UTC(2026, 5, 1) / 1000;
    const hist = Array.from({ length: 15 }, (_, i) => ({ dayTs: monthStart + i * 86400, amount: 100 }));
    const p = projectMonthEnd(hist, now);
    expect(p.monthToDate).toBe(1500);
    expect(p.daysLeft).toBe(15);
    expect(p.projectedTotal).toBeCloseTo(3000, -2); // flat $100/day → ~$3000
  });
});

describe('cost summary', () => {
  it('aggregates by provider and evaluates budgets', async () => {
    const store = openMemoryStore();
    const now = new Date();
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
    await insertCostRecords(store, [
      { provider: 'aws', service: 'RDS', resource: null, environment: null, tag: null, periodStart: monthStart, periodEnd: monthStart + 86400, amount: 500, currency: 'USD', usageQty: null, usageUnit: null, meta: null },
      { provider: 'anthropic', service: 'claude-sonnet-5', resource: null, environment: null, tag: null, periodStart: monthStart, periodEnd: monthStart + 86400, amount: 50, currency: 'USD', usageQty: null, usageUnit: null, meta: null },
    ]);
    await store.run('INSERT INTO budgets (name, provider, monthly_limit) VALUES (?, ?, ?)', 'AI cap', 'anthropic', 40);
    const s = await costSummary(store, now);
    expect(s.monthToDate).toBe(550);
    expect(s.byProvider.find((p) => p.provider === 'aws')?.amount).toBe(500);
    const budget = s.budgets.find((b) => b.name === 'AI cap')!;
    expect(budget.spent).toBe(50);
    expect(budget.spent).toBeGreaterThan(budget.monthly_limit);
  });
});
