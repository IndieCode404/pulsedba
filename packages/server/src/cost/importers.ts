import type { Store } from '../db/store.js';
import { tokenCost } from './pricing.js';

/**
 * Cost importers. All parsing happens locally; files never leave the machine.
 * Supported formats:
 *  - AWS Cost Explorer CSV export / CUR-lite (service,date,cost columns)
 *  - Azure Cost Management CSV export
 *  - GCP Billing CSV export
 *  - OpenAI / Anthropic usage CSV exports (token counts → cost via price table)
 *  - Generic/manual CSV: provider,service,resource,environment,date,amount[,currency]
 */
export interface CostRecord {
  provider: string;
  service: string;
  resource: string | null;
  environment: string | null;
  tag: string | null;
  periodStart: number;
  periodEnd: number;
  amount: number;
  currency: string;
  usageQty: number | null;
  usageUnit: string | null;
  meta: string | null;
}

/** Minimal RFC-4180 CSV parser (quotes, embedded commas/newlines). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function headerIndex(header: string[], ...candidates: string[]): number {
  const lower = header.map((h) => h.trim().toLowerCase().replace(/^﻿/, ''));
  for (const c of candidates) {
    const i = lower.indexOf(c.toLowerCase());
    if (i >= 0) return i;
  }
  return -1;
}

function dayBounds(dateStr: string): { start: number; end: number } | null {
  const d = new Date(dateStr.length === 10 ? `${dateStr}T00:00:00Z` : dateStr);
  if (Number.isNaN(d.getTime())) return null;
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  return { start, end: start + 86400 };
}

export function detectFormat(header: string[]): string {
  if (headerIndex(header, 'lineItem/UsageStartDate') >= 0 || headerIndex(header, 'lineitem/productcode') >= 0) return 'aws-cur';
  if (headerIndex(header, 'Service', 'service') >= 0 && headerIndex(header, 'Amortized cost ($)', 'costs($)', 'cost ($)', 'unblended cost ($)') >= 0) return 'aws-ce';
  if (headerIndex(header, 'MeterCategory', 'ServiceName') >= 0 && headerIndex(header, 'CostInBillingCurrency', 'PreTaxCost', 'Cost') >= 0) return 'azure';
  if (headerIndex(header, 'service.description') >= 0 || (headerIndex(header, 'Service description') >= 0 && headerIndex(header, 'Cost ($)', 'cost') >= 0)) return 'gcp';
  if (headerIndex(header, 'model') >= 0 && headerIndex(header, 'input_tokens', 'n_context_tokens_total', 'usage_input_tokens') >= 0) return 'llm-usage';
  if (headerIndex(header, 'provider') >= 0 && headerIndex(header, 'amount') >= 0) return 'generic';
  return 'unknown';
}

export function parseCostCsv(text: string, providerHint?: string): CostRecord[] {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const header = rows[0];
  const data = rows.slice(1);
  const format = detectFormat(header);
  const out: CostRecord[] = [];

  const push = (r: Partial<CostRecord> & { provider: string; service: string; amount: number; periodStart: number; periodEnd: number }) => {
    if (!Number.isFinite(r.amount)) return;
    out.push({
      resource: null, environment: null, tag: null, currency: 'USD',
      usageQty: null, usageUnit: null, meta: null, ...r,
    });
  };

  if (format === 'aws-ce') {
    const iSvc = headerIndex(header, 'Service', 'service');
    const iDate = headerIndex(header, 'Date', 'date', 'Start date');
    const iCost = headerIndex(header, 'Amortized cost ($)', 'costs($)', 'cost ($)', 'unblended cost ($)');
    for (const r of data) {
      const b = dayBounds(r[iDate] ?? '');
      if (!b) continue;
      push({ provider: 'aws', service: r[iSvc] ?? 'unknown', amount: parseFloat(r[iCost] ?? '0'), periodStart: b.start, periodEnd: b.end });
    }
  } else if (format === 'aws-cur') {
    const iSvc = headerIndex(header, 'lineItem/ProductCode', 'product/ProductName');
    const iStart = headerIndex(header, 'lineItem/UsageStartDate');
    const iCost = headerIndex(header, 'lineItem/UnblendedCost');
    const iRes = headerIndex(header, 'lineItem/ResourceId');
    for (const r of data) {
      const b = dayBounds(r[iStart] ?? '');
      if (!b) continue;
      push({
        provider: 'aws', service: r[iSvc] ?? 'unknown',
        resource: iRes >= 0 ? r[iRes] || null : null,
        amount: parseFloat(r[iCost] ?? '0'), periodStart: b.start, periodEnd: b.end,
      });
    }
  } else if (format === 'azure') {
    const iSvc = headerIndex(header, 'MeterCategory', 'ServiceName');
    const iDate = headerIndex(header, 'Date', 'UsageDateTime');
    const iCost = headerIndex(header, 'CostInBillingCurrency', 'PreTaxCost', 'Cost');
    const iRes = headerIndex(header, 'ResourceName', 'InstanceId');
    const iCur = headerIndex(header, 'BillingCurrencyCode', 'Currency');
    for (const r of data) {
      const b = dayBounds(r[iDate] ?? '');
      if (!b) continue;
      push({
        provider: 'azure', service: r[iSvc] ?? 'unknown',
        resource: iRes >= 0 ? r[iRes] || null : null,
        amount: parseFloat(r[iCost] ?? '0'), periodStart: b.start, periodEnd: b.end,
        currency: iCur >= 0 ? r[iCur] || 'USD' : 'USD',
      });
    }
  } else if (format === 'gcp') {
    const iSvc = headerIndex(header, 'service.description', 'Service description');
    const iDate = headerIndex(header, 'usage_start_time', 'Usage start date', 'Start date');
    const iCost = headerIndex(header, 'cost', 'Cost ($)');
    for (const r of data) {
      const b = dayBounds(r[iDate] ?? '');
      if (!b) continue;
      push({ provider: 'gcp', service: r[iSvc] ?? 'unknown', amount: parseFloat(r[iCost] ?? '0'), periodStart: b.start, periodEnd: b.end });
    }
  } else if (format === 'llm-usage') {
    const iModel = headerIndex(header, 'model');
    const iDate = headerIndex(header, 'date', 'usage_date', 'aggregation_timestamp');
    const iIn = headerIndex(header, 'input_tokens', 'n_context_tokens_total', 'usage_input_tokens');
    const iOut = headerIndex(header, 'output_tokens', 'n_generated_tokens_total', 'usage_output_tokens');
    const iCost = headerIndex(header, 'cost', 'amount');
    const provider = providerHint ?? 'openai';
    for (const r of data) {
      const b = dayBounds(r[iDate] ?? '');
      if (!b) continue;
      const model = r[iModel] ?? 'unknown';
      const inTok = parseFloat(r[iIn] ?? '0') || 0;
      const outTok = iOut >= 0 ? parseFloat(r[iOut] ?? '0') || 0 : 0;
      const explicit = iCost >= 0 ? parseFloat(r[iCost] ?? '') : NaN;
      const amount = Number.isFinite(explicit) ? explicit : tokenCost(provider, model, inTok, outTok) ?? 0;
      push({
        provider, service: model, amount, periodStart: b.start, periodEnd: b.end,
        usageQty: inTok + outTok, usageUnit: 'tokens',
        meta: JSON.stringify({ input_tokens: inTok, output_tokens: outTok }),
      });
    }
  } else if (format === 'generic') {
    const iProv = headerIndex(header, 'provider');
    const iSvc = headerIndex(header, 'service');
    const iRes = headerIndex(header, 'resource');
    const iEnv = headerIndex(header, 'environment');
    const iDate = headerIndex(header, 'date');
    const iAmt = headerIndex(header, 'amount');
    const iCur = headerIndex(header, 'currency');
    for (const r of data) {
      const b = dayBounds(r[iDate] ?? '');
      if (!b) continue;
      push({
        provider: r[iProv] || 'manual', service: r[iSvc] || 'unknown',
        resource: iRes >= 0 ? r[iRes] || null : null,
        environment: iEnv >= 0 ? r[iEnv] || null : null,
        amount: parseFloat(r[iAmt] ?? '0'), periodStart: b.start, periodEnd: b.end,
        currency: iCur >= 0 ? r[iCur] || 'USD' : 'USD',
      });
    }
  } else {
    throw new Error(
      'Unrecognized CSV format. Use an AWS/Azure/GCP cost export, an OpenAI/Anthropic usage export, ' +
        'or the generic format: provider,service,resource,environment,date,amount[,currency]',
    );
  }
  return out;
}

export async function insertCostRecords(s: Store, records: CostRecord[]): Promise<number> {
  let n = 0;
  await s.tx(async () => {
    for (const r of records) {
      await s.run(
        `INSERT INTO cost_records (provider, service, resource, environment, tag, period_start, period_end, amount, currency, usage_qty, usage_unit, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.provider, r.service, r.resource, r.environment, r.tag, r.periodStart, r.periodEnd,
        r.amount, r.currency, r.usageQty, r.usageUnit, r.meta,
      );
      n++;
    }
  });
  return n;
}
