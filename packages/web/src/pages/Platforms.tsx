import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, fmtBytes, type DataSource, type PlatformSummary } from '../api';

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
  const selected = params.get('platform');

  useEffect(() => {
    void Promise.all([api.platforms(), api.overview()]).then(([p, ov]) => {
      setPlatforms(p);
      setSources(ov.sources);
      setLatest(ov.latest);
    });
  }, []);

  if (selected) {
    const p = platforms.find((x) => x.engine === selected);
    return (
      <PlatformDetail
        engine={selected}
        title={p?.name ?? selected}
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
              {p.errored > 0 && <span className="badge critical">{p.errored} down</span>}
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

function PlatformDetail({ engine, title, sources, latest, onBack }: {
  engine: string; title: string; sources: DataSource[];
  latest: { ds_id: string; name: string; value: number }[];
  onBack: () => void;
}) {
  const [search, setSearch] = useState('');
  const [envFilter, setEnvFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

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
    </>
  );
}
