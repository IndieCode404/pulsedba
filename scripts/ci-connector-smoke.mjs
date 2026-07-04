// CI-only: verifies the reference connectors against live service containers.
// Runs testConnection + collect + sessions for Postgres and SQL Server.
import { setTimeout as sleep } from 'node:timers/promises';

// Run via `npx tsx scripts/ci-connector-smoke.mjs` so TS sources load directly.
const { postgresConnector } = await import('../packages/server/src/connectors/postgres/index.ts');
const { mssqlConnector } = await import('../packages/server/src/connectors/mssql/index.ts');

async function waitFor(name, fn, attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    const r = await fn();
    if (r.ok) return r;
    console.log(`[${name}] waiting… (${r.message})`);
    await sleep(5000);
  }
  throw new Error(`${name} never became ready`);
}

async function exercise(name, connector, cfg) {
  const test = await waitFor(name, () => connector.testConnection(cfg));
  console.log(`[${name}] connected: ${test.serverVersion}`);
  const result = await connector.collect(cfg);
  if (!result.metrics.length) throw new Error(`${name}: collect returned no metrics`);
  console.log(`[${name}] collected ${result.metrics.length} metrics, ` +
    `${result.findings?.length ?? 0} findings, ${result.topQueries?.length ?? 0} top queries`);
  const sessions = await connector.sessions(cfg);
  console.log(`[${name}] sessions: ${sessions.length}`);
}

await exercise('postgres', postgresConnector, {
  host: '127.0.0.1', port: 5432, database: 'postgres',
  username: 'postgres', password: process.env.CI_PG_PASSWORD,
});

await exercise('mssql', mssqlConnector, {
  host: '127.0.0.1', port: 1433, database: 'master',
  username: 'sa', password: process.env.CI_MSSQL_PASSWORD, ssl: true, sslVerify: false,
});

console.log('✅ live connector smoke passed');
