import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, fmtBytes, fmtDuration, type ConnectorMeta, type DataSource, type PlatformHealth, type PlatformSummary } from '../api';

/**
 * Platform-first navigation: each engine is its own world — instances are
 * never mixed across platforms. Built for fleets of 50+ instances per
 * platform (search + environment/status filters, no pagination cliffs).
 */
export function Platforms() {
  const [params, setParams] = useSearchParams();
  const [platforms, setPlatforms] = useState<PlatformSummary[]>([]);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [latest, setLatest] = useState<{ ds_id: string; name: string; value: number }[]>([]);
  const [connectors, setConnectors] = useState<ConnectorMeta[]>([]);
  const selected = params.get('platform');

  useEffect(() => {
    void Promise.all([api.platforms(), api.overview(), api.connectors()]).then(([p, ov, c]) => {
      setPlatforms(p);
      setSources(ov.sources);
      setLatest(ov.latest);
      setConnectors(c);
    });
  }, []);

  if (selected) {
    const p = platforms.find((x) => x.engine === selected);
    return (
      <PlatformDetail
        engine={selected}
        title={p?.name ?? selected}
        meta={connectors.find((c) => c.id === selected)}
        sources={sources.filter((s) => s.engine === selected)}
        latest={latest}
        onBack={() => setParams({})}
      />
    );
  }

  return (
    <>
      <h1 className="page-title">Platforms</h1>
      <p className="page-sub">Your estate, organized by platform — nothing is ever mixed across engines.</p>
      <div className="grid grid-4">
        {platforms.map((p) => (
          <button key={p.engine} className="engine-card" onClick={() => setParams({ platform: p.engine })}>
            <div className="row between">
              <div className="nm" style={{ fontSize: 16 }}>{p.name}</div>
              <span className="row" style={{ gap: 4 }}>
                <span className={`badge ${connectors.find((c) => c.id === p.engine)?.completeness === 'complete' ? 'ok' : 'info'}`}>
                  {connectors.find((c) => c.id === p.engine)?.completeness === 'complete' ? 'Complete' : 'Basic'}
                </span>
                {p.errored > 0 && <span className="badge critical">{p.errored} down</span>}
              </span>
            </div>
            <div className="cat" style={{ margin: '6px 0' }}>
              {p.instances} instance{p.instances !== 1 ? 's' : ''} · {p.databases} databases
              {p.totalBytes > 0 && ` · ${fmtBytes(p.totalBytes)}`}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <span className={`badge ${p.healthy === p.instances ? 'ok' : 'warning'}`}>{p.healthy}/{p.instances} healthy</span>
              {p.openAlerts > 0 && <span className="badge critical">{p.openAlerts} alerts</span>}
              {p.critical > 0 && <span className="badge critical">{p.critical} critical</span>}
              {p.warnings > 0 && <span className="badge warning">{p.warnings} warn</span>}
            </div>
          </button>
        ))}
        {platforms.length === 0 && (
          <div className="panel muted">No platforms yet — add a data source or load demo data.</div>
        )}
      </div>
    </>
  );
}

