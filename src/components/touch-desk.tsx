"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { BarrierChart, Gauge } from "@/components/charts";
import { MicroStat, Rail, StatCard, ToggleRow } from "@/components/desk-widgets";
import { useLiveSymbol } from "@/lib/deriv-stream";
import { explainDerivTransport } from "@/lib/deriv-errors";
import { useNow } from "@/lib/use-now";
import type { TouchDeskState, TouchLedgerRow, TouchTradeView } from "@/lib/touch-engine";

type EngineMode = "paper" | "demo" | "live";

type PreflightStep = { id: string; label: string; ok: boolean; detail: string };
type PreflightResult = { mode: string; ok: boolean; failed: string | null; summary: string; steps: PreflightStep[] };
import { useInstruments } from "@/lib/use-instruments";

/**
 * Touch / No Touch desk.
 *
 * The terminal's shape, on a strategy that is not about direction: engine state,
 * session P&L, the live decision, the rails that stop it, the open leg with its
 * countdown, the tape of settled legs, and the expectancy ledger. What it
 * deliberately does NOT show is a RISE/FALL verdict, because the contract has no
 * direction — the verdict is a side (Touch or No Touch) and a distance.
 */

type Measurement = {
  ok: boolean;
  spot: number | null;
  volatility: { perTickPct: number; samples: number; tickSeconds: number } | null;
  breakEven: number | null;
  breakEvenDistancePct: { touch: number | null; notouch: number | null } | null;
  ladder: Array<{ distancePct: number; barrier: number; touch: number; notouch: number }>;
  decision:
    | {
        action: "trade";
        reason: string;
        plan: {
          side: "touch" | "notouch";
          contractType: string;
          barrier: number;
          distancePct: number;
          modelledProbability: number;
          breakEven: number;
          clearance: number;
          expectedValue: number;
          payoutRate: number;
          fixedStake: number;
          qualifying?: number;
          rungs?: number;
        };
      }
    | { action: "skip"; reason: string }
    | null;
  quoted: { touch: number; notouch: number } | null;
  neighbour: { distancePct: number; qualifies: boolean; modelledProbability: number; breakEven: number } | null;
  /** Seconds the chosen barrier's distance survives at the measured volatility. */
  driftSeconds?: number | null;
  error: string | null;
};

