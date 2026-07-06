import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `# PulseDBA monitoring user (Couchbase Server 7.x) — run on any cluster node:
couchbase-cli user-manage -c localhost -u Administrator -p <admin-password> \\
  --set --rbac-username pulsedba_monitor --rbac-password '<choose-a-strong-password>' \\
  --roles ro_admin,query_system_catalog --auth-domain local
# ro_admin: read-only cluster/bucket stats; query_system_catalog: N1QL system: keyspaces.`;

/**
 * Couchbase connector via REST admin API + N1QL service — no native SDK,
 * so zero compiled dependencies and a minimal attack surface.
 */
function base(cfg: ConnectionConfig): string {
  const proto = cfg.ssl ? 'https' : 'http';
  const port = Number(cfg.port ?? (cfg.ssl ? 18091 : 8091));
  return `${proto}://${cfg.host}:${port}`;
}

function queryBase(cfg: ConnectionConfig): string {
  const proto = cfg.ssl ? 'https' : 'http';
  const port = Number(cfg.queryPort ?? (cfg.ssl ? 18093 : 8093));
  return `${proto}://${cfg.host}:${port}`;
}

function authHeader(cfg: ConnectionConfig): Record<string, string> {
  const token = Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64');
  return { Authorization: `Basic ${token}` };
}

