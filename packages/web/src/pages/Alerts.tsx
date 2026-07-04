import { useEffect, useState } from 'react';
import { api, type AlertEvent, type AlertRule, type DataSource } from '../api';

export function Alerts() {
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [events, setEvents] = useState<AlertEvent[]>([]);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ name: '', metric: 'cpu_percent', mode: 'threshold', op: '>', threshold: 90, sigma: 3, duration_sec: 0, severity: 'warning' });

  const load = async () => {
    const [r, e, s] = await Promise.all([api.alertRules(), api.alertEvents(), api.datasources()]);
    setRules(r); setEvents(e); setSources(s);
  };
  useEffect(() => { void load(); }, []);

  const dsName = (id: string) => sources.find((s) => s.id === id)?.name ?? id.slice(0, 8);

  const requestNotifs = () => { if ('Notification' in window) void Notification.requestPermission(); };

  return (
    <>
      <div className="row between">
        <div>
          <h1 className="page-title">Alerts</h1>
          <p className="page-sub">Threshold &amp; anomaly rules with runbook hints. Notifications stay local unless you opt in.</p>
        </div>
        <div className="row">
          <button className="secondary" onClick={requestNotifs}>🔔 Enable desktop notifications</button>
          <button onClick={() => setShowNew((v) => !v)}>＋ New rule</button>
        </div>
      </div>

      {showNew && (
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>New alert rule</h3>
          <div className="row">
            <input style={{ maxWidth: 200 }} placeholder="Rule name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <input style={{ maxWidth: 180 }} placeholder="metric (e.g. cpu_percent)" value={form.metric} onChange={(e) => setForm({ ...form, metric: e.target.value })} />
            <select style={{ maxWidth: 130 }} value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })}>
              <option value="threshold">threshold</option><option value="anomaly">anomaly (±kσ)</option>
            </select>
            {form.mode === 'threshold' ? (
              <>
                <select style={{ maxWidth: 70 }} value={form.op} onChange={(e) => setForm({ ...form, op: e.target.value })}>
                  <option>&gt;</option><option>&lt;</option><option>&gt;=</option><option>&lt;=</option>
                </select>
                <input style={{ maxWidth: 90 }} type="number" value={form.threshold} onChange={(e) => setForm({ ...form, threshold: Number(e.target.value) })} />
              </>
            ) : (
              <input style={{ maxWidth: 90 }} type="number" title="sigma" value={form.sigma} onChange={(e) => setForm({ ...form, sigma: Number(e.target.value) })} />
            )}
            <select style={{ maxWidth: 110 }} value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}>
              <option>info</option><option>warning</option><option>critical</option>
            </select>
            <button onClick={async () => { await api.createRule(form); setShowNew(false); await load(); }}>Create</button>
          </div>
        </div>
      )}

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Rules</h3>
        <table className="tbl">
          <thead><tr><th>Name</th><th>Metric</th><th>Condition</th><th>Severity</th><th>Enabled</th><th></th></tr></thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id}>
                <td><strong>{r.name}</strong></td>
                <td><code>{r.metric}</code></td>
                <td>{r.mode === 'anomaly' ? `outside ±${r.sigma}σ baseline` : `${r.op} ${r.threshold}${r.duration_sec ? ` for ${r.duration_sec}s` : ''}`}</td>
                <td><span className={`badge ${r.severity}`}>{r.severity}</span></td>
                <td>
                  <input type="checkbox" style={{ width: 'auto' }} checked={r.enabled}
                    onChange={async (e) => { await api.patchRule(r.id, { enabled: e.target.checked }); await load(); }} />
                </td>
                <td><button className="danger" onClick={async () => { await api.deleteRule(r.id); await load(); }}>Delete</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Events</h3>
        {events.map((e) => (
          <div key={e.id} style={{ borderBottom: '1px solid var(--border)', padding: '10px 0' }}>
            <div className="row between">
              <div className="row">
                <span className={`badge ${e.status === 'open' ? e.severity : 'ok'}`}>{e.status}</span>
                <strong>{e.message}</strong>
                <span className="muted">· {dsName(e.ds_id)} · {new Date(e.ts * 1000).toLocaleString()}</span>
              </div>
              {e.status === 'open' && (
                <button className="secondary" onClick={async () => { await api.ackEvent(e.id); await load(); }}>Acknowledge</button>
              )}
            </div>
            <p className="muted" style={{ margin: '6px 0 0' }}>📖 {e.runbook}</p>
          </div>
        ))}
        {events.length === 0 && <p className="muted">No alert events yet.</p>}
      </div>
    </>
  );
}
