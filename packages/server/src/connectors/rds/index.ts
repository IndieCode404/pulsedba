import {
  CloudWatchClient,
  GetMetricStatisticsCommand,
} from '@aws-sdk/client-cloudwatch';
import {
  DescribeDBInstancesCommand,
  DescribeDBSnapshotsCommand,
  RDSClient,
  type DBInstance,
} from '@aws-sdk/client-rds';
import {
  DescribeDimensionKeysCommand,
  PIClient,
} from '@aws-sdk/client-pi';
import type {
  CollectResult,
  ConnectionConfig,
  Connector,
  Finding,
  MetricPoint,
  SessionInfo,
  TestResult,
} from '../types.js';

const MONITOR_SCRIPT = `-- PulseDBA RDS management-plane access (read-only IAM policy)
-- Create an IAM user with programmatic access and attach this policy:
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": [
      "rds:DescribeDBInstances", "rds:DescribeDBClusters", "rds:DescribeDBSnapshots",
      "rds:DescribeEvents", "rds:ListTagsForResource",
      "cloudwatch:GetMetricStatistics", "cloudwatch:GetMetricData",
      "pi:DescribeDimensionKeys", "pi:GetResourceMetrics"
    ],
    "Resource": "*"
  }]
}
-- For in-database metrics, ALSO add the instance as a normal PulseDBA
-- data source (Postgres/MySQL/MSSQL/Oracle) using a database monitoring user.`;

export function awsClients(cfg: ConnectionConfig) {
  const credentials = {
    accessKeyId: String(cfg.accessKeyId ?? ''),
    secretAccessKey: String(cfg.secretAccessKey ?? ''),
  };
  const region = String(cfg.region ?? 'us-east-1');
  return {
    rds: new RDSClient({ region, credentials }),
    cw: new CloudWatchClient({ region, credentials }),
    pi: new PIClient({ region, credentials }),
  };
}

export async function cwAverage(
  cw: CloudWatchClient,
  namespace: string,
  metricName: string,
  dimensions: { Name: string; Value: string }[],
  minutes = 10,
): Promise<number | null> {
  const end = new Date();
  const start = new Date(end.getTime() - minutes * 60_000);
  const r = await cw.send(
    new GetMetricStatisticsCommand({
      Namespace: namespace,
      MetricName: metricName,
      Dimensions: dimensions,
      StartTime: start,
      EndTime: end,
      Period: 300,
      Statistics: ['Average'],
    }),
  );
  const points = (r.Datapoints ?? []).sort(
    (a, b) => (b.Timestamp?.getTime() ?? 0) - (a.Timestamp?.getTime() ?? 0),
  );
  return points.length ? Number(points[0].Average) : null;
}

export async function collectInstanceMetrics(
  cfg: ConnectionConfig,
  inst: DBInstance,
): Promise<{ metrics: MetricPoint[]; findings: Finding[] }> {
  const { cw, rds, pi } = awsClients(cfg);
  const metrics: MetricPoint[] = [];
  const findings: Finding[] = [];
  const id = inst.DBInstanceIdentifier ?? 'unknown';
  const dims = [{ Name: 'DBInstanceIdentifier', Value: id }];
  const dim = { instance: id };

  const wanted: [string, string, (v: number) => number][] = [
    ['CPUUtilization', 'cpu_percent', (v) => v],
    ['DatabaseConnections', 'connections', (v) => v],
    ['FreeStorageSpace', 'free_storage_bytes', (v) => v],
    ['ReadIOPS', 'read_iops', (v) => v],
    ['WriteIOPS', 'write_iops', (v) => v],
    ['ReplicaLag', 'replication_lag_sec', (v) => v],
    ['FreeableMemory', 'freeable_memory_bytes', (v) => v],
  ];
  for (const [cwName, name, map] of wanted) {
    try {
      const v = await cwAverage(cw, 'AWS/RDS', cwName, dims);
      if (v !== null) metrics.push({ name, value: map(v), dims: dim });
    } catch {
      /* metric not applicable to engine */
    }
  }

  // Storage headroom
  const free = metrics.find((m) => m.name === 'free_storage_bytes')?.value;
  const alloc = (inst.AllocatedStorage ?? 0) * 1024 ** 3;
  if (free !== undefined && alloc > 0) {
    const usedPct = (1 - free / alloc) * 100;
    metrics.push({ name: 'disk_used_pct', value: usedPct, dims: dim });
    if (usedPct > 85) {
      findings.push({
        severity: usedPct > 95 ? 'critical' : 'warning',
        code: 'rds.storage.high',
        title: `${id}: storage ${usedPct.toFixed(1)}% used`,
        detail: 'Running out of storage causes the instance to enter STORAGE_FULL.',
        recommendation:
          'Enable/verify storage autoscaling or increase allocated storage; investigate growth (logs, temp).',
      });
    }
  }

  // Snapshot recency
  try {
    const snaps = await rds.send(
      new DescribeDBSnapshotsCommand({ DBInstanceIdentifier: id, MaxRecords: 20 }),
    );
    const latest = (snaps.DBSnapshots ?? [])
      .map((s) => s.SnapshotCreateTime?.getTime() ?? 0)
      .sort((a, b) => b - a)[0];
    if (!latest || Date.now() - latest > 48 * 3600 * 1000) {
      findings.push({
        severity: 'warning',
        code: 'rds.snapshot.stale',
        title: `${id}: no snapshot in the last 48h`,
        detail: latest ? `Latest snapshot: ${new Date(latest).toISOString()}` : 'No snapshots found.',
        recommendation: 'Verify the automated backup window and retention settings.',
      });
    }
  } catch {
    /* permissions */
  }

  // Performance Insights: top wait events (when enabled on the instance)
  if (inst.PerformanceInsightsEnabled && inst.DbiResourceId) {
    try {
      const r = await pi.send(
        new DescribeDimensionKeysCommand({
          ServiceType: 'RDS',
          Identifier: inst.DbiResourceId,
          StartTime: new Date(Date.now() - 15 * 60_000),
          EndTime: new Date(),
          Metric: 'db.load.avg',
          GroupBy: { Group: 'db.wait_event' },
        }),
      );
      for (const k of r.Keys ?? []) {
        const ev = k.Dimensions?.['db.wait_event.name'];
        if (ev && typeof k.Total === 'number') {
          metrics.push({
            name: 'db_load_avg',
            value: k.Total,
            dims: { ...dim, wait_type: ev },
          });
        }
      }
    } catch {
      /* PI API not authorized */
    }
  }

  return { metrics, findings };
}

