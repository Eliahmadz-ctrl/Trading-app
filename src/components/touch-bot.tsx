"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Touch / No Touch bot control panel.
 *
 * The panel leads with the hurdle, not the opportunity, because the hurdle is
 * what determines whether this bot should run at all. At dtrader's quoted payouts
 * a Touch contract needs an 83.3% win rate; the panel shows the modelled
 * clearance over that number and refuses to present a "signal" when the clearance
 * is inside the model's own error.
 *
 * Execution is a separate, deliberate act. The dry run always comes first and the
 * execute button stays disabled until a dry run has actually returned a trade.
 */

type Decision =
  | { action: "trade"; reason: string; plan: { side: string; barrier: number; distancePct: number; modelledProbability: number; breakEven: number; clearance: number; expectedValue: number; payoutRate: number; fixedStake: number; modelBias?: string; rungs?: number; qualifying?: number; policy?: string; nearestQuoted?: { barrier: number; distancePct: number; modelledProbability: number } | null } }
  | { action: "skip"; reason: string };

type Cycle = {
  ok: boolean;
  symbol: string;
  spot: number | null;
  tickCount: number;
  volatility: { perTickPct: number; samples: number; tickSeconds: number } | null;
  breakEven: number | null;
  breakEvenDistancePct: { touch: number | null; notouch: number | null } | null;
  quoted: number;
  quotedSides: { touch: number; notouch: number };
  decision: Decision;
  bestQuote: { side: string; barrier: number; payoutRate: number; distancePct: number; clearance: number; breakEven: number } | null;
  neighbour: {
    side: string; barrier: number; distancePct: number; payoutRate: number; breakEven: number;
    modelledProbability: number; clearance: number; qualifies: boolean;
  } | null;
  ladder: { side: string | null; rungs: number; reason: string } | null;
  executed: { contractId: string; stake: number; payout: number | null } | null;
  error: string | null;
  mode?: string;
};

const pct = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;


export type TouchBotAccount = {
  id: number;
  loginId: string;
  currency: string;
  balance: number;
  accountType: string;
  status: string;
};

/**
 * Accounts arrive as a prop rather than being fetched here.
 *
 * The first version fetched `/api/bot` and read `body.accounts` — but that
 * endpoint nests them at `body.state.accounts`, so the list silently came back
 * empty and the interlock had no account to name. A prop from the console that
 * already holds the state cannot drift out of shape, and it saves a round trip
 * on a page that polls.
 */
