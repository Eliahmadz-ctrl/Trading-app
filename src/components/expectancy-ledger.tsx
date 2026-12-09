"use client";

import type { LedgerBucket } from "@/lib/expectancy";

/**
 * The expectancy ledger.
 *
 * The rest of the console answers "did the filters agree?". This answers the only
 * question that decides whether money is at risk: "does firing when they agree
 * beat break-even, and can the sample prove it?"
 *
 * Deliberately blunt. A bucket with a 70% win rate over 12 trades is labelled
 * insufficient, because it is. The break-even column is derived from the payout
 * the trades actually paid, so it cannot be quietly flattered by a configured
 * constant.
 */

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

const VERDICT_STYLE: Record<LedgerBucket["verdict"], { label: string; className: string }> = {
  edge: { label: "EDGE PROVEN", className: "pill pill-rise" },
  negative: { label: "LOSING", className: "pill pill-fall" },
  inconclusive: { label: "UNPROVEN", className: "" },
  insufficient: { label: "TOO FEW", className: "" },
};

export function ExpectancyLedger({ buckets }: { buckets: LedgerBucket[] }) {
  const totalSettled = buckets.reduce((sum, bucket) => sum + bucket.settled, 0);
  const proven = buckets.filter((bucket) => bucket.verdict === "edge");
  const best = [...buckets].sort((a, b) => b.gap - a.gap)[0];
  const failing = buckets.some((bucket) => bucket.verdict === "negative");

  return (
    <section className="mt-6 rounded-2xl border border-white/8 bg-ink-850/60 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Expectancy ledger</h2>
          <p className="mt-1 max-w-2xl text-[11.5px] leading-relaxed text-slate-400">
            Measured, not claimed. Each bucket compares its observed win rate with the break-even rate implied by
            the payout those trades actually paid. A bucket only counts as proof when the pessimistic end of its 95%
            interval still beats break-even.
          </p>
        </div>
        <span className="pill !px-2 !py-1 !text-[9.5px]">{totalSettled} settled</span>
      </div>

      {buckets.length === 0 ? (
        <p className="mt-4 rounded-xl border border-white/8 bg-black/20 p-4 text-[11.5px] text-slate-400">
          No trades yet. Start the paper engine and settle a few — the ledger stays honest by refusing to draw
          conclusions from an empty sample.
        </p>
      ) : (
        <>
          <div
            className={`mt-4 rounded-xl border p-3.5 text-[11.5px] leading-relaxed ${
              proven.length > 0
                ? "border-rise/30 bg-rise/[0.06] text-emerald-200"
                : "border-amber-400/25 bg-amber-400/[0.06] text-amber-200"
            }`}
          >
            {proven.length > 0 ? (
              <>
                <strong className="font-semibold">
                  {proven.length} bucket{proven.length === 1 ? "" : "s"} clear{proven.length === 1 ? "s" : ""}{" "}
                  break-even with the whole interval.
                </strong>{" "}
                {proven.map((bucket) => `${bucket.symbol} ${bucket.contractType} ${bucket.duration}${bucket.durationUnit}`).join(", ")}
                . That is evidence, on this sample, for these durations and payouts only.
              </>
            ) : (
              <>
                <strong className="font-semibold">No bucket has proven an edge.</strong>{" "}
                {failing
                  ? "At least one bucket is losing even at the optimistic end of its interval — that is a measured negative result, not bad luck."
                  : "Every bucket is either too small to judge or too wide to separate from noise."}{" "}
                On synthetic indices each tick is an independent draw, so this is the expected outcome; the ledger
                exists so you can see it rather than assume otherwise.
              </>
            )}
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-[11.5px]">
              <thead>
                <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                  <th className="pb-2 pr-3 font-semibold">Bucket</th>
                  <th className="pb-2 pr-3 font-semibold">Settled</th>
                  <th className="pb-2 pr-3 font-semibold">Win rate</th>
                  <th className="pb-2 pr-3 font-semibold">95% interval</th>
                  <th className="pb-2 pr-3 font-semibold">Payout</th>
                  <th className="pb-2 pr-3 font-semibold">Break-even</th>
                  <th className="pb-2 pr-3 font-semibold">Gap</th>
                  <th className="pb-2 font-semibold">Verdict</th>
                </tr>
              </thead>
              <tbody>
                {buckets.map((bucket) => {
                  const style = VERDICT_STYLE[bucket.verdict];
                  return (
                    <tr key={bucket.key} className="border-t border-white/6 align-top">
                      <td className="py-2.5 pr-3">
                        <span className="font-semibold text-white">{bucket.symbol}</span>
                        <span className="ml-1.5 text-slate-400">
                          {bucket.contractType} · {bucket.duration}
                          {bucket.durationUnit}
                        </span>
                        {bucket.failed > 0 && (
                          <span className="ml-1.5 text-rose-300/80">{bucket.failed} failed</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-slate-300">{bucket.settled}</td>
                      <td className="py-2.5 pr-3 font-semibold text-white">{pct(bucket.winRate)}</td>
                      <td className="py-2.5 pr-3 text-slate-400">
                        {pct(bucket.interval.low)} – {pct(bucket.interval.high)}
                      </td>
                      <td className="py-2.5 pr-3 text-slate-300">
                        {bucket.payoutRate > 0 ? `+${pct(bucket.payoutRate)}` : "—"}
                      </td>
                      <td className="py-2.5 pr-3 text-slate-300">{pct(bucket.breakEven)}</td>
                      <td
                        className={`py-2.5 pr-3 font-semibold ${
                          bucket.gap >= 0 ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
                        {bucket.gap >= 0 ? "+" : ""}
                        {pct(bucket.gap)}
                      </td>
                      <td className="py-2.5">
                        <span className={style.className}>{style.label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {best && (
            <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
              Strongest bucket: <span className="mono text-slate-400">{best.key}</span> — {best.summary}
            </p>
          )}
        </>
      )}

      <p className="mt-3 text-[10px] leading-relaxed text-slate-600">
        Break-even = 1 ÷ (1 + payout). A payout below even money means a coin-flip strategy loses: at +92% you need
        52.1% to break even, and winning half the time is not enough. Confidence scores across the console describe how
        many filters agreed — they are not win probabilities.
      </p>
    </section>
  );
}