const pct = (v: number | null | undefined, d = 1) =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(d)}%`;

const money = (v: number | null | undefined, d = 2) =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `$${v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;

function verdictPill(verdict: TouchLedgerRow["verdict"]) {
  switch (verdict) {
    case "edge":
      return "border-lime/35 bg-lime/10 text-lime";
    case "no edge":
      return "border-fall/35 bg-fall/10 text-rose-300";
    case "too few":
      return "border-white/10 bg-white/5 text-slate-400";
    default:
      return "border-amber-300/30 bg-amber-300/8 text-amber-200";
  }
}

export function TouchDesk({ initial }: { initial: TouchDeskState }) {
  const [desk, setDesk] = useState<TouchDeskState>(initial);
  const { instruments } = useInstruments();
  const [measurement, setMeasurement] = useState<Measurement | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Funded-mode diagnostic state. Declared with the other hooks because
  // `runPreflight` is a `useCallback` above the render body and would otherwise
  // close over these setters before they exist.
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [form, setForm] = useState<Partial<typeof initial.config>>({});
  const [tab, setTab] = useState<"legs" | "activity" | "ledger">("legs");
  const now = useNow();

  const config = desk.config;
  const value = <K extends keyof typeof config>(key: K): (typeof config)[K] =>
    (form[key] !== undefined ? form[key] : config[key]) as (typeof config)[K];
  const setValue = <K extends keyof typeof config>(key: K, next: (typeof config)[K]) =>
    setForm((prev) => ({ ...prev, [key]: next }));

  const live = useLiveSymbol(config.symbol, {
    minClearance: 0.03,
    duration: Math.max(1, Math.round(config.durationMinutes / 2)),
    payoutRate: 0.2,
  });

  const refresh = useCallback(async (measure = false) => {
    try {
      // Every read may advance the engine, including the 8-second poll. On a
      // serverless host there is nothing else to drive it: Vercel's Hobby plan
      // allows a cron only once a day, which is useless for a 2-minute contract,
      // so while the desk is open the desk is the scheduler. The server-side
      // staleness check is what makes this safe — it runs a cycle only when the
      // last one is more than 25s old, so polling faster cannot compound.
      const params = new URLSearchParams();
      if (measure) {
        params.set("measure", "1");
        params.set("symbol", config.symbol);
        params.set("minutes", String(config.durationMinutes));
        params.set("stake", String(config.stake));
      }
      const query = params.toString() ? `?${params.toString()}` : "";
      const response = await fetch(`/api/touch/engine${query}`, { cache: "no-store" });
      const json = (await response.json()) as {
        ok: boolean;
        desk?: TouchDeskState;
        measurement?: Measurement;
        error?: string;
      };
      if (json.desk) setDesk(json.desk);
      if (json.measurement) setMeasurement(json.measurement);
    } catch {
      /* keep the last good state */
    }
    // `config` is read only to build the measure query; the poll passes
    // measure=false and does not depend on it.
  }, [config.symbol, config.durationMinutes, config.stake]);

  // First paint measures immediately so the verdict is populated without a click.
  useEffect(() => {
    const kickoff = setTimeout(() => void refresh(true), 0);
    const timer = setInterval(() => void refresh(false), 8_000);
    return () => {
      clearTimeout(kickoff);
      clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5_000);
    return () => clearTimeout(timer);
  }, [toast]);

  /**
   * Ask the server to walk the whole funded path and name the broken step.
   *
   * Deliberately its own request rather than an action through `call`: it is a
   * diagnostic, and it must not be mistaken for something that trades. The
   * server stops at a proposal — a read — so pressing this cannot place an order.
   */
  const runPreflight = useCallback(async (mode: EngineMode) => {
    setBusy("preflight");
    setPreflightError(null);
    try {
      const response = await fetch("/api/touch/engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preflight", mode }),
      });
      const json = (await response.json()) as {
        ok: boolean;
        error?: string;
        preflight?: PreflightResult;
        desk?: TouchDeskState;
      };
      if (json.desk) setDesk(json.desk);
      if (json.preflight) setPreflight(json.preflight);
      else setPreflightError(json.error ?? "The check could not run.");
    } catch {
      setPreflightError("Could not reach the server to run the check.");
    } finally {
      setBusy(null);
    }
  }, []);

  const call = useCallback(
    async (action: string, payload: Record<string, unknown> = {}) => {
      setBusy(action);
      try {
        const response = await fetch("/api/touch/engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...payload }),
        });
        const json = (await response.json()) as {
          ok: boolean;
          message?: string;
          error?: string;
          desk?: TouchDeskState;
        };
        if (json.desk) setDesk(json.desk);
        if (json.ok) {
          setToast({ kind: "ok", text: json.message ?? "Done" });
          if (action === "start" || action === "cycle") void refresh(true);
        } else {
          setToast({ kind: "err", text: json.error ?? "Action failed" });
        }
        return json.ok;
      } catch {
        setToast({ kind: "err", text: "Network error — could not reach the engine" });
        return false;
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const saveConfig = async (patch?: Partial<typeof config>) => {
    const ok = await call("config", { config: { ...form, ...patch } });
    if (ok) setForm({});
  };

  const changeSymbol = async (symbol: string) => {
    setForm((prev) => ({ ...prev, symbol }));
    await call("config", { config: { ...form, symbol } });
    void refresh(true);
  };

  const running = desk.state.running;

  // How long since the engine last completed a cycle. `useNow` re-renders on a
  // timer, so this stays honest without an extra request.
  const cycleAgeMs = desk.state.lastCycleAt ? now - new Date(desk.state.lastCycleAt).getTime() : null;
  const staleCycle =
    running && cycleAgeMs !== null && cycleAgeMs > 90_000
      ? cycleAgeMs > 3_600_000
        ? `${Math.round(cycleAgeMs / 3_600_000)}h`
        : `${Math.round(cycleAgeMs / 60_000)} min`
      : null;

  const activeAccount = desk.accounts.find((account) => account.id === desk.activeAccountId) ?? null;
  const openLeg = desk.legs.find((leg) => leg.status === "open") ?? null;
  // A funded order that Deriv rejected leaves a `failed` leg with its reason. It
  // was stored and never shown, so the only evidence was the trade counter not
  // moving — the least debuggable outcome possible for the one mode that spends
  // real money.
  const latestFailedLeg = desk.legs.find((leg) => leg.status === "failed") ?? null;

  const decision = measurement?.decision ?? null;
  const plan = decision && decision.action === "trade" ? decision.plan : null;

  // One translated failure, shared by both panels.
  //
  // They used to render the raw string, so a rejected WebSocket handshake
  // appeared as "Unexpected server response: 429" — the name of the error, not
  // the reason for it — and in the barrier panel it *replaced* the explanation
  // of why no barrier qualified. A transport fault must not overwrite the
  // strategy's own reason; it is a separate fact and it gets its own sentence.
  const transportError = measurement?.error ? explainDerivTransport(measurement.error) : null;
  const engineError = desk.state.lastError ? explainDerivTransport(desk.state.lastError) : null;
  const failure = engineError ?? transportError;

  // The barrier the chart draws: the one an open leg is actually exposed to,
  // else the one the engine would buy if allowed. Showing the plan's barrier
  // when nothing is open is the honest default — it is what the next cycle
  // will act on.
  const watchBarrier = openLeg?.barrier ?? plan?.barrier ?? null;
  const watchDistance = openLeg?.barrierDistancePct ?? plan?.distancePct ?? null;

  const spot = measurement?.spot ?? live.ticks[live.ticks.length - 1]?.quote ?? null;
  const changePct = useMemo(() => {
    const ticks = live.ticks;
    if (ticks.length < 2) return null;
    const first = ticks[Math.max(0, ticks.length - 160)].quote;
    const last = ticks[ticks.length - 1].quote;
    return first > 0 ? ((last - first) / first) * 100 : null;
  }, [live.ticks]);

  const countdown = useMemo(() => {
    if (!openLeg) return null;
    const expires = new Date(openLeg.expiresAt).getTime();
    if (!now || !Number.isFinite(expires)) return null;
    const left = Math.max(0, Math.floor((expires - now) / 1000));
    return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  }, [openLeg, now]);

  const tradeable = decision?.action === "trade";
  const totals = useMemo(() => {
    const settled = desk.legs.filter((leg) => leg.status === "won" || leg.status === "lost");
    const wins = settled.filter((leg) => leg.status === "won").length;
    const losses = settled.filter((leg) => leg.status === "lost").length;
    return { wins, losses, settled: settled.length, winRate: wins + losses > 0 ? wins / (wins + losses) : 0 };
  }, [desk.legs]);

  const equity = useMemo(() => {
    const settled = desk.legs
      .filter((leg) => leg.status === "won" || leg.status === "lost")
      .sort((a, b) => (a.settledAt ?? "").localeCompare(b.settledAt ?? ""));
    // A reduce rather than a mutable accumulator: the linter is right that a
    // variable captured by a returned closure should not be reassigned, and an
    // equity curve is just a running sum expressed as one.
    return settled.reduce<{ label: string; value: number }[]>((acc, leg) => {
      const previous = acc.length > 0 ? acc[acc.length - 1].value : 0;
      const next = { label: `#${acc.length + 1}`, value: Number((previous + (leg.profit ?? 0)).toFixed(2)) };
      acc.push(next);
      return acc;
    }, []);
  }, [desk.legs]);

  const hasDemo = desk.accounts.some((account) => account.accountType === "demo");
  // Deriv stores a real-money account as `account_type: "real"`, never "live" —
  // the DB and the API both use the venue's word. Comparing against "live" here
  // meant a connected real account was invisible to this panel, so the Live mode
  // looked permanently unavailable. "Not demo" is the honest test.
  const hasLive = desk.accounts.some((account) => account.accountType !== "demo");

  /**
   * Which mode the engine will start in.
   *
   * It is NOT stored in `touch_config`: the engine's mode lives in
   * `touch_runtime.engineMode`, written by the start action and read by the gate
   * on every cycle. The desk therefore has to carry the operator's choice in the
   * request body — and it used to hardcode it:
   *
   *     call("start", { mode: config.autoTrade ? "paper" : "paper" })
   *
   * Both branches of that ternary are the same string, so the desk could only
   * ever start in paper. A demo account sat in the rail below and there was no
   * control anywhere that connected it to the engine. That is not a default that
   * needs changing; it is a decision the operator was never offered.
   */
  const engineMode = desk.state.engineMode as EngineMode;
  const [startMode, setStartMode] = useState<EngineMode>(
    engineMode === "demo" || engineMode === "live" ? engineMode : "demo",
  );

  // The selector follows the engine once it is running, so the control always
  // shows what is actually executing rather than what was last clicked.
  const shownMode: EngineMode = running ? engineMode : startMode;

  // A funded mode needs an account that is actually connected and matches it.
  // Checked here so the button is disabled with a reason, rather than sending a
  // start that the gate will refuse on the next cycle — a refusal the operator
  // would only see after the engine had already begun running.
  const accountReady =
    activeAccount !== null &&
    activeAccount.status === "connected" &&
    (startMode === "demo" ? activeAccount.accountType === "demo" : activeAccount.accountType !== "demo");

  return (
    <div className="mx-auto max-w-[1440px] px-4 pb-16 sm:px-6">
      {toast && (
        <div
          className={`fixed bottom-5 left-1/2 z-[70] max-h-[70vh] w-[min(680px,92vw)] -translate-x-1/2 overflow-y-auto rounded-xl border px-4 py-3 shadow-2xl backdrop-blur-xl ${
            toast.kind === "ok"
              ? "border-rise/35 bg-[#0c1a16]/95 text-emerald-200"
              : "border-fall/35 bg-[#1a0d11]/95 text-rose-200"
          }`}
        >
          <p className="text-[12.5px] font-medium">{toast.text}</p>
        </div>
      )}

      {/* header */}
      <div className="flex flex-col gap-4 pt-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">Touch desk</span>
            <span className="pill">{config.symbol} · {config.durationMinutes} min</span>
            <span
              className={`flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] ${
                live.status === "live" ? "text-emerald-300" : live.status === "connecting" || live.status === "reconnecting" ? "text-sky-300" : "text-amber-300"
              }`}
            >
              <span className={`live-dot h-1.5 w-1.5 rounded-full ${live.status === "live" ? "bg-rise" : "bg-amber-400"}`} />
              {live.status === "live" ? "Deriv feed" : live.status}
            </span>
          </div>
          <h1 className="mt-2 text-[26px] font-bold tracking-tight text-white sm:text-[30px]">Touch / No Touch desk</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-slate-500">
            Barrier engine: measures volatility, quotes a ladder, and buys the nearest barrier that still clears the
            quoted break-even. No directional view — the contract has no direction to call.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void call("cycle")}
            disabled={busy !== null}
            className="btn btn-ghost !py-2 text-[12.5px]"
          >
            {busy === "cycle" ? "Measuring…" : "Run cycle now"}
          </button>
          <button type="button" onClick={() => void refresh(true)} className="btn btn-ghost !py-2 text-[12.5px]">
            Re-measure
          </button>
          {running ? (
            <button type="button" onClick={() => void call("stop")} disabled={busy !== null} className="btn btn-danger !py-2 text-[12.5px]">
              ■ Stop engine
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void call("start", { mode: startMode })}
              disabled={busy !== null || (startMode !== "paper" && !accountReady)}
              title={
                startMode !== "paper" && !accountReady
                  ? "Select a connected demo account below before starting in demo mode"
                  : undefined
              }
              className="btn btn-primary !py-2 text-[12.5px]"
            >
              ▶ Start {startMode} engine
            </button>
          )}
        </div>
      </div>

      {/* stats strip */}
      <div className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <StatCard
          label="Engine"
          value={running ? "RUNNING" : "IDLE"}
          tone={running ? (desk.state.engineMode === "live" ? "text-fall" : "text-rise") : "text-slate-400"}
          sub={`${desk.state.engineMode.toUpperCase()} · ${config.symbol} · ${config.durationMinutes}m`}
          dot
        />
        <StatCard
          label="Session P&L"
          value={`${desk.state.sessionPnl >= 0 ? "+" : ""}${money(desk.state.sessionPnl)}`}
          tone={desk.state.sessionPnl >= 0 ? "text-emerald-300" : "text-rose-300"}
          sub={`${desk.state.tradesCount} legs · ${desk.openLegs} open`}
        />
        <StatCard
          label="Legs won"
          value={`${(totals.winRate * 100).toFixed(1)}%`}
          tone={totals.winRate >= 0.5 ? "text-lime" : "text-white"}
          sub={`${totals.wins}W / ${totals.losses}L · ${totals.settled} settled`}
        />
        <StatCard
          label="Active account"
          value={activeAccount ? activeAccount.loginId : "PAPER MODE"}
          sub={activeAccount ? `${money(activeAccount.balance)} · ${activeAccount.accountType}` : "No token connected"}
          tone={activeAccount ? "text-white" : "text-slate-300"}
        />
      </div>

      {/* chart + command */}
      <div className="mt-3 grid gap-3 xl:grid-cols-3">
        <div className="card p-4 sm:p-5 xl:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex -space-x-1">
                {["R_100", "R_75", "R_50", "R_25", "R_10"].map((symbol) => (
                  <button
                    key={symbol}
                    type="button"
                    onClick={() => void changeSymbol(symbol)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                      config.symbol === symbol
                        ? "border-lime/40 bg-lime/12 text-lime"
                        : "border-white/8 bg-white/[0.03] text-slate-400 hover:text-white"
                    }`}
                  >
                    {symbol}
                  </button>
                ))}
              </div>
              <select
                value={config.symbol}
                onChange={(event) => void changeSymbol(event.target.value)}
                className="field !w-auto !py-1.5 text-[11.5px]"
                aria-label="Market"
              >
                {instruments.map(({ symbol, name }) => (
                  <option key={symbol} value={symbol}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-3">
              <div className="text-right">
                <p className="label">Spot</p>
                <p className="mono text-[19px] font-semibold leading-tight text-white">
                  {spot === null ? "—" : spot.toFixed(2)}
                </p>
              </div>
              {changePct !== null && (
                <div
                  className={`rounded-lg px-2 py-1 text-[11px] font-semibold ${
                    changePct >= 0 ? "bg-rise/12 text-emerald-300" : "bg-fall/12 text-rose-300"
                  }`}
                >
                  {changePct >= 0 ? "+" : ""}
                  {changePct.toFixed(3)}%
                </div>
              )}
            </div>
          </div>

          <div className="mt-3 rounded-xl border border-white/6 bg-black/25 p-2">
            <BarrierChart
              ticks={live.ticks}
              barrier={watchBarrier}
              breakEvenDistancePct={measurement?.breakEvenDistancePct?.touch ?? null}
              height={260}
            />
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <MicroStat
              label="Per-tick vol"
              value={measurement?.volatility ? `${measurement.volatility.perTickPct.toFixed(4)}%` : "—"}
            />
            <MicroStat label="Ticks used" value={measurement?.volatility ? String(measurement.volatility.samples) : "—"} />
            <MicroStat
              label="Barrier"
              value={watchBarrier === null ? "—" : watchBarrier.toFixed(2)}
            />
            <MicroStat
              label="Distance"
              value={watchDistance === null ? "—" : `${watchDistance.toFixed(3)}%`}
            />
          </div>
        </div>

        <div className="card flex flex-col p-4 sm:p-5">
          <div className="flex items-start justify-between">
            <div>
              <p className="section-title">Engine command</p>
              <p className="mt-0.5 text-[11px] text-slate-500">Rails enforced before every order</p>
            </div>
            <span className={`pill ${running ? "pill-lime" : ""}`}>{running ? "armed" : "standby"}</span>
          </div>

          <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-white/8 bg-black/25 p-3">
            <Gauge
              value={plan ? Math.round(plan.modelledProbability * 100) : 0}
              size={112}
              label="Model win %"
            />
            <div className="min-w-0 flex-1">
              <p className="label">Live verdict</p>
              <p
                className={`text-[17px] font-bold leading-tight ${
                  tradeable ? (plan?.side === "touch" ? "text-emerald-300" : "text-sky-300") : "text-slate-300"
                }`}
              >
                {tradeable && plan
                  ? `${plan.side === "touch" ? "TOUCH" : "NO TOUCH"} ✓`
                  : "NO TRADE"}
              </p>
              <p className="mt-1 line-clamp-3 text-[11px] leading-snug text-slate-500">
                {decision?.reason ?? measurement?.error ?? "Measuring the feed…"}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="pill !px-2 !py-0.5 !text-[9px]">
                  edge {Math.round(config.minClearance * 100)}%
                </span>
                {plan && (
                  <span className="pill !px-2 !py-0.5 !text-[9px]">
                    {plan.distancePct.toFixed(3)}%
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Mode selector.
              The engine's mode is decided at start and read by the gate every
              cycle, so it belongs here — next to Execution — not buried in a
              start button whose mode was hardcoded. Disabled while running
              because switching mode mid-session would mix paper legs and funded
              legs in one P&L; stop first, and the control says so. */}
          <div className="mt-3">
            <span className="field-label">Engine mode</span>
            <div className="mt-1 grid grid-cols-3 gap-1.5">
              {(
                [
                  ["paper", "Paper", "Simulated", true],
                  ["demo", "Demo", hasDemo ? "Deriv demo" : "no account", hasDemo],
                  ["live", "Live", hasLive ? "real money" : "no account", hasLive],
                ] as const
              ).map(([mode, label, hint, available]) => {
                const selected = shownMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    disabled={running || !available || busy !== null}
                    onClick={() => setStartMode(mode)}
                    title={
                      running
                        ? "Stop the engine before changing mode"
                        : !available
                          ? "Connect an account of this type on the terminal first"
                          : undefined
                    }
                    className={`rounded-lg border px-2 py-1.5 text-left transition ${
                      selected
                        ? mode === "live"
                          ? "border-fall/45 bg-fall/10"
                          : mode === "demo"
                            ? "border-sky-300/40 bg-sky-300/10"
                            : "border-lime/35 bg-lime/[0.06]"
                        : "border-white/8 bg-black/25"
                    } ${running || !available ? "opacity-60" : "hover:border-white/20"}`}
                  >
                    <span
                      className={`block text-[11.5px] font-semibold ${
                        selected
                          ? mode === "live"
                            ? "text-rose-200"
                            : mode === "demo"
                              ? "text-sky-200"
                              : "text-lime"
                          : "text-slate-300"
                      }`}
                    >
                      {label}
                    </span>
                    <span className="block text-[9.5px] text-slate-500">{hint}</span>
                  </button>
                );
              })}
            </div>
            {/* Running in paper with a funded account connected. This is the
                most likely shape of "no trade on Deriv": the engine is healthy,
                the account is healthy, and nothing joins them because paper mode
                is selected. Saying it here is cheaper than letting the operator
                infer it from an empty trade list. */}
            {/* A running engine that has not cycled recently is the exact failure
                that produced "nothing is happening": the state says RUNNING, the
                process is gone, and only the timestamp tells the truth. */}
            {running && staleCycle && (
              <p className="mt-2 rounded-lg bg-amber-300/8 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200">
                The engine has not run a cycle for {staleCycle}. It advances while this page is open — a running
                engine normally cycles every 20 seconds and this one has stopped.{engineMode !== "paper" ? " While it is stalled, no order can be placed." : ""}
              </p>
            )}

            {running && engineMode === "paper" && (hasDemo || hasLive) && (
              <p className="mt-2 rounded-lg bg-amber-300/8 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200">
                Paper mode is running, so no order reaches Deriv. Your{" "}
                {activeAccount ? `${activeAccount.accountType} account ${activeAccount.loginId}` : "account"} is
                connected and untouched. Stop the engine, choose {hasDemo ? "Demo" : "Live"}, then start it.
              </p>
            )}

            {/* Funded-mode preflight. The engine card explains why the *gate*
                refused; this explains why the *account* cannot trade, which is a
                different question and the one that looks like nothing happening. */}
            <p className="mt-2 text-[10px] leading-relaxed text-slate-600">
              This desk drives the engine: cycles run while the page is open and stop when it is closed. Vercel&apos;s
              Hobby plan permits a cron only once per day, so there is no background scheduler on this deployment.
            </p>

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void runPreflight(startMode === "paper" ? "demo" : startMode)}
                disabled={busy !== null}
                className="btn btn-ghost !py-1.5 text-[11px]"
              >
                {busy === "preflight" ? "Checking…" : "Check demo connection"}
              </button>
              <span className="text-[10px] text-slate-600">Stops at a quote — cannot place an order.</span>
            </div>

            {preflightError && (
              <p className="mt-2 rounded-lg bg-fall/8 px-2 py-1.5 text-[10.5px] text-rose-200">{preflightError}</p>
            )}

            {preflight && (
              <div
                className={`mt-2 rounded-lg px-2.5 py-2 text-[10.5px] leading-relaxed ${
                  preflight.ok ? "bg-lime/[0.06] text-emerald-200" : "bg-amber-300/8 text-amber-200"
                }`}
              >
                <p className="font-semibold">{preflight.summary}</p>
                <ul className="mt-1.5 space-y-0.5">
                  {preflight.steps.map((step) => (
                    <li key={step.id} className={step.ok ? "text-slate-400" : "text-rose-200"}>
                      <span className="mr-1">{step.ok ? "✓" : "✗"}</span>
                      {step.label}
                      <span className="text-slate-600"> — {step.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p className="mt-1.5 text-[10px] leading-relaxed text-slate-500">
              {running
                ? `Running in ${engineMode.toUpperCase()}. Stop the engine to change mode.`
                : startMode === "paper"
                  ? "Paper needs no account. Legs settle locally against the barrier rule."
                  : accountReady
                    ? `${startMode === "demo" ? "Demo" : "Live"} orders are placed on Deriv and settled from its own contract record.`
                    : `No connected ${startMode} account — add one on the terminal, or run in paper.`}
            </p>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <label>
              <span className="field-label">Duration</span>
              <select
                value={Number(value("durationMinutes"))}
                onChange={(event) => setValue("durationMinutes", Number(event.target.value))}
                className="field"
              >
                {[1, 2, 5, 10, 15].map((m) => (
                  <option key={m} value={m}>
                    {m} min
                  </option>
                ))}
              </select>
            </label>
            <div>
              <span className="field-label">Execution</span>
              <button
                type="button"
                onClick={() => void saveConfig({ autoTrade: !config.autoTrade })}
                className={`field flex items-center justify-between !py-[7px] ${config.autoTrade ? "!border-lime/35" : ""}`}
              >
                <span className={config.autoTrade ? "text-lime" : "text-slate-400"}>
                  {config.autoTrade ? "Auto ON" : "Auto OFF"}
                </span>
                <span className={`h-3.5 w-6 rounded-full p-0.5 ${config.autoTrade ? "bg-lime/30" : "bg-white/10"}`}>
                  <span
                    className={`block h-2.5 w-2.5 rounded-full transition ${config.autoTrade ? "translate-x-2.5 bg-lime" : "bg-slate-400"}`}
                  />
                </span>
              </button>
            </div>
          </div>

          <div className="mt-3 space-y-2 rounded-xl border border-white/8 bg-black/20 p-3 text-[11.5px]">
            <Rail
              label="Session trade cap"
              value={`${desk.state.tradesCount} / ${config.maxTradesPerSession}`}
              progress={(desk.state.tradesCount / Math.max(1, config.maxTradesPerSession)) * 100}
            />
            <Rail
              label="Stop-loss"
              value={`${money(Math.min(0, desk.state.sessionPnl))} / -${money(config.stopLoss)}`}
              progress={(Math.abs(Math.min(0, desk.state.sessionPnl)) / Math.max(1, config.stopLoss)) * 100}
              tone="fall"
            />
            <Rail
              label="Consecutive losses"
              value={`${desk.state.consecutiveLosses} / ${config.maxConsecutiveLosses}`}
              progress={(desk.state.consecutiveLosses / Math.max(1, config.maxConsecutiveLosses)) * 100}
              tone="fall"
            />
            <Rail
              label="Take-profit"
              value={`${money(Math.max(0, desk.state.sessionPnl))} / ${money(config.takeProfit)}`}
              progress={(Math.max(0, desk.state.sessionPnl) / Math.max(1, config.takeProfit)) * 100}
            />
            <Rail
              label="Cooldown"
              value={
                desk.state.lastTradeAt && now
                  ? `${Math.max(0, Math.ceil((config.cooldownSeconds * 1000 - (now - new Date(desk.state.lastTradeAt).getTime())) / 1000))}s`
                  : "ready"
              }
              progress={
                desk.state.lastTradeAt && now
                  ? Math.max(
                      0,
                      Math.min(
                        100,
                        ((now - new Date(desk.state.lastTradeAt).getTime()) / Math.max(1, config.cooldownSeconds * 1000)) * 100,
                      ),
                    )
                  : 100
              }
            />
          </div>

          <div className="mt-auto flex items-center justify-between gap-2 pt-3">
            <button
              type="button"
              onClick={() => void call("reset")}
              className="text-[11px] text-slate-500 underline-offset-4 hover:text-white hover:underline"
            >
              Reset session counters
            </button>
            <Link href="/strategy" className="text-[11px] text-slate-500 underline-offset-4 hover:text-white hover:underline">
              Read the playbook →
            </Link>
          </div>
          {latestFailedLeg?.error && (
            <p className="mt-2 rounded-lg bg-fall/8 px-2.5 py-2 text-[11px] text-rose-200">
              <span className="font-semibold">
                {latestFailedLeg.mode === "demo" ? "Demo" : "Live"} order failed on {latestFailedLeg.symbol}
              </span>{" "}
              — {explainDerivTransport(latestFailedLeg.error)} No leg was opened, so the session counters are untouched.
            </p>
          )}
          {(desk.state.stopReason || failure) && (
            <p
              className={`mt-2 rounded-lg px-2.5 py-2 text-[11px] ${
                desk.state.stopReason ? "bg-amber-300/8 text-amber-200" : "bg-amber-300/8 text-amber-200"
              }`}
            >
              {desk.state.stopReason ?? failure}
            </p>
          )}
        </div>
      </div>

      {/* signal card + tables */}
      <div className="mt-3 grid gap-3 xl:grid-cols-3">
        <div>
          {plan ? (
            <div className="card h-full p-4">
              <div className="flex items-center justify-between">
                <span className="pill pill-lime">Qualified barrier</span>
                <span className="mono text-[10px] text-slate-500">{config.symbol}</span>
              </div>
              <p className="mt-3 text-[10px] uppercase tracking-[0.12em] text-slate-500">Side</p>
              <p className={`text-[22px] font-bold leading-tight ${plan.side === "touch" ? "text-emerald-300" : "text-sky-300"}`}>
                {plan.side === "touch" ? "TOUCH" : "NO TOUCH"}
              </p>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <MicroStat label="Barrier" value={plan.barrier.toFixed(2)} />
                <MicroStat label="Distance" value={`${plan.distancePct.toFixed(3)}%`} />
                <MicroStat label="Model" value={pct(plan.modelledProbability)} />
                <MicroStat label="Break-even" value={pct(plan.breakEven)} />
                <MicroStat label="Clearance" value={`+${(plan.clearance * 100).toFixed(1)} pts`} />
                <MicroStat label="EV / trade" value={`${(plan.expectedValue * 100).toFixed(2)}%`} />
              </div>
              <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
                {plan.qualifying !== undefined && plan.rungs !== undefined
                  ? `${plan.qualifying} of ${plan.rungs} quoted rungs qualified; this is the nearest of them.`
                  : "Nearest qualifying barrier."}
              </p>
              {/* A barrier whose distance is consumed in less time than it takes
                  to place the order is not placeable, however good the model
                  looks. This is the direct explanation for the wall of
                  "Barrier must be at least ... away from the spot" rejections:
                  the level was measured, then a handshake ran, then the level
                  arrived somewhere price had already been. */}
              {typeof measurement?.driftSeconds === "number" && measurement.driftSeconds < 5 && (
                <p className="mt-1 rounded-lg bg-amber-300/8 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200">
                  This barrier is only{" "}
                  <span className="font-semibold">{measurement.driftSeconds.toFixed(1)}s</span> of ordinary drift from
                  spot. Placing an order takes about that long, so the level can be sitting on the price by the time it
                  arrives and Deriv rejects it as too close. Orders are now re-anchored to live price immediately before
                  the buy, so the measured distance is preserved — but a barrier this tight is one tick from invalid.
                </p>
              )}
              {measurement?.neighbour && (
                <p className="mt-1.5 text-[10.5px] leading-relaxed text-slate-500">
                  The rung inside it ({measurement.neighbour.distancePct.toFixed(3)}%){" "}
                  {measurement.neighbour.qualifies ? "also qualified" : "did not clear"} — it models{" "}
                  {pct(measurement.neighbour.modelledProbability)} against {pct(measurement.neighbour.breakEven)}.
                </p>
              )}
            </div>
          ) : (
            <div className="card grid h-full place-items-center p-8 text-center">
              <div>
                <span className="mx-auto grid h-11 w-11 place-items-center rounded-full border border-white/10 bg-white/5 text-lg">
                  ◎
                </span>
                <p className="mt-3 text-[13px] font-semibold text-white">No qualified barrier</p>
                <p className="mt-1 max-w-[240px] text-[11.5px] text-slate-500">
                  {decision && decision.action === "skip"
                    ? explainDerivTransport(decision.reason).slice(0, 180)
                    : "The engine abstains rather than buying a barrier inside its own model error."}
                </p>
                {transportError && (
                  <p className="mt-2 max-w-[240px] rounded-lg bg-amber-300/8 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-200">
                    {transportError}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="card overflow-hidden xl:col-span-2">
          <div className="flex items-center gap-1 border-b border-white/8 px-3 pt-3">
            {(
              [
                ["legs", `Legs · ${desk.legs.length}`],
                ["activity", "Ladder"],
                ["ledger", `Ledger · ${desk.ledger.reduce((acc, row) => acc + row.settled, 0)}`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`rounded-t-lg px-3 py-2 text-[11.5px] font-semibold transition ${
                  tab === key ? "bg-white/[0.05] text-white" : "text-slate-500 hover:text-slate-300"
                }`}
              >
                {label}
              </button>
            ))}
            {openLeg && countdown && (
              <span className="ml-auto mb-2 rounded-lg border border-lime/30 bg-lime/8 px-2 py-1 text-[10.5px] font-semibold text-lime">
                open leg · {countdown}
              </span>
            )}
          </div>

          <div className="max-h-[430px] overflow-auto">
            {tab === "legs" && (
              <table className="w-full min-w-[720px] border-collapse text-left text-[11.5px]">
                <thead className="sticky top-0 bg-ink-850/95 backdrop-blur">
                  <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                    <th className="px-3 py-2 font-semibold">Contract</th>
                    <th className="px-3 py-2 font-semibold">Side</th>
                    <th className="px-3 py-2 font-semibold">Barrier</th>
                    <th className="px-3 py-2 font-semibold">Dist.</th>
                    <th className="px-3 py-2 font-semibold">Model</th>
                    <th className="px-3 py-2 font-semibold">Stake</th>
                    <th className="px-3 py-2 font-semibold">P&L</th>
                    <th className="px-3 py-2 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {desk.legs.length === 0 && (
                    <tr>
                      <td className="px-3 py-8 text-center text-slate-500" colSpan={8}>
                        No Touch legs yet. Start the engine, or run one cycle, and every order it takes will appear here
                        with the barrier it was priced at.
                      </td>
                    </tr>
                  )}
                  {desk.legs.slice(0, 60).map((leg) => (
                    <LegRow key={leg.id} leg={leg} />
                  ))}
                </tbody>
              </table>
            )}

            {tab === "activity" && (
              <div className="p-3">
                <p className="px-1 pb-2 text-[10.5px] leading-relaxed text-slate-500">
                  Model probability of each side at a range of barrier distances, from the measured per-tick
                  volatility. This is the same ladder the engine quotes — read down the Touch column to see the
                  distance at which it stops clearing its break-even.
                </p>
                {measurement?.ladder && measurement.ladder.length > 0 ? (
                  <table className="w-full min-w-[520px] border-collapse text-left text-[11.5px]">
                    <thead>
                      <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
                        <th className="px-2 py-2 font-semibold">Distance</th>
                        <th className="px-2 py-2 font-semibold">Barrier</th>
                        <th className="px-2 py-2 font-semibold">Touch wins</th>
                        <th className="px-2 pb-2 font-semibold">No Touch wins</th>
                      </tr>
                    </thead>
                    <tbody>
                      {measurement.ladder.map((row) => {
                        const be = measurement.breakEven;
                        return (
                          <tr className="border-t border-white/6" key={row.distancePct}>
                            <td className="px-2 py-1.5 text-slate-300">{row.distancePct.toFixed(2)}%</td>
                            <td className="px-2 py-1.5 text-slate-300">{row.barrier.toFixed(2)}</td>
                            <td
                              className={`px-2 py-1.5 ${
                                be !== null && row.touch >= be ? "text-emerald-300" : "text-slate-400"
                              }`}
                            >
                              {pct(row.touch)}
                            </td>
                            <td
                              className={`px-2 py-1.5 ${
                                be !== null && row.notouch >= be ? "text-sky-300" : "text-slate-400"
                              }`}
                            >
                              {pct(row.notouch)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <p className="px-1 py-6 text-center text-slate-500">
                    {measurement?.error ?? "Measuring the feed…"}
                  </p>
                )}
                <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <MicroStat label="Spot" value={measurement?.spot?.toFixed(2) ?? "—"} />
                  <MicroStat
                    label="Break-even"
                    value={measurement?.breakEven ? pct(measurement.breakEven) : "—"}
                  />
                  <MicroStat
                    label="Touch needs ≤"
                    value={measurement?.breakEvenDistancePct?.touch ? `${measurement.breakEvenDistancePct.touch.toFixed(3)}%` : "—"}
                  />
                  <MicroStat
                    label="No Touch needs ≥"
                    value={
                      measurement?.breakEvenDistancePct?.notouch
                        ? `${measurement.breakEvenDistancePct.notouch.toFixed(3)}%`
                        : "—"
                    }
                  />
                </div>
              </div>
            )}

            {tab === "ledger" && <LedgerTable rows={desk.ledger} />}
          </div>
        </div>
      </div>

      {/* open leg + settings */}
      <div className="mt-3 grid gap-3 xl:grid-cols-3">
        <div className="card p-4">
          <p className="section-title">Open leg</p>
          {openLeg ? (
            <div className="mt-2 space-y-2">
              <p className="text-[13px] font-semibold text-white">
                {openLeg.contractType === "ONETOUCH" ? "Touch" : "No Touch"} · {openLeg.symbol}
              </p>
              <div className="grid grid-cols-2 gap-2">
                <MicroStat label="Barrier" value={openLeg.barrier?.toFixed(2) ?? "—"} />
                <MicroStat label="Distance" value={openLeg.barrierDistancePct ? `${openLeg.barrierDistancePct.toFixed(3)}%` : "—"} />
                <MicroStat label="Stake" value={money(openLeg.stake)} />
                <MicroStat label="Payout" value={money(openLeg.payout)} />
                <MicroStat label="Modelled" value={pct(openLeg.modelledProbability)} />
                <MicroStat label="Expires in" value={countdown ?? "—"} />
              </div>
              <p className="text-[10.5px] leading-relaxed text-slate-500">
                Settles {openLeg.mode === "paper" ? "locally against the barrier rule" : "from Deriv's own contract record"}.
                The engine will not open a second leg while this one is alive.
              </p>
            </div>
          ) : (
            <p className="mt-2 text-[11.5px] leading-relaxed text-slate-500">
              No leg is open. The engine takes at most {config.maxOpenTrades} at a time — a second Touch on the same
              symbol is the same bet twice.
            </p>
          )}

          <div className="mt-4 border-t border-white/8 pt-3">
            <p className="section-title">Equity</p>
            <Sparkline values={equity.map((point) => point.value)} />
            <p className="mt-1 text-[10.5px] text-slate-500">
              {equity.length === 0
                ? "No settled legs to plot."
                : `Cumulative ${money(equity[equity.length - 1].value)} over ${equity.length} settled legs.`}
            </p>
          </div>
        </div>

        <div className="card p-4 xl:col-span-2">
          <div className="flex items-center justify-between">
            <div>
              <p className="section-title">Strategy &amp; risk configuration</p>
              <p className="mt-0.5 text-[11px] text-slate-500">
                Clamped server-side before any value can reach the market.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void saveConfig()}
              disabled={busy !== null || Object.keys(form).length === 0}
              className="btn btn-ghost !py-1.5 text-[11.5px] disabled:opacity-40"
            >
              {busy === "config" ? "Saving…" : "Save config"}
            </button>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label>
              <span className="field-label">Stake (USD)</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={0.35}
                max={100}
                step={0.5}
                value={Number(value("stake"))}
                onChange={(event) => setValue("stake", Number(event.target.value))}
              />
            </label>
            <label>
              <span className="field-label">Min edge (%)</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={0}
                max={50}
                step={0.5}
                value={Number((value("minClearance") * 100).toFixed(1))}
                onChange={(event) => setValue("minClearance", Number(event.target.value) / 100)}
              />
            </label>
            <label>
              <span className="field-label">Max trades</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={1}
                max={200}
                value={Number(value("maxTradesPerSession"))}
                onChange={(event) => setValue("maxTradesPerSession", Number(event.target.value))}
              />
            </label>
            <label>
              <span className="field-label">Cooldown (s)</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={0}
                max={3600}
                value={Number(value("cooldownSeconds"))}
                onChange={(event) => setValue("cooldownSeconds", Number(event.target.value))}
              />
            </label>
            <label>
              <span className="field-label">Take profit</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={1}
                value={Number(value("takeProfit"))}
                onChange={(event) => setValue("takeProfit", Number(event.target.value))}
              />
            </label>
            <label>
              <span className="field-label">Stop loss</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={1}
                value={Number(value("stopLoss"))}
                onChange={(event) => setValue("stopLoss", Number(event.target.value))}
              />
            </label>
            <label>
              <span className="field-label">Max losses in a row</span>
              <input
                type="number"
                className="field mono !py-1.5 !text-[12px]"
                min={1}
                max={50}
                value={Number(value("maxConsecutiveLosses"))}
                onChange={(event) => setValue("maxConsecutiveLosses", Number(event.target.value))}
              />
            </label>
            <label>
              <span className="field-label">Barrier policy</span>
              <select
                className="field !py-1.5 text-[12px]"
                value={String(value("barrierPolicy"))}
                onChange={(event) => setValue("barrierPolicy", event.target.value as "nearest" | "best-ev")}
              >
                <option value="nearest">Nearest qualifying</option>
                <option value="best-ev">Best expectancy</option>
              </select>
            </label>
          </div>

          <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
            Rails: stake is capped at 4% of the account balance on funded modes · one open leg by default · the engine
            halts on stop-loss, take-profit, the trade cap or {config.maxConsecutiveLosses} straight losses. A live
            account additionally needs arming on the terminal, because that is where the funded interlock lives.
          </p>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <SelectAccount
              accounts={desk.accounts}
              value={desk.activeAccountId}
              onChange={(id) => void call("config", { config: { activeAccountId: id } })}
            />
            <ToggleRow
              label="Live arming"
              hint={
                hasLive
                  ? "Required before a real-money leg can be placed"
                  : hasDemo
                    ? "Demo account only — live arming cannot enable anything"
                    : "Connect an account on the terminal first"
              }
              checked={config.liveArmed}
              onChange={(next) => void call("config", { config: { liveArmed: next } })}
            />
          </div>
        </div>
      </div>

      {/* honesty footer */}
      <div className="mt-3 rounded-xl border border-amber-300/20 bg-amber-300/[0.04] p-4">
        <p className="text-[11.5px] font-semibold text-amber-200">What this desk has not proven</p>
        <p className="mt-1 text-[11px] leading-relaxed text-amber-200/75">
          A modelled clearance over the quoted break-even is a disagreement with Deriv, not free money. The Touch model
          assumes continuous monitoring of a walk that Deriv samples every couple of seconds, so its touch probability
          is optimistic by a small but unmeasured amount. Until the ledger above covers enough settled legs for the
          pessimistic end of its interval to beat break-even, every qualified barrier here is a hypothesis. Nothing on
          this page claims an edge.
        </p>
      </div>
    </div>
  );
}

function LegRow({ leg }: { leg: TouchTradeView }) {
  const tone =
    leg.status === "won"
      ? "text-emerald-300"
      : leg.status === "lost"
        ? "text-rose-300"
        : leg.status === "failed"
          ? "text-amber-200"
          : "text-slate-300";
  return (
    <tr className="border-t border-white/6">
      <td className="px-3 py-2 text-slate-300">
        {leg.symbol}
        <span className="ml-1 text-slate-500">· {leg.mode}</span>
      </td>
      <td className={`px-3 py-2 font-semibold ${leg.contractType === "ONETOUCH" ? "text-emerald-300" : "text-sky-300"}`}>
        {leg.contractType === "ONETOUCH" ? "Touch" : "No Touch"}
      </td>
      <td className="px-3 py-2 font-mono text-slate-300">{leg.barrier?.toFixed(2) ?? "—"}</td>
      <td className="px-3 py-2 font-mono text-slate-400">
        {leg.barrierDistancePct === null ? "—" : `${leg.barrierDistancePct.toFixed(3)}%`}
      </td>
      <td className="px-3 py-2 font-mono text-slate-400">{pct(leg.modelledProbability)}</td>
      <td className="px-3 py-2 font-mono text-slate-300">{money(leg.stake)}</td>
      <td className={`px-3 py-2 font-mono font-semibold ${leg.profit === null ? "text-slate-500" : leg.profit >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
        {/* A leg Deriv refused has no profit and is not open. Saying "open" for
            both made rejected orders look like live trades in the P&L column —
            the desk showed a wall of "open" for orders that never existed. */}
        {leg.status === "failed" || leg.status === "skipped"
          ? "—"
          : leg.profit === null
            ? "open"
            : `${leg.profit >= 0 ? "+" : ""}${money(leg.profit)}`}
      </td>
      <td className={`px-3 py-2 ${tone}`}>
        {leg.status}
        {leg.error && (
          <span className="block truncate text-[10px] text-amber-200/70" title={leg.error}>
            {leg.error.slice(0, 48)}
          </span>
        )}
      </td>
    </tr>
  );
}

function LedgerTable({ rows }: { rows: TouchLedgerRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="p-6 text-center">
        <p className="text-[12.5px] font-semibold text-white">No settled legs yet</p>
        <p className="mx-auto mt-1 max-w-[420px] text-[11px] leading-relaxed text-slate-500">
          The ledger is empty, so nothing can be said about whether this strategy works. It fills as paper and funded
          legs settle, and it reports a confidence interval rather than a win rate — a 100% win rate over 2 legs is not
          evidence of anything.
        </p>
      </div>
    );
  }
  return (
    <div className="p-3">
      <table className="w-full min-w-[680px] border-collapse text-left text-[11.5px]">
        <thead>
          <tr className="text-[9.5px] uppercase tracking-[0.09em] text-slate-500">
            <th className="px-2 py-2 font-semibold">Bucket</th>
            <th className="px-2 py-2 font-semibold">Settled</th>
            <th className="px-2 py-2 font-semibold">Win rate</th>
            <th className="px-2 py-2 font-semibold">95% interval</th>
            <th className="px-2 py-2 font-semibold">Break-even</th>
            <th className="px-2 py-2 font-semibold">Model said</th>
            <th className="px-2 pb-2 font-semibold">Verdict</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr className="border-t border-white/6" key={`${row.symbol}-${row.contractType}`}>
              <td className="px-2 py-2 font-semibold text-white">
                {row.symbol}
                <span className="ml-1 font-normal text-slate-500">
                  {row.contractType === "ONETOUCH" ? "Touch" : "No Touch"}
                </span>
              </td>
              <td className="px-2 py-2 font-mono text-slate-300">{row.settled}</td>
              <td className="px-2 py-2 font-mono text-slate-200">{pct(row.winRate)}</td>
              <td className="px-2 py-2 font-mono text-slate-400">
                {pct(row.interval.low)} – {pct(row.interval.high)}
              </td>
              <td className="px-2 py-2 font-mono text-slate-400">{pct(row.breakEven)}</td>
              <td className="px-2 py-2 font-mono text-slate-400">
                {pct(row.averageModelled)}
                {row.modelError !== null && (
                  <span className={`ml-1 text-[10px] ${row.modelError > 0.05 ? "text-amber-300" : "text-slate-600"}`}>
                    ({row.modelError > 0 ? "+" : ""}
                    {(row.modelError * 100).toFixed(1)}pp)
                  </span>
                )}
              </td>
              <td className="px-2 py-2">
                <span className={`rounded border px-1.5 py-0.5 text-[9.5px] font-semibold uppercase ${verdictPill(row.verdict)}`}>
                  {row.verdict}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 px-1 text-[10.5px] leading-relaxed text-slate-500">
        <strong className="text-slate-400">Model said</strong> is the average probability the engine claimed before each
        leg, and the bracketed figure is how far that exceeded what actually happened. A persistent positive value is the
        documented Touch bias showing up in the data, not a bug in the ledger.
      </p>
    </div>
  );
}

function SelectAccount({
  accounts,
  value,
  onChange,
}: {
  accounts: TouchDeskState["accounts"];
  value: number | null;
  onChange: (id: number) => void;
}) {
  if (accounts.length === 0) {
    return (
      <div className="rounded-xl border border-amber-300/25 bg-amber-300/[0.05] p-3">
        <p className="text-[11.5px] font-semibold text-amber-200">No Deriv account connected</p>
        <p className="mt-0.5 text-[10px] leading-relaxed text-amber-200/70">
          Paper mode works without one. Connect a token or sign in with Deriv on the{" "}
          <Link href="/dashboard" className="underline underline-offset-2">
            terminal
          </Link>{" "}
          to fund this desk.
        </p>
      </div>
    );
  }
  return (
    <label>
      <span className="field-label">Trading account</span>
      <select
        className="field"
        value={value ?? ""}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.loginId} · {account.accountType} · {account.balance.toFixed(2)} {account.currency}
          </option>
        ))}
      </select>
    </label>
  );
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) {
    return <div className="mt-2 h-8 rounded-lg border border-white/6 bg-black/25" />;
  }
  const min = Math.min(...values, 0);
  const max = Math.max(...values, 0);
  const span = max - min || 1;
  const w = 260;
  const h = 34;
  const points = values
    .map((v, i) => `${(i / (values.length - 1)) * w},${h - ((v - min) / span) * h}`)
    .join(" ");
  const positive = values[values.length - 1] >= 0;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="mt-2 h-8 w-full" preserveAspectRatio="none" aria-hidden>
      <polyline
        points={points}
        fill="none"
        stroke={positive ? "#34d399" : "#fb7185"}
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}
