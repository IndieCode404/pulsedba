import { useEffect, useState } from 'react';
import { api } from '../api';

const FIELDS: { key: string; label: string; group: string; type?: string; help?: string }[] = [
  { key: 'notify.webhook.url', label: 'Webhook URL', group: 'Webhook', help: 'POST JSON on each alert. Leave blank to disable (default).' },
  { key: 'notify.slack.webhook', label: 'Slack incoming-webhook URL', group: 'Slack', help: 'Leave blank to disable (default).' },
  { key: 'notify.smtp.host', label: 'SMTP host', group: 'Email' },
  { key: 'notify.smtp.port', label: 'SMTP port', group: 'Email', type: 'number' },
  { key: 'notify.smtp.user', label: 'SMTP username', group: 'Email' },
  { key: 'notify.smtp.pass', label: 'SMTP password', group: 'Email', type: 'password' },
  { key: 'notify.smtp.from', label: 'From address', group: 'Email' },
  { key: 'notify.smtp.to', label: 'To address', group: 'Email' },
];

export function Settings() {
  const [values, setValues] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);

  useEffect(() => { void api.settings().then(setValues); }, []);

  const save = async () => {
    const toSave = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '••••••'));
    await api.saveSettings(toSave);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const groups = [...new Set(FIELDS.map((f) => f.group))];

  return (
    <>
      <h1 className="page-title">Settings</h1>
      <p className="page-sub">Optional outbound notification channels. Everything is OFF by default — PulseDBA makes no outbound calls unless you configure a destination here.</p>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>🔒 Privacy guarantee</h3>
        <ul className="muted">
          <li>The app binds to <code>127.0.0.1</code> only — unreachable from other machines.</li>
          <li>Credentials are AES-256-GCM encrypted with a key stored only on this machine.</li>
          <li>No telemetry, no accounts, no phone-home. Works fully offline.</li>
          <li>The only outbound requests are to databases/cloud APIs <em>you</em> configure, and the channels below if you enable them.</li>
        </ul>
      </div>

      {groups.map((g) => (
        <div className="panel" key={g}>
          <h3 style={{ marginTop: 0 }}>{g} notifications</h3>
          {FIELDS.filter((f) => f.group === g).map((f) => (
            <label className="fld" key={f.key}>
              <span className="lbl">{f.label}</span>
              <input type={f.type ?? 'text'} value={values[f.key] ?? ''} style={{ maxWidth: 480 }}
                onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
              {f.help && <span className="muted" style={{ fontSize: 12 }}>{f.help}</span>}
            </label>
          ))}
        </div>
      ))}
      <button onClick={save}>{saved ? '✓ Saved' : 'Save settings'}</button>
    </>
  );
}
