import { nowSec } from '../db/index.js';
import type { Store } from '../db/store.js';
import { createDataSource } from '../datasources/store.js';
import { insertCostRecords, type CostRecord } from '../cost/importers.js';
import { runDiskForecasts } from '../capacity/forecast.js';
import { saveInventory } from '../inventory/store.js';
import type { InstanceInventory } from '../connectors/types.js';

/**
 * Demo mode: seeds synthetic-but-realistic data for all 8 engines so anyone
 * can explore PulseDBA without connecting a real database. Entirely local.
 */
let seed = 42;
function rnd(): number {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}

function wave(t: number, period: number, amp: number, base: number, noise: number): number {
  return base + amp * Math.sin((2 * Math.PI * t) / period) + (rnd() - 0.5) * noise;
}

const DEMO_ENGINES: { engine: string; name: string; env: string; version: string; edition: string; os: string }[] = [
  { engine: 'mssql', name: 'demo-sqlserver-prod', env: 'production', version: 'Microsoft SQL Server 2022 (RTM-CU12) 16.0.4115.5', edition: 'Enterprise Edition', os: 'Windows Server 2022' },
  { engine: 'postgres', name: 'demo-postgres-prod', env: 'production', version: 'PostgreSQL 16.3', edition: 'Community', os: 'Ubuntu 22.04' },
  { engine: 'oracle', name: 'demo-oracle-erp', env: 'production', version: 'Oracle Database 19c (19.21.0.0.0)', edition: 'Enterprise Edition', os: 'Oracle Linux 8' },
  { engine: 'db2', name: 'demo-db2-finance', env: 'production', version: 'DB2 v11.5.9.0', edition: 'Advanced Edition', os: 'AIX 7.3' },
  { engine: 'rds', name: 'demo-rds-fleet', env: 'production', version: 'PostgreSQL 15.6 (db.r6g.2xlarge)', edition: 'RDS Multi-AZ', os: 'AWS-managed' },
  { engine: 'aurora', name: 'demo-aurora-orders', env: 'production', version: 'Aurora MySQL 3.06 (8.0-compatible)', edition: 'Aurora provisioned', os: 'AWS-managed' },
  { engine: 'redshift', name: 'demo-redshift-dwh', env: 'analytics', version: 'Redshift 1.0.63269 (ra3.4xlarge x4)', edition: 'Provisioned RA3', os: 'AWS-managed' },
  { engine: 'couchbase', name: 'demo-couchbase-cache', env: 'production', version: 'Couchbase Server 7.6.1', edition: 'Enterprise', os: 'RHEL 9' },
];

const DEMO_DBS = ['appdb', 'orders', 'billing', 'analytics', 'audit', 'staging', 'hr', 'reporting'];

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

export async function isDemoSeeded(s: Store): Promise<boolean> {
  const r = await s.get<{ n: number }>('SELECT COUNT(*) AS n FROM datasources WHERE is_demo = 1');
  return (r?.n ?? 0) > 0;
}

export async function seedDemo(s: Store, days = 30): Promise<{ datasources: number; metrics: number }> {
  if (await isDemoSeeded(s)) await removeDemo(s);
  seed = 42;
  let result = { datasources: 0, metrics: 0 };
  await s.tx(async () => {
    result = await seedDemoInner(s, days);
  });
  return result;
}

