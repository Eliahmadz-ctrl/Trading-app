import { History } from 'lucide-react';
import type { TradeRecord } from '../lib/types';
import { fmtMoney, fmtPct, fmtTime } from '../lib/engine';

interface Props {
  history: TradeRecord[];
  openTrade: { contractId: string; stake: number; currentValue: number; profit: number; growthRate: number; entryNo: number } | null;
}

export default function HistoryTable({ history, openTrade }: Props) {
  return (
    <section className="card" aria-label="Trading history">
      <h2><History size={17} /> Trading History</h2>
      {openTrade && (
        <div className="banner warn">
          <strong>Open contract {openTrade.contractId}</strong> — stake {fmtMoney(openTrade.stake)} at {fmtPct(openTrade.growthRate)} growth ·
          current value {fmtMoney(openTrade.currentValue)} · P/L{' '}
          <span className={openTrade.profit >= 0 ? 'pos' : 'neg'}>
            {openTrade.profit >= 0 ? '+' : ''}{fmtMoney(openTrade.profit)}
          </span>
        </div>
      )}
      {history.length === 0 && !openTrade ? (
        <p className="muted">No trades yet. Activate the engine and wait for the tick condition to trigger.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>#</th><th>Stake</th><th>Growth</th><th>Buy</th><th>Sell</th><th>P/L</th><th>Balance after</th><th>Status</th><th>Closed</th>
              </tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.id}>
                  <td>{h.entryNo}</td>
                  <td>{fmtMoney(h.stake)}</td>
                  <td>{fmtPct(h.growthRate)}</td>
                  <td>{fmtMoney(h.buyPrice)}</td>
                  <td>{fmtMoney(h.sellPrice)}</td>
                  <td className={h.profit >= 0 ? 'pos' : 'neg'}>{h.profit >= 0 ? '+' : ''}{fmtMoney(h.profit)}</td>
                  <td>{fmtMoney(h.compoundingBalanceAfter)}</td>
                  <td><span className={`badge ${h.status}`}>{h.status.toUpperCase()}</span></td>
                  <td>{fmtTime(h.closedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
