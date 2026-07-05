import { useEffect, useState } from 'react';
import { NavLink, Route, Routes } from 'react-router-dom';
import { api, type AlertEvent } from './api';
import { Overview } from './pages/Overview';
import { Platforms } from './pages/Platforms';
import { Inventory } from './pages/Inventory';
import { DataSources } from './pages/DataSources';
import { Performance } from './pages/Performance';
import { Advisors } from './pages/Advisors';
import { Alerts } from './pages/Alerts';
import { Cost } from './pages/Cost';
import { Dashboards } from './pages/Dashboards';
import { Settings } from './pages/Settings';

const NAV = [
  ['/', 'Overview'],
  ['/platforms', 'Platforms'],
  ['/inventory', 'Inventory'],
  ['/datasources', 'Data Sources'],
  ['/performance', 'Performance'],
  ['/advisors', 'Advisors'],
  ['/alerts', 'Alerts'],
  ['/cost', 'Cost'],
  ['/dashboards', 'Dashboards'],
  ['/settings', 'Settings'],
] as const;

export function App() {
  const [toasts, setToasts] = useState<AlertEvent[]>([]);

  // Poll open alerts → toast + browser Notification (all local)
  useEffect(() => {
    const seen = new Set<number>(JSON.parse(sessionStorage.getItem('pulsedba.seenAlerts') ?? '[]'));
    const poll = async () => {
      try {
        const events = await api.alertEvents('open');
        const fresh = events.filter((e) => !seen.has(e.id));
        if (fresh.length) {
          for (const e of fresh) {
            seen.add(e.id);
            if ('Notification' in window && Notification.permission === 'granted') {
              new Notification(`PulseDBA ${e.severity}`, { body: e.message });
            }
          }
          sessionStorage.setItem('pulsedba.seenAlerts', JSON.stringify([...seen]));
          setToasts((t) => [...t, ...fresh].slice(-4));
        }
      } catch {
        /* server restarting */
      }
    };
    void poll();
    const id = setInterval(poll, 15000);
    return () => clearInterval(id);
  }, []);

  const toggleTheme = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('pulsedba.theme', next);
  };

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="logo">Pulse<span>DBA</span></div>
        {NAV.map(([path, label]) => (
          <NavLink key={path} to={path} end={path === '/'} className={({ isActive }) => `navlink${isActive ? ' active' : ''}`}>
            {label}
          </NavLink>
        ))}
        <div style={{ flex: 1 }} />
        <button className="secondary" onClick={toggleTheme}>◐ Theme</button>
        <div className="muted" style={{ fontSize: 11, padding: '10px 12px' }}>
          Local-first · your data never leaves this machine
        </div>
      </nav>
      <main className="main">
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/platforms" element={<Platforms />} />
          <Route path="/inventory" element={<Inventory />} />
          <Route path="/datasources" element={<DataSources />} />
          <Route path="/performance" element={<Performance />} />
          <Route path="/advisors" element={<Advisors />} />
          <Route path="/alerts" element={<Alerts />} />
          <Route path="/cost" element={<Cost />} />
          <Route path="/dashboards" element={<Dashboards />} />
          <Route path="/settings" element={<Settings />} />
        </Routes>
      </main>
      <div className="toast-wrap">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <div className="row between">
              <strong>{t.rule_name}</strong>
              <button className="secondary" style={{ padding: '2px 8px' }}
                onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>✕</button>
            </div>
            <div style={{ marginTop: 4 }}>{t.message}</div>
            <div className="muted" style={{ marginTop: 6, fontSize: 12 }}>{t.runbook}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