function PlatformDetail({ engine, title, meta, sources, latest, onBack }: {
  engine: string; title: string; meta?: ConnectorMeta; sources: DataSource[];
  latest: { ds_id: string; name: string; value: number }[];
  onBack: () => void;
}) {
  const [search, setSearch] = useState('');
  const [envFilter, setEnvFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [health, setHealth] = useState<PlatformHealth | null>(null);

  useEffect(() => {
    void api.platformHealth(engine).then(setHealth).catch(() => setHealth(null));
  }, [engine]);

  const environments = useMemo(() => [...new Set(sources.map((s) => s.environment))].sort(), [sources]);
  const val = (id: string, metric: string) => {
    const m = latest.find((l) => l.ds_id === id && l.name === metric);
    return m ? Math.round(m.value) : null;
  };

  const shown = useMemo(() => sources.filter((s) => {
    if (envFilter !== 'all' && s.environment !== envFilter) return false;
    if (statusFilter !== 'all' && (s.last_status ?? 'pending') !== statusFilter) return false;
    if (search && !s.name.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  }), [sources, search, envFilter, statusFilter]);

  return (
    <>
      <div className="row">
        <button className="secondary" onClick={onBack}>← All platforms</button>
        <h1 className="page-title" style={{ margin: 0 }}>{title}</h1>
        <span className="muted">{shown.length} of {sources.length} instances</span>
      </div>
      <div className="panel row" style={{ marginTop: 14 }}>
        <input style={{ maxWidth: 260 }} placeholder="🔍 Search instances…" value={search}
          onChange={(e) => setSearch(e.target.value)} />
        <select style={{ maxWidth: 170 }} value={envFilter} onChange={(e) => setEnvFilter(e.target.value)}>
          <option value="all">all environments</option>
          {environments.map((e) => <option key={e}>{e}</option>)}
        </select>
        <select style={{ maxWidth: 140 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="all">all statuses</option>
          <option value="ok">ok</option><option value="error">error</option><option value="pending">pending</option>
        </select>
        <div style={{ flex: 1 }} />
        <Link className="btn secondary" to={`/inventory?platform=${engine}`}>📋 Inventory</Link>
        <Link className="btn secondary" to={`/advisors?platform=${engine}`}>Advisors</Link>
      </div>
      <div className="panel">
        <table className="tbl">
          <thead>
            <tr><th>Instance</th><th>Env</th><th>Status</th><th>CPU</th><th>Connections</th><th>Disk</th><th></th></tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.id}>
                <td><Link to={`/performance?ds=${s.id}`}><strong>{s.name}</strong></Link>{s.is_demo && ' 🧪'}</td>
                <td>{s.environment}</td>
                <td>
                  <span className={`badge ${s.last_status === 'ok' ? 'ok' : s.last_status === 'error' ? 'error' : 'info'}`}>
                    {s.last_status ?? 'pending'}
                  </span>
                  {s.last_error && <div className="muted" style={{ fontSize: 11 }}>{s.last_error.slice(0, 70)}</div>}
                </td>
                <td>{val(s.id, 'cpu_percent') !== null ? `${val(s.id, 'cpu_percent')}%` : '—'}</td>
                <td>{val(s.id, 'connections') ?? '—'}</td>
                <td>{val(s.id, 'disk_used_pct') !== null ? `${val(s.id, 'disk_used_pct')}%` : '—'}</td>
                <td><Link to={`/performance?ds=${s.id}`}>Performance →</Link></td>
              </tr>
            ))}
            {shown.length === 0 && <tr><td colSpan={7} className="muted">No instances match the filters.</td></tr>}
          </tbody>
        </table>
      </div>

      {health && <HealthCenter health={health} sources={sources} />}

      {meta && meta.completeness !== 'complete' && (
        <div className="panel muted">
          This platform is at <strong>Basic</strong> coverage ({meta.capabilities.join(', ')}).
          Deep signals (patching, backup RPO, HA data-loss, jobs, integrity) arrive as it graduates to Complete.
        </div>
      )}
    </>
  );
}

