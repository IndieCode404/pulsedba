/** Typed API client. All calls go to the local server only. */

export interface ConnectorMeta {
  id: string;
  name: string;
  category: string;
  defaultPort?: number;
  fields: {
    key: string; label: string; type: string; required?: boolean; secret?: boolean;
    placeholder?: string; defaultValue?: string | number | boolean; help?: string;
  }[];
  monitoringUserScript: string;
  docsUrl?: string;
  completeness: 'complete' | 'basic';
  capabilities: string[];
}

export interface PlatformHealth {
  instances: {
    ds_id: string; name: string; environment: string;
    patchLagDays: number | null; backupAgeHours: number | null; dbsWithoutBackup: number | null;
    agentJobFailures: number | null; suspectPages: number | null; checkdbAgeDays: number | null;
  }[];
  ag: {
    ds_id: string; ag_name: string; replica: string; db_name: string; role: string;
    availability_mode: string; sync_state: string; log_send_queue_kb: number | null;
    redo_queue_kb: number | null; est_data_loss_sec: number | null; suspended: number;
  }[];
  backups: {
    ds_id: string; db_name: string; recovery_model: string | null;
    full_age_hours: number | null; log_age_hours: number | null; chain_ok: number;
  }[];
  jobs: {
    ds_id: string; job_name: string; enabled: number; last_run_ts: number | null;
    last_outcome: string; last_duration_sec: number | null; last_message: string | null;
  }[];
}

export interface DataSource {
  id: string; name: string; engine: string; environment: string; tags: string[];
  enabled: boolean; interval_sec: number; is_demo: boolean;
  last_collect_at: number | null; last_status: string | null; last_error: string | null;
}

export interface MetricPoint { ds_id: string; ts: number; value: number; dims: string | null }

export interface SessionInfo {
  sessionId: string; user: string | null; database: string | null; state: string;
  durationSec: number | null; blockedBy: string | null; waitEvent: string | null;
  queryText: string | null; host: string | null;
}

export interface QueryStat {
  id: number; ds_id: string; ts: number; query_hash: string; query_text: string;
  db_name: string | null; exec_count: number; total_time_ms: number; avg_time_ms: number;
  rows_processed: number; wait_info: string | null;
}

export interface Finding {
  id: number; ds_id: string; ts: number; severity: string; code: string;
  title: string; detail: string; recommendation: string; resolved: number;
}

export interface AlertRule {
  id: number; name: string; ds_id: string | null; metric: string; mode: string;
  op: string; threshold: number | null; sigma: number; duration_sec: number;
  severity: string; channels: string[]; enabled: boolean;
}

export interface AlertEvent {
  id: number; rule_id: number; ds_id: string; ts: number; status: string;
  value: number; message: string; rule_name: string; severity: string; runbook: string;
}

export interface CostSummary {
  monthToDate: number; projectedTotal: number; lastMonth: number; momDeltaPct: number | null;
  byProvider: { provider: string; amount: number }[];
  byService: { provider: string; service: string; amount: number }[];
  budgets: { id: number; name: string; provider: string | null; monthly_limit: number; spent: number; projected: number }[];
}

export interface CostInsight {
  severity: string; title: string; detail: string; estimatedMonthlySavings: number | null;
}

export interface DashboardTile {
  id: string; type: 'timeseries' | 'gauge' | 'table' | 'topn' | 'heatmap' | 'kpi';
  title?: string; metric?: string; ds_id?: string | null; source?: string;
  x: number; y: number; w: number; h: number;
}

export interface DashboardDef {
  id: string; name: string; is_template?: number;
  layout: { tiles: DashboardTile[] };
}

export interface PlatformSummary {
  engine: string; name: string; instances: number; healthy: number; errored: number;
  openAlerts: number; critical: number; warnings: number; databases: number; totalBytes: number;
}

