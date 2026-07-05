import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, fmtBytes, fmtDuration, type DataSource, type MetricPoint, type QueryStat, type SessionInfo } from '../api';
import { Chart, barOption, timeSeriesOption } from '../components/Chart';

const RANGES = [['1h', 3600], ['24h', 86400], ['7d', 7 * 86400], ['30d', 30 * 86400]] as const;

export function Performance() {
  const [params, setParams] = useSearchParams();
  const [sources, setSources] = useState<DataSource[]>([]);
  const [rangeSec, setRangeSec] = useState(86400);
  const [metricNames, setMetricNames] = useState<string[]>([]);
  const [selectedMetric, setSelectedMetric] = useState('cpu_percent');
  const [series, setSeries] = useState<[number, number][]>([]);
  const [waits, setWaits] = useState<{ name: string; value: number }[]>([]);
  const [queries, setQueries] = useState<QueryStat[]>([]);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [capacity, setCapacity] = useState<MetricPoint[]>([]);
  const [sessErr, setSessErr] = useState<string | null>(null);

  const dsId = params.get('ds') ?? '';
  const ds = sources.find((s) => s.id === dsId);

  useEffect(() => {
    void api.datasources().then((s) => {
      setSources(s);
      if (!dsId && s.length) setParams({ ds: s[0].id }, { replace: true });
    });
  }, []);

  useEffect(() => {
    if (!dsId) return;
    const from = Math.floor(Date.now() / 1000) - rangeSec;
    void api.metricNames(dsId).then((n) => setMetricNames(n.map((x) => x.name).filter((x) => x !== 'object_size_bytes' && x !== 'wait_time_ms')));
    void api.metrics({ ds_id: dsId, name: selectedMetric, from })
      .then((m) => setSeries(m.map((p) => [p.ts * 1000, Math.round(p.value * 100) / 100])));
    void api.metrics({ ds_id: dsId, name: 'wait_time_ms', from, dims: true }).then((m) => {
      const byType = new Map<string, number>();
      for (const p of m) {
        const t = p.dims ? (JSON.parse(p.dims) as { wait_type?: string }).wait_type ?? '?' : '?';
        byType.set(t, Math.max(byType.get(t) ?? 0, p.value));
      }
      setWaits([...byType.entries()].map(([name, value]) => ({ name, value })).sort((a, b) => b.value - a.value).slice(0, 10));
    });
    void api.queryStats(dsId).then(setQueries);
    void api.capacity(dsId).then(setCapacity);
    setSessErr(null);
    void api.sessions(dsId).then(setSessions).catch((e) => { setSessions([]); setSessErr(e.message); });
  }, [dsId, rangeSec, selectedMetric]);

  const blockers = useMemo(() => new Set(sessions.map((s) => s.blockedBy).filter(Boolean)), [sessions]);

  return (
    <>
      <h1 className="page-title">Performance</h1>
      <p className="page-sub">Wait-time analysis, top queries, live sessions &amp; blocking chains.</p>

      <div className="panel row">
        <select style={{ maxWidth: 300 }} value={dsId} onChange={(e) => setParams({ ds: e.target.value })}>
          {[...new Set(sources.map((s) => s.engine))].sort().map((engine) => (
            <optgroup key={engine} label={engine.toUpperCase()}>
              {sources.filter((s) => s.engine === engine).map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </optgroup>
          ))}
        </select>
        <div className="row" style={{ gap: 4 }}>
          {RANGES.map(([label, sec]) => (
            <button key={label} className={rangeSec === sec ? '' : 'secondary'} onClick={() => setRangeSec(sec)}>{label}</button>
          ))}
        </div>
        {ds?.is_demo && <span className="badge info">demo data 🧪</span>}
      </div>

      <div className="grid grid-2">
        <div className="panel">
          <div className="row between">
            <h3 style={{ margin: 0 }}>Metric trend</h3>
            <select style={{ maxWidth: 220 }} value={selectedMetric} onChange={(e) => setSelectedMetric(e.target.value)}>
              {metricNames.map((n) => <option key={n}>{n}</option>)}
            </select>
          </div>
          <Chart option={timeSeriesOption([{ name: selectedMetric, data: series }])} height={260} />
        </div>
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Top waits</h3>
          {waits.length
            ? <Chart option={barOption(waits, { horizontal: true, unit: 'ms' })} height={260} />
            : <p className="muted">No wait-type data for this source (managed connectors expose waits via Performance Insights).</p>}
        </div>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Live sessions {blockers.size > 0 && <span className="badge critical">blocking detected</span>}</h3>
        {sessErr && <p className="muted">Could not fetch sessions: {sessErr}</p>}
        <table className="tbl">
          <thead><tr><th>SID</th><th>User</th><th>DB</th><th>State</th><th>Duration</th><th>Wait</th><th>Blocked by</th><th>Query</th></tr></thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.sessionId} className={s.blockedBy ? 'chain' : undefined}>
                <td>{s.sessionId}{blockers.has(s.sessionId) && ' 🔒'}</td>
                <td>{s.user ?? '—'}</td>
                <td>{s.database ?? '—'}</td>
                <td>{s.state}</td>
                <td>{fmtDuration(s.durationSec)}</td>
                <td>{s.waitEvent ?? '—'}</td>
                <td>{s.blockedBy ? <span className="badge critical">{s.blockedBy}</span> : '—'}</td>
                <td><code>{s.queryText?.slice(0, 120) ?? '—'}</code></td>
              </tr>
            ))}
            {sessions.length === 0 && !sessErr && <tr><td colSpan={8} className="muted">No active sessions.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Top queries (by total time)</h3>
        <table className="tbl">
          <thead><tr><th>Query</th><th>DB</th><th>Executions</th><th>Total</th><th>Avg</th><th>Rows</th><th>Waits</th></tr></thead>
          <tbody>
            {queries.map((q) => (
              <tr key={q.id}>
                <td style={{ maxWidth: 480 }}><code>{q.query_text.slice(0, 160)}</code></td>
                <td>{q.db_name ?? '—'}</td>
                <td>{q.exec_count?.toLocaleString() ?? '—'}</td>
                <td>{q.total_time_ms ? fmtDuration(q.total_time_ms / 1000) : '—'}</td>
                <td>{q.avg_time_ms ? `${Math.round(q.avg_time_ms)} ms` : '—'}</td>
                <td>{q.rows_processed?.toLocaleString() ?? '—'}</td>
                <td>{q.wait_info ? <span className="badge warning">{q.wait_info}</span> : '—'}</td>
              </tr>
            ))}
            {queries.length === 0 && <tr><td colSpan={7} className="muted">No query statistics collected yet.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Capacity — largest objects</h3>
        {capacity.length ? (
          <Chart height={Math.max(200, capacity.slice(0, 15).length * 26)} option={barOption(
            capacity.slice(0, 15).map((c) => ({
              name: c.dims ? (JSON.parse(c.dims) as { object: string }).object : '?',
              value: Math.round(c.value / 1e6),
            })), { horizontal: true, unit: 'MB' })} />
        ) : <p className="muted">No capacity data yet.</p>}
      </div>
    </>
  );
}