/** Health Center: the one-destination view — patching, backups/RPO, AG data-loss, jobs, integrity. */
function HealthCenter({ health, sources }: { health: PlatformHealth; sources: DataSource[] }) {
  const name = (id: string) => sources.find((s) => s.id === id)?.name ?? id.slice(0, 8);
  const hasDeep = health.instances.some(
    (i) => i.patchLagDays !== null || i.backupAgeHours !== null || i.agentJobFailures !== null,
  );
  if (!hasDeep && !health.ag.length && !health.backups.length && !health.jobs.length) return null;

  const fmtH = (h: number | null) => (h === null ? '—' : h < 1 ? `${Math.round(h * 60)}m` : `${Math.round(h)}h`);

  return (
    <>
      <h3>🏥 Health Center</h3>
      <div className="panel">
        <table className="tbl">
          <thead>
            <tr><th>Instance</th><th>Patch lag</th><th>Oldest full backup</th><th>DBs w/o backup</th><th>Job failures</th><th>CHECKDB age</th><th>Suspect pages</th></tr>
          </thead>
          <tbody>
            {health.instances.map((i) => (
              <tr key={i.ds_id}>
                <td><strong>{i.name}</strong> <span className="muted">({i.environment})</span></td>
                <td>{i.patchLagDays === null ? '—' : i.patchLagDays === 0
                  ? <span className="badge ok">current</span>
                  : <span className={`badge ${i.patchLagDays > 120 ? 'warning' : 'info'}`}>{i.patchLagDays}d behind</span>}
                </td>
                <td>{i.backupAgeHours === null ? '—'
                  : <span className={`badge ${i.backupAgeHours > 36 ? 'critical' : i.backupAgeHours > 26 ? 'warning' : 'ok'}`}>{fmtH(i.backupAgeHours)}</span>}
                </td>
                <td>{i.dbsWithoutBackup === null ? '—'
                  : <span className={`badge ${i.dbsWithoutBackup > 0 ? 'critical' : 'ok'}`}>{i.dbsWithoutBackup}</span>}
                </td>
                <td>{i.agentJobFailures === null ? '—'
                  : <span className={`badge ${i.agentJobFailures > 0 ? 'warning' : 'ok'}`}>{i.agentJobFailures}</span>}
                </td>
                <td>{i.checkdbAgeDays === null ? '—'
                  : <span className={`badge ${i.checkdbAgeDays > 35 ? 'critical' : i.checkdbAgeDays > 14 ? 'warning' : 'ok'}`}>{i.checkdbAgeDays > 9000 ? 'never' : `${i.checkdbAgeDays}d`}</span>}
                </td>
                <td>{i.suspectPages === null ? '—'
                  : <span className={`badge ${i.suspectPages > 0 ? 'critical' : 'ok'}`}>{i.suspectPages}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {health.ag.length > 0 && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Availability Groups — sync &amp; data-loss exposure</h3>
          <table className="tbl">
            <thead>
              <tr><th>AG</th><th>Replica</th><th>Database</th><th>Role</th><th>Mode</th><th>Sync state</th><th>Send queue</th><th>Redo queue</th><th>Data at risk</th></tr>
            </thead>
            <tbody>
              {health.ag.map((r, i) => (
                <tr key={i}>
                  <td>{r.ag_name}<span className="muted"> @ {name(r.ds_id)}</span></td>
                  <td>{r.replica}{r.suspended ? <span className="badge critical"> SUSPENDED</span> : ''}</td>
                  <td>{r.db_name}</td>
                  <td>{r.role === 'PRIMARY' ? <strong>{r.role}</strong> : r.role}</td>
                  <td>{r.availability_mode === 'SYNCHRONOUS_COMMIT' ? 'sync' : 'async'}</td>
                  <td><span className={`badge ${r.sync_state === 'SYNCHRONIZED' ? 'ok' : r.sync_state === 'SYNCHRONIZING' ? 'warning' : 'critical'}`}>{r.sync_state}</span></td>
                  <td>{r.log_send_queue_kb === null ? '—' : `${Math.round(r.log_send_queue_kb).toLocaleString()} KB`}</td>
                  <td>{r.redo_queue_kb === null ? '—' : `${Math.round(r.redo_queue_kb).toLocaleString()} KB`}</td>
                  <td>{r.est_data_loss_sec === null ? '—'
                    : <span className={`badge ${r.est_data_loss_sec > 300 ? 'critical' : r.est_data_loss_sec > 30 ? 'warning' : 'ok'}`}>~{fmtDuration(r.est_data_loss_sec)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {health.backups.length > 0 && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Backup chain / RPO</h3>
          <table className="tbl">
            <thead><tr><th>Database</th><th>Recovery</th><th>Last full</th><th>Last log</th><th>Chain</th></tr></thead>
            <tbody>
              {health.backups.map((b, i) => (
                <tr key={i}>
                  <td><strong>{b.db_name}</strong><span className="muted"> @ {name(b.ds_id)}</span></td>
                  <td>{b.recovery_model ?? '—'}</td>
                  <td>{b.full_age_hours === null ? <span className="badge critical">never</span>
                    : <span className={`badge ${b.full_age_hours > 36 ? 'critical' : b.full_age_hours > 26 ? 'warning' : 'ok'}`}>{fmtH(b.full_age_hours)} ago</span>}
                  </td>
                  <td>{b.recovery_model === 'SIMPLE' ? <span className="muted">n/a</span>
                    : b.log_age_hours === null ? <span className="badge critical">none</span>
                    : <span className={`badge ${b.log_age_hours > 4 ? 'warning' : 'ok'}`}>{fmtH(b.log_age_hours)} ago</span>}
                  </td>
                  <td><span className={`badge ${b.chain_ok ? 'ok' : 'critical'}`}>{b.chain_ok ? 'OK' : 'BROKEN'}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {health.jobs.length > 0 && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Agent jobs</h3>
          <table className="tbl">
            <thead><tr><th>Job</th><th>Last run</th><th>Outcome</th><th>Duration</th><th>Message</th></tr></thead>
            <tbody>
              {health.jobs.map((j, i) => (
                <tr key={i}>
                  <td><strong>{j.job_name}</strong><span className="muted"> @ {name(j.ds_id)}</span>{!j.enabled && <span className="badge info"> disabled</span>}</td>
                  <td>{j.last_run_ts ? new Date(j.last_run_ts * 1000).toLocaleString() : '—'}</td>
                  <td><span className={`badge ${j.last_outcome === 'Succeeded' ? 'ok' : j.last_outcome === 'Failed' ? 'critical' : 'info'}`}>{j.last_outcome}</span></td>
                  <td>{j.last_duration_sec === null ? '—' : fmtDuration(j.last_duration_sec)}</td>
                  <td className="muted" style={{ maxWidth: 380 }}>{j.last_message?.slice(0, 140) ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