async function rest<T>(cfg: ConnectionConfig, path: string): Promise<T> {
  const res = await fetch(`${base(cfg)}${path}`, {
    headers: authHeader(cfg),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Couchbase REST ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function n1ql<T>(cfg: ConnectionConfig, statement: string): Promise<T[]> {
  const res = await fetch(`${queryBase(cfg)}/query/service`, {
    method: 'POST',
    headers: { ...authHeader(cfg), 'Content-Type': 'application/json' },
    body: JSON.stringify({ statement, timeout: '15s' }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`N1QL query failed: HTTP ${res.status}`);
  const body = (await res.json()) as { results?: T[] };
  return body.results ?? [];
}

interface PoolsDefault {
  nodes: {
    hostname: string;
    status: string;
    clusterMembership: string;
    memoryTotal: number;
    memoryFree: number;
    systemStats?: { cpu_utilization_rate?: number };
  }[];
  rebalanceStatus?: string;
}
interface BucketInfo {
  name: string;
  quota: { ram: number };
  basicStats: {
    memUsed: number;
    diskUsed: number;
    itemCount: number;
    opsPerSec: number;
    diskFetches: number;
  };
}

export const couchbaseConnector: Connector = {
  meta: {
    id: 'couchbase',
    name: 'Couchbase Server',
    category: 'nosql',
    defaultPort: 8091,
    fields: [
      { key: 'host', label: 'Host (any node)', type: 'text', required: true },
      { key: 'port', label: 'Admin port', type: 'number', defaultValue: 8091 },
      { key: 'queryPort', label: 'Query port', type: 'number', defaultValue: 8093 },
      { key: 'username', label: 'Username', type: 'text', required: true, secret: true },
      { key: 'password', label: 'Password', type: 'password', required: true, secret: true },
      { key: 'ssl', label: 'Use TLS', type: 'boolean', defaultValue: false },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://docs.couchbase.com/server/current/rest-api/rest-intro.html',
    completeness: 'basic',
    capabilities: ['metrics', 'sessions', 'top-queries', 'advisors', 'inventory', 'replication'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const pools = await rest<{ implementationVersion?: string }>(cfg, '/pools');
      return {
        ok: true,
        message: 'Connected',
        serverVersion: `Couchbase ${pools.implementationVersion ?? ''}`.trim(),
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    const metrics: CollectResult['metrics'] = [];
    const findings: Finding[] = [];
    const capacity: CollectResult['capacity'] = [];

    const pool = await rest<PoolsDefault>(cfg, '/pools/default');
    let unhealthy = 0;
    for (const node of pool.nodes) {
      const cpu = node.systemStats?.cpu_utilization_rate;
      if (typeof cpu === 'number') {
        metrics.push({ name: 'cpu_percent', value: cpu, dims: { node: node.hostname } });
      }
      metrics.push({
        name: 'memory_used_pct',
        value: ((node.memoryTotal - node.memoryFree) / Math.max(1, node.memoryTotal)) * 100,
        dims: { node: node.hostname },
      });
      if (node.status !== 'healthy' || node.clusterMembership !== 'active') unhealthy++;
    }
    metrics.push({ name: 'nodes_unhealthy', value: unhealthy });
    if (unhealthy > 0) {
      findings.push({
        severity: 'critical',
        code: 'cb.node.unhealthy',
        title: `${unhealthy} node(s) unhealthy or not active`,
        detail: 'One or more cluster nodes are down, warming up, or pending rebalance.',
        recommendation: 'Check the Couchbase UI Servers tab; verify failover/rebalance state.',
      });
    }
    if (pool.rebalanceStatus && pool.rebalanceStatus !== 'none') {
      findings.push({
        severity: 'info',
        code: 'cb.rebalance.running',
        title: 'Rebalance in progress',
        detail: `Rebalance status: ${pool.rebalanceStatus}.`,
        recommendation: 'Expect elevated latency until rebalance completes.',
      });
    }

    // Buckets: quota usage, ejections proxy via disk fetches
    const buckets = await rest<BucketInfo[]>(cfg, '/pools/default/buckets');
    for (const b of buckets) {
      const quotaPct = (b.basicStats.memUsed / Math.max(1, b.quota.ram)) * 100;
      metrics.push(
        { name: 'bucket_quota_used_pct', value: quotaPct, dims: { bucket: b.name } },
        { name: 'bucket_ops_per_sec', value: b.basicStats.opsPerSec, dims: { bucket: b.name } },
        { name: 'bucket_disk_fetches', value: b.basicStats.diskFetches, dims: { bucket: b.name } },
      );
      capacity.push({
        object: b.name,
        kind: 'bucket',
        sizeBytes: b.basicStats.diskUsed,
        rowEstimate: b.basicStats.itemCount,
      });
      if (quotaPct > 90) {
        findings.push({
          severity: 'warning',
          code: 'cb.bucket.quota',
          title: `Bucket ${b.name} at ${quotaPct.toFixed(1)}% of RAM quota`,
          detail: 'High quota usage causes cache ejections and disk fetches (latency spikes).',
          recommendation: 'Increase the bucket RAM quota or add data-service nodes.',
        });
      }
    }

    // XDCR replication tasks
    try {
      const tasks = await rest<{ type: string; status?: string; errors?: string[] }[]>(
        cfg,
        '/pools/default/tasks',
      );
      for (const t of tasks) {
        if (t.type === 'xdcr' && t.errors && t.errors.length) {
          findings.push({
            severity: 'warning',
            code: 'cb.xdcr.errors',
            title: 'XDCR replication reporting errors',
            detail: t.errors.slice(0, 3).join(' | '),
            recommendation: 'Check XDCR references and remote cluster connectivity.',
          });
        }
      }
    } catch {
      /* tasks endpoint may need extra perms */
    }

    // Slow N1QL queries
    let topQueries: CollectResult['topQueries'];
    try {
      const rows = await n1ql<{
        statement: string;
        elapsedTime: string;
        resultCount: number;
      }>(
        cfg,
        `SELECT statement, elapsedTime, resultCount FROM system:completed_requests
         ORDER BY STR_TO_DURATION(elapsedTime) DESC LIMIT 20`,
      );
      topQueries = rows.map((r, i) => ({
        queryHash: `n1ql-${i}`,
        queryText: String(r.statement ?? '').slice(0, 500),
        database: null,
        execCount: 1,
        totalTimeMs: parseDuration(r.elapsedTime),
        avgTimeMs: parseDuration(r.elapsedTime),
        rowsProcessed: Number(r.resultCount ?? 0),
      }));
    } catch {
      /* query service not present on this node */
    }

    return { metrics, findings, capacity, topQueries };
  },

  async inventory(cfg) {
    const pools = await rest<{ implementationVersion?: string }>(cfg, '/pools');
    const pool = await rest<PoolsDefault>(cfg, '/pools/default');
    const buckets = await rest<BucketInfo[]>(cfg, '/pools/default/buckets');
    return {
      version: `Couchbase ${pools.implementationVersion ?? ''}`.trim(),
      edition: null,
      properties: { nodes: String(pool.nodes.length) },
      databases: buckets.map((b) => ({
        name: b.name,
        sizeBytes: b.basicStats.diskUsed,
        state: 'ONLINE',
        extra: { items: b.basicStats.itemCount, ramQuotaMB: Math.round(b.quota.ram / 1048576) },
      })),
    };
  },

  async sessions(cfg): Promise<SessionInfo[]> {
    try {
      const rows = await n1ql<{
        requestId: string;
        statement?: string;
        state: string;
        elapsedTime?: string;
        clientContextID?: string;
        users?: string;
      }>(cfg, `SELECT * FROM system:active_requests`);
      return rows.map((r) => ({
        sessionId: String(r.requestId ?? ''),
        user: r.users ? String(r.users) : null,
        database: null,
        state: String(r.state ?? 'running'),
        durationSec: r.elapsedTime ? parseDuration(r.elapsedTime) / 1000 : null,
        blockedBy: null,
        waitEvent: null,
        queryText: r.statement ? String(r.statement).slice(0, 500) : null,
        host: null,
      }));
    } catch {
      return [];
    }
  },
};

/** Parse Go-style durations from Couchbase ("1.5s", "230ms", "2m10s") into ms. */
export function parseDuration(s: string | undefined): number {
  if (!s) return 0;
  let ms = 0;
  const re = /([\d.]+)(ms|µs|us|ns|h|m|s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const v = parseFloat(m[1]);
    const unit = m[2];
    ms +=
      unit === 'h' ? v * 3600_000
      : unit === 'm' ? v * 60_000
      : unit === 's' ? v * 1000
      : unit === 'ms' ? v
      : unit === 'µs' || unit === 'us' ? v / 1000
      : v / 1e6;
  }
  return ms;
}
