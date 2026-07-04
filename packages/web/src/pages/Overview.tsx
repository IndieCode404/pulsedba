import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type DataSource } from '../api';
import { Chart, timeSeriesOption } from '../components/Chart';

export function Overview() {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.overview>> | null>(null);
  const [cpuSeries, setCpuSeries] = useState<{ name: string; data: [number, number][] }[]>([]);
  const [demoSeeded, setDemoSeeded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [ov, demo] = await Promise.all([api.overview(), api.demoStatus()]);
    setData(ov);
    setDemoSeeded(demo.seeded);
    const from = Math.floor(Date.now() / 1000) - 24 * 3600;
    const series = await Promise.all(
      ov.sources.slice(0, 8).map(async (s) => ({
        name: s.name,
        data: (await api.metrics({ ds_id: s.id, name: 'cpu_percent', from })).map(
          (m) => [m.ts * 1000, Math.round(m.value * 10) / 10] as [number, number],
        ),
      })),
    );
    setCpuSeries(series.filter((s) => s.data.length));
  };

  useEffect(() => { void load(); }, []);

  const seedDemo = async () => {
    setBusy(true);
    try { await api.seedDemo(); await load(); } finally { setBusy(false); }
  };

  if (!data) return <p className="muted">Loading…</p>;

  const critical = data.openFindings.find((f) => f.severity === 'critical')?.n ?? 0;
  const warnings = data.openFindings.find((f) => f.severity === 'warning')?.n ?? 0;

  return (
    <>
      <h1 className="page-title">Overview</h1>
      <p className="page-sub">Fleet health at a glance — all data collected and stored locally.</p>

      {data.sources.length === 0 && (
        <div className="panel">
          <h3>Welcome to PulseDBA 👋</h3>
          <p>No data sources yet. Add a real database, or explore instantly with demo data for all 8 supported engines.</p>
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
          <div className="label">Data sources</div>
          <div className="value">{data.sources.length}</div>
          <div className="hint">{data.sources.filter((s) => s.last_status === 'ok').length} healthy</div>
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

      {cpuSeries.length > 0 && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>CPU — last 24h (all sources)</h3>
          <Chart option={timeSeriesOption(cpuSeries, { unit: '%' })} height={300} />
        </div>
      )}

      {data.sources.length > 0 && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Data sources</h3>
          <SourceTable sources={data.sources} latest={data.latest} />
          {demoSeeded && (
            <p className="muted" style={{ marginBottom: 0 }}>
              🧪 Demo data loaded — remove it anytime from the Data Sources page.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function SourceTable({ sources, latest }: {
  sources: DataSource[];
  latest: { ds_id: string; name: string; value: number }[];
}) {
  const val = (id: string, metric: string) => {
    const m = latest.find((l) => l.ds_id === id && l.name === metric);
    return m ? Math.round(m.value) : null;
  };
  return (
    <table className="tbl">
      <thead>
        <tr><th>Name</th><th>Engine</th><th>Env</th><th>Status</th><th>CPU</th><th>Connections</th><th>Disk</th></tr>
      </thead>
      <tbody>
        {sources.map((s) => (
          <tr key={s.id}>
            <td><Link to={`/performance?ds=${s.id}`}><strong>{s.name}</strong></Link>{s.is_demo && ' 🧪'}</td>
            <td>{s.engine}</td>
            <td>{s.environment}</td>
            <td>
              <span className={`badge ${s.last_status === 'ok' ? 'ok' : s.last_status === 'error' ? 'error' : 'info'}`}>
                {s.last_status ?? 'pending'}
              </span>
              {s.last_error && <div className="muted" style={{ fontSize: 11 }}>{s.last_error.slice(0, 80)}</div>}
            </td>
            <td>{val(s.id, 'cpu_percent') !== null ? `${val(s.id, 'cpu_percent')}%` : '—'}</td>
            <td>{val(s.id, 'connections') ?? '—'}</td>
            <td>{val(s.id, 'disk_used_pct') !== null ? `${val(s.id, 'disk_used_pct')}%` : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