export interface InventoryInstance {
  ds_id: string; collected_at: number; version: string | null; edition: string | null;
  host_os: string | null; uptime_sec: number | null; properties: Record<string, string>;
  databases: {
    name: string; size_bytes: number | null; state: string | null;
    recovery_model: string | null; owner: string | null; created: string | null;
    compat_level: string | null; last_backup: number | null;
  }[];
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export const api = {
  connectors: () => req<ConnectorMeta[]>('/api/connectors'),
  testConnection: (engine: string, cfg: Record<string, unknown>) =>
    req<{ ok: boolean; message: string; serverVersion?: string }>(
      `/api/connectors/${engine}/test`, { method: 'POST', body: JSON.stringify(cfg) }),
  createMonitoringUser: (engine: string, admin: Record<string, unknown>, username: string, password: string) =>
    req<{ ok: boolean; message: string }>(`/api/connectors/${engine}/create-monitoring-user`,
      { method: 'POST', body: JSON.stringify({ admin, username, password }) }),

  platforms: () => req<PlatformSummary[]>('/api/platforms'),
  platformHealth: (engine: string) => req<PlatformHealth>(`/api/platforms/${engine}/health`),
  inventory: (dsId?: string) => req<InventoryInstance[]>(`/api/inventory${dsId ? `?ds_id=${dsId}` : ''}`),
  refreshInventory: (dsId: string) => req<{ ok: boolean }>(`/api/inventory/refresh/${dsId}`, { method: 'POST' }),

  datasources: () => req<DataSource[]>('/api/datasources'),
  createDatasource: (b: Record<string, unknown>) =>
    req<DataSource>('/api/datasources', { method: 'POST', body: JSON.stringify(b) }),
  deleteDatasource: (id: string) => req<void>(`/api/datasources/${id}`, { method: 'DELETE' }),
  collectNow: (id: string) => req<DataSource>(`/api/datasources/${id}/collect-now`, { method: 'POST' }),
  sessions: (id: string) => req<SessionInfo[]>(`/api/datasources/${id}/sessions`),

  overview: () => req<{ sources: DataSource[]; openAlerts: number; openFindings: { severity: string; n: number }[]; latest: { ds_id: string; name: string; value: number }[] }>('/api/overview'),
  metrics: (p: { ds_id?: string; name: string; from?: number; to?: number; dims?: boolean }) => {
    const q = new URLSearchParams();
    q.set('name', p.name);
    if (p.ds_id) q.set('ds_id', p.ds_id);
    if (p.from) q.set('from', String(p.from));
    if (p.to) q.set('to', String(p.to));
    if (p.dims) q.set('dims', 'true');
    return req<MetricPoint[]>(`/api/metrics?${q}`);
  },
  metricNames: (dsId?: string) =>
    req<{ name: string }[]>(`/api/metrics/names${dsId ? `?ds_id=${dsId}` : ''}`),
  queryStats: (dsId?: string) => req<QueryStat[]>(`/api/query-stats${dsId ? `?ds_id=${dsId}` : ''}`),
  findings: (dsId?: string) => req<Finding[]>(`/api/findings${dsId ? `?ds_id=${dsId}` : ''}`),
  resolveFinding: (id: number) => req<void>(`/api/findings/${id}/resolve`, { method: 'POST' }),
  capacity: (dsId?: string) => req<MetricPoint[]>(`/api/capacity${dsId ? `?ds_id=${dsId}` : ''}`),

  alertRules: () => req<AlertRule[]>('/api/alerts/rules'),
  createRule: (b: Record<string, unknown>) => req<{ id: number }>('/api/alerts/rules', { method: 'POST', body: JSON.stringify(b) }),
  patchRule: (id: number, b: Record<string, unknown>) => req<void>(`/api/alerts/rules/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteRule: (id: number) => req<void>(`/api/alerts/rules/${id}`, { method: 'DELETE' }),
  alertEvents: (status?: string) => req<AlertEvent[]>(`/api/alerts/events${status ? `?status=${status}` : ''}`),
  ackEvent: (id: number) => req<void>(`/api/alerts/events/${id}/ack`, { method: 'POST' }),

  costSummary: () => req<CostSummary>('/api/cost/summary'),
  costInsights: () => req<CostInsight[]>('/api/cost/insights'),
  costDaily: (provider?: string) => req<{ dayTs: number; amount: number }[]>(`/api/cost/daily${provider ? `?provider=${provider}` : ''}`),
  importCostCsv: (csv: string, provider?: string) =>
    req<{ imported: number }>('/api/cost/import', { method: 'POST', body: JSON.stringify({ csv, provider }) }),
  createBudget: (b: Record<string, unknown>) => req<{ id: number }>('/api/cost/budgets', { method: 'POST', body: JSON.stringify(b) }),
  deleteBudget: (id: number) => req<void>(`/api/cost/budgets/${id}`, { method: 'DELETE' }),

  dashboards: () => req<{ id: string; name: string }[]>('/api/dashboards'),
  dashboard: (id: string) => req<DashboardDef>(`/api/dashboards/${id}`),
  createDashboard: (name: string, layout: unknown) =>
    req<{ id: string }>('/api/dashboards', { method: 'POST', body: JSON.stringify({ name, layout }) }),
  saveDashboard: (id: string, name: string, layout: unknown) =>
    req<void>(`/api/dashboards/${id}`, { method: 'PUT', body: JSON.stringify({ name, layout }) }),
  deleteDashboard: (id: string) => req<void>(`/api/dashboards/${id}`, { method: 'DELETE' }),

  settings: () => req<Record<string, string>>('/api/settings'),
  saveSettings: (s: Record<string, string>) => req<void>('/api/settings', { method: 'PUT', body: JSON.stringify(s) }),

  demoStatus: () => req<{ seeded: boolean }>('/api/demo'),
  seedDemo: () => req<{ datasources: number }>('/api/demo/seed', { method: 'POST' }),
  removeDemo: () => req<void>('/api/demo/remove', { method: 'POST' }),
};

export function fmtBytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

export function fmtDuration(sec: number | null): string {
  if (sec === null) return '—';
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

export function fmtMoney(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
}
