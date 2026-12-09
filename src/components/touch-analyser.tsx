"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Touch / No Touch analysis panel.
 *
 * The rest of the desk forecasts direction. This panel exists because
 * Touch/No Touch does not care about direction: it settles on whether price
 * travels far enough to reach a barrier. So the useful inputs are volatility and
 * barrier distance, and the useful output is the gap between the probability the
 * model computes and the probability Deriv's quote implies.
 *
 * That gap is the entire analysis. It is not a signal, and it is not called one
 * here — a persistent gap against the model means the model is wrong, and a
 * transient one means the quote moved.
 */

type LadderRow = {
  movePct: number;
  barrierPrice: number;
  touchProbability: number | null;
  noTouchProbability: number | null;
};

type QuoteRow = {
  mode: "touch" | "notouch";
  contractType: string;
  quoted: boolean;
  payout: number | null;
  breakEven: number | null;
  impliedProbability: number | null;
  modelledProbability: number | null;
  gap: number | null;
  barrier: number | null;
  distancePct: number | null;
  requiredVolMultiple: number | null;
  error: string | null;
};

type Payload = {
  ok: boolean;
  symbol: string;
  spot: number;
  horizonSeconds: number;
  tickCount: number;
  volatility: {
    perTickPct: number;
    perSecondPct: number;
    samples: number;
    tickSeconds: number;
    driftPerTick: number;
    meanAbsPct: number;
  };
  model: { method: string; assumption: string; ladder: LadderRow[] };
  quotes: QuoteRow[];
  breakEvenBarrier: {
    breakEven: number;
    toBreakEvenAtDistance: { touch: number | null; notouch: number | null };
  } | null;
  directionNote: string;
  feedError: string | null;
  note?: string;
};

const pct = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;

