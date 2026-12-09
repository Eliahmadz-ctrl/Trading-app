"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * The contract catalogue, priced.
 *
 * The ledger on this page measures whether *our* trades beat break-even. This
 * panel answers the prior question: is any contract on the venue priced in a way
 * that could pay? Each row pairs a contract's true win probability with the
 * profit rate Deriv actually quotes, and multiplies them.
 *
 * The result is deliberately uncomfortable: well-priced contracts all land on
 * roughly the same negative number, because that is the venue's margin. A row
 * that ever shows positive expectancy is either a genuine pricing defect or a
 * stale quote — which is exactly why it is worth showing.
 */

type ContractRow = {
  code: string;
  name: string;
  family: string;
  kind: string;
  rule: string;
  assessment: string;
  probability: number | null;
  breakEven: number | null;
  payout: number | null;
  expectedValue: number | null;
  houseEdge: number | null;
  quoted: boolean;
  quoteError: string | null;
};

type Payload = {
  ok: boolean;
  symbol: string;
  pricedCount: number;
  unpricedCount: number;
  positiveCount: number;
  contracts: ContractRow[];
  note: string;
  error?: string;
};

const pct = (value: number, digits = 2) => `${(value * 100).toFixed(digits)}%`;
const signed = (value: number, digits = 2) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(digits)}%`;

const KIND_LABEL: Record<string, string> = {
  symmetric: "fixed 50/50",
  counted: "countable",
  path: "path-dependent",
  variable: "variable payoff",
};

export function ContractCatalogue() {
  const [symbol, setSymbol] = useState("R_100");
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (target: string) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/contracts?symbol=${encodeURIComponent(target)}`, { cache: "no-store" });
      const body = (await response.json()) as Payload;
      if (!body.ok) throw new Error(body.error ?? "Catalogue unavailable");
      setData(body);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Catalogue unavailable");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Deferred by a microtask: the fetch sets loading state immediately, and
    // doing that synchronously inside an effect triggers a cascading render.
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void load(symbol);
    });
    return () => {
      cancelled = true;
    };
  }, [load, symbol]);

  const priced = (data?.contracts ?? []).filter((row) => row.expectedValue !== null);
  const unpriced = (data?.contracts ?? []).filter((row) => row.expectedValue === null && row.probability !== null);
  const modelled = (data?.contracts ?? []).filter((row) => row.probability === null);

  return (
    <section className="mt-6 rounded-2xl border border-white/8 bg-ink-850/60 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Contract catalogue</h2>
          <p className="mt-1 max-w-2xl text-[11.5px] leading-relaxed text-slate-400">
            Every contract Deriv offers, against the probability it actually wins. Expected value is{" "}
            <code className="rounded bg-black/30 px-1 py-0.5 text-[10.5px]">p × payout − (1 − p)</code>, where the
            payout is a live quote for this symbol and stake — not a configured constant.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="Symbol"
            className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white"
            onChange={(event) => setSymbol(event.target.value)}
            value={symbol}
          >
            {["R_10", "R_25", "R_50", "R_75", "R_100"].map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <button
            className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-slate-200 disabled:opacity-50"
            disabled={loading}
            onClick={() => void load(symbol)}
            type="button"
          >
            {loading ? "Quoting…" : "Refresh quotes"}
          </button>
        </div>
      </div>

      {error && (
        <p className="mt-4 rounded-xl border border-rose-400/25 bg-rose-400/[0.06] p-3.5 text-[11.5px] text-rose-200">
          {error}
        </p>
      )}

      {loading && !data && (
        <p className="mt-4 rounded-xl border border-white/8 bg-black/20 p-4 text-[11.5px] text-slate-400">
          Asking Deriv for proposals…
        </p>
      )}

      {data && (
        <>
          <div
            className={`mt-4 rounded-xl border p-3.5 text-[11.5px] leading-relaxed ${
              data.positiveCount > 0
                ? "border-rise/30 bg-rise/[0.06] text-emerald-200"
                : "border-amber-400/25 bg-amber-400/[0.06] text-amber-200"
            }`}
          >
            {data.positiveCount > 0 ? (
              <>
                <strong className="font-semibold">
                  {data.positiveCount} contract{data.positiveCount === 1 ? "" : "s"} quoted at positive expectancy.
                </strong>{" "}
                Re-quote before believing it — a positive number here is either a mispricing or a stale proposal,
                and the second is far more common.
              </>
            ) : data.pricedCount === 0 ? (
              <>
                <strong className="font-semibold">No live quotes available from this host.</strong> The catalogue is
                below; the probabilities are still computed, but no payout was returned, so no expectancy is claimed.
                This is a network limitation, not a finding.
              </>
            ) : (
              <>
                <strong className="font-semibold">
                  All {data.pricedCount} priced contracts are negative expectancy.
                </strong>{" "}
                That is the venue&apos;s margin, measured rather than assumed. A higher win rate does not fix it —
                the payout shrinks by the same amount.
              </>
            )}
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-left text-[11.5px]">
              <thead>
                <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                  <th className="pb-2 pr-3 font-semibold">Contract</th>
                  <th className="pb-2 pr-3 font-semibold">Type</th>
                  <th className="pb-2 pr-3 font-semibold">Win prob.</th>
                  <th className="pb-2 pr-3 font-semibold">Payout</th>
                  <th className="pb-2 pr-3 font-semibold">Break-even</th>
                  <th className="pb-2 font-semibold">EV / trade</th>
                </tr>
              </thead>
              <tbody>
                {priced.map((row) => (
                  <tr key={row.code} className="border-t border-white/6 align-top">
                    <td className="py-2.5 pr-3">
                      <span className="font-semibold text-white">{row.name}</span>
                      <span className="ml-1.5 text-slate-500">{row.family}</span>
                    </td>
                    <td className="py-2.5 pr-3 text-slate-400">{KIND_LABEL[row.kind] ?? row.kind}</td>
                    <td className="py-2.5 pr-3 text-slate-200">{pct(row.probability ?? 0, 1)}</td>
                    <td className="py-2.5 pr-3 text-slate-200">{pct(row.payout ?? 0, 1)}</td>
                    <td className="py-2.5 pr-3 text-slate-400">{pct(row.breakEven ?? 0, 1)}</td>
                    <td
                      className={`py-2.5 font-semibold ${
                        (row.expectedValue ?? 0) > 0 ? "text-emerald-300" : "text-rose-300"
                      }`}
                    >
                      {signed(row.expectedValue ?? 0)}
                    </td>
                  </tr>
                ))}
                {unpriced.map((row) => (
                  <tr key={row.code} className="border-t border-white/6 align-top">
                    <td className="py-2.5 pr-3">
                      <span className="font-semibold text-white">{row.name}</span>
                      <span className="ml-1.5 text-slate-500">{row.family}</span>
                    </td>
                    <td className="py-2.5 pr-3 text-slate-400">{KIND_LABEL[row.kind] ?? row.kind}</td>
                    <td className="py-2.5 pr-3 text-slate-200">{pct(row.probability ?? 0, 1)}</td>
                    <td className="py-2.5 pr-3 text-slate-500">not quoted</td>
                    <td className="py-2.5 pr-3 text-slate-500">—</td>
                    <td className="py-2.5 text-slate-500">{row.quoteError ?? "unavailable"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {modelled.length > 0 && (
            <div className="mt-4 rounded-xl border border-white/8 bg-black/20 p-3.5">
              <p className="text-[10px] font-semibold uppercase tracking-[0.09em] text-slate-500">
                Needs a volatility model — not priced
              </p>
              <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-400">
                {modelled.map((row) => row.name).join(", ")}. These settle on the whole price path, so no win
                probability can be stated in closed form. They are the only contracts where a model of your own
                could disagree with the venue — and the only ones where an edge is even conceptually possible.
              </p>
            </div>
          )}

          <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">{data.note}</p>
        </>
      )}
    </section>
  );
}
