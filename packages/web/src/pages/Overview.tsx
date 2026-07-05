import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, fmtBytes, type PlatformSummary } from '../api';

/** Global KPIs + per-platform cards. Details live inside each platform — never mixed. */
export function Overview() {
  const navigate = useNavigate();
  const [data, setData] = useState<Awaited<ReturnType<typeof api.overview>> | null>(null);
  const [platforms, setPlatforms] = useState<PlatformSummary[]>([]);
  const [demoSeeded, setDemoSeeded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [ov, p, demo] = await Promise.all([api.overview(), api.platforms(), api.demoStatus()]);
    setData(ov); setPlatforms(p); setDemoSeeded(demo.seeded);
  };
  useEffect(() => { void load(); }, []);

  const seedDemo = async () => {
    setBusy(true);
    try { await api.seedDemo(); await load(); } finally { setBusy(false); }
  };

  if (!data) return <p className="muted">Loading…</p>;

  const critical = data.openFindings.find((f) => f.severity === 'critical')?.n ?? 0;
  const warnings = data.openFindings.find((f) => f.severity === 'warning')?.n ?? 0;
  const totalDbs = platforms.reduce((a, p) => a + p.databases, 0);
  const totalBytes = platforms.reduce((a, p) => a + p.totalBytes, 0);

  return (
    <>
      <h1 className="page-title">Overview</h1>
      <p className="page-sub">Estate health at a glance — organized by platform, all data stored locally.</p>

      {data.sources.length === 0 && (
        <div className="panel">
          <h3>Welcome to PulseDBA 👋</h3>
          <p>No data sources yet. Add a real database, or explore instantly with demo data for all 8 supported platforms.</p>
          <div className="row">
            <Link className="btn" to="/datasources">＋ Add data source</Link>
            <button className="secondary" onClick={seedDemo} disabled={busy}>
              {busy ? 'Seeding…' : '🧪 Load demo data'}
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-4">
        <div className="panel kpi">
          <div className="label">Platforms / instances</div>
          <div className="value">{platforms.length} / {data.sources.length}</div>
          <div className="hint">{totalDbs} databases · {fmtBytes(totalBytes)}</div>
        </div>
        <div className="panel kpi">
          <div className="label">Open alerts</div>
          <div className="value" style={{ color: data.openAlerts ? 'var(--crit)' : 'var(--ok)' }}>{data.openAlerts}</div>
          <div className="hint"><Link to="/alerts">view alerts →</Link></div>
        </div>
        <div className="panel kpi">
          <div className="label">Critical findings</div>
          <div className="value" style={{ color: critical ? 'var(--crit)' : 'var(--ok)' }}>{critical}</div>
          <div className="hint"><Link to="/advisors">advisors →</Link></div>
        </div>
        <div className="panel kpi">
          <div className="label">Warnings</div>
          <div className="value" style={{ color: warnings ? 'var(--warn)' : 'var(--ok)' }}>{warnings}</div>
          <div className="hint">proactive recommendations</div>
        </div>
      </div>

      {platforms.length > 0 && (
        <>
          <h3>Platforms</h3>
          <div className="grid grid-4">
            {platforms.map((p) => (
              <button key={p.engine} className="engine-card" onClick={() => navigate(`/platforms?platform=${p.engine}`)}>
                <div className="row between">
                  <div className="nm">{p.name}</div>
                  {p.errored > 0 && <span className="badge critical">{p.errored} down</span>}
                </div>
                <div className="cat" style={{ margin: '6px 0' }}>
                  {p.instances} instances · {p.databases} DBs{p.totalBytes > 0 && ` · ${fmtBytes(p.totalBytes)}`}
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <span className={`badge ${p.healthy === p.instances ? 'ok' : 'warning'}`}>{p.healthy}/{p.instances} ok</span>
                  {p.critical > 0 && <span className="badge critical">{p.critical} crit</span>}
                  {p.warnings > 0 && <span className="badge warning">{p.warnings} warn</span>}
                  {p.openAlerts > 0 && <span className="badge critical">🔔 {p.openAlerts}</span>}
                </div>
              </button>
            ))}
          </div>
          {demoSeeded && (
            <p className="muted">🧪 Demo data loaded — remove it anytime from the Data Sources page.</p>
          )}
        </>
      )}
    </>
  );
}
