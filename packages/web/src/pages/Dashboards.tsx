import { useCallback, useEffect, useState } from 'react';
import GridLayout, { type Layout } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import { api, fmtMoney, type DashboardDef, type DashboardTile, type DataSource } from '../api';
import { Chart, barOption, gaugeOption, timeSeriesOption } from '../components/Chart';

const TILE_TYPES = ['timeseries', 'gauge', 'kpi', 'topn', 'table'] as const;

const TEMPLATES: { name: string; tiles: Omit<DashboardTile, 'id'>[] }[] = [
  {
    name: 'DBA Health Overview',
    tiles: [
      { type: 'timeseries', title: 'CPU %', metric: 'cpu_percent', x: 0, y: 0, w: 6, h: 3 },
      { type: 'timeseries', title: 'Connections', metric: 'connections', x: 6, y: 0, w: 6, h: 3 },
      { type: 'gauge', title: 'Disk used %', metric: 'disk_used_pct', x: 0, y: 3, w: 3, h: 3 },
      { type: 'gauge', title: 'Cache hit %', metric: 'cache_hit_ratio', x: 3, y: 3, w: 3, h: 3 },
      { type: 'timeseries', title: 'Replication lag (s)', metric: 'replication_lag_sec', x: 6, y: 3, w: 6, h: 3 },
    ],
  },
  {
    name: 'Executive Cost Overview',
    tiles: [
      { type: 'kpi', title: 'Month-to-date spend', source: 'cost.mtd', x: 0, y: 0, w: 3, h: 2 },
      { type: 'kpi', title: 'Projected month-end', source: 'cost.projected', x: 3, y: 0, w: 3, h: 2 },
      { type: 'timeseries', title: 'Daily spend ($)', source: 'cost.daily', x: 6, y: 0, w: 6, h: 4 },
      { type: 'topn', title: 'Top services', source: 'cost.services', x: 0, y: 2, w: 6, h: 4 },
    ],
  },
];

