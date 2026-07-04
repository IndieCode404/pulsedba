/**
 * PulseDBA Connector Interface
 * ----------------------------
 * A connector is a self-contained module that knows how to talk to one
 * database engine (or managed service). Adding an engine = adding a folder
 * under src/connectors/ and registering it in registry.ts.
 *
 * Rules for connector authors:
 *  - READ-ONLY: never mutate the monitored system (the only exception is the
 *    optional, user-initiated "create monitoring user" setup script).
 *  - Parameterize every query; never interpolate user input into SQL.
 *  - Degrade gracefully: if a privilege/extension/licensed view is missing,
 *    return what you can and surface a Finding explaining what's unavailable.
 *  - All network calls go only to the host the user configured. No telemetry.
 */

export interface FieldSpec {
  key: string;
  label: string;
  type: 'text' | 'number' | 'password' | 'boolean' | 'select';
  required?: boolean;
  secret?: boolean; // stored encrypted in the vault
  placeholder?: string;
  options?: string[];
  defaultValue?: string | number | boolean;
  help?: string;
}

export interface ConnectorMeta {
  id: string; // 'postgres', 'mssql', ...
  name: string; // display name
  category: 'relational' | 'warehouse' | 'nosql' | 'managed';
  defaultPort?: number;
  fields: FieldSpec[]; // drives the Get-Data wizard form
  /** Ready-to-copy least-privilege grant script shown in the wizard. */
  monitoringUserScript: string;
  docsUrl?: string;
}

/** Merged non-secret config + decrypted secrets, as entered in the wizard. */
export type ConnectionConfig = Record<string, unknown>;

export interface MetricPoint {
  name: string; // e.g. 'cpu_percent', 'connections', 'cache_hit_ratio'
  value: number;
  dims?: Record<string, string>; // e.g. { database: 'sales' }
}

export interface SessionInfo {
  sessionId: string;
  user: string | null;
  database: string | null;
  state: string;
  durationSec: number | null;
  blockedBy: string | null; // session id blocking this one, if any
  waitEvent: string | null;
  queryText: string | null;
  host: string | null;
}

export interface TopQuery {
  queryHash: string;
  queryText: string;
  database: string | null;
  execCount: number | null;
  totalTimeMs: number | null;
  avgTimeMs: number | null;
  rowsProcessed: number | null;
  waitInfo?: string;
}

export interface Finding {
  severity: 'info' | 'warning' | 'critical';
  code: string; // stable id, e.g. 'pg.autovacuum.stale'
  title: string;
  detail: string;
  recommendation: string;
}

export interface CapacityItem {
  object: string; // table/index/tablespace/bucket name
  kind: string; // 'table' | 'index' | 'tablespace' | 'database' | 'bucket'
  sizeBytes: number;
  rowEstimate?: number;
}

export interface CollectResult {
  metrics: MetricPoint[];
  topQueries?: TopQuery[];
  findings?: Finding[];
  capacity?: CapacityItem[];
}

export interface TestResult {
  ok: boolean;
  message: string;
  serverVersion?: string;
}

export interface InventoryDatabase {
  name: string;
  sizeBytes?: number | null;
  state?: string | null;
  recoveryModel?: string | null;
  owner?: string | null;
  created?: string | null;
  compatLevel?: string | null;
  /** epoch seconds of the last full backup, when known */
  lastBackup?: number | null;
  extra?: Record<string, unknown>;
}

export interface InstanceInventory {
  version?: string | null;
  edition?: string | null;
  hostOs?: string | null;
  uptimeSec?: number | null;
  properties?: Record<string, string>;
  databases: InventoryDatabase[];
}

export interface SecurityAuditResult {
  /** Cumulative failed-login counter since server/audit start (engine-specific source). */
  failedLoginCount?: number | null;
  recentFailedLogins?: { ts: number | null; user: string | null; host: string | null; detail?: string }[];
  /** Current admin-level principals (sysadmin / superuser / DBA role / SYSADM). */
  adminPrincipals?: string[];
}

export interface Connector {
  meta: ConnectorMeta;
  testConnection(cfg: ConnectionConfig): Promise<TestResult>;
  /** One polling cycle: resource metrics + (optionally) queries/findings/capacity. */
  collect(cfg: ConnectionConfig): Promise<CollectResult>;
  /** Live sessions with blocking-chain info. Called on demand from the UI. */
  sessions(cfg: ConnectionConfig): Promise<SessionInfo[]>;
  /**
   * Optional: instance + database inventory (version, edition, databases with
   * sizes/state/backups). Collected on creation and every ~6h.
   */
  inventory?(cfg: ConnectionConfig): Promise<InstanceInventory>;
  /**
   * Optional: login-security audit — failed logins and admin principals.
   * Called on each poll; degrade gracefully (return {}) when the engine's
   * audit source is unavailable or unprivileged.
   */
  securityAudit?(cfg: ConnectionConfig): Promise<SecurityAuditResult>;
  /**
   * Optional: create the least-privilege monitoring user using temporary
   * admin credentials (used once, in memory, never stored).
   */
  createMonitoringUser?(
    adminCfg: ConnectionConfig,
    monitorUser: string,
    monitorPassword: string,
  ): Promise<{ ok: boolean; message: string }>;
}
