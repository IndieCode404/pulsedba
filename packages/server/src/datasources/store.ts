import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { nowSec } from '../db/index.js';
import { decryptSecret, encryptSecret } from '../vault/index.js';
import { getConnector } from '../connectors/registry.js';
import type { ConnectionConfig } from '../connectors/types.js';

export interface DataSourceRow {
  id: string;
  name: string;
  engine: string;
  environment: string;
  tags: string[];
  config: Record<string, unknown>;
  enabled: boolean;
  interval_sec: number;
  is_demo: boolean;
  created_at: number;
  last_collect_at: number | null;
  last_status: string | null;
  last_error: string | null;
}

function rowToDs(r: Record<string, unknown>): DataSourceRow {
  return {
    id: String(r.id),
    name: String(r.name),
    engine: String(r.engine),
    environment: String(r.environment),
    tags: JSON.parse(String(r.tags)) as string[],
    config: JSON.parse(String(r.config)) as Record<string, unknown>,
    enabled: Number(r.enabled) === 1,
    interval_sec: Number(r.interval_sec),
    is_demo: Number(r.is_demo) === 1,
    created_at: Number(r.created_at),
    last_collect_at: r.last_collect_at === null ? null : Number(r.last_collect_at),
    last_status: r.last_status === null ? null : String(r.last_status),
    last_error: r.last_error === null ? null : String(r.last_error),
  };
}

/** Split wizard input into non-secret config vs vault-encrypted secrets, per the connector's field specs. */
export function splitSecrets(
  engine: string,
  input: Record<string, unknown>,
): { config: Record<string, unknown>; secrets: Record<string, unknown> } {
  const meta = getConnector(engine).meta;
  const secretKeys = new Set(meta.fields.filter((f) => f.secret).map((f) => f.key));
  const config: Record<string, unknown> = {};
  const secrets: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    (secretKeys.has(k) ? secrets : config)[k] = v;
  }
  return { config, secrets };
}

export function createDataSource(
  db: DatabaseSync,
  input: {
    name: string;
    engine: string;
    environment?: string;
    tags?: string[];
    connection: Record<string, unknown>;
    interval_sec?: number;
    is_demo?: boolean;
  },
): DataSourceRow {
  getConnector(input.engine); // validates engine id
  const { config, secrets } = splitSecrets(input.engine, input.connection);
  const id = randomUUID();
  db.prepare(
    `INSERT INTO datasources (id, name, engine, environment, tags, config, secret, enabled, interval_sec, is_demo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(
    id,
    input.name,
    input.engine,
    input.environment ?? 'production',
    JSON.stringify(input.tags ?? []),
    JSON.stringify(config),
    Object.keys(secrets).length ? encryptSecret(secrets) : null,
    input.interval_sec ?? 60,
    input.is_demo ? 1 : 0,
    nowSec(),
  );
  return getDataSource(db, id)!;
}

export function listDataSources(db: DatabaseSync): DataSourceRow[] {
  return (db.prepare('SELECT * FROM datasources ORDER BY name').all() as Record<string, unknown>[]).map(
    rowToDs,
  );
}

export function getDataSource(db: DatabaseSync, id: string): DataSourceRow | null {
  const r = db.prepare('SELECT * FROM datasources WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? rowToDs(r) : null;
}

/** Full connection config (non-secret + decrypted secrets) for connector calls. Never exposed via API. */
export function getConnectionConfig(db: DatabaseSync, id: string): ConnectionConfig {
  const r = db.prepare('SELECT config, secret FROM datasources WHERE id = ?').get(id) as
    | { config: string; secret: string | null }
    | undefined;
  if (!r) throw new Error('data source not found');
  const config = JSON.parse(r.config) as Record<string, unknown>;
  const secrets = r.secret ? decryptSecret<Record<string, unknown>>(r.secret) : {};
  return { ...config, ...secrets };
}

export function updateDataSource(
  db: DatabaseSync,
  id: string,
  patch: {
    name?: string;
    environment?: string;
    tags?: string[];
    enabled?: boolean;
    interval_sec?: number;
    connection?: Record<string, unknown>;
  },
): DataSourceRow | null {
  const existing = getDataSource(db, id);
  if (!existing) return null;
  if (patch.connection) {
    const { config, secrets } = splitSecrets(existing.engine, patch.connection);
    db.prepare('UPDATE datasources SET config = ?, secret = ? WHERE id = ?').run(
      JSON.stringify(config),
      Object.keys(secrets).length ? encryptSecret(secrets) : null,
      id,
    );
  }
  db.prepare(
    `UPDATE datasources SET name = ?, environment = ?, tags = ?, enabled = ?, interval_sec = ? WHERE id = ?`,
  ).run(
    patch.name ?? existing.name,
    patch.environment ?? existing.environment,
    JSON.stringify(patch.tags ?? existing.tags),
    (patch.enabled ?? existing.enabled) ? 1 : 0,
    patch.interval_sec ?? existing.interval_sec,
    id,
  );
  return getDataSource(db, id);
}

export function deleteDataSource(db: DatabaseSync, id: string): void {
  for (const t of ['login_seen', 'security_snapshots', 'failed_login_cursor']) {
    try { db.prepare(`DELETE FROM ${t} WHERE ds_id = ?`).run(id); } catch { /* table not created yet */ }
  }
  db.prepare('DELETE FROM datasources WHERE id = ?').run(id);
  db.prepare('DELETE FROM metrics WHERE ds_id = ?').run(id);
  db.prepare('DELETE FROM metrics_hourly WHERE ds_id = ?').run(id);
  db.prepare('DELETE FROM query_stats WHERE ds_id = ?').run(id);
  db.prepare('DELETE FROM advisor_findings WHERE ds_id = ?').run(id);
  db.prepare('DELETE FROM alert_events WHERE ds_id = ?').run(id);
}