async function seedDemoInner(s: Store, days: number): Promise<{ datasources: number; metrics: number }> {
  const now = nowSec();
  const stepSec = 900;
  let metricCount = 0;

  for (const [idx, spec] of DEMO_ENGINES.entries()) {
    const ds = await createDataSource(s, {
      name: spec.name,
      engine: spec.engine,
      environment: spec.env,
      tags: ['demo'],
      connection: { host: 'demo.local', username: 'demo', password: 'demo' },
      is_demo: true,
    });
    await s.run(`UPDATE datasources SET last_collect_at = ?, last_status = 'ok' WHERE id = ?`, now, ds.id);

    const insMetric = (name: string, ts: number, value: number, dims: string | null) =>
      s.run('INSERT INTO metrics (ds_id, name, ts, value, dims) VALUES (?, ?, ?, ?, ?)', ds.id, name, ts, value, dims);

    const daySec = 86400;
    for (let ts = now - days * daySec; ts <= now; ts += stepSec) {
      const dayPhase = ts % daySec;
      const busy = dayPhase > 8 * 3600 && dayPhase < 20 * 3600 ? 1 : 0.4;
      await insMetric('cpu_percent', ts, Math.min(99, Math.max(1, wave(ts, daySec, 20 * busy, 35 * busy, 12))), null);
      await insMetric('connections', ts, Math.max(1, Math.round(wave(ts, daySec, 40 * busy, 80 * busy, 20))), null);
      await insMetric('cache_hit_ratio', ts, Math.min(100, wave(ts, daySec * 3, 2, 96, 1.5)), null);
      await insMetric('disk_used_pct', ts, Math.min(99, 55 + idx * 3 + ((ts - (now - days * daySec)) / (days * daySec)) * 12 + (rnd() - 0.5)), null);
      await insMetric('replication_lag_sec', ts, Math.max(0, wave(ts, daySec / 2, 3, 2, 4)), null);
      await insMetric('blocked_sessions', ts, rnd() > 0.97 ? Math.round(rnd() * 8) : 0, null);
      const spike = idx === 0 && now - ts < 3 * 3600;
      await insMetric('failed_logins', ts, spike ? 4 + Math.round(rnd() * 8) : rnd() > 0.9 ? 1 : 0, null);
      metricCount += 7;
    }
    if (idx < 2) {
      for (let ts = now - 2 * 3600; ts <= now; ts += stepSec) {
        await insMetric('cpu_percent', ts, 92 + rnd() * 6, null);
        metricCount++;
      }
    }

    for (const [qi, q] of DEMO_QUERIES.entries()) {
      const execs = Math.round(1000 + rnd() * 50000);
      const avg = 2 + rnd() * (qi === 0 ? 800 : 120);
      await s.run(
        `INSERT INTO query_stats (ds_id, ts, query_hash, query_text, db_name, exec_count, total_time_ms, avg_time_ms, rows_processed, wait_info)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ds.id, now, `demo-${idx}-${qi}`, q, 'appdb', execs, execs * avg, avg,
        Math.round(execs * rnd() * 50), qi === 1 ? 'LOCK waits observed' : null,
      );
    }

    const insF = (severity: string, code: string, title: string, detail: string, rec: string) =>
      s.run(
        `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ds.id, now, severity, code, title, detail, rec,
      );

    if (spec.engine === 'mssql') {
      await insF('warning', 'mssql.index.missing',
        'Missing index on orders(customer_id, created_at)',
        'Plan cache shows 41k scans/day on dbo.orders that an index would satisfy.',
        'CREATE NONCLUSTERED INDEX IX_orders_customer_created ON dbo.orders(customer_id, created_at) INCLUDE (status);');
      await insF('warning', 'security.login.failed_spike',
        '23 failed logins since last check',
        'Recent failures: app_svc@vpn-203, app_svc@vpn-203, sa@203.0.113.87, sa@203.0.113.87, admin@203.0.113.87.',
        'Check for brute-force attempts or a misconfigured application retrying with bad credentials. Consider locking the account or blocking the source host.');
      await insF('warning', 'security.privilege.drift',
        'Admin privilege change detected: +contractor_jsmith',
        'Admin-level principals changed. Added: [contractor_jsmith]. Removed: [none]. Current admins: sa, dba_team, contractor_jsmith.',
        'Confirm this change went through your change-management process. Unexpected admin grants are a common escalation indicator — revoke and investigate if unplanned.');
    }
    if (spec.engine === 'postgres') {
      await insF('warning', 'pg.bloat.dead_tuples', 'Table bloat: events',
        '4.2M dead tuples vs 9.1M live; last autovacuum 26 hours ago.',
        'Lower autovacuum_vacuum_scale_factor for the events table or schedule a manual VACUUM ANALYZE.');
      await insF('info', 'security.login.new',
        'New login pattern: analyst_kchen@vpn-88',
        'User "analyst_kchen" connected from "vpn-88" for the first time on this source.',
        'Verify this is an expected user/application host. If unexpected, review the account and its grants immediately.');
    }
    if (spec.engine === 'redshift') {
      await insF('warning', 'rs.table.design', 'Table fact_sales: row skew 7.3x, 34% unsorted',
        '312M rows, 48 GB. Skewed distribution causes hot slices.',
        'Review DISTKEY choice (consider customer_id) and schedule VACUUM SORT.');
    }
    if (spec.engine === 'oracle') {
      await insF('critical', 'ora.tablespace.full', 'Tablespace USERS at 93%',
        'Autoextend headroom may be exhausted within ~9 days at current growth.',
        'Add a datafile or raise AUTOEXTEND MAXSIZE.');
    }
    if (spec.engine === 'couchbase') {
      await insF('warning', 'cb.bucket.quota', 'Bucket sessions at 91.4% of RAM quota',
        'High quota usage causes ejections and disk fetches (latency spikes).',
        'Increase the bucket RAM quota or add data-service nodes.');
    }

    for (let t = 0; t < 8; t++) {
      await insMetric('object_size_bytes', now, Math.round((2 ** t) * 3e8 * (0.5 + rnd())),
        JSON.stringify({ object: ['orders', 'events', 'audit_log', 'invoices', 'sessions', 'inventory', 'shipments', 'sales'][t], kind: 'table' }));
      metricCount++;
    }

    // Deep MSSQL health-tier demo: patch, AG matrix, backups, agent jobs, integrity
    if (spec.engine === 'mssql') {
      await insMetric('patch_lag_days', now, 87, null);
      await insMetric('backup_age_hours', now, 41.5, null);
      await insMetric('backup_dbs_without_full', now, 1, null);
      await insMetric('agent_job_failures', now, 1, null);
      await insMetric('suspect_pages', now, 0, null);
      await insMetric('checkdb_age_days', now, 22, null);
      metricCount += 6;
      await insF('info', 'mssql.patch.behind',
        'SQL Server 2022 build 16.0.4115.5 is behind CU21 (16.0.4185.3)',
        'The latest update was released 87 days ago (current level CU12).',
        'Schedule the latest Cumulative Update in the next patch window. Review the CU fix list; patch a non-production instance first.');
      await insF('warning', 'mssql.ag.data_at_risk',
        'AG AG-Orders: ~140s of data at risk for orders on SQLNODE3 (DR)',
        'Estimated data loss on failover (last_commit delta): 140s; log send queue 51840 KB.',
        'For async replicas this is your RPO exposure — verify it is within the agreed RPO. Check network throughput and primary log generation rate.');
      await insF('critical', 'mssql.backup.log_chain',
        'billing: FULL recovery but no log backups',
        'The transaction log cannot be truncated and point-in-time recovery is impossible; the log file will grow until full.',
        'Start scheduled log backups (e.g. every 15 min) or switch to SIMPLE recovery if PITR is not required.');
      await insF('warning', 'mssql.integrity.checkdb_stale',
        'audit: DBCC CHECKDB last clean 22 days ago',
        'Undetected corruption can silently invalidate backups taken since it occurred.',
        'Schedule DBCC CHECKDB (or PHYSICAL_ONLY on very large DBs) at least weekly, ideally on a restored copy.');

      const insAg = (replica: string, dbn: string, role: string, mode: string, state: string,
        sendKb: number | null, redoKb: number | null, loss: number | null, susp: number) =>
        s.run(
          `INSERT INTO ag_replica_state (ds_id, ag_name, replica, db_name, role, availability_mode, sync_state, log_send_queue_kb, redo_queue_kb, est_data_loss_sec, suspended, ts)
           VALUES (?, 'AG-Orders', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ds.id, replica, dbn, role, mode, state, sendKb, redoKb, loss, susp, now,
        );
      for (const dbn of ['orders', 'billing']) {
        await insAg('SQLNODE1', dbn, 'PRIMARY', 'SYNCHRONOUS_COMMIT', 'SYNCHRONIZED', 0, 0, null, 0);
        await insAg('SQLNODE2', dbn, 'SECONDARY', 'SYNCHRONOUS_COMMIT', 'SYNCHRONIZED', 12, 40, 0, 0);
        await insAg('SQLNODE3', dbn, 'SECONDARY', 'ASYNCHRONOUS_COMMIT',
          dbn === 'orders' ? 'SYNCHRONIZING' : 'SYNCHRONIZED',
          dbn === 'orders' ? 51840 : 210, dbn === 'orders' ? 8300 : 95,
          dbn === 'orders' ? 140 : 4, 0);
      }

      const insBk = (dbn: string, model: string, fullAge: number | null, logAge: number | null, chain: number) =>
        s.run(
          `INSERT INTO backup_status (ds_id, db_name, recovery_model, last_full_ts, last_diff_ts, last_log_ts, full_age_hours, log_age_hours, chain_ok, ts)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
          ds.id, dbn, model,
          fullAge === null ? null : now - Math.round(fullAge * 3600),
          logAge === null ? null : now - Math.round(logAge * 3600),
          fullAge, logAge, chain, now,
        );
      await insBk('orders', 'FULL', 6.2, 0.2, 1);
      await insBk('appdb', 'FULL', 8.1, 0.3, 1);
      await insBk('billing', 'FULL', 41.5, null, 0);
      await insBk('staging', 'SIMPLE', 30.0, null, 1);
      await insBk('hr', 'SIMPLE', null, null, 0);

      const insJob = (name: string, outcome: string, ageH: number, durS: number, msg: string | null) =>
        s.run(
          `INSERT INTO agent_job_status (ds_id, job_name, enabled, last_run_ts, last_outcome, last_duration_sec, last_message, ts)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
          ds.id, name, now - Math.round(ageH * 3600), outcome, durS, msg, now,
        );
      await insJob('DatabaseBackup - FULL', 'Succeeded', 6.2, 1860, null);
      await insJob('DatabaseBackup - LOG', 'Failed', 0.4,
        12, 'Executed as user: NT SERVICE\\SQLSERVERAGENT. Operating system error 112 (There is not enough space on the disk.)');
      await insJob('IndexOptimize - USER_DATABASES', 'Succeeded', 27.1, 5430, null);
      await insJob('DBCC CHECKDB - USER_DATABASES', 'Succeeded', 22 * 24, 7210, null);
      await insJob('Purge job history', 'Succeeded', 12.5, 8, null);
    }

    // Inventory: instance + databases (categorized fleet view)
    const dbCount = 4 + Math.round(rnd() * 4);
    const inv: InstanceInventory = {
      version: spec.version,
      edition: spec.edition,
      hostOs: spec.os,
      uptimeSec: Math.round(30 * 86400 + rnd() * 200 * 86400),
      properties: { environment: spec.env, collation: 'default', ha: idx % 2 === 0 ? 'yes' : 'no' },
      databases: Array.from({ length: dbCount }, (_, i) => ({
        name: DEMO_DBS[i % DEMO_DBS.length],
        sizeBytes: Math.round(1e9 * (1 + rnd() * 400)),
        state: rnd() > 0.95 ? 'RESTORING' : 'ONLINE',
        recoveryModel: spec.engine === 'mssql' ? (i === 0 ? 'FULL' : 'SIMPLE') : null,
        owner: i === 0 ? 'sa' : 'app_owner',
        created: new Date((now - Math.round(rnd() * 900) * 86400) * 1000).toISOString().slice(0, 10),
        compatLevel: spec.engine === 'mssql' ? '160' : null,
        lastBackup: now - Math.round(rnd() * 3 * 86400),
      })),
    };
    await saveInventory(s, ds.id, inv);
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
  await insertCostRecords(s, records);
  await runDiskForecasts(s);

  const hasBudget = (await s.get<{ n: number }>('SELECT COUNT(*) AS n FROM budgets'))?.n ?? 0;
  if (!hasBudget) {
    await s.run('INSERT INTO budgets (name, provider, monthly_limit) VALUES (?, ?, ?)', 'Total cloud budget', null, 35000);
    await s.run('INSERT INTO budgets (name, provider, monthly_limit) VALUES (?, ?, ?)', 'AI spend cap', 'anthropic', 2500);
  }

  return { datasources: DEMO_ENGINES.length, metrics: metricCount };
}

export async function removeDemo(s: Store): Promise<void> {
  const ids = (await s.all<{ id: string }>('SELECT id FROM datasources WHERE is_demo = 1')).map((r) => r.id);
  const tables = [
    'login_seen', 'security_snapshots', 'failed_login_cursor',
    'inventory_instances', 'inventory_databases',
    'ag_replica_state', 'backup_status', 'agent_job_status',
    'metrics', 'query_stats', 'advisor_findings', 'alert_events',
  ];
  for (const id of ids) {
    for (const t of tables) await s.run(`DELETE FROM ${t} WHERE ds_id = ?`, id);
    await s.run('DELETE FROM datasources WHERE id = ?', id);
  }
}
