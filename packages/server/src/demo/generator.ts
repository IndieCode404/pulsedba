import type { DatabaseSync } from 'node:sqlite';
import { nowSec } from '../db/index.js';
import { createDataSource } from '../datasources/store.js';
import { insertCostRecords, type CostRecord } from '../cost/importers.js';
import { runDiskForecasts } from '../capacity/forecast.js';

/**
 * Demo mode: seeds synthetic-but-realistic data for all 8 engines so anyone
 * can explore PulseDBA without connecting a real database. Entirely local.
 */
let seed = 42;
function rnd(): number {
  // deterministic LCG so demo data is reproducible
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}

function wave(t: number, period: number, amp: number, base: number, noise: number): number {
  return base + amp * Math.sin((2 * Math.PI * t) / period) + (rnd() - 0.5) * noise;
}

const DEMO_ENGINES: { engine: string; name: string; env: string }[] = [
  { engine: 'mssql', name: 'demo-sqlserver-prod', env: 'production' },
  { engine: 'postgres', name: 'demo-postgres-prod', env: 'production' },
  { engine: 'oracle', name: 'demo-oracle-erp', env: 'production' },
  { engine: 'db2', name: 'demo-db2-finance', env: 'production' },
  { engine: 'rds', name: 'demo-rds-fleet', env: 'production' },
  { engine: 'aurora', name: 'demo-aurora-orders', env: 'production' },
  { engine: 'redshift', name: 'demo-redshift-dwh', env: 'analytics' },
  { engine: 'couchbase', name: 'demo-couchbase-cache', env: 'production' },
];

const DEMO_QUERIES = [
  'SELECT o.*, c.name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.created_at > ?',
  'UPDATE inventory SET qty = qty - ? WHERE sku = ?',
  'SELECT COUNT(*) FROM events WHERE tenant_id = ? AND ts BETWEEN ? AND ?',
  'SELECT * FROM invoices WHERE status = ? ORDER BY due_date LIMIT 100',
  'INSERT INTO audit_log (actor, action, payload) VALUES (?, ?, ?)',
  'SELECT p.*, SUM(s.amount) FROM products p LEFT JOIN sales s ON s.product_id = p.id GROUP BY p.id',
  'DELETE FROM sessions WHERE last_seen < ?',
  'SELECT * FROM shipments sh JOIN routes r ON r.id = sh.route_id WHERE r.region = ?',
];

export function isDemoSeeded(db: DatabaseSync): boolean {
  const r = db.prepare('SELECT COUNT(*) AS n FROM datasources WHERE is_demo = 1').get() as { n: number };
  return r.n > 0;
}