export function TouchAnalyser() {
  const [symbol, setSymbol] = useState("R_100");
  const [horizon, setHorizon] = useState(300);
  const [data, setData] = useState<Payload | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async (target: string, seconds: number) => {
    setState("loading");
    setMessage(null);
    try {
      const response = await fetch(`/api/touch?symbol=${encodeURIComponent(target)}&horizon=${seconds}`, {
        cache: "no-store",
      });
      const body = (await response.json()) as Payload & { ok: boolean; feedError?: string | null };

      if (!body.ok) {
        setData(null);
        setState("failed");
        setMessage(
          body.feedError ??
            "Touch analysis needs at least 31 real ticks. Rather than invent a volatility figure, the panel reports nothing.",
        );
        return;
      }
      setData(body);
      setState("idle");
    } catch {
      setData(null);
      setState("failed");
      setMessage("Could not reach the analysis endpoint.");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void load(symbol, horizon);
    });
    return () => {
      cancelled = true;
    };
  }, [load, symbol, horizon]);

  return (
    <section className="mt-6 rounded-2xl border border-white/8 bg-ink-850/60 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Touch / No Touch — barrier analysis</h2>
          <p className="mt-1 max-w-2xl text-[11.5px] leading-relaxed text-slate-400">
            These contracts settle on whether price <em>reaches</em> a level, not where it ends up. So this panel
            measures volatility from real ticks and inverts the reflection principle to price the barrier — it does
            not forecast direction, because direction is not what the contract asks.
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
          <select
            aria-label="Horizon"
            className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white"
            onChange={(event) => setHorizon(Number(event.target.value))}
            value={horizon}
          >
            {[
              { label: "1 min", value: 60 },
              { label: "5 min", value: 300 },
              { label: "15 min", value: 900 },
              { label: "1 hour", value: 3600 },
            ].map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-slate-200 disabled:opacity-50"
            disabled={state === "loading"}
            onClick={() => void load(symbol, horizon)}
            type="button"
          >
            {state === "loading" ? "Measuring…" : "Re-measure"}
          </button>
        </div>
      </div>

      {message && (
        <p className="mt-4 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-3.5 text-[11.5px] leading-relaxed text-amber-200">
          {message}
        </p>
      )}

      {state === "loading" && !data && (
        <p className="mt-4 rounded-xl border border-white/8 bg-black/20 p-4 text-[11.5px] text-slate-400">
          Pulling ticks and measuring volatility…
        </p>
      )}

      {data && (
        <>
          {/* measured volatility */}
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: "Spot", value: data.spot.toFixed(3) },
              { label: "Per-tick vol", value: `${data.volatility.perTickPct.toFixed(4)}%` },
              { label: "Tick spacing", value: `${data.volatility.tickSeconds}s` },
              { label: "Ticks used", value: String(data.tickCount) },
            ].map((tile) => (
              <div className="rounded-xl border border-white/8 bg-black/20 p-3" key={tile.label}>
                <p className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">{tile.label}</p>
                <p className="mt-1 font-semibold text-white">{tile.value}</p>
              </div>
            ))}
          </div>

          {/* the direction point, stated where the user will read it */}
          <div className="mt-3 rounded-xl border border-white/8 bg-black/20 p-3.5 text-[11.5px] leading-relaxed text-slate-400">
            <strong className="font-semibold text-slate-200">No direction is shown, on purpose.</strong>{" "}
            {data.directionNote}
          </div>

          {/* model ladder */}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-left text-[11.5px]">
              <thead>
                <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                  <th className="pb-2 pr-3 font-semibold">Barrier distance</th>
                  <th className="pb-2 pr-3 font-semibold">Barrier level</th>
                  <th className="pb-2 pr-3 font-semibold">Touch wins</th>
                  <th className="pb-2 font-semibold">No Touch wins</th>
                </tr>
              </thead>
              <tbody>
                {data.model.ladder.map((row) => {
                  const favoured = (row.touchProbability ?? 0) >= 0.5;
                  return (
                    <tr className="border-t border-white/6" key={row.movePct}>
                      <td className="py-2 pr-3 text-slate-300">{row.movePct.toFixed(2)}% away</td>
                      <td className="py-2 pr-3 text-slate-400">{row.barrierPrice.toFixed(3)}</td>
                      <td className={`py-2 pr-3 font-semibold ${favoured ? "text-emerald-300" : "text-slate-400"}`}>
                        {row.touchProbability === null ? "—" : pct(row.touchProbability)}
                      </td>
                      <td className={`py-2 font-semibold ${favoured ? "text-slate-400" : "text-emerald-300"}`}>
                        {row.noTouchProbability === null ? "—" : pct(row.noTouchProbability)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* break-even barrier: the actual decision */}
          {data.breakEvenBarrier && (
            <div className="mt-4 rounded-xl border border-white/8 bg-black/20 p-3.5">
              <p className="text-[10px] font-semibold uppercase tracking-[0.09em] text-slate-500">
                Break-even barrier at {pct(data.breakEvenBarrier.breakEven, 2)} required win rate
              </p>
              <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-300">
                For Touch to break even, the barrier must sit within{" "}
                <strong className="text-white">
                  {data.breakEvenBarrier.toBreakEvenAtDistance.touch === null
                    ? "—"
                    : pct(data.breakEvenBarrier.toBreakEvenAtDistance.touch, 3)}
                </strong>{" "}
                of spot (
                {data.breakEvenBarrier.toBreakEvenAtDistance.touch === null
                  ? "—"
                  : (data.breakEvenBarrier.toBreakEvenAtDistance.touch * data.spot).toFixed(2)}{" "}
                price units). For No Touch, beyond{" "}
                <strong className="text-white">
                  {data.breakEvenBarrier.toBreakEvenAtDistance.notouch === null
                    ? "—"
                    : pct(data.breakEvenBarrier.toBreakEvenAtDistance.notouch, 3)}
                </strong>
                .
              </p>
              <p className="mt-1.5 text-[10.5px] leading-relaxed text-slate-500">
                A closer barrier is easier to touch but pays less — Deriv prices the probability. This is the
                distance at which those two effects cancel, given the measured volatility.
              </p>
              <p className="mt-2 border-t border-white/6 pt-2 text-[11px] leading-relaxed text-slate-300">
                <strong className="font-semibold text-white">Which barrier to trade.</strong> The bot buys the{" "}
                <em>nearest</em> barrier that still clears this break-even by the margin you set — the highest
                win probability available at a quoted price. It cannot buy the nearest barrier overall unless
                that rung pays enough on its own, and it usually does not: closer in, Deriv cuts the payout
                faster than the win probability rises. If no quoted rung clears, it does not trade at all.
              </p>
            </div>
          )}

          {/* live quotes vs the model */}
          {data.quotes.length > 0 && (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left text-[11.5px]">
                <thead>
                  <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                    <th className="pb-2 pr-3 font-semibold">Side</th>
                    <th className="pb-2 pr-3 font-semibold">Barrier</th>
                    <th className="pb-2 pr-3 font-semibold">Quoted payout</th>
                    <th className="pb-2 pr-3 font-semibold">Break-even</th>
                    <th className="pb-2 pr-3 font-semibold">Market implies</th>
                    <th className="pb-2 pr-3 font-semibold">Model says</th>
                    <th className="pb-2 font-semibold">Gap</th>
                  </tr>
                </thead>
                <tbody>
                  {data.quotes.map((row) => (
                    <tr className="border-t border-white/6" key={row.mode}>
                      <td className="py-2 pr-3 font-semibold text-white">{row.mode === "touch" ? "Touch" : "No Touch"}</td>
                      <td className="py-2 pr-3 text-slate-300">
                        {row.barrier === null ? "—" : `${row.barrier.toFixed(2)} (${row.distancePct?.toFixed(3)}%)`}
                      </td>
                      <td className="py-2 pr-3 text-slate-300">{row.payout === null ? "—" : pct(row.payout)}</td>
                      <td className="py-2 pr-3 text-slate-400">{row.breakEven === null ? "—" : pct(row.breakEven, 2)}</td>
                      <td className="py-2 pr-3 text-slate-300">
                        {row.impliedProbability === null ? "—" : pct(row.impliedProbability)}
                      </td>
                      <td className="py-2 pr-3 text-slate-300">
                        {row.modelledProbability === null ? "—" : pct(row.modelledProbability)}
                      </td>
                      <td className={`py-2 font-semibold ${row.gap === null ? "text-slate-500" : "text-amber-300"}`}>
                        {row.gap === null ? (row.error ?? "not quoted") : `${row.gap >= 0 ? "+" : ""}${pct(row.gap)}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-3 rounded-xl border border-rose-400/25 bg-rose-400/[0.06] p-3.5 text-[11.5px] leading-relaxed text-rose-100">
            <strong className="font-semibold">A positive gap is not an edge. Do not trade this column.</strong>{" "}
            Deriv prices Touch off its own volatility estimate. When the market&apos;s implied probability sits below
            the model&apos;s, the usual reason is that the model is wrong — most often because the barrier is a
            &ldquo;no-touch&rdquo; priced on a volatility surface this simple single-sigma formula does not capture.
            Treating the gap as free money is the exact mistake this panel exists to prevent. To prove an edge you
            need a settled record, which the expectancy ledger on the Rise / Fall terminal measures.
          </div>

          <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
            {data.model.method}. {data.model.assumption}
          </p>
        </>
      )}
    </section>
  );
}
