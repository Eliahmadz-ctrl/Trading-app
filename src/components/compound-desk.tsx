"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Gauge } from "@/components/charts";
import { MicroStat, Rail, StatCard, ToggleRow } from "@/components/desk-widgets";
import { useNow } from "@/lib/use-now";
import type { CompoundDesk } from "@/lib/compound-engine";
import { unaffordableEntry } from "@/lib/compound-ladder";
import { useInstruments } from "@/lib/use-instruments";

type CompoundConfigShape = CompoundDesk["config"];

/**
 * The first entry at which a compounding run would pass the take-profit.
 *
 * Shown next to the setting because the number is not obvious: a $10 ceiling on a
 * $1.00 principal with 20% compounding is reached on entry 14, not at the end of
 * the configured run. That mismatch is what looked like a bot refusing to trade.
 */
function firstEntryPastTakeProfit(principal: number, takeProfit: number): number | string {
  if (takeProfit <= 0 || principal <= 0) return "—";
  let stake = principal;
  let earned = 0;
  for (let entry = 1; entry <= 200; entry += 1) {
    if (earned >= takeProfit) return entry - 1;
    earned += stake * 0.2;
    stake += stake * 0.2;
  }
  return "200+";
}

type EngineMode = "paper" | "demo" | "live";

type PreflightStep = { id: string; label: string; ok: boolean; detail: string };
type PreflightResult = {
  mode: string;
  ok: boolean;
  failed: string | null;
  summary: string;
  steps: PreflightStep[];
  /** The account and mode the result actually describes, so a stale one can be dropped. */
  accountId?: number | null;
};

type Measurement = {
  ok: boolean;
  spot: number | null;
  volatility: { perTickPct: number; samples: number; tickSeconds: number } | null;
  breakEven: number | null;
  decision:
    | {
        action: "trade";
        reason: string;
        plan: {
          contractType: string;
          barrier: number;
          distancePct: number;
          modelledProbability: number;
          breakEven: number;
          clearance: number;
          payoutRate: number;
        };
      }
    | { action: "skip"; reason: string }
    | null;
  quoted: { touch: number; notouch: number } | null;
  error: string | null;
};

/**
 * The compounding ladder — the second bot, on the same Touch page.
 *
 * Deliberately a sibling of the Touch desk rather than a tab inside it: the two
 * run at the same time and read the same market, so hiding one behind the other
 * would make it impossible to see that both are live and that only one of them is
 * spending the attempt budget.
 *
 * The visual language is the Touch desk's on purpose — same cards, rails and
 * mode chips — because this is the same machine with a different staking plan.
 * The one thing it shows that the Touch desk has no equivalent for is the ladder
 * itself: every rung, its stake, and the fact — stated plainly, not implied — that
 * losing at a grown rung costs the principal and not the grown stake.
 */
