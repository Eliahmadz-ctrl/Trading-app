import { Settings2, RefreshCw } from 'lucide-react';
import type { GrowthOption, SymbolInfo, TickConditionType, TradingConfig } from '../lib/types';
import { buildProjection, expectedFinal, fmtMoney, fmtPct } from '../lib/engine';

interface Props {
  config: TradingConfig;
  setConfig: (patch: Partial<TradingConfig>) => void;
  symbols: SymbolInfo[];
  growthRates: GrowthOption[];
  growthSource: string;
  onRefreshGrowth: () => void;
  disabled: boolean;
}

const CONDITIONS: { value: TickConditionType; label: string }[] = [
  { value: 'below', label: 'All below threshold' },
  { value: 'above', label: 'All above threshold' },
  { value: 'rising', label: 'Strictly rising' },
  { value: 'falling', label: 'Strictly falling' },
  { value: 'even', label: 'All even (last digit)' },
  { value: 'odd', label: 'All odd (last digit)' },
];

export default function ConfigPanel({ config, setConfig, symbols, growthRates, growthSource, onRefreshGrowth, disabled }: Props) {
  const final = expectedFinal(config.principal, config.growthRate, config.totalEntries);
  const preview = buildProjection(config.principal, config.growthRate, Math.min(config.totalEntries, 6));
  // Per-entry target profit for reference (shown on calculator table): entry 1 uses principal as starting stake
  const firstEntryTargetProfit = config.principal * config.targetProfitPct / 100;

  return (
    <section className="card" aria-label="Trading configuration">
      <div className="spread">
        <h2 style={{ margin: 0 }}><Settings2 size={17} /> Trading Configuration</h2>
        <span className="muted small">Growth rates: {growthSource}</span>
      </div>

      <h3>Instrument &amp; Accumulator terms</h3>
      <div className="two">
        <div className="field">
          <label>Symbol (instrument)</label>
          <select value={config.symbol} disabled={disabled}
            onChange={(e) => setConfig({ symbol: e.target.value })}>
            {symbols.map((s) => (
              <option key={s.symbol} value={s.symbol}>{s.displayName} ({s.symbol})</option>
            ))}
          </select>
        </div>
      </div>

      <h3>Parameter 1 — Previous-tick trigger</h3>
      <div className="three">
        <div className="field">
          <label>Previous ticks required</label>
          <input type="number" min={1} max={20} step={1} value={config.tickCount} disabled={disabled}
            onChange={(e) => setConfig({ tickCount: Math.min(20, Math.max(1, Math.floor(Number(e.target.value) || 1))) })} />
        </div>
        <div className="field">
          <label>Condition (all must satisfy)</label>
          <select value={config.tickCondition} disabled={disabled}
            onChange={(e) => setConfig({ tickCondition: e.target.value as TickConditionType })}>
            {CONDITIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        </div>
        <div className="field">
          <label>Threshold {config.tickCondition === 'below' || config.tickCondition === 'above' ? '(required)' : '(n/a)'}</label>
          <input type="number" step="any" value={config.threshold} disabled={disabled || (config.tickCondition !== 'below' && config.tickCondition !== 'above')}
            onChange={(e) => setConfig({ threshold: Number(e.target.value) || 0 })} />
        </div>
        <div className="field">
          <label>Growth rate</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <select value={config.growthRate} disabled={disabled}
              onChange={(e) => setConfig({ growthRate: Number(e.target.value) })}
              style={{ flex: 1 }}>
              {growthRates.map((g) => (
                <option key={g.rate} value={g.rate}>{g.label} — {g.source === 'live-api' ? 'Deriv API' : g.source === 'demo' ? 'Demo' : 'Fallback'}</option>
              ))}
            </select>
            <button className="btn btn-sm" onClick={onRefreshGrowth} disabled={disabled} title="Reload growth rates from Deriv">
              <RefreshCw size={14} />
            </button>
          </div>
          <div className="hint">Growth rate for the Deriv Accumulator contract (1%–5%). Chosen as an input before the trade is initiated. Loaded live from Deriv <code>contracts_for</code> for the selected symbol — never hardcoded when the API responds.</div>
        </div>
      </div>
      <p className="hint">The engine evaluates only the most recent consecutive ticks — never random historical ticks.</p>

      <h3>Parameters 3–5 — Compounding plan</h3>
      <div className="three">
        <div className="field">
          <label>Starting principal / first stake ($)</label>
          <input type="number" min={0.35} step={0.01} value={config.principal} disabled={disabled}
            onChange={(e) => setConfig({ principal: Math.max(0, Number(e.target.value) || 0) })} />
        </div>
        <div className="field">
          <label>Target profit per entry (%)</label>
          <input type="number" min={0} step={0.01} value={config.targetProfitPct} disabled={disabled}
            onChange={(e) => setConfig({ targetProfitPct: Math.max(0, Number(e.target.value) || 0) })} />
          <div className="hint">Each entry's target profit = starting stake × this %. Shown per entry on the calculator table — does not stop the engine.</div>
        </div>
        <div className="field">
          <label>Total successful entries</label>
          <input type="number" min={1} max={100} step={1} value={config.totalEntries} disabled={disabled}
            onChange={(e) => setConfig({ totalEntries: Math.min(100, Math.max(1, Math.floor(Number(e.target.value) || 1))) })} />
        </div>
      </div>

      <div className="calc-box">
        <div>Target profit per entry = starting stake × {fmtPct(config.targetProfitPct)} → entry 1: <strong>{fmtMoney(config.principal)} + {fmtMoney(firstEntryTargetProfit)} = {fmtMoney(config.principal + firstEntryTargetProfit)}</strong></div>
        <div style={{ marginTop: 4 }}>Expected final (ideal): <strong>{fmtMoney(final)}</strong> after {config.totalEntries} wins at {(config.growthRate * 100).toFixed(2)}% per entry — matches the calculator exactly.</div>
      </div>

      <h3>Risk guards &amp; exit rules</h3>
      <div className="three">
        <div className="field">
          <label>Min stake ($)</label>
          <input type="number" min={0} step={0.01} value={config.minStake} disabled={disabled}
            onChange={(e) => setConfig({ minStake: Math.max(0, Number(e.target.value) || 0) })} />
        </div>
        <div className="field">
          <label>Max stake ($)</label>
          <input type="number" min={0} step={0.01} value={config.maxStake} disabled={disabled}
            onChange={(e) => setConfig({ maxStake: Math.max(0, Number(e.target.value) || 0) })} />
        </div>
        <div className="field">
          <label>Max consecutive losses</label>
          <input type="number" min={1} max={20} step={1} value={config.maxConsecutiveLosses} disabled={disabled}
            onChange={(e) => setConfig({ maxConsecutiveLosses: Math.min(20, Math.max(1, Math.floor(Number(e.target.value) || 1))) })} />
        </div>
      </div>
      <div className="two">
        <div className="field">
          <label>Sell when contract profit ≥ stake × growth ×</label>
          <input type="number" min={0.5} step={0.5} value={config.takeProfitMultiple} disabled={disabled}
            onChange={(e) => setConfig({ takeProfitMultiple: Math.max(0.5, Number(e.target.value) || 0.5) })} />
          <div className="hint">Keep at <strong>1</strong> to match the calculator exactly: every winning trade sells at precisely stake × growth, so the realised balance equals the calculator's ending amount for that entry. Higher values hold longer for more profit per win.</div>
        </div>
        <div className="field">
          <label>Max hold (ticks, 0 = never)</label>
          <input type="number" min={0} step={1} value={config.maxHoldTicks} disabled={disabled}
            onChange={(e) => setConfig({ maxHoldTicks: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
        </div>
      </div>

      <h3>Expected progression (preview)</h3>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Entry</th><th>Starting</th><th>Expected profit</th><th>Ending</th></tr></thead>
          <tbody>
            {preview.map((r) => (
              <tr key={r.entry}><td>{r.entry}</td><td>{fmtMoney(r.start)}</td><td className="pos">{fmtMoney(r.profit)}</td><td>{fmtMoney(r.end)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {config.totalEntries > 6 && <p className="hint">Showing first 6 of {config.totalEntries} entries. Full table in the calculator.</p>}
    </section>
  );
}