export function Dashboards() {
  const [list, setList] = useState<{ id: string; name: string }[]>([]);
  const [current, setCurrent] = useState<DashboardDef | null>(null);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [slicerDs, setSlicerDs] = useState('all');
  const [slicerRange, setSlicerRange] = useState(86400);
  const [dirty, setDirty] = useState(false);

  const load = async () => {
    const [l, s] = await Promise.all([api.dashboards(), api.datasources()]);
    setList(l); setSources(s);
  };
  useEffect(() => { void load(); }, []);

  const open = async (id: string) => setCurrent(await api.dashboard(id));

  const createFromTemplate = async (t: (typeof TEMPLATES)[number]) => {
    const tiles = t.tiles.map((x, i) => ({ ...x, id: `t${Date.now()}-${i}` }));
    const { id } = await api.createDashboard(t.name, { tiles });
    await load(); await open(id);
  };

  const addTile = (type: DashboardTile['type']) => {
    if (!current) return;
    const tile: DashboardTile = {
      id: `t${Date.now()}`, type, title: type, metric: 'cpu_percent',
      x: 0, y: 99, w: type === 'kpi' || type === 'gauge' ? 3 : 6, h: 3,
    };
    setCurrent({ ...current, layout: { tiles: [...current.layout.tiles, tile] } });
    setDirty(true);
  };

  const onLayoutChange = useCallback((layout: Layout[]) => {
    setCurrent((c) => {
      if (!c) return c;
      const tiles = c.layout.tiles.map((t) => {
        const l = layout.find((x) => x.i === t.id);
        return l ? { ...t, x: l.x, y: l.y, w: l.w, h: l.h } : t;
      });
      return { ...c, layout: { tiles } };
    });
    setDirty(true);
  }, []);

  const save = async () => {
    if (!current) return;
    await api.saveDashboard(current.id, current.name, current.layout);
    setDirty(false); await load();
  };

  const exportJson = () => {
    if (!current) return;
    const blob = new Blob([JSON.stringify({ name: current.name, layout: current.layout }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${current.name.replace(/\s+/g, '_')}.pulsedba.json`;
    a.click();
  };

  const importJson = async (file: File) => {
    const def = JSON.parse(await file.text()) as { name: string; layout: { tiles: DashboardTile[] } };
    const { id } = await api.createDashboard(def.name, def.layout);
    await load(); await open(id);
  };

  return (
    <>
      <div className="row between">
        <div>
          <h1 className="page-title">Dashboards</h1>
          <p className="page-sub">Composable canvas — drag, resize, slice. Share dashboards as JSON files.</p>
        </div>
        <div className="row">
          <label className="btn secondary" style={{ cursor: 'pointer' }}>
            ⬇ Import JSON
            <input type="file" accept=".json" style={{ display: 'none' }}
              onChange={(e) => e.target.files?.[0] && void importJson(e.target.files[0])} />
          </label>
          {current && <button className="secondary" onClick={exportJson}>⬆ Export JSON</button>}
          {current && <button onClick={save} disabled={!dirty}>{dirty ? '💾 Save changes' : 'Saved'}</button>}
        </div>
      </div>

      <div className="panel row">
        <select style={{ maxWidth: 240 }} value={current?.id ?? ''} onChange={(e) => e.target.value && void open(e.target.value)}>
          <option value="">— open a dashboard —</option>
          {list.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <span className="muted">or start from a template:</span>
        {TEMPLATES.map((t) => (
          <button key={t.name} className="secondary" onClick={() => void createFromTemplate(t)}>{t.name}</button>
        ))}
        {current && (
          <>
            <div style={{ flex: 1 }} />
            <span className="muted">add tile:</span>
            {TILE_TYPES.map((t) => <button key={t} className="secondary" onClick={() => addTile(t)}>{t}</button>)}
            <button className="danger" onClick={async () => {
              if (confirm(`Delete dashboard "${current.name}"?`)) {
                await api.deleteDashboard(current.id); setCurrent(null); await load();
              }
            }}>Delete</button>
          </>
        )}
      </div>

      {current && (
        <>
          <div className="panel row">
            <span className="muted">Slicers:</span>
            <select style={{ maxWidth: 220 }} value={slicerDs} onChange={(e) => setSlicerDs(e.target.value)}>
              <option value="all">all data sources</option>
              {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <select style={{ maxWidth: 130 }} value={slicerRange} onChange={(e) => setSlicerRange(Number(e.target.value))}>
              <option value={3600}>last 1h</option><option value={86400}>last 24h</option>
              <option value={7 * 86400}>last 7d</option><option value={30 * 86400}>last 30d</option>
            </select>
          </div>
          <GridLayout
            className="layout" cols={12} rowHeight={90} width={1180} draggableHandle=".tile-title"
            layout={current.layout.tiles.map((t) => ({ i: t.id, x: t.x, y: t.y, w: t.w, h: t.h }))}
            onLayoutChange={onLayoutChange}
          >
            {current.layout.tiles.map((t) => (
              <div key={t.id}>
                <Tile tile={t} dsFilter={slicerDs} rangeSec={slicerRange} sources={sources}
                  onRemove={() => {
                    setCurrent((c) => c && ({ ...c, layout: { tiles: c.layout.tiles.filter((x) => x.id !== t.id) } }));
                    setDirty(true);
                  }}
                  onEditMetric={(metric) => {
                    setCurrent((c) => c && ({ ...c, layout: { tiles: c.layout.tiles.map((x) => x.id === t.id ? { ...x, metric, title: metric } : x) } }));
                    setDirty(true);
                  }} />
              </div>
            ))}
          </GridLayout>
        </>
      )}
      {!current && list.length === 0 && (
        <div className="panel muted">No dashboards yet — create one from a template above.</div>
      )}
    </>
  );
}

function Tile({ tile, dsFilter, rangeSec, sources, onRemove, onEditMetric }: {
  tile: DashboardTile; dsFilter: string; rangeSec: number; sources: DataSource[];
  onRemove: () => void; onEditMetric: (m: string) => void;
}) {
  const [series, setSeries] = useState<{ name: string; data: [number, number][] }[]>([]);
  const [kpi, setKpi] = useState<string>('—');
  const [topn, setTopn] = useState<{ name: string; value: number }[]>([]);
  const [gauge, setGauge] = useState<number | null>(null);
  const [metricNames, setMetricNames] = useState<string[]>([]);

  useEffect(() => {
    void api.metricNames().then((n) => setMetricNames(n.map((x) => x.name)));
  }, []);

  useEffect(() => {
    const from = Math.floor(Date.now() / 1000) - rangeSec;
    const run = async () => {
      if (tile.source === 'cost.mtd' || tile.source === 'cost.projected') {
        const s = await api.costSummary();
        setKpi(fmtMoney(tile.source === 'cost.mtd' ? s.monthToDate : s.projectedTotal));
      } else if (tile.source === 'cost.daily') {
        const d = await api.costDaily();
        setSeries([{ name: 'spend ($)', data: d.map((x) => [x.dayTs * 1000, Math.round(x.amount)] as [number, number]) }]);
      } else if (tile.source === 'cost.services') {
        const s = await api.costSummary();
        setTopn(s.byService.slice(0, 8).map((x) => ({ name: `${x.provider}/${x.service}`, value: Math.round(x.amount) })));
      } else if (tile.metric) {
        const targets = dsFilter === 'all' ? sources.slice(0, 6) : sources.filter((s) => s.id === dsFilter);
        const all = await Promise.all(targets.map(async (s) => ({
          name: s.name,
          data: (await api.metrics({ ds_id: s.id, name: tile.metric!, from })).map((m) => [m.ts * 1000, Math.round(m.value * 10) / 10] as [number, number]),
        })));
        const nonEmpty = all.filter((s) => s.data.length);
        setSeries(nonEmpty);
        const lastVals = nonEmpty.map((s) => s.data[s.data.length - 1][1]);
        const avg = lastVals.length ? lastVals.reduce((a, b) => a + b, 0) / lastVals.length : null;
        setGauge(avg);
        setKpi(avg === null ? '—' : String(Math.round(avg * 10) / 10));
        setTopn(nonEmpty.map((s) => ({ name: s.name, value: s.data[s.data.length - 1][1] })).sort((a, b) => b.value - a.value));
      }
    };
    void run();
  }, [tile.metric, tile.source, dsFilter, rangeSec, sources]);

  return (
    <div className="tile">
      <div className="row between tile-title">
        <span>{tile.title ?? tile.type}</span>
        <span className="row" style={{ gap: 4 }}>
          {tile.metric && !tile.source && (
            <select style={{ width: 'auto', padding: '1px 4px', fontSize: 11 }} value={tile.metric}
              onMouseDown={(e) => e.stopPropagation()} onChange={(e) => onEditMetric(e.target.value)}>
              {metricNames.map((n) => <option key={n}>{n}</option>)}
            </select>
          )}
          <button className="secondary" style={{ padding: '0 6px' }} onMouseDown={(e) => e.stopPropagation()} onClick={onRemove}>✕</button>
        </span>
      </div>
      <div className="tile-body">
        {tile.type === 'timeseries' && <Chart option={timeSeriesOption(series)} height="100%" />}
        {tile.type === 'gauge' && gauge !== null && <Chart option={gaugeOption(gauge, tile.title ?? '')} height="100%" />}
        {tile.type === 'kpi' && <div className="kpi"><div className="value" style={{ fontSize: 32 }}>{kpi}</div></div>}
        {tile.type === 'topn' && <Chart option={barOption(topn, { horizontal: true })} height="100%" />}
        {tile.type === 'table' && (
          <table className="tbl">
            <tbody>{topn.map((r) => <tr key={r.name}><td>{r.name}</td><td>{r.value}</td></tr>)}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}
