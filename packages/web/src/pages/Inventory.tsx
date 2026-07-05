import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, fmtBytes, fmtDuration, type DataSource, type InventoryInstance } from '../api';

/** One-stop, categorized inventory: Platform → Instance → Databases. */
export function Inventory() {
  const [params] = useSearchParams();
  const [inventory, setInventory] = useState<InventoryInstance[]>([]);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [search, setSearch] = useState('');
  const [platformFilter, setPlatformFilter] = useState(params.get('platform') ?? 'all');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = async () => {
    const [inv, ds] = await Promise.all([api.inventory(), api.datasources()]);
    setInventory(inv); setSources(ds);
  };
  useEffect(() => { void load(); }, []);

  const src = (id: string) => sources.find((s) => s.id === id);
  const platforms = useMemo(() => [...new Set(sources.map((s) => s.engine))].sort(), [sources]);

  const grouped = useMemo(() => {
    const q = search.toLowerCase();
    const map = new Map<string, InventoryInstance[]>();
    for (const inv of inventory) {
      const s = src(inv.ds_id);
      if (!s) continue;
      if (platformFilter !== 'all' && s.engine !== platformFilter) continue;
      const matches =
        !q ||
        s.name.toLowerCase().includes(q) ||
        (inv.version ?? '').toLowerCase().includes(q) ||
        inv.databases.some((d) => d.name.toLowerCase().includes(q) || (d.owner ?? '').toLowerCase().includes(q));
      if (!matches) continue;
      const arr = map.get(s.engine) ?? [];
      arr.push(inv);
      map.set(s.engine, arr);
    }
    return [...map.entries()].sort();
  }, [inventory, sources, search, platformFilter]);

  const exportCsv = () => {
    const rows: string[] = ['platform,instance,environment,version,edition,database,size_bytes,state,recovery_model,owner,created,compat_level,last_backup'];
    for (const [engine, instances] of grouped) {
      for (const inv of instances) {
        const s = src(inv.ds_id)!;
        for (const d of inv.databases) {
          const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
          rows.push([engine, s.name, s.environment, inv.version, inv.edition, d.name, d.size_bytes,
            d.state, d.recovery_model, d.owner, d.created, d.compat_level,
            d.last_backup ? new Date(d.last_backup * 1000).toISOString() : ''].map(esc).join(','));
        }
      }
    }
    const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'pulsedba-inventory.csv';
    a.click();
  };

  const toggle = (id: string) =>
    setExpanded((e) => { const n = new Set(e); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const totals = useMemo(() => {
    let instances = 0, dbs = 0, bytes = 0;
    for (const [, list] of grouped) {
      instances += list.length;
      for (const i of list) { dbs += i.databases.length; bytes += i.databases.reduce((a, d) => a + (d.size_bytes ?? 0), 0); }
    }
    return { instances, dbs, bytes };
  }, [grouped]);

  const staleBackup = (ts: number | null) => ts !== null && Date.now() / 1000 - ts > 2 * 86400;

  return (
    <>
      <div className="row between">
        <div>
          <h1 className="page-title">Inventory</h1>
          <p className="page-sub">Every instance and database, categorized by platform. {totals.instances} instances · {totals.dbs} databases · {fmtBytes(totals.bytes)}</p>
        </div>
        <button onClick={exportCsv}>⬇ Export CSV</button>
      </div>

      <div className="panel row">
        <input style={{ maxWidth: 300 }} placeholder="🔍 Search instances, databases, owners…" value={search}
          onChange={(e) => setSearch(e.target.value)} />
        <select style={{ maxWidth: 200 }} value={platformFilter} onChange={(e) => setPlatformFilter(e.target.value)}>
          <option value="all">all platforms</option>
          {platforms.map((p) => <option key={p}>{p}</option>)}
        </select>
      </div>

      {grouped.map(([engine, instances]) => (
        <div className="panel" key={engine}>
          <h3 style={{ marginTop: 0, textTransform: 'capitalize' }}>
            {engine} <span className="muted" style={{ fontWeight: 400 }}>— {instances.length} instance{instances.length !== 1 ? 's' : ''}</span>
          </h3>
          {instances.map((inv) => {
            const s = src(inv.ds_id)!;
            const open = expanded.has(inv.ds_id);
            return (
              <div key={inv.ds_id} style={{ borderTop: '1px solid var(--border)', padding: '10px 0' }}>
                <div className="row between" style={{ cursor: 'pointer' }} onClick={() => toggle(inv.ds_id)}>
                  <div className="row">
                    <span style={{ width: 18 }}>{open ? '▾' : '▸'}</span>
                    <strong>{s.name}</strong>{s.is_demo && ' 🧪'}
                    <span className="badge info">{s.environment}</span>
                    <span className="muted">{inv.version ?? 'version unknown'}{inv.edition ? ` · ${inv.edition}` : ''}</span>
                  </div>
                  <div className="row">
                    <span className="muted">
                      {inv.databases.length} DBs · {fmtBytes(inv.databases.reduce((a, d) => a + (d.size_bytes ?? 0), 0))}
                      {inv.uptime_sec ? ` · up ${fmtDuration(inv.uptime_sec)}` : ''}
                    </span>
                    <Link to={`/performance?ds=${inv.ds_id}`} onClick={(e) => e.stopPropagation()}>Performance →</Link>
                  </div>
                </div>
                {open && (
                  <table className="tbl" style={{ marginTop: 8 }}>
                    <thead>
                      <tr><th>Database</th><th>Size</th><th>State</th><th>Recovery</th><th>Owner</th><th>Created</th><th>Compat</th><th>Last backup</th></tr>
                    </thead>
                    <tbody>
                      {inv.databases.map((d) => (
                        <tr key={d.name}>
                          <td><strong>{d.name}</strong></td>
                          <td>{d.size_bytes !== null ? fmtBytes(d.size_bytes) : '—'}</td>
                          <td>
                            <span className={`badge ${d.state === 'ONLINE' || d.state === 'Normal' ? 'ok' : 'warning'}`}>
                              {d.state ?? '—'}
                            </span>
                          </td>
                          <td>{d.recovery_model ?? '—'}</td>
                          <td>{d.owner ?? '—'}</td>
                          <td>{d.created ?? '—'}</td>
                          <td>{d.compat_level ?? '—'}</td>
                          <td>
                            {d.last_backup === null ? '—' : (
                              <span className={staleBackup(d.last_backup) ? 'badge critical' : ''}>
                                {new Date(d.last_backup * 1000).toLocaleDateString()}
                                {staleBackup(d.last_backup) && ' ⚠ stale'}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      ))}
      {grouped.length === 0 && (
        <div className="panel muted">No inventory yet — it is collected when a data source is added (and every 6h after).</div>
      )}
    </>
  );
}