const AWS_FIELDS = [
  { key: 'region', label: 'AWS Region', type: 'text' as const, required: true, placeholder: 'us-east-1' },
  { key: 'accessKeyId', label: 'Access key ID (read-only IAM user)', type: 'text' as const, required: true, secret: true },
  { key: 'secretAccessKey', label: 'Secret access key', type: 'password' as const, required: true, secret: true },
  { key: 'instanceFilter', label: 'Instance ID filter (optional, comma-separated)', type: 'text' as const },
];

export const rdsConnector: Connector = {
  meta: {
    id: 'rds',
    name: 'Amazon RDS (management plane)',
    category: 'managed',
    fields: AWS_FIELDS,
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Welcome.html',
    completeness: 'basic',
    capabilities: ['metrics', 'advisors', 'inventory', 'backups-rpo'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const { rds } = awsClients(cfg);
      const r = await rds.send(new DescribeDBInstancesCommand({ MaxRecords: 20 }));
      return {
        ok: true,
        message: `Connected — ${r.DBInstances?.length ?? 0} RDS instance(s) visible in ${cfg.region}.`,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    const { rds } = awsClients(cfg);
    const metrics: MetricPoint[] = [];
    const findings: Finding[] = [];
    const filter = String(cfg.instanceFilter ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const r = await rds.send(new DescribeDBInstancesCommand({ MaxRecords: 100 }));
    const instances = (r.DBInstances ?? []).filter(
      (i) =>
        !i.DBClusterIdentifier && // Aurora members handled by the aurora connector
        (filter.length === 0 || filter.includes(i.DBInstanceIdentifier ?? '')),
    );
    for (const inst of instances) {
      if (inst.DBInstanceStatus !== 'available') {
        findings.push({
          severity: 'critical',
          code: 'rds.instance.status',
          title: `${inst.DBInstanceIdentifier}: status ${inst.DBInstanceStatus}`,
          detail: 'Instance is not in "available" state.',
          recommendation: 'Check RDS events and the AWS console for maintenance/failover activity.',
        });
      }
      const res = await collectInstanceMetrics(cfg, inst);
      metrics.push(...res.metrics);
      findings.push(...res.findings);
    }
    metrics.push({ name: 'instances_monitored', value: instances.length });
    return { metrics, findings };
  },

  async inventory(cfg) {
    const { rds } = awsClients(cfg);
    const r = await rds.send(new DescribeDBInstancesCommand({ MaxRecords: 100 }));
    const filter = String(cfg.instanceFilter ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const instances = (r.DBInstances ?? []).filter(
      (i) => !i.DBClusterIdentifier && (filter.length === 0 || filter.includes(i.DBInstanceIdentifier ?? '')),
    );
    return {
      version: `Amazon RDS (${instances.length} instances)`,
      edition: 'managed',
      properties: { region: String(cfg.region ?? '') },
      databases: instances.map((i) => ({
        name: i.DBInstanceIdentifier ?? 'unknown',
        sizeBytes: (i.AllocatedStorage ?? 0) * 1024 ** 3,
        state: i.DBInstanceStatus ?? null,
        owner: null,
        created: i.InstanceCreateTime?.toISOString().slice(0, 10) ?? null,
        extra: {
          engine: `${i.Engine} ${i.EngineVersion}`,
          class: i.DBInstanceClass,
          multiAz: i.MultiAZ ? 'yes' : 'no',
          endpoint: i.Endpoint?.Address,
        },
      })),
    };
  },

  // Management plane has no live sessions; use a direct engine connection for that.
  async sessions(): Promise<SessionInfo[]> {
    return [];
  },
};
