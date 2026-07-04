import { useEffect, useRef, useState } from 'react';
import { api, fmtMoney, type CostInsight, type CostSummary } from '../api';
import { Chart, barOption, timeSeriesOption } from '../components/Chart';

export function Cost() {
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [daily, setDaily] = useState<[number, number][]>([]);
  const [insights, setInsights] = useState<CostInsight[]>([]);
  const [provider, setProvider] = useState('all');
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [budgetForm, setBudgetForm] = useState({ name: '', provider: '', monthly_limit: 1000 });
  const fileRef = useRef<HTMLInputElement>(null);

  const load = async () => {
    const [s, i] = await Promise.all([api.costSummary(), api.costInsights()]);
    setSummary(s); setInsights(i);
    const d = await api.costDaily(provider === 'all' ? undefined : provider);
    setDaily(d.map((x) => [x.dayTs * 1000, Math.round(x.amount * 100) / 100]));
  };
  useEffect(() => { void load(); }, [provider]);

  const onImport = async (file: File) => {
    setImportMsg(null);
    const text = await file.text();
    const hint = /anthropic|claude/i.test(file.name) ? 'anthropic' : /openai|gpt/i.test(file.name) ? 'openai' : undefined;
    try {
      const r = await api.importCostCsv(text, hint);
      setImportMsg(`Imported ${r.imported} records from ${file.name} (processed locally).`);
      await load();
    } catch (e) { setImportMsg(`Import failed: ${e instanceof Error ? e.message : e}`); }
  };

  if (!summary) return <p className="muted">Loading…</p>;

  return (
    <>
      <div className="row between">
        <div>
          <h1 className="page-title">Cost — where is the money going?</h1>
          <p className="page-sub">Cloud &amp; AI spend, budgets, forecasts, and performance↔cost insights. All processed locally.</p>
        </div>
        <div className="row">
          <input ref={fileRef} type="file" accept=".csv" style={{ display: 'none' }}
            onChange={(e) => e.target.files?.[0] && void onImport(e.target.files[0])} />
          <button onClick={() => fileRef.current?.click()}>⬆ Import cost CSV</button>
        </div>
      </div>
      {importMsg && <div className="panel">{importMsg}</div>}

      <div className="grid grid-4">
        <div className="panel kpi">
          <div className="label">Month to date</div>
          <div className="value">{fmtMoney(summary.monthToDate)}</div>
          {summary.momDeltaPct !== null && (
            <div className="hint" style={{ color: summary.momDeltaPct > 0 ? 'var(--warn)' : 'var(--ok)' }}>
              {summary.momDeltaPct > 0 ? '▲' : '▼'} {Math.abs(summary.momDeltaPct).toFixed(1)}% vs last month
            </div>
          )}
        </div>
        <div className="panel kpi">
          <div className="label">Projected month-end</div>
          <div className="value">{fmtMoney(summary.projectedTotal)}</div>
          <div className="hint">linear forecast on last 14 days</div>
        </div>
        <div className="panel kpi">
          <div className="label">Last month</div>
          <div className="value">{fmtMoney(summary.lastMonth)}</div>
        </div>
        <div className="panel kpi">
          <div className="label">Providers</div>
          <div className="value">{summary.byProvider.length}</div>
          <div className="hint">{summary.byProvider.map((p) => p.provider).join(', ') || '—'}</div>
        </div>
      </div>

      <div className="grid grid-2">
        <div className="panel">
          <div className="row between">
            <h3 style={{ margin: 0 }}>Daily spend</h3>
            <select style={{ maxWidth: 160 }} value={provider} onChange={(e) => setProvider(e.target.value)}>
              <option value="all">all providers</option>
              {summary.byProvider.map((p) => <option key={p.provider} value={p.provider}>{p.provider}</option>)}
            </select>
          </div>
          <Chart option={timeSeriesOption([{ name: 'spend ($)', data: daily }])} height={260} />
        </div>
        <div className="panel">
          <h3 style={{ marginTop: 0 }}>Top services (month to date)</h3>
          <Chart height={260} option={barOption(
            summary.byService.slice(0, 10).map((s) => ({ name: `${s.provider}/${s.service}`, value: Math.round(s.amount) })),
            { horizontal: true, unit: '$' })} />
        </div>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Budgets</h3>
        <table className="tbl">
          <thead><tr><th>Budget</th><th>Scope</th><th>Limit</th><th>Spent (MTD)</th><th>Projected</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {summary.budgets.map((b) => {
              const overProjected = b.projected > b.monthly_limit;
              const overSpent = b.spent > b.monthly_limit;
              return (
                <tr key={b.id}>
                  <td><strong>{b.name}</strong></td>
                  <td>{b.provider ?? 'all providers'}</td>
                  <td>{fmtMoney(b.monthly_limit)}</td>
                  <td>{fmtMoney(b.spent)}</td>
                  <td>{fmtMoney(b.projected)}</td>
                  <td>
                    <span className={`badge ${overSpent ? 'critical' : overProjected ? 'warning' : 'ok'}`}>
                      {overSpent ? 'over budget' : overProjected ? 'projected over' : 'on track'}
                    </span>
                  </td>
                  <td><button className="danger" onClick={async () => { await api.deleteBudget(b.id); await load(); }}>Delete</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="row" style={{ marginTop: 10 }}>
          <input style={{ maxWidth: 180 }} placeholder="Budget name" value={budgetForm.name}
            onChange={(e) => setBudgetForm({ ...budgetForm, name: e.target.value })} />
          <input style={{ maxWidth: 160 }} placeholder="provider (blank = all)" value={budgetForm.provider}
            onChange={(e) => setBudgetForm({ ...budgetForm, provider: e.target.value })} />
          <input style={{ maxWidth: 130 }} type="number" value={budgetForm.monthly_limit}
            onChange={(e) => setBudgetForm({ ...budgetForm, monthly_limit: Number(e.target.value) })} />
          <button disabled={!budgetForm.name} onClick={async () => {
            await api.createBudget({ ...budgetForm, provider: budgetForm.provider || null });
            setBudgetForm({ name: '', provider: '', monthly_limit: 1000 }); await load();
          }}>＋ Add budget</button>
        </div>
      </div>

      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Optimization insights (performance ↔ cost)</h3>
        {insights.map((i, idx) => (
          <div key={idx} style={{ borderBottom: '1px solid var(--border)', padding: '8px 0' }}>
            <div className="row">
              <span className={`badge ${i.severity}`}>{i.severity}</span>
              <strong>{i.title}</strong>
              {i.estimatedMonthlySavings !== null && (
                <span className="badge ok">save ~{fmtMoney(i.estimatedMonthlySavings)}/mo</span>
              )}
            </div>
            <p className="muted" style={{ margin: '4px 0 0' }}>{i.detail}</p>
          </div>
        ))}
        {insights.length === 0 && <p className="muted">No insights yet — they appear once monitoring history and cost data accumulate.</p>}
      </div>
    </>
  );
}
