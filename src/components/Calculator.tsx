import { useMemo, useState } from 'react';
import { Calculator as CalcIcon } from 'lucide-react';
import { buildProjection, expectedFinal, fmtMoney } from '../lib/engine';

export default function Calculator() {
  // Independent calculator state — does not sync to the trading config.
  // Enter your own numbers to see what compound interest would produce.
  // Growth rate is set on Parameter 1 of the trading config.
  const [principal, setPrincipal] = useState(10);
  const [entries, setEntries] = useState(10);
  const [targetProfitPct, setTargetProfitPct] = useState(20);
  const rate = 0.05; // default growth rate — editable on Parameter 1, not here

  const rows = useMemo(() => buildProjection(principal, rate, entries), [principal, rate, entries]);
  const final = useMemo(() => expectedFinal(principal, rate, entries), [principal, rate, entries]);
  const totalProfit = final - principal;
  const returnPct = principal > 0 ? (totalProfit / principal) * 100 : 0;

  return (
    <section className="card" aria-label="Compound interest calculator">
      <h2><CalcIcon size={17} /> Compound Interest Calculator</h2>
      <p className="muted small" style={{ marginTop: -6, marginBottom: 10 }}>
        Standalone calculator — enter your own numbers. A = P(1+r)<sup>n</sup>. Independent of the trading config; growth rate is set on Parameter 1.
      </p>
      <div className="three">
        <div className="field">
          <label>Growth rate</label>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontWeight: 600 }}>{+(rate * 100).toFixed(2)}%</span>
            <span className="muted small">set on Parameter 1</span>
          </span>
          <div className="hint">Growth rate for the Deriv Accumulator contract (1%–5%), chosen before the trade is initiated. Set on Parameter 1 of the trading config — display-only here. Every entry compounds at this rate: entry N starts where entry N−1 ended.</div>
        </div>
        <div className="field">
          <label>Initial principal ($)</label>
          <input type="number" min={0} step={0.01} value={principal}
            onChange={(e) => setPrincipal(Math.max(0, Number(e.target.value) || 0))} />
        </div>
        <div className="field">
          <label>Total entries</label>
          <input type="number" min={1} max={100} step={1} value={entries}
            onChange={(e) => setEntries(Math.min(100, Math.max(1, Math.floor(Number(e.target.value) || 1))))} />
        </div>
        <div className="field">
          <label>Target profit per entry (%)</label>
          <input type="number" min={0} step={0.01} value={targetProfitPct}
            onChange={(e) => setTargetProfitPct(Math.max(0, Number(e.target.value) || 0))} />
          <div className="hint">Each entry's target profit = starting stake × this %. Shown per entry below — reference only.</div>
        </div>
      </div>

      <div className="stat-grid" style={{ marginBottom: 10 }}>
        <div className="stat"><div className="k">Expected final amount</div><div className="v">{fmtMoney(final)}</div></div>
        <div className="stat"><div className="k">Total expected profit</div><div className="v pos">{fmtMoney(totalProfit)}</div></div>
        <div className="stat"><div className="k">Overall return</div><div className="v">{returnPct.toFixed(2)}%</div></div>
        <div className="stat"><div className="k">Formula</div><div className="v" style={{ fontSize: 13 }}>A = P(1+r)<sup>n</sup></div></div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Entry</th><th>Starting amount</th><th>Expected profit</th><th>Target profit per entry</th><th>Ending amount</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const targetProfit = r.start * targetProfitPct / 100;
              return (
                <tr key={r.entry}>
                  <td>{r.entry}</td>
                  <td>{fmtMoney(r.start)}</td>
                  <td className="pos">{fmtMoney(r.profit)}</td>
                  <td>{fmtMoney(targetProfit)}</td>
                  <td><strong>{fmtMoney(r.end)}</strong></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="hint" style={{ marginTop: 8 }}>
        Ideal projection only. Real Accumulator results depend on market movement and settlement — the engine compounds on realised results, never on this table.
      </p>
    </section>
  );
}