export function seedDemo(db: DatabaseSync, days = 30): { datasources: number; metrics: number } {
  if (isDemoSeeded(db)) removeDemo(db);
  seed = 42;
  db.exec('BEGIN');
  try {
    const result = seedDemoInner(db, days);
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function seedDemoInner(db: DatabaseSync, days: number): { datasources: number; metrics: number } {
  const now = nowSec();
  const stepSec = 900; // 15-minute samples
  let metricCount = 0;

  for (const [idx, spec] of DEMO_ENGINES.entries()) {
    const ds = createDataSource(db, {
      name: spec.name,
      engine: spec.engine,
      environment: spec.env,
      tags: ['demo'],
      connection: { host: 'demo.local', username: 'demo', password: 'demo' },
      is_demo: true,
    });
    db.prepare(`UPDATE datasources SET last_collect_at = ?, last_status = 'ok' WHERE id = ?`).run(now, ds.id);

    const insMetric = db.prepare('INSERT INTO metrics (ds_id, name, ts, value, dims) VALUES (?, ?, ?, ?, ?)');
    const daySec = 86400;
    for (let ts = now - days * daySec; ts <= now; ts += stepSec) {
      const dayPhase = ts % daySec;
      const busy = dayPhase > 8 * 3600 && dayPhase < 20 * 3600 ? 1 : 0.4;
      const cpu = Math.min(99, Math.max(1, wave(ts, daySec, 20 * busy, 35 * busy, 12)));
      insMetric.run(ds.id, 'cpu_percent', ts, cpu, null);
      insMetric.run(ds.id, 'connections', ts, Math.max(1, Math.round(wave(ts, daySec, 40 * busy, 80 * busy, 20))), null);
      insMetric.run(ds.id, 'cache_hit_ratio', ts, Math.min(100, wave(ts, daySec * 3, 2, 96, 1.5)), null);
      insMetric.run(ds.id, 'disk_used_pct', ts, Math.min(99, 55 + idx * 3 + ((ts - (now - days * daySec)) / (days * daySec)) * 12 + (rnd() - 0.5)), null);
      insMetric.run(ds.id, 'replication_lag_sec', ts, Math.max(0, wave(ts, daySec / 2, 3, 2, 4)), null);
      insMetric.run(ds.id, 'blocked_sessions', ts, rnd() > 0.97 ? Math.round(rnd() * 8) : 0, null);
      // failed logins: quiet baseline with a spike in the last 3 hours on source #0
      const spike = idx === 0 && now - ts < 3 * 3600;
      insMetric.run(ds.id, 'failed_logins', ts, spike ? 4 + Math.round(rnd() * 8) : rnd() > 0.9 ? 1 : 0, null);
      metricCount += 7;
    }
    // A recent incident on the first two sources: CPU spike in the last 2h
    if (idx < 2) {
      for (let ts = now - 2 * 3600; ts <= now; ts += stepSec) {
        insMetric.run(ds.id, 'cpu_percent', ts, 92 + rnd() * 6, null);
        metricCount++;
      }
    }

    // Query stats
    const insQ = db.prepare(
      `INSERT INTO query_stats (ds_id, ts, query_hash, query_text, db_name, exec_count, total_time_ms, avg_time_ms, rows_processed, wait_info)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const [qi, q] of DEMO_QUERIES.entries()) {
      const execs = Math.round(1000 + rnd() * 50000);
      const avg = 2 + rnd() * (qi === 0 ? 800 : 120);
      insQ.run(ds.id, now, `demo-${idx}-${qi}`, q, 'appdb', execs, execs * avg, avg,
        Math.round(execs * rnd() * 50), qi === 1 ? 'LOCK waits observed' : null);
    }

    // Findings
    const insF = db.prepare(
      `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    if (spec.engine === 'mssql') {
      insF.run(ds.id, now, 'warning', 'mssql.index.missing',
        'Missing index on orders(customer_id, created_at)',
        'Plan cache shows 41k scans/day on dbo.orders that an index would satisfy.',
        'CREATE NONCLUSTERED INDEX IX_orders_customer_created ON dbo.orders(customer_id, created_at) INCLUDE (status);');
    }
    if (spec.engine === 'postgres') {
      insF.run(ds.id, now, 'warning', 'pg.bloat.dead_tuples', 'Table bloat: events',
        '4.2M dead tuples vs 9.1M live; last autovacuum 26 hours ago.',
        'Lower autovacuum_vacuum_scale_factor for the events table or schedule a manual VACUUM ANALYZE.');
    }
    if (spec.engine === 'redshift') {
      insF.run(ds.id, now, 'warning', 'rs.table.design', 'Table fact_sales: row skew 7.3x, 34% unsorted',
        '312M rows, 48 GB. Skewed distribution causes hot slices.',
        'Review DISTKEY choice (consider customer_id) and schedule VACUUM SORT.');
    }
    if (spec.engine === 'oracle') {
      insF.run(ds.id, now, 'critical', 'ora.tablespace.full', 'Tablespace USERS at 93%',
        'Autoextend headroom may be exhausted within ~9 days at current growth.',
        'Add a datafile or raise AUTOEXTEND MAXSIZE.');
    }
    if (spec.engine === 'mssql') {
      insF.run(ds.id, now, 'warning', 'security.login.failed_spike',
        '23 failed logins since last check',
        'Recent failures: app_svc@vpn-203, app_svc@vpn-203, sa@203.0.113.87, sa@203.0.113.87, admin@203.0.113.87.',
        'Check for brute-force attempts or a misconfigured application retrying with bad credentials. Consider locking the account or blocking the source host.');
      insF.run(ds.id, now, 'warning', 'security.privilege.drift',
        'Admin privilege change detected: +contractor_jsmith',
        'Admin-level principals changed. Added: [contractor_jsmith]. Removed: [none]. Current admins: sa, dba_team, contractor_jsmith.',
        'Confirm this change went through your change-management process. Unexpected admin grants are a common escalation indicator — revoke and investigate if unplanned.');
    }
    if (spec.engine === 'postgres') {
      insF.run(ds.id, now, 'info', 'security.login.new',
        'New login pattern: analyst_kchen@vpn-88',
        'User "analyst_kchen" connected from "vpn-88" for the first time on this source.',
        'Verify this is an expected user/application host. If unexpected, review the account and its grants immediately.');
    }
    if (spec.engine === 'couchbase') {
      insF.run(ds.id, now, 'warning', 'cb.bucket.quota', 'Bucket sessions at 91.4% of RAM quota',
        'High quota usage causes ejections and disk fetches (latency spikes).',
        'Increase the bucket RAM quota or add data-service nodes.');
    }

    // Capacity objects
    for (let t = 0; t < 8; t++) {
      insMetric.run(ds.id, 'object_size_bytes', now, Math.round((2 ** t) * 3e8 * (0.5 + rnd())),
        JSON.stringify({ object: ['orders', 'events', 'audit_log', 'invoices', 'sessions', 'inventory', 'shipments', 'sales'][t], kind: 'table' }));
      metricCount++;
    }
  }

  // Cost records: 90 days across AWS / Azure / OpenAI / Anthropic
  const records: CostRecord[] = [];
  const services: [string, string, number][] = [
    ['aws', 'Amazon RDS', 118], ['aws', 'Amazon Redshift', 240], ['aws', 'Amazon Aurora', 95],
    ['aws', 'Amazon EC2', 310], ['aws', 'Amazon S3', 42],
    ['azure', 'Azure SQL Database', 150], ['azure', 'Virtual Machines', 88],
    ['openai', 'gpt-4o', 22], ['anthropic', 'claude-sonnet-5', 31], ['anthropic', 'claude-opus-4-8', 18],
  ];
  for (let d = 90; d >= 0; d--) {
    const dayStart = (Math.floor(nowSec() / 86400) - d) * 86400;
    for (const [provider, service, base] of services) {
      const growth = provider === 'anthropic' || provider === 'openai' ? 1 + (90 - d) * 0.012 : 1 + (90 - d) * 0.002;
      const amount = base * growth * (0.85 + rnd() * 0.3);
      records.push({
        provider, service, resource: service.includes('Redshift') ? 'demo-redshift-dwh' : null,
        environment: 'production', tag: null,
        periodStart: dayStart, periodEnd: dayStart + 86400,
        amount: Math.round(amount * 100) / 100, currency: 'USD',
        usageQty: provider === 'openai' || provider === 'anthropic' ? Math.round(amount * 1e6 / 10) : null,
        usageUnit: provider === 'openai' || provider === 'anthropic' ? 'tokens' : null,
        meta: null,
      });
    }
  }
  insertCostRecords(db, records);

  // Real computed disk forecasts over the synthetic growth trend
  runDiskForecasts(db);

  const hasBudget = (db.prepare('SELECT COUNT(*) AS n FROM budgets').get() as { n: number }).n;
  if (!hasBudget) {
    db.prepare('INSERT INTO budgets (name, provider, monthly_limit) VALUES (?, ?, ?)')
      .run('Total cloud budget', null, 35000);
    db.prepare('INSERT INTO budgets (name, provider, monthly_limit) VALUES (?, ?, ?)')
      .run('AI spend cap', 'anthropic', 2500);
  }

  return { datasources: DEMO_ENGINES.length, metrics: metricCount };
}

export function removeDemo(db: DatabaseSync): void {
  const ids = (db.prepare('SELECT id FROM datasources WHERE is_demo = 1').all() as { id: string }[]).map((r) => r.id);
  for (const id of ids) {
    for (const t of ['login_seen', 'security_snapshots', 'failed_login_cursor']) {
      try { db.prepare(`DELETE FROM ${t} WHERE ds_id = ?`).run(id); } catch { /* table not created yet */ }
    }
    db.prepare('DELETE FROM metrics WHERE ds_id = ?').run(id);
    db.prepare('DELETE FROM query_stats WHERE ds_id = ?').run(id);
    db.prepare('DELETE FROM advisor_findings WHERE ds_id = ?').run(id);
    db.prepare('DELETE FROM alert_events WHERE ds_id = ?').run(id);
    db.prepare('DELETE FROM datasources WHERE id = ?').run(id);
  }
}
