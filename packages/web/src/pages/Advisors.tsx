import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, type DataSource, type Finding } from '../api';

export function Advisors() {
  const [params] = useSearchParams();
  const [findings, setFindings] = useState<Finding[]>([]);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [filter, setFilter] = useState('all');
  const [platform, setPlatform] = useState(params.get('platform') ?? 'all');

  const load = async () => {
    const [f, s] = await Promise.all([api.findings(), api.datasources()]);
    setFindings(f); setSources(s);
  };
  useEffect(() => { void load(); }, []);

  const name = (id: string) => sources.find((s) => s.id === id)?.name ?? id.slice(0, 8);
  const engineOf = (id: string) => sources.find((s) => s.id === id)?.engine ?? '';
  const platforms = [...new Set(sources.map((s) => s.engine))].sort();
  const shown = findings.filter(
    (f) => (filter === 'all' || f.severity === filter) && (platform === 'all' || engineOf(f.ds_id) === platform),
  );

  return (
    <>
      <h1 className="page-title">Advisors</h1>
      <p className="page-sub">Proactive health checks and best-practice audits with actionable recommendations.</p>

      <div className="panel row">
        <select style={{ maxWidth: 180 }} value={platform} onChange={(e) => setPlatform(e.target.value)}>
          <option value="all">all platforms</option>
          {platforms.map((p) => <option key={p}>{p}</option>)}
        </select>
        {['all', 'critical', 'warning', 'info'].map((s) => (
          <button key={s} className={filter === s ? '' : 'secondary'} onClick={() => setFilter(s)}>
            {s} {s !== 'all' && `(${findings.filter((f) => f.severity === s && (platform === 'all' || engineOf(f.ds_id) === platform)).length})`}
          </button>
        ))}
      </div>

      {shown.map((f) => (
        <div className="panel" key={f.id}>
          <div className="row between">
            <div className="row">
              <span className={`badge ${f.severity}`}>{f.severity}</span>
              <strong>{f.title}</strong>
              <span className="muted">· {name(f.ds_id)} · <code className="mono">{f.code}</code></span>
            </div>
            <button className="secondary" onClick={async () => { await api.resolveFinding(f.id); await load(); }}>
              Mark resolved
            </button>
          </div>
          <p style={{ margin: '8px 0 4px' }}>{f.detail}</p>
          <p className="muted" style={{ margin: 0 }}>💡 {f.recommendation}</p>
        </div>
      ))}
      {shown.length === 0 && <div className="panel muted">No open findings — nice and healthy. ✅</div>}
    </>
  );
}