export function CompoundDesk({
  initial,
  initialMeasurement = null,
}: {
  initial: CompoundDesk;
  /**
   * The first measurement, made during the server render.
   *
   * Measuring on the client instead would mount the desk with an empty verdict
   * and then flip it a second later — and on a slow feed it would show "no
   * measurement" while the server had already answered. Passing it in makes the
   * first paint the honest one.
   */
  initialMeasurement?: Measurement | null;
}) {
  const [desk, setDesk] = useState<CompoundDesk>(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [measurement, setMeasurement] = useState<Measurement | null>(initialMeasurement);
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [form, setForm] = useState<Partial<CompoundConfigShape>>({});
  const [toast, setToast] = useState<{ kind: "ok" | "bad"; text: string } | null>(null);
  const now = useNow();
  const { instruments } = useInstruments();

  const { config, state, projection } = desk;
  const running = state.running;

  const engineMode = state.engineMode as EngineMode;
  // The chosen mode lives on the server, not in this component. It used to be a
  // `useState` seeded from the stored value and written only by Start, so picking
  // Demo was lost on the next poll or refresh and the panel snapped back to the
  // mode of the last run. Selecting a mode now persists it, and this reads it back.
  const shownMode: EngineMode = engineMode;

  const call = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      setBusy(action);
      try {
        const res = await fetch("/api/touch/compound", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, ...extra }),
        });
        const json = (await res.json()) as { ok?: boolean; desk?: CompoundDesk; error?: string; cycle?: { reason?: string } };
        if (json.desk) setDesk(json.desk);
        if (!json.ok) {
          setToast({ kind: "bad", text: json.error ?? "The command failed" });
          return false;
        }
        if (action === "cycle") setToast({ kind: "ok", text: json.cycle?.reason ?? "Cycle ran" });
        else if (action === "config") setToast({ kind: "ok", text: "Settings saved" });
        else setToast({ kind: "ok", text: `${action} — done` });
        return true;
      } catch {
        setToast({ kind: "bad", text: "Could not reach the server" });
        return false;
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  /**
   * Save one or more settings.
   *
   * Every control funnels through here so the request shape cannot drift: the
   * account picker and the arming switch used to post their field at the top
   * level while the settings form posted a nested `config`, and the route only
   * read the nested one. Those controls reported "saved" and changed nothing —
   * including live arming, which is the interlock in front of real money.
   */
  const saveConfig = useCallback(
    (patch: Record<string, unknown>) => call("config", { config: patch }),
    [call],
  );

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/touch/compound?tick=0", { cache: "no-store" });
      const json = (await res.json()) as { desk?: CompoundDesk };
      if (json.desk) setDesk(json.desk);
    } catch {
      /* the poll is best-effort; a stale card is better than a blank one */
    }
  }, []);

  const runPreflight = useCallback(async (mode: EngineMode) => {
    setBusy("preflight");
    setPreflightError(null);
    try {
      const res = await fetch("/api/touch/compound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "preflight", mode: mode === "live" ? "live" : "demo" }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        preflight?: PreflightResult;
        desk?: CompoundDesk;
      };
      if (json.desk) setDesk(json.desk);
      if (json.preflight) {
        // Stamp the result with what it actually tested. A verdict about a previous
        // account outlives the switch that replaced it, and the panel then reports a
        // clash against an account the picker no longer points at.
        setPreflight({ ...json.preflight, accountId: json.desk?.activeAccountId ?? null });
      } else setPreflightError(json.error ?? "The check could not run.");
    } catch {
      setPreflightError("Could not reach the server to run the check.");
    } finally {
      setBusy(null);
    }
  }, []);

  const measure = useCallback(async () => {
    setBusy("measure");
    try {
      const res = await fetch("/api/touch/compound?tick=0&measure=1", { cache: "no-store" });
      const json = (await res.json()) as { measurement?: Measurement; desk?: CompoundDesk };
      if (json.desk) setDesk(json.desk);
      if (json.measurement) setMeasurement(json.measurement);
    } catch {
      /* the card keeps its last measurement rather than blanking */
    } finally {
      setBusy(null);
    }
  }, []);

  // A poll keeps the ladder advancing on a host with no background process, the
  // same way the Touch desk drives its engine. Without this the rung never moves
  // and the bot looks broken rather than waiting.
  useEffect(() => {
    const timer = setInterval(() => {
      void fetch("/api/touch/compound", { cache: "no-store" })
        .then((r) => r.json())
        .then((json: { desk?: CompoundDesk }) => {
          if (json.desk) setDesk(json.desk);
        })
        .catch(() => undefined);
    }, 8000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  const attemptsLeft = Math.max(0, config.maxFailedAttempts - state.failedAttempts);
  const rungStake = state.nextStake ?? config.principal;
  const activeAccount = desk.accounts.find((a) => a.id === desk.activeAccountId) ?? null;
  const hasLive = desk.accounts.some((a) => !a.isVirtual);
  const hasDemo = desk.accounts.some((a) => a.isVirtual);
  const accountReady =
    activeAccount !== null &&
    activeAccount.status === "connected" &&
    (engineMode === "demo" ? activeAccount.isVirtual : !activeAccount.isVirtual);
  const exhausted = state.failedAttempts >= config.maxFailedAttempts;

  /**
   * Where the run stops being reachable, and how much of it to draw.
   *
   * A compounding table is arithmetic and arithmetic has no sense of scale: 38
   * entries at +20% ends at $853, and at a doubled payout it ends at nine figures.
   * Printing all of it invites the reader to take the far end seriously. What
   * matters is the first rung the account cannot fund — everything past that is a
   * question nobody can act on.
   */
  const activeBalance = desk.accounts.find((a) => a.id === desk.activeAccountId)?.balance ?? null;
  const unfundable = unaffordableEntry(projection, activeBalance);
  // A plain expression, not `useMemo`: slicing twelve values costs nothing and a
  // manual memo here trips the React Compiler's existing-memoization check.
  const visible = projection.slice(
    0,
    unfundable ? Math.min(projection.length, Math.max(unfundable.entry + 1, 6)) : 12,
  );

  /**
   * The account/mode clash, stated once where it is actionable.
   *
   * The engine refuses to trade a DEMO ladder on a real account — correctly. But
   * the desk showed the reason only inside a preflight result, so the visible
   * symptom was a disabled start button with no explanation on the panel itself.
   */
  const accountMismatch =
    activeAccount && activeAccount.status === "connected" && !accountReady
      ? engineMode === "demo"
        ? `${activeAccount.loginId} is a real-money account. Pick the demo account above, or switch the mode to Live.`
        : `${activeAccount.loginId} is a demo account. Pick the real account above, or switch the mode to Demo.`
      : null;

  const cooldownLeft = useMemo(() => {
    if (!state.lastTradeAt || config.cooldownSeconds <= 0) return 0;
    const elapsed = now - new Date(state.lastTradeAt).getTime();
    return Math.max(0, Math.ceil((config.cooldownSeconds * 1000 - elapsed) / 1000));
  }, [now, state.lastTradeAt, config.cooldownSeconds]);

  return (
    <section className="mt-10 border-t border-white/8 pt-8">
      {toast && (
        <div
          className={`fixed bottom-5 left-1/2 z-[70] w-[min(620px,92vw)] -translate-x-1/2 rounded-xl border px-4 py-3 shadow-2xl backdrop-blur-xl ${
            toast.kind === "ok" ? "border-rise/35 bg-[#0c1a16]/95 text-emerald-200" : "border-fall/35 bg-[#1a0d11]/95 text-rose-200"
          }`}
        >
          <p className="text-[12.5px] font-medium">{toast.text}</p>
        </div>
      )}

      {/* header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">Bot 2 · Compounding ladder</span>
            <span className="pill">
              {config.symbol} · {config.durationMinutes} min
            </span>
            <span
              className={`flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] ${
                running ? "text-emerald-300" : "text-slate-400"
              }`}
            >
              <span className={`live-dot h-1.5 w-1.5 rounded-full ${running ? "bg-rise" : "bg-slate-600"}`} />
              {running ? "Ladder running" : "Standby"}
            </span>
          </div>
          <h2 className="mt-2 text-[22px] font-bold tracking-tight text-white sm:text-[26px]">Compounding ladder</h2>
          <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-slate-500">
            Wins compound the stake — rung 1 stakes the principal, each win raises the next rung. A loss resets to
            the principal and spends one of {config.maxFailedAttempts} attempts; when they are gone it stops for good.
            Because the next stake is the last stake plus its profit,{" "}
            <span className="text-slate-300">a loss at any rung costs exactly ${config.principal.toFixed(2)}</span>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void call("cycle")} disabled={busy !== null || !running} className="btn btn-ghost !py-2 text-[12.5px]">
            {busy === "cycle" ? "Stepping…" : "Step ladder now"}
          </button>
          <button type="button" onClick={() => void refresh()} className="btn btn-ghost !py-2 text-[12.5px]">
            Refresh
          </button>
          {running ? (
            <button type="button" onClick={() => void call("stop")} disabled={busy !== null} className="btn btn-danger !py-2 text-[12.5px]">
              ■ Stop ladder
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void call("start", { mode: engineMode })}
              disabled={busy !== null || exhausted || (engineMode !== "paper" && !accountReady)}
              title={
                exhausted
                  ? `Attempt budget spent (${state.failedAttempts}/${config.maxFailedAttempts}) — reset first`
                  : engineMode !== "paper" && !accountReady
                    ? "Select a connected account of the right type first"
                    : undefined
              }
              className="btn btn-primary !py-2 text-[12.5px]"
            >
              ▶ Start {engineMode} ladder
            </button>
          )}
        </div>
      </div>

      {/* stats */}
      <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard
          label="Rung"
          value={`${state.entry} / ${config.entries}`}
          sub={running ? `next stake $${rungStake.toFixed(2)}` : "paused"}
          tone="text-lime"
          dot={running}
        />
        <StatCard label="Session P&L" value={`${state.sessionPnl >= 0 ? "+" : ""}$${state.sessionPnl.toFixed(2)}`} sub={`${state.tradesCount} entries`} tone={state.sessionPnl >= 0 ? "text-rise" : "text-fall"} />
        <StatCard label="Failed attempts" value={`${state.failedAttempts} / ${config.maxFailedAttempts}`} sub={`${attemptsLeft} left`} tone={attemptsLeft === 0 ? "text-fall" : "text-white"} />
        <StatCard label="Runs completed" value={`${state.runsCompleted}`} sub={`${config.entries} entries each`} />
        <StatCard label="Cost of a loss" value={`$${desk.lossCost.toFixed(2)}`} sub="at any rung" tone="text-amber-300" />
        <StatCard
          label="Max loss"
          value={`$${(desk.remainingRisk).toFixed(2)}`}
          sub={desk.openRisk > 0 ? `incl. $${desk.openRisk.toFixed(2)} open` : `${config.maxFailedAttempts} × principal`}
          tone="text-rose-300"
        />
      </div>

      {/* live verdict — the same question the Touch desk answers, priced at the
          rung's own stake. A ladder that compounds into an unprofitable rung is
          still a losing ladder, so the economics belong on screen. */}
      <div className="mt-5 rounded-2xl border border-white/8 bg-ink-850/50 p-4">
        <div className="flex flex-wrap items-start gap-5">
          <Gauge
            value={measurement?.decision?.action === "trade" ? Math.round(measurement.decision.plan.modelledProbability * 100) : 0}
            size={104}
            label="Win %"
          />
          <div className="min-w-[240px] flex-1">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Live verdict</p>
            {measurement === null ? (
              <p className="mt-1 text-[12.5px] text-slate-500">Measuring the market at the current rung…</p>
            ) : !measurement.ok ? (
              <p className="mt-1 text-[12.5px] text-amber-200">
                No measurement — {measurement.error ?? "Deriv did not answer"}. The ladder will not invent a probability.
              </p>
            ) : measurement.decision?.action === "trade" ? (
              <>
                <p className="mt-1 text-[15px] font-bold text-lime">
                  {measurement.decision.plan.contractType === "ONETOUCH" ? "TOUCH" : "NO TOUCH"}
                  <span className="ml-2 text-[11px] font-medium text-slate-400">
                    {measurement.decision.plan.distancePct.toFixed(3)}% from spot
                  </span>
                </p>
                <p className="mt-1 text-[11.5px] leading-relaxed text-slate-400">
                  Models {(measurement.decision.plan.modelledProbability * 100).toFixed(1)}% against a{" "}
                  {(measurement.decision.plan.breakEven * 100).toFixed(1)}% break-even — clearance{" "}
                  {(measurement.decision.plan.clearance * 100).toFixed(1)} points. Barrier{" "}
                  {measurement.decision.plan.barrier.toFixed(3)} · spot {measurement.spot?.toFixed(3) ?? "—"}.
                </p>
              </>
            ) : (
              <p className="mt-1 text-[12.5px] leading-relaxed text-amber-200">
                {measurement.decision?.reason ?? "No qualifying barrier on this cycle."}
              </p>
            )}
            <div className="mt-2 flex flex-wrap gap-1.5">
              {measurement?.volatility && (
                <span className="pill">{measurement.volatility.perTickPct.toFixed(4)}%/tick</span>
              )}
              {measurement?.quoted && (
                <span className="pill">
                  quoted {measurement.quoted.touch}T / {measurement.quoted.notouch}NT
                </span>
              )}
              <button
                type="button"
                onClick={() => void measure()}
                disabled={busy !== null}
                className="pill hover:text-white"
              >
                {busy === "measure" ? "Measuring…" : "Re-measure"}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* The +100% switch, costed.
          The switch doubles the payout and moves the trade to the nearest few
          ticks, where the win probability is close to a coin flip. Both of those
          are necessary consequences of asking for 100% and neither is a reason not
          to offer it — but a desk that showed only "you get 100%" would be
          advertising the numerator and hiding the denominator. */}
      {desk.payoutComparison && (
        <div className="mt-4 rounded-2xl border border-white/8 bg-ink-850/50 p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
              What the payout mode costs
            </p>
            <p className="text-[9.5px] text-slate-600">measured at the last cycle&rsquo;s own quotes</p>
          </div>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {desk.payoutComparison.map((row) => {
              const active = row.mode === (config.hundredPercentPayout ? "hundred-percent" : "compounding");
              return (
                <div
                  key={row.mode}
                  className={`rounded-xl border px-3 py-2 ${
                    active ? "border-lime/35 bg-lime/[0.06]" : "border-white/8 bg-white/[0.02]"
                  }`}
                >
                  <div className="flex items-baseline justify-between">
                    <span className={`text-[11.5px] font-semibold ${active ? "text-lime" : "text-slate-400"}`}>
                      {row.mode === "compounding" ? "Compound at the quoted payout" : "Demand +100%"}
                    </span>
                    {active && <span className="text-[9px] uppercase tracking-wide text-lime">in use</span>}
                  </div>
                  <p className="mono mt-1 text-[11px] text-slate-300">
                    pays +{(row.payoutRate * 100).toFixed(0)}% · models {(row.probability * 100).toFixed(1)}%
                  </p>
                  <p className="mono mt-0.5 text-[11px] text-slate-400">
                    break-even {(row.breakEvenWinRate * 100).toFixed(1)}% · expectancy{" "}
                    <span className={row.expectedValue >= 0 ? "text-rise" : "text-fall"}>
                      {row.expectedValue >= 0 ? "+" : ""}${row.expectedValue.toFixed(2)}
                    </span>{" "}
                    per $1
                  </p>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
            Doubling the payout halves the break-even win rate, but it also moves the barrier to within a couple of
            ticks of spot, where the model&rsquo;s probability drops toward 50%. Compounding does not create edge — it
            multiplies whatever win rate is underneath, so read the expectancy column, not the payout column. When the
            bar is near spot the model is at its most optimistic, because it assumes continuous monitoring of ticks that
            arrive every two seconds.
          </p>
        </div>
      )}

      {/* stop reason */}
      {state.stopReason && !running && (
        <p
          className={`mt-3 rounded-lg px-3 py-2 text-[11.5px] leading-relaxed ${
            exhausted ? "bg-fall/10 text-rose-200" : "bg-amber-300/8 text-amber-200"
          }`}
        >
          <span className="font-semibold">Stopped:</span> {state.stopReason}
          {exhausted && " — reset the ladder below to start a fresh budget."}
        </p>
      )}

      <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,360px)]">
        {/* the ladder */}
        <div className="rounded-2xl border border-white/8 bg-ink-850/50 p-4">
          <div className="flex items-baseline justify-between">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">The ladder</p>
            <p className="text-[10.5px] text-slate-500">
              principal ${config.principal.toFixed(2)} · {config.entries} entries
            </p>
          </div>
          <div className="mt-3 overflow-hidden rounded-xl border border-white/7">
            <table className="w-full text-[11.5px]">
              <thead className="bg-white/[0.03] text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                <tr>
                  <th className="px-3 py-2 text-left">Entry</th>
                  <th className="px-3 py-2 text-right">Stake</th>
                  <th className="px-3 py-2 text-right">Win pays</th>
                  <th className="px-3 py-2 text-right">Run profit</th>
                  <th className="px-3 py-2 text-right">If this loses</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((rung) => {
                  const isCurrent = rung.entry === state.entry;
                  const isPast = rung.entry < state.entry;
                  const isUnfundable = unfundable?.entry === rung.entry;
                  return (
                    <tr
                      key={rung.entry}
                      className={`border-t border-white/6 ${
                        isCurrent && running ? "bg-lime/[0.07]" : isPast ? "opacity-45" : ""
                      } ${isUnfundable ? "bg-fall/10" : ""}`}
                    >
                      <td className="px-3 py-2 font-semibold text-slate-300">
                        {rung.entry}
                        {isCurrent && running && <span className="ml-1.5 text-[9.5px] font-normal text-lime">← now</span>}
                        {isUnfundable && (
                          <span className="ml-1.5 text-[9.5px] font-normal text-rose-300">← beyond the balance</span>
                        )}
                      </td>
                      <td className={`mono px-3 py-2 text-right ${isUnfundable ? "text-rose-300" : "text-white"}`}>
                        ${rung.stake.toFixed(2)}
                      </td>
                      <td className="mono px-3 py-2 text-right text-rise">+${rung.profit.toFixed(2)}</td>
                      <td className="mono px-3 py-2 text-right text-slate-400">${rung.cumulativeProfit.toFixed(2)}</td>
                      <td className="mono px-3 py-2 text-right text-amber-300">−${desk.lossCost.toFixed(2)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {unfundable && (
            <p className="mt-2.5 rounded-lg bg-fall/10 px-2.5 py-2 text-[10.5px] leading-relaxed text-rose-200">
              <span className="font-semibold">The run cannot reach entry {config.entries}.</span> Entry{" "}
              {unfundable.entry} needs{" "}
              <span className="mono">${unfundable.stake.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span>{" "}
              and the account has{" "}
              <span className="mono">
                ${(activeBalance ?? 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}
              </span>
              . Everything past that row is arithmetic, not a plan — the desk stops drawing it. Set Entries to{" "}
              {Math.max(1, unfundable.entry - 1)} or fewer, or the ladder will refuse its own rung when it gets there
              rather than place a trade it cannot afford.
            </p>
          )}
          <p className="mt-2.5 text-[10.5px] leading-relaxed text-slate-500">
            Stakes are the projection at what this ladder actually gets paid — the last rate Deriv quoted, or the
            +100% floor when that switch is on. A payout <span className="text-slate-400">demand</span> is not used
            here: it is a hurdle one rung must clear, not a rate every rung pays, and compounding a demand over a long
            run produced a table with a $46 million row in it.
            The last column is the point of the design: losing at entry 6 costs the same as losing at entry 1 —
            the extra stake was won on the way up, not taken from the account. The budget caps{" "}
            <span className="text-slate-400">attempts</span>, not the P&L — a leg already open when the last attempt is
            spent still settles, which is why &ldquo;Max loss&rdquo; adds any open entry to the remaining budget.
          </p>
        </div>

        {/* controls */}
        <div className="space-y-3">
          <div className="rounded-2xl border border-white/8 bg-ink-850/50 p-4">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Ladder mode</p>
            <div className="mt-2 grid grid-cols-3 gap-1.5">
              {(["paper", "demo", "live"] as EngineMode[]).map((mode) => {
                const disabled = running && mode !== engineMode;
                const hint = mode === "paper" ? "Simulated" : mode === "demo" ? "Deriv demo" : "Real money";
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      if (running) return;
                      void call("mode", { mode });
                    }}
                    disabled={disabled || busy !== null}
                    className={`rounded-xl border px-2 py-2 text-left transition ${
                      shownMode === mode ? "border-lime/40 bg-lime/10 text-lime" : "border-white/8 bg-white/[0.02] text-slate-400"
                    } ${disabled ? "cursor-not-allowed opacity-40" : "hover:border-white/20"}`}
                  >
                    <span className="block text-[11.5px] font-semibold capitalize">{mode}</span>
                    <span className="block text-[9.5px] text-slate-500">{hint}</span>
                  </button>
                );
              })}
            </div>
            {running && <p className="mt-2 text-[10.5px] text-slate-500">Stop the ladder to change mode.</p>}
            {activeAccount && (
              <p className="mt-2 text-[10.5px] text-slate-500">
                {activeAccount.label} · ${(activeAccount.balance ?? 0).toFixed(2)} · {activeAccount.accountType}
              </p>
            )}
            {desk.accounts.length > 1 && (
              <label className="mt-2 block">
                <span className="field-label">Ladder account</span>
                <select
                  className="field !py-1.5 text-[12px]"
                  value={desk.activeAccountId ?? ""}
                  disabled={running || busy !== null}
                  onChange={(event) =>
                    void saveConfig({ activeAccountId: Number(event.target.value) })
                  }
                >
                  {desk.accounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.loginId} · {account.accountType} · {(account.balance ?? 0).toFixed(2)} {account.currency}
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-[9.5px] text-slate-600">
                  The ladder uses this account only. Mode still has to match its type — a DEMO ladder cannot spend a
                  real account.
                </span>
              </label>
            )}
            {shownMode !== "paper" && (
              <button
                type="button"
                onClick={() => void runPreflight(shownMode)}
                disabled={busy !== null}
                className="btn btn-ghost mt-2.5 w-full !py-1.5 text-[11px]"
              >
                {busy === "preflight" ? "Checking…" : `Check ${shownMode} connection`}
              </button>
            )}
            {/* Only show a preflight verdict that still describes this account and mode.
                It used to persist after switching account, so the panel reported a
                clash against an account the picker above no longer pointed at. */}
            {accountMismatch && (
              <p className="mt-2 rounded-lg bg-amber-300/8 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200">
                {accountMismatch}
              </p>
            )}
            {preflightError && accountMismatch === null && (
              <p className="mt-2 rounded-lg bg-fall/8 px-2 py-1.5 text-[10.5px] text-rose-200">{preflightError}</p>
            )}
            <div className="mt-2.5">
              <ToggleRow
                label={config.liveArmed ? "Live arming — ARMED" : "Live arming"}
                hint={
                  hasLive
                    ? "Required before a real-money leg can be placed"
                    : hasDemo
                      ? "Demo account only — arming needs a real login"
                      : "Connect an account on the terminal first"
                }
                checked={config.liveArmed}
                onChange={(next) => void saveConfig({ liveArmed: next })}
              />
            </div>
            {preflight && preflight.accountId === desk.activeAccountId && preflight.mode === shownMode && (
              <div
                className={`mt-2 rounded-lg px-2.5 py-2 ${
                  preflight.ok ? "bg-lime/[0.06] text-emerald-200" : "bg-amber-300/8 text-amber-200"
                }`}
              >
                <p className="text-[10.5px] font-semibold leading-relaxed">{preflight.summary}</p>
                <ul className="mt-1.5 space-y-0.5">
                  {preflight.steps.map((step) => (
                    <li key={step.id} className="text-[10px] leading-relaxed">
                      <span className={step.ok ? "text-emerald-300" : "text-rose-300"}>{step.ok ? "\u2713" : "\u2717"}</span>{" "}
                      <span className={step.ok ? "text-slate-400" : "text-amber-100"}>{step.label}</span>
                      {!step.ok && <span className="text-amber-200/80"> — {step.detail}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* config — the ladder's own numbers. Editing these while a run is open
              would change the stake underneath an entry already placed, so the
              editor is read-only while the ladder is running. */}
          <div className="rounded-2xl border border-white/8 bg-ink-850/50 p-4">
            <div className="flex items-baseline justify-between">
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Ladder settings</p>
              <span className="text-[9.5px] text-slate-600">
                {running ? "saves apply to the next entry" : "editable"}
              </span>
            </div>
            {/*
              The instrument. It was not missing from the engine — `updateCompoundConfig`
              has always accepted `symbol` and the cycle reads it — but it was missing
              from this panel, so the ladder could only ever run Volatility 100 and the
              only way to change it was to edit the database. The Touch desk above has
              had a market picker all along; two desks on one page disagreeing about
              what is configurable is the defect.
            */}
            <label className="mt-2 block">
              <span className="block text-[9px] uppercase tracking-[0.1em] text-slate-500">Instrument</span>
              <select
                value={form.symbol ?? config.symbol}
                onChange={(event) => void saveConfig({ symbol: event.target.value })}
                disabled={busy !== null}
                className="field mt-0.5 w-full !py-1 text-[11.5px]"
                aria-label="Instrument"
              >
                {instruments.map(({ symbol, name }) => (
                  <option key={symbol} value={symbol}>
                    {symbol} · {name}
                  </option>
                ))}
              </select>
              {/*
                Changing the symbol mid-run is allowed, and the copy says so rather
                than locking the control: the rung's stake is the ladder's, not the
                instrument's, so a switch takes effect on the next entry. What it
                must not do is change the meaning of a rung that is already open —
                that leg settles on the contract that exists, at the symbol recorded
                on it.
              */}
              {running ? (
                <span className="mt-1 block text-[9.5px] leading-snug text-slate-600">
                  Applies to the next entry.
                  {desk.openLeg ? ` The open ${desk.openLeg.symbol} leg settles on its own contract.` : ""}
                </span>
              ) : null}
            </label>
            <div className="mt-2 grid grid-cols-2 gap-1.5">
              {([
                // 0.35 is Deriv's own minimum stake, so it is the smallest
                // principal that can actually be placed. A principal below it
                // would be silently bought at the floor while the ladder reported
                // the number typed here — see `resolveRungStake`.
                ["principal", "Principal $", 0.35, 1000, 0.05],
                ["entries", "Entries", 1, 50, 1],
                ["maxFailedAttempts", "Failed attempts", 1, 50, 1],
                ["durationMinutes", "Duration (min)", 1, 60, 1],
                ["minClearance", "Min clearance", 0, 0.5, 0.005],
                ["cooldownSeconds", "Cooldown (s)", 0, 3600, 5],
                ["takeProfit", "Take profit $ (0 = off)", 0, 100000, 1],
                ["stopLoss", "Stop loss $ (0 = off)", 0, 100000, 1],
                ["secondRungFloor", "Entry 2 must reach $", 0, 100, 0.5],
              ] as const).map(([key, label, min, max, step]) => (
                <label key={key} className="block">
                  <span className="block text-[9px] uppercase tracking-[0.1em] text-slate-500">{label}</span>
                  <input
                    type="number"
                    min={min}
                    max={max}
                    step={step}
                    disabled={busy !== null}
                    value={form[key] ?? (config[key] as number)}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, [key]: e.target.value === "" ? undefined : Number(e.target.value) }))
                    }
                    className="mono mt-0.5 w-full rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-[11.5px] text-slate-200 disabled:opacity-50"
                  />
                </label>
              ))}
            </div>
            <div className="mt-2 space-y-1.5">
              <ToggleRow
                label={config.takeProfitRepeats ? "Take profit repeats — ON" : "Take profit repeats"}
                hint={
                  config.takeProfit <= 0
                    ? "Set a take-profit above to use this"
                    : config.takeProfitRepeats
                      ? `Banks the target and starts a fresh run at the principal, again and again`
                      : "Stops the whole session when the target is hit"
                }
                checked={config.takeProfitRepeats}
                onChange={(next) => void saveConfig({ takeProfitRepeats: next })}
              />
              <ToggleRow
                label={config.hundredPercentPayout ? "100% per trade — ON" : "100% per trade"}
                hint={
                  config.hundredPercentPayout
                    ? `Every entry must pay +100%: $1 pays $2, $10 pays $20. Refuses to trade if Deriv will not quote it`
                    : "Compound at whatever payout Deriv quotes (usually +20%)"
                }
                checked={config.hundredPercentPayout}
                onChange={(next) => void saveConfig({ hundredPercentPayout: next })}
              />
              <ToggleRow
                label="Auto-execution"
                hint={config.autoTrade ? "Ladder may place entries" : "Ladder only measures"}
                checked={form.autoTrade ?? config.autoTrade}
                onChange={(next) => setForm((prev) => ({ ...prev, autoTrade: next }))}
              />
            </div>
            <button
              type="button"
              onClick={() => {
                void call("config", { config: form }).then((saved) => {
                  // Only clear the dirty state when the save actually succeeded;
                  // otherwise the operator's edits vanish on a failed request.
                  if (saved) setForm({});
                });
              }}
              disabled={busy !== null || Object.keys(form).length === 0}
              className="btn btn-primary mt-2.5 w-full !py-1.5 text-[11px]"
            >
              {busy === "config" ? "Saving…" : "Save settings"}
            </button>
            <p className="mt-1.5 text-[9.5px] leading-relaxed text-slate-600">
              Changing the principal resizes every rung: the ladder always starts at the principal and its worst case
              is principal × failed attempts.
            </p>
            {running && Object.keys(form).length > 0 && (
              <p className="mt-2 rounded-lg bg-lime/[0.06] px-2 py-1.5 text-[9.5px] leading-relaxed text-emerald-200">
                Saving now re-sizes the next entry from the rung it has reached, and applies to the entry after that.
                Nothing already placed is changed — an open contract is a contract.
              </p>
            )}
            {/* The invisible rail that stopped the ladder at entry 14. Named here,
                with the arithmetic, because it looked exactly like the bot refusing
                to trade for no reason. */}
            {config.takeProfit > 0 && (
              <p className="mt-2 rounded-lg bg-amber-300/8 px-2 py-1.5 text-[9.5px] leading-relaxed text-amber-200">
                Take profit is <span className="font-semibold">${config.takeProfit.toFixed(2)}</span> — reached when the
                ladder is{" "}
                <span className="font-semibold">${config.takeProfit.toFixed(2)}</span> up, around entry{" "}
                <span className="font-semibold">{firstEntryPastTakeProfit(config.principal, config.takeProfit)}</span> at
                a 20% payout, however many entries you set.{" "}
                {config.takeProfitRepeats ? (
                  <>
                    It <span className="font-semibold">repeats</span>: the target is banked, the attempt budget clears,
                    and a fresh run starts at ${config.principal.toFixed(2)}.
                  </>
                ) : (
                  <>It <span className="font-semibold">stops the session</span> — turn on &ldquo;Take profit
                  repeats&rdquo; to keep rotating instead.</>
                )}
              </p>
            )}
            {/* What the ladder is demanding from Deriv right now, in the engine's
                own words. Without this the "+100%" switch is invisible until a
                rung is refused, which reads as the bot being broken. */}
            <div className="mt-2 rounded-lg bg-white/[0.03] px-2 py-1.5">
              <p className="text-[9.5px] uppercase tracking-[0.1em] text-slate-500">Payout demand at the next entry</p>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-slate-300">
                {desk.payoutDemand.requiredRate > 0 ? (
                  <>
                    Needs <span className="font-semibold text-lime">+{(desk.payoutDemand.requiredRate * 100).toFixed(0)}%</span>{" "}
                    — ${rungStake.toFixed(2)} must return $
                    {(rungStake * (1 + desk.payoutDemand.requiredRate)).toFixed(2)}.
                  </>
                ) : (
                  <>No floor — any payout Deriv quotes will do.</>
                )}
              </p>
              <p className="mt-0.5 text-[9.5px] leading-relaxed text-slate-600">{desk.payoutDemand.reason}</p>
            </div>
          </div>

          <div className="rounded-2xl border border-white/8 bg-ink-850/50 p-4">
            <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Budget</p>
            <div className="mt-2">
              <Rail
                label="Failed attempts"
                value={`${state.failedAttempts} / ${config.maxFailedAttempts}`}
                progress={config.maxFailedAttempts > 0 ? state.failedAttempts / config.maxFailedAttempts : 0}
                tone={exhausted ? "fall" : "lime"}
              />
            </div>
            <div className="mt-2">
              <Rail
                label="Rung in run"
                value={`${state.entry} / ${config.entries}`}
                progress={config.entries > 0 ? state.entry / config.entries : 0}
                tone="lime"
              />
            </div>
            {cooldownLeft > 0 && <p className="mt-2 text-[10.5px] text-amber-200">Cooldown {cooldownLeft}s</p>}
            <div className="mt-2 grid grid-cols-2 gap-1.5">
              <MicroStat label="Principal" value={`$${config.principal.toFixed(2)}`} />
              <MicroStat label="Entries" value={`${config.entries}`} />
            </div>
            <button
              type="button"
              onClick={() => void call("reset")}
              disabled={busy !== null}
              className="btn btn-ghost mt-2.5 w-full !py-1.5 text-[11px]"
            >
              Reset ladder to principal
            </button>
            <p className="mt-1.5 text-[9.5px] leading-relaxed text-slate-600">
              A reset clears the attempt budget and returns to entry 1. It does not undo a loss.
            </p>
          </div>
        </div>
      </div>

      {/* open leg + tape */}
      {desk.openLeg && (
        <div className="mt-4 rounded-2xl border border-lime/25 bg-lime/[0.04] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] font-semibold text-lime">
              Entry {state.entry} open · {desk.openLeg.contractType} {desk.openLeg.symbol}
            </p>
            <p className="mono text-[11px] text-slate-400">
              ${desk.openLeg.stake.toFixed(2)} @ barrier {desk.openLeg.barrier?.toFixed(2) ?? "—"}
            </p>
          </div>
        </div>
      )}

      <div className="mt-4 rounded-2xl border border-white/8 bg-ink-850/50 p-4">
        <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">Ladder tape</p>
        {desk.legs.length === 0 ? (
          <p className="mt-2 text-[11.5px] text-slate-500">No entries yet. Start the ladder to place entry 1.</p>
        ) : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-[11.5px]">
              <thead className="text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                <tr>
                  <th className="px-2 py-1.5 text-left">#</th>
                  <th className="px-2 py-1.5 text-left">Mode</th>
                  <th className="px-2 py-1.5 text-left">Type</th>
                  <th className="px-2 py-1.5 text-right">Stake</th>
                  <th className="px-2 py-1.5 text-right">Barrier</th>
                  <th className="px-2 py-1.5 text-right">Profit</th>
                  <th className="px-2 py-1.5 text-left">Status</th>
                </tr>
              </thead>
              <tbody>
                {desk.legs.map((leg) => (
                  <tr key={leg.id} className="border-t border-white/6">
                    <td className="px-2 py-1.5 text-slate-500">{leg.id}</td>
                    <td className="px-2 py-1.5 uppercase text-slate-400">{leg.mode}</td>
                    <td className={`px-2 py-1.5 font-semibold ${leg.contractType === "ONETOUCH" ? "text-emerald-300" : "text-sky-300"}`}>
                      {leg.contractType === "ONETOUCH" ? "Touch" : "No Touch"}
                    </td>
                    <td className="mono px-2 py-1.5 text-right text-slate-300">${leg.stake.toFixed(2)}</td>
                    <td className="mono px-2 py-1.5 text-right text-slate-400">{leg.barrier?.toFixed(2) ?? "—"}</td>
                    <td className={`mono px-2 py-1.5 text-right ${leg.profit == null ? "text-slate-500" : leg.profit >= 0 ? "text-rise" : "text-fall"}`}>
                      {leg.profit == null ? "—" : `${leg.profit >= 0 ? "+" : ""}$${leg.profit.toFixed(2)}`}
                    </td>
                    <td className="px-2 py-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[9.5px] font-semibold uppercase ${
                          leg.status === "won"
                            ? "bg-rise/15 text-rise"
                            : leg.status === "lost"
                              ? "bg-fall/15 text-fall"
                              : leg.status === "failed"
                                ? "bg-rose-500/15 text-rose-300"
                                : "bg-white/8 text-slate-400"
                        }`}
                      >
                        {leg.status}
                      </span>
                      {leg.error && <span className="ml-1.5 text-[9.5px] text-rose-300">{leg.error}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* honesty footer — arming a ladder is the point at which this stops being a demo */}
      <div className="mt-3 rounded-xl border border-amber-300/20 bg-amber-300/[0.04] p-4">
        <p className="text-[11.5px] font-semibold text-amber-200">What arming does and does not mean</p>
        <p className="mt-1 text-[11px] leading-relaxed text-amber-200/75">
          Arming removes a lock; it does not create an edge. Compounding multiplies whatever the underlying win rate
          is, so a run of wins builds a stake that one loss gives back in full — the demo record has a six-win run
          (+$406.31) erased by a single $522.45 loss at rung 12. The bracket that matters is the rung count: at{" "}
          {config.entries} entries a rung can reach roughly $
          {(config.principal * Math.pow(1.2, Math.max(0, config.entries - 1))).toFixed(0)}, because that is the stake
          the ladder will ask for when it gets there. Set the entry count to the largest single trade you would accept
          losing, and set it before a funded run, not during one.
        </p>
      </div>
    </section>
  );
}
