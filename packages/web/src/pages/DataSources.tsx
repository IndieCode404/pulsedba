import { useEffect, useState } from 'react';
import { api, type ConnectorMeta, type DataSource } from '../api';

/** Power BI "Get Data"-style wizard: pick engine → monitoring user → connect → test → save. */
export function DataSources() {
  const [sources, setSources] = useState<DataSource[]>([]);
  const [connectors, setConnectors] = useState<ConnectorMeta[]>([]);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [demoSeeded, setDemoSeeded] = useState(false);

  const load = async () => {
    const [s, c, d] = await Promise.all([api.datasources(), api.connectors(), api.demoStatus()]);
    setSources(s); setConnectors(c); setDemoSeeded(d.seeded);
  };
  useEffect(() => { void load(); }, []);

  return (
    <>
      <div className="row between">
        <div>
          <h1 className="page-title">Data Sources</h1>
          <p className="page-sub">Connect databases DBeaver-style: host, port, monitoring user &amp; password.</p>
        </div>
        <div className="row">
          {demoSeeded
            ? <button className="secondary" onClick={async () => { await api.removeDemo(); await load(); }}>Remove demo data</button>
            : <button className="secondary" onClick={async () => { await api.seedDemo(); await load(); }}>🧪 Load demo data</button>}
          <button onClick={() => setWizardOpen(true)}>＋ Add data source</button>
        </div>
      </div>

      {wizardOpen && (
        <Wizard connectors={connectors} onClose={() => setWizardOpen(false)} onSaved={async () => { setWizardOpen(false); await load(); }} />
      )}

      <div className="panel">
        <table className="tbl">
          <thead><tr><th>Name</th><th>Engine</th><th>Environment</th><th>Interval</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {sources.map((s) => (
              <tr key={s.id}>
                <td><strong>{s.name}</strong>{s.is_demo && ' 🧪'}</td>
                <td>{s.engine}</td>
                <td>{s.environment}</td>
                <td>{s.interval_sec}s</td>
                <td>
                  <span className={`badge ${s.last_status === 'ok' ? 'ok' : s.last_status === 'error' ? 'error' : 'info'}`}>
                    {s.last_status ?? 'pending'}
                  </span>
                  {s.last_error && <div className="muted" style={{ fontSize: 11 }}>{s.last_error.slice(0, 100)}</div>}
                </td>
                <td>
                  <div className="row">
                    {!s.is_demo && (
                      <button className="secondary" onClick={async () => { await api.collectNow(s.id); await load(); }}>
                        Collect now
                      </button>
                    )}
                    <button className="danger" onClick={async () => {
                      if (confirm(`Delete ${s.name} and all its collected metrics?`)) {
                        await api.deleteDatasource(s.id); await load();
                      }
                    }}>Delete</button>
                  </div>
                </td>
              </tr>
            ))}
            {sources.length === 0 && <tr><td colSpan={6} className="muted">No data sources yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Wizard({ connectors, onClose, onSaved }: {
  connectors: ConnectorMeta[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [step, setStep] = useState(0); // 0 pick engine, 1 monitoring user, 2 connect+test
  const [engine, setEngine] = useState<ConnectorMeta | null>(null);
  const [form, setForm] = useState<Record<string, unknown>>({});
  const [name, setName] = useState('');
  const [environment, setEnvironment] = useState('production');
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; serverVersion?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAutoCreate, setShowAutoCreate] = useState(false);
  const [adminForm, setAdminForm] = useState<Record<string, unknown>>({});
  const [monUser, setMonUser] = useState('pulsedba_monitor');
  const [monPass, setMonPass] = useState('');
  const [autoMsg, setAutoMsg] = useState<string | null>(null);

  const pick = (c: ConnectorMeta) => {
    setEngine(c);
    const defaults: Record<string, unknown> = {};
    for (const f of c.fields) if (f.defaultValue !== undefined) defaults[f.key] = f.defaultValue;
    setForm(defaults);
    setStep(1);
  };

  const doTest = async () => {
    if (!engine) return;
    setBusy(true); setTestResult(null);
    try { setTestResult(await api.testConnection(engine.id, form)); }
    catch (e) { setTestResult({ ok: false, message: e instanceof Error ? e.message : String(e) }); }
    finally { setBusy(false); }
  };

  const doSave = async () => {
    if (!engine) return;
    setBusy(true);
    try {
      await api.createDatasource({ name: name || `${engine.id}-${String(form.host ?? 'source')}`, engine: engine.id, environment, connection: form });
      onSaved();
    } finally { setBusy(false); }
  };

  const doAutoCreate = async () => {
    if (!engine) return;
    setBusy(true); setAutoMsg(null);
    try {
      const r = await api.createMonitoringUser(engine.id, adminForm, monUser, monPass);
      setAutoMsg(r.message);
      if (r.ok) setForm((f) => ({ ...f, ...Object.fromEntries(Object.entries(adminForm).filter(([k]) => !['username', 'password'].includes(k))), username: monUser, password: monPass }));
    } catch (e) { setAutoMsg(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const renderFields = (target: Record<string, unknown>, setTarget: (f: Record<string, unknown>) => void) =>
    engine!.fields.map((f) => (
      <label className="fld" key={f.key}>
        <span className="lbl">{f.label}{f.required && ' *'}</span>
        {f.type === 'boolean' ? (
          <input type="checkbox" style={{ width: 'auto' }} checked={Boolean(target[f.key])}
            onChange={(e) => setTarget({ ...target, [f.key]: e.target.checked })} />
        ) : (
          <input type={f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text'}
            placeholder={f.placeholder} value={String(target[f.key] ?? '')}
            onChange={(e) => setTarget({ ...target, [f.key]: f.type === 'number' ? Number(e.target.value) : e.target.value })} />
        )}
        {f.help && <span className="muted" style={{ fontSize: 12 }}>{f.help}</span>}
      </label>
    ));

  return (
    <div className="panel">
      <div className="row between">
        <h3 style={{ margin: 0 }}>Add data source {engine ? `— ${engine.name}` : ''}</h3>
        <button className="secondary" onClick={onClose}>✕ Close</button>
      </div>
      <div className="wizard-steps" style={{ marginTop: 12 }}>
        {[0, 1, 2].map((i) => <div key={i} className={`step${step >= i ? ' done' : ''}`} />)}
      </div>

      {step === 0 && (
        <div className="grid grid-4">
          {connectors.map((c) => (
            <button key={c.id} className="engine-card" onClick={() => pick(c)}>
              <div className="nm">{c.name}</div>
              <div className="cat">{c.category}{c.defaultPort ? ` · port ${c.defaultPort}` : ''}</div>
            </button>
          ))}
        </div>
      )}

      {step === 1 && engine && (
        <>
          <h4>Step 2 — Create a monitoring user (recommended)</h4>
          <p className="muted">
            PulseDBA connects read-only. Create a least-privilege monitoring user with this script
            (run it as an admin), or let PulseDBA create it for you.
          </p>
          <pre className="script">{engine.monitoringUserScript}</pre>
          <div className="row">
            <button className="secondary" onClick={() => { void navigator.clipboard.writeText(engine.monitoringUserScript); }}>
              Copy script
            </button>
            <button className="secondary" onClick={() => setShowAutoCreate((v) => !v)}>
              {showAutoCreate ? 'Hide auto-create' : '⚡ Create it for me'}
            </button>
            <div style={{ flex: 1 }} />
            <button onClick={() => setStep(2)}>Next: connection details →</button>
          </div>
          {showAutoCreate && (
            <div style={{ marginTop: 14, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              <p className="muted">
                Enter <strong>temporary admin credentials</strong> — used once, in memory, never stored.
              </p>
              <div className="grid grid-2">
                <div>{renderFields(adminForm, setAdminForm)}</div>
                <div>
                  <label className="fld"><span className="lbl">New monitoring username</span>
                    <input value={monUser} onChange={(e) => setMonUser(e.target.value)} /></label>
                  <label className="fld"><span className="lbl">New monitoring password</span>
                    <input type="password" value={monPass} onChange={(e) => setMonPass(e.target.value)} /></label>
                  <button onClick={doAutoCreate} disabled={busy || !monPass}>Create monitoring user</button>
                  {autoMsg && <p className={autoMsg.includes('created') ? '' : 'muted'}>{autoMsg}</p>}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {step === 2 && engine && (
        <>
          <h4>Step 3 — Connection details</h4>
          <div className="grid grid-2">
            <div>
              <label className="fld"><span className="lbl">Display name</span>
                <input placeholder={`${engine.id}-prod`} value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label className="fld"><span className="lbl">Environment</span>
                <select value={environment} onChange={(e) => setEnvironment(e.target.value)}>
                  <option>production</option><option>staging</option><option>development</option><option>analytics</option>
                </select></label>
            </div>
            <div>{renderFields(form, setForm)}</div>
          </div>
          <div className="row">
            <button className="secondary" onClick={() => setStep(1)}>← Back</button>
            <button className="secondary" onClick={doTest} disabled={busy}>{busy ? 'Testing…' : 'Test connection'}</button>
            <button onClick={doSave} disabled={busy || !testResult?.ok}>Save &amp; start monitoring</button>
          </div>
          {testResult && (
            <p style={{ marginTop: 10 }}>
              <span className={`badge ${testResult.ok ? 'ok' : 'error'}`}>{testResult.ok ? 'Connected' : 'Failed'}</span>{' '}
              {testResult.serverVersion ?? testResult.message}
            </p>
          )}
        </>
      )}
    </div>
  );
}