export function TouchBot({ accounts }: { accounts: TouchBotAccount[] }) {
  const [symbol, setSymbol] = useState("R_100");
  const [minutes, setMinutes] = useState(2);
  const [stake, setStake] = useState(1);
  const [minClearance, setMinClearance] = useState(3);
  const [cycle, setCycle] = useState<Cycle | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  const [accountId, setAccountId] = useState<number | null>(
    () => accounts.find((account) => account.status === "connected")?.id ?? accounts[0]?.id ?? null,
  );

  // Keep the selection valid without an effect: a stored id that no longer exists
  // falls back to the connected account at render time.
  const selectedAccount =
    accounts.find((account) => account.id === accountId) ??
    accounts.find((account) => account.status === "connected") ??
    accounts[0] ??
    null;
  const effectiveAccountId = selectedAccount?.id ?? null;

  const run = useCallback(
    async (execute: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const response = await fetch(
          execute ? "/api/touch/bot" : `/api/touch/bot?symbol=${symbol}&minutes=${minutes}&stake=${stake}&minClearance=${minClearance / 100}`,
          execute
            ? {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  symbol,
                  minutes,
                  stake,
                  minClearance: minClearance / 100,
                  execute: true,
                  // Send the account actually selected, not a raw state value that
                  // may still be null while a valid fallback is being displayed.
                  accountId: effectiveAccountId,
                }),
              }
            : { cache: "no-store" },
        );
        const body = (await response.json()) as Cycle & { error?: string };
        if (!response.ok) throw new Error(body.error ?? "Cycle failed");
        setCycle(body);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Cycle failed");
      } finally {
        setBusy(false);
      }
    },
    [symbol, minutes, stake, minClearance, effectiveAccountId],
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void run(false);
    });
    return () => {
      cancelled = true;
      setArmed(false);
    };
  }, [run]);

  const tradeable = cycle?.decision.action === "trade";

  return (
    <section className="mt-6 rounded-2xl border border-white/8 bg-ink-850/60 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Touch / No Touch bot</h2>
          <p className="mt-1 max-w-2xl text-[11.5px] leading-relaxed text-slate-400">
            Measures volatility, probes real Deriv quotes across a barrier ladder, and takes a side only when the
            modelled win probability clears the quoted break-even by a margin you set. It has no directional view
            because the contract has no directional question.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Symbol"
            className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white"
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
            aria-label="Duration"
            className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white"
            onChange={(event) => setMinutes(Number(event.target.value))}
            value={minutes}
          >
            {[1, 2, 5, 10, 15].map((option) => (
              <option key={option} value={option}>
                {option} min
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-[10.5px] text-slate-400">
            Stake
            <input
              className="w-14 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white"
              min={0.35}
              onChange={(event) => setStake(Number(event.target.value) || 1)}
              step={0.5}
              type="number"
              value={stake}
            />
          </label>
          <label className="flex items-center gap-1.5 text-[10.5px] text-slate-400">
            Min edge
            <input
              className="w-12 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white"
              min={0}
              max={20}
              onChange={(event) => setMinClearance(Number(event.target.value) || 0)}
              step={0.5}
              type="number"
              value={minClearance}
            />
            %
          </label>
          <button
            className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-slate-200 disabled:opacity-50"
            disabled={busy}
            onClick={() => void run(false)}
            type="button"
          >
            {busy ? "Scanning…" : "Run check"}
          </button>
        </div>
      </div>

      {error && (
        <p className="mt-4 rounded-xl border border-rose-400/25 bg-rose-400/[0.06] p-3.5 text-[11.5px] text-rose-200">
          {error}
        </p>
      )}

      {cycle && !cycle.ok && (
        <p className="mt-4 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-3.5 text-[11.5px] leading-relaxed text-amber-200">
          <strong className="font-semibold">No analysis this cycle.</strong>{" "}
          {cycle.error ?? "The feed did not provide enough ticks to measure volatility."} No probability is
          invented to fill the gap.
        </p>
      )}

      {cycle?.ok && (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: "Spot", value: cycle.spot?.toFixed(2) ?? "—" },
              { label: "Per-tick vol", value: cycle.volatility ? `${cycle.volatility.perTickPct.toFixed(4)}%` : "—" },
              { label: "Break-even", value: cycle.breakEven === null ? "—" : pct(cycle.breakEven, 1) },
              { label: "Quotes", value: `${cycle.quoted} (${cycle.quotedSides.touch}T / ${cycle.quotedSides.notouch}NT)` },
            ].map((tile) => (
              <div className="rounded-xl border border-white/8 bg-black/20 p-3" key={tile.label}>
                <p className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">{tile.label}</p>
                <p className="mt-1 font-semibold text-white">{tile.value}</p>
              </div>
            ))}
          </div>

          {cycle.ladder && (
            <p className="mt-3 rounded-xl border border-white/8 bg-black/20 p-3 text-[11px] leading-relaxed text-slate-400">
              <span className="text-[9.5px] font-semibold uppercase tracking-[0.09em] text-slate-500">
                Ladder
              </span>{" "}
              {cycle.ladder.reason}
            </p>
          )}

          {cycle.breakEvenDistancePct && (
            <p className="mt-3 rounded-xl border border-white/8 bg-black/20 p-3 text-[11px] leading-relaxed text-slate-400">
              At the quoted payout, break-even is{" "}
              <strong className="text-slate-200">{cycle.breakEven === null ? "—" : pct(cycle.breakEven, 1)}</strong>.
              Touch needs the barrier within{" "}
              <strong className="text-slate-200">
                {cycle.breakEvenDistancePct.touch === null ? "—" : `${cycle.breakEvenDistancePct.touch.toFixed(3)}%`}
              </strong>{" "}
              of spot; No Touch beyond{" "}
              <strong className="text-slate-200">
                {cycle.breakEvenDistancePct.notouch === null ? "—" : `${cycle.breakEvenDistancePct.notouch.toFixed(3)}%`}
              </strong>
              .
            </p>
          )}

          <div
            className={`mt-3 rounded-xl border p-3.5 text-[11.5px] leading-relaxed ${
              tradeable
                ? "border-rise/30 bg-rise/[0.06] text-emerald-200"
                : "border-amber-400/25 bg-amber-400/[0.06] text-amber-200"
            }`}
          >
            <strong className="font-semibold">
              {tradeable ? "Qualified — the model clears break-even." : "No trade."}
            </strong>{" "}
            {cycle.decision.reason}
          </div>

          {tradeable && cycle.decision.action === "trade" && (
            <div className="mt-2 rounded-xl border border-white/8 bg-black/20 p-3 text-[11px] leading-relaxed text-slate-400">
              <p className="text-[9.5px] font-semibold uppercase tracking-[0.09em] text-slate-500">
                Nearest barrier
              </p>
              <p className="mt-1">
                Buying the <strong className="text-slate-200">nearest</strong> barrier that still clears your
                margin: {cycle.decision.plan.qualifying ?? 0} of {cycle.decision.plan.rungs ?? 0} quoted rungs
                qualified
                {cycle.neighbour ? (
                  <>
                    , and the one inside it{" "}
                    <strong className="text-slate-200">
                      ({cycle.neighbour.distancePct.toFixed(3)}% away)
                    </strong>{" "}
                    {cycle.neighbour.qualifies ? "also qualified" : "did not"} — it models{" "}
                    {pct(cycle.neighbour.modelledProbability)} against a{" "}
                    {pct(cycle.neighbour.breakEven, 1)} break-even
                    {cycle.neighbour.qualifies ? "" : " (inside the model's own error)"}
                  </>
                ) : (
                  ", and no nearer rung was quoted"
                )}
                .
              </p>
              <p className="mt-1.5 text-slate-500">
                A nearer barrier wins more often but pays less — Deriv prices the probability, so this is not
                free edge. The rule can only pick the nearest rung that <em>itself</em> clears break-even by
                your margin; if that is the closest one quoted, the bot will not trade at all.
              </p>
            </div>
          )}

          {tradeable && cycle.decision.action === "trade" && cycle.decision.plan.modelBias === "optimistic" && (
            <p className="mt-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-3 text-[11px] leading-relaxed text-amber-200">
              <strong className="font-semibold">Known bias: this clearance is inflated.</strong> A Touch model
              assumes the barrier is monitored continuously, but Deriv samples ticks every couple of seconds, so a
              breach between two ticks can go unobserved and the true touch probability is{" "}
              <em>lower</em> than shown. Part of the {((cycle.decision.plan.clearance ?? 0) * 100).toFixed(1)} points
              above break-even is that error, not edge. This is why the bot needs settled results before it can be
              believed — run it, log the outcomes, and check the ledger.
            </p>
          )}

          {tradeable && cycle.decision.action === "trade" && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[560px] border-collapse text-left text-[11.5px]">
                <thead>
                  <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                    <th className="pb-2 pr-3 font-semibold">Side</th>
                    <th className="pb-2 pr-3 font-semibold">Barrier</th>
                    <th className="pb-2 pr-3 font-semibold">Distance</th>
                    <th className="pb-2 pr-3 font-semibold">Model</th>
                    <th className="pb-2 pr-3 font-semibold">Break-even</th>
                    <th className="pb-2 pr-3 font-semibold">Clearance</th>
                    <th className="pb-2 font-semibold">EV / trade</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-white/6">
                    <td className="py-2 pr-3 font-semibold text-white">
                      {cycle.decision.plan.side === "touch" ? "Touch" : "No Touch"}
                    </td>
                    <td className="py-2 pr-3 text-slate-300">{cycle.decision.plan.barrier}</td>
                    <td className="py-2 pr-3 text-slate-300">{cycle.decision.plan.distancePct.toFixed(3)}%</td>
                    <td className="py-2 pr-3 text-slate-200">{pct(cycle.decision.plan.modelledProbability)}</td>
                    <td className="py-2 pr-3 text-slate-400">{pct(cycle.decision.plan.breakEven, 1)}</td>
                    <td className="py-2 pr-3 font-semibold text-emerald-300">
                      +{(cycle.decision.plan.clearance * 100).toFixed(1)} pts
                    </td>
                    <td className="py-2 font-semibold text-emerald-300">
                      {cycle.decision.plan.expectedValue >= 0 ? "+" : ""}
                      {(cycle.decision.plan.expectedValue * 100).toFixed(2)}%
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
            Modelled probabilities come from a single-sigma reflection-principle model. Deriv prices the same
            barrier from its own volatility surface, so a positive clearance means the model disagrees with the
            venue — not that the venue is wrong. Only settled results can distinguish the two, which is what the
            expectancy ledger on the Rise / Fall terminal measures.
          </p>
        </>
      )}

      {/* Execution interlock. Deliberately NOT gated on a successful cycle: the
            account it would use is exactly what you want to see when the feed is
            down and nothing qualifies, so hiding it there answers the wrong
            question. */}
      <div className="mt-4 rounded-xl border border-white/8 bg-black/20 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.09em] text-slate-500">
              Execution interlock
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
              {tradeable
                ? "A dry run has qualified this setup. Arming places ONE order, sized to the quoted stake."
                : "The interlock stays locked until a dry run actually returns a qualified trade."}
            </p>
            {cycle?.decision.action === "trade" && (
              <p className="mt-1 text-[10.5px] text-slate-500">
                Order stake <strong className="text-slate-300">{cycle.decision.plan.fixedStake?.toFixed(2) ?? stake}</strong>{" "}
                {selectedAccount ? `· ${selectedAccount.loginId} (${selectedAccount.accountType})` : "· connect a Deriv account to execute"}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {accounts.length > 0 && (
              <select
                aria-label="Account"
                className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-white"
                onChange={(event) => setAccountId(Number(event.target.value))}
                value={accountId ?? ""}
              >
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.loginId} · {account.accountType} · {account.balance.toFixed(2)} {account.currency}
                  </option>
                ))}
              </select>
            )}
            <button
              className="rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-slate-200 disabled:opacity-40"
              disabled={!tradeable || busy}
              onClick={() => setArmed((value) => !value)}
              type="button"
            >
              {armed ? "Disarm" : "Arm"}
            </button>
            <button
              className="rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-1.5 text-[11px] font-semibold text-emerald-200 disabled:opacity-40"
              disabled={!tradeable || !armed || busy || !selectedAccount}
              onClick={() => void run(true)}
              type="button"
            >
              Place one order
            </button>
          </div>
        </div>
        {tradeable && !selectedAccount && (
          <p className="mt-2 rounded-lg border border-amber-400/25 bg-amber-400/[0.06] p-2 text-[11px] text-amber-200">
            No Deriv account is connected, so execution is disabled. The dry run above still works.
          </p>
        )}
        {cycle?.executed && (
          <p className="mt-2 rounded-lg border border-emerald-400/25 bg-emerald-400/[0.06] p-2 text-[11px] text-emerald-200">
            Placed contract {cycle.executed.contractId} · stake {cycle.executed.stake} · payout{" "}
            {cycle.executed.payout ?? "—"}
          </p>
        )}
        {cycle?.mode === "execute" && !cycle.executed && cycle.error && (
          <p className="mt-2 rounded-lg border border-rose-400/25 bg-rose-400/[0.06] p-2 text-[11px] text-rose-200">
            {cycle.error}
          </p>
        )}
      </div>
    </section>
  );
}
