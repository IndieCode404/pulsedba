import {
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  DescribeEventsCommand,
} from '@aws-sdk/client-rds';
import type {
  CollectResult,
  Connector,
  Finding,
  MetricPoint,
  SessionInfo,
  TestResult,
} from '../types.js';
import { awsClients, collectInstanceMetrics, cwAverage } from '../rds/index.js';

const MONITOR_SCRIPT = `-- PulseDBA Aurora management-plane access: same read-only IAM policy as RDS
-- (rds:Describe*, cloudwatch:GetMetric*, pi:*Get*/Describe* — see the RDS connector).
-- For in-database metrics, add the cluster writer/reader endpoints as normal
-- Postgres or MySQL data sources with a database monitoring user.`;

export const auroraConnector: Connector = {
  meta: {
    id: 'aurora',
    name: 'Amazon Aurora (cluster)',
    category: 'managed',
    fields: [
      { key: 'region', label: 'AWS Region', type: 'text', required: true, placeholder: 'us-east-1' },
      { key: 'accessKeyId', label: 'Access key ID (read-only IAM user)', type: 'text', required: true, secret: true },
      { key: 'secretAccessKey', label: 'Secret access key', type: 'password', required: true, secret: true },
      { key: 'clusterFilter', label: 'Cluster ID filter (optional, comma-separated)', type: 'text' },
    ],
    monitoringUserScript: MONITOR_SCRIPT,
    docsUrl: 'https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/',
    completeness: 'basic',
    capabilities: ['metrics', 'advisors', 'inventory', 'replication'],
  },

  async testConnection(cfg): Promise<TestResult> {
    try {
      const { rds } = awsClients(cfg);
      const r = await rds.send(new DescribeDBClustersCommand({ MaxRecords: 20 }));
      return {
        ok: true,
        message: `Connected — ${r.DBClusters?.length ?? 0} Aurora cluster(s) visible in ${cfg.region}.`,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },

  async collect(cfg): Promise<CollectResult> {
    const { rds, cw } = awsClients(cfg);
    const metrics: MetricPoint[] = [];
    const findings: Finding[] = [];
    const filter = String(cfg.clusterFilter ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const clusters = await rds.send(new DescribeDBClustersCommand({ MaxRecords: 100 }));
    const selected = (clusters.DBClusters ?? []).filter(
      (c) => filter.length === 0 || filter.includes(c.DBClusterIdentifier ?? ''),
    );

    for (const cluster of selected) {
      const cid = cluster.DBClusterIdentifier ?? 'unknown';
      const cdim = { cluster: cid };

      if (cluster.Status !== 'available') {
        findings.push({
          severity: 'critical',
          code: 'aurora.cluster.status',
          title: `${cid}: status ${cluster.Status}`,
          detail: 'Cluster is not in "available" state.',
          recommendation: 'Check RDS events for failover or maintenance activity.',
        });
      }

      // Cluster topology
      const members = cluster.DBClusterMembers ?? [];
      const writers = members.filter((m) => m.IsClusterWriter).length;
      metrics.push(
        { name: 'aurora_members', value: members.length, dims: cdim },
        { name: 'aurora_writers', value: writers, dims: cdim },
      );
      if (writers === 0) {
        findings.push({
          severity: 'critical',
          code: 'aurora.no_writer',
          title: `${cid}: no writer instance`,
          detail: 'Cluster has no active writer — failover may be in progress.',
          recommendation: 'Check cluster failover state immediately.',
        });
      }

      // Cluster-level CloudWatch metrics
      const clusterDims = [{ Name: 'DBClusterIdentifier', Value: cid }];
      for (const [cwName, name] of [
        ['VolumeBytesUsed', 'aurora_volume_bytes'],
        ['VolumeReadIOPs', 'aurora_volume_read_iops'],
        ['VolumeWriteIOPs', 'aurora_volume_write_iops'],
      ] as const) {
        try {
          const v = await cwAverage(cw, 'AWS/RDS', cwName, clusterDims);
          if (v !== null) metrics.push({ name, value: v, dims: cdim });
        } catch {
          /* ignore */
        }
      }

      // Per-instance metrics incl. AuroraReplicaLag
      const inst = await rds.send(new DescribeDBInstancesCommand({ MaxRecords: 100 }));
      const memberIds = new Set(members.map((m) => m.DBInstanceIdentifier));
      for (const i of (inst.DBInstances ?? []).filter((x) =>
        memberIds.has(x.DBInstanceIdentifier ?? ''),
      )) {
        const res = await collectInstanceMetrics(cfg, i);
        metrics.push(...res.metrics);
        findings.push(...res.findings);
        try {
          const lag = await cwAverage(cw, 'AWS/RDS', 'AuroraReplicaLag', [
            { Name: 'DBInstanceIdentifier', Value: i.DBInstanceIdentifier! },
          ]);
          if (lag !== null) {
            metrics.push({
              name: 'aurora_replica_lag_ms',
              value: lag,
              dims: { ...cdim, instance: i.DBInstanceIdentifier! },
            });
          }
        } catch {
          /* writer has no lag metric */
        }
      }

      // Recent failover events (last 24h)
      try {
        const ev = await rds.send(
          new DescribeEventsCommand({
            SourceIdentifier: cid,
            SourceType: 'db-cluster',
            Duration: 24 * 60,
          }),
        );
        for (const e of ev.Events ?? []) {
          if ((e.Message ?? '').toLowerCase().includes('failover')) {
            findings.push({
              severity: 'warning',
              code: 'aurora.failover.recent',
              title: `${cid}: failover event in the last 24h`,
              detail: e.Message ?? '',
              recommendation:
                'Confirm applications reconnected to the new writer endpoint; investigate the failover cause.',
            });
          }
        }
      } catch {
        /* permissions */
      }
    }

    metrics.push({ name: 'clusters_monitored', value: selected.length });
    return { metrics, findings };
  },

  async inventory(cfg) {
    const { rds } = awsClients(cfg);
    const clusters = await rds.send(new DescribeDBClustersCommand({ MaxRecords: 100 }));
    const filter = String(cfg.clusterFilter ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const selected = (clusters.DBClusters ?? []).filter(
      (c) => filter.length === 0 || filter.includes(c.DBClusterIdentifier ?? ''),
    );
    return {
      version: `Amazon Aurora (${selected.length} clusters)`,
      edition: 'managed',
      properties: { region: String(cfg.region ?? '') },
      databases: selected.map((c) => ({
        name: c.DBClusterIdentifier ?? 'unknown',
        sizeBytes: null,
        state: c.Status ?? null,
        created: c.ClusterCreateTime?.toISOString().slice(0, 10) ?? null,
        extra: {
          engine: `${c.Engine} ${c.EngineVersion}`,
          members: c.DBClusterMembers?.length ?? 0,
          writerEndpoint: c.Endpoint,
          readerEndpoint: c.ReaderEndpoint,
          multiAz: c.MultiAZ ? 'yes' : 'no',
        },
      })),
    };
  },

  async sessions(): Promise<SessionInfo[]> {
    return [];
  },
};
