"use client";

import { useCallback, useEffect, useState } from "react";
import { StrategySwitcher } from "@/components/strategy-switcher";
import { DurationField, MicroStat, Rail, StatCard, ToggleRow } from "@/components/desk-widgets";
import { useInstruments } from "@/lib/use-instruments";
import type { OverUnderDesk as DeskState } from "@/lib/over-under";

/**
 * The Over/Under desk.
 *
 * Same shape as the other two desks on purpose: a strategy you cannot watch run
 * is not running, it is a calculator. Three tabs — the bot, the ladder it is
 * climbing, and what it has settled — because those are three different
 * questions and a single panel answers only one of them at a time.
 *
 * The measurement card is the one part that is always honest: it shows the
 * digit distribution that was counted, the probability that follows from it,
 * and the price the venue is charging, side by side. When they do not clear,
 * the gate's own reason is rendered verbatim rather than a generic "waiting".
 */

type DeskTab = "bot" | "ladder" | "ledger";

type Measurement = {
  ok: boolean;
  error?: string;
  samples: number;
  decimals: number;
  counts: number[];
  probability: number | null;
  breakEven: number | null;
  clearance: number | null;
  payoutRate: number | null;
  longcode: string | null;
  uniformProbability: number | null;
};

const TABS: Array<{ key: DeskTab; label: string }> = [
  { key: "bot", label: "Bot" },
  { key: "ladder", label: "Ladder" },
  { key: "ledger", label: "Ledger" },
];

const pct = (value: number | null, digits = 1): string =>
  value === null ? "—" : `${(value * 100).toFixed(digits)}%`;

const money = (value: number): string => `${value < 0 ? "−" : ""}$${Math.abs(value).toFixed(2)}`;

export function OverUnderDesk({ initial }: { initial: DeskState }) {
  const [desk, setDesk] = useState<DeskState>(initial);
  const [measurement, setMeasurement] = useState<Measurement | null>(null);
  const [tab, setTab] = useState<DeskTab>("bot");
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: "ok" | "bad"; text: string } | null>(null);

  const { config, state } = desk;
  // The instrument list comes from `/api/symbols` (live discovery) rather than
  // the bundled constant — same reason as the other two desks: the browser's
  // copy of the catalogue is frozen at whatever shipped.
  const { instruments } = useInstruments();
  const running = state.running;

  /**
   * Demo and live are start modes here, exactly as they are on the Rise/Fall
   * and Touch desks. This button used to hardcode `mode: "paper"`, which meant a
   * connected VRTC token sat in the rail below and there was no control that
   * ever offered it to the engine — not a default, a decision the operator was
   * never given.
   */
  type EngineMode = "paper" | "demo" | "live";
  const engineMode = (state.engineMode as EngineMode) || "paper";
  const [startMode, setStartMode] = useState<EngineMode>(
    engineMode === "demo" || engineMode === "live" ? engineMode : "demo",
  );
  // Once running the selector follows the engine, so it always shows what is
  // actually executing rather than what was last clicked.
  const shownMode: EngineMode = running ? engineMode : startMode;

  const activeAccount = desk.accounts.find((account) => account.id === desk.activeAccountId) ?? null;
  const hasDemo = desk.accounts.some((account) => account.accountType === "demo" && account.status === "connected");
  const hasLive = desk.accounts.some((account) => account.accountType !== "demo" && account.status === "connected");

  /**
   * The account the selected mode will actually trade — the same resolution
   * the engine performs. Picking Demo while a real account happens to be the
   * configured one still trades the demo token if it is linked, so "ready"
   * means a matching token exists somewhere in the rail, not that the
   * configured one happens to agree. Reading the configured account alone
   * produced a refusal banner over a perfectly usable VRTC token.
   */
  const accountForMode =
    startMode === "paper"
      ? null
      : (desk.accounts.find(
          (account) =>
            account.status === "connected" &&
            (startMode === "demo" ? account.accountType === "demo" : account.accountType !== "demo"),
        ) ?? null);
  // Checked here so the button is disabled with a reason, rather than sending a
  // start the gate will refuse a cycle later — a refusal the operator would
  // only see after the engine had already begun running.
  const accountReady = startMode === "paper" || accountForMode !== null;
  const decision = (state.lastDecision ?? null) as { gate?: string; gateAllowed?: boolean } | null;

  const call = useCallback(async (action: string, extra: Record<string, unknown> = {}) => {
    setBusy(action);
    try {
      const res = await fetch("/api/over-under", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, ...extra }),
      });
      const json = (await res.json()) as { ok?: boolean; desk?: DeskState; error?: string };
      if (json.desk) setDesk(json.desk);
      if (!json.ok) {
        setToast({ kind: "bad", text: json.error ?? "The command failed" });
        return false;
      }
      setToast({ kind: "ok", text: `${action} ✓` });
      return true;
    } catch {
      setToast({ kind: "bad", text: "The desk could not be reached" });
      return false;
    } finally {
      setBusy(null);
      window.setTimeout(() => setToast(null), 2600);
    }
  }, []);

  const setConfig = useCallback(
    (patch: Record<string, unknown>) => {
      void call("config", patch);
    },
    [call],
  );

  const measure = useCallback(async () => {
    setBusy("measure");
    try {
      const res = await fetch(`/api/over-under?measure=1&tick=0`, { cache: "no-store" });
      const json = (await res.json()) as { ok?: boolean; desk?: DeskState; measurement?: Measurement; error?: string };
      if (json.desk) setDesk(json.desk);
      if (json.measurement) setMeasurement(json.measurement);
      if (!json.ok) setToast({ kind: "bad", text: json.error ?? "Could not measure" });
    } catch {
      setToast({ kind: "bad", text: "Could not measure — the tape or the gateway is unreachable" });
    } finally {
      setBusy(null);
      window.setTimeout(() => setToast(null), 2600);
    }
  }, []);

  // Poll while the desk is open — and let that poll DRIVE the engine.
  //
  // This used to send `?tick=0`, which is the route's own flag for "read only,
  // skip the auto-cycle". On a hosted serverless host nothing else advances the
  // bot: Vercel's Hobby plan allows one cron a day, useless against a 5-tick
  // contract, so while the desk is open the desk IS the scheduler — the same
  // rule the Touch desk follows. With `tick=0` the engine started, showed
  // running, and never executed a single trade; the only way to step it was the
  // manual "Step once" button. The 15s cadence is safe because the cycle has
  // its own cooldown gate server-side, so polling faster cannot compound.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch(`/api/over-under`, { cache: "no-store" });
        const json = (await res.json()) as { desk?: DeskState };
        if (!cancelled && json.desk) setDesk(json.desk);
      } catch {
        /* a missed poll is not an error worth surfacing over the desk */
      }
    };
    // 5s, matching the Rise/Fall console. Faster than the Touch desk's 8s
    // because this cycle is cheap when it is not trading: during cooldown it
    // reads the clock and returns without opening a socket, and outside it two
    // requests share one handshake. The server-side staleness guard is what
    // makes a quicker poll safe — it stops two overlapping requests from
    // running a cycle at once, which a 15s interval simply never exposed.
    const id = window.setInterval(() => void tick(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, []);

  const gateAllowed = decision?.gateAllowed === true;
  const clearance = measurement?.clearance ?? null;

  return (
    <div className="flex flex-col gap-4">
      <StrategySwitcher activeId="over-under" />

      {toast && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-[12px] ${
            toast.kind === "ok"
              ? "border-rise/35 bg-[#0c1a16]/95 text-emerald-200"
              : "border-fall/35 bg-[#1a0f12]/95 text-rose-200"
          }`}
        >
          {toast.text}
        </div>
      )}

      {/* Status strip */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Bot"
          value={running ? "RUNNING" : "STOPPED"}
          sub={state.stopReason ?? (running ? `mode ${state.engineMode}` : "press start to arm the ladder")}
          tone={running ? "text-rise" : "text-slate-400"}
          dot={running}
        />
        <StatCard
          label="Rung"
          value={`${state.entry} / ${config.entries}`}
          sub={`next stake ${money(desk.nextStake)} · ${state.runsCompleted} runs done`}
        />
        <StatCard
          label="Session P&L"
          value={money(state.sessionPnl)}
          sub={`${state.tradesCount} trades · ${state.failedAttempts}/${config.maxFailedAttempts} attempts used`}
          tone={state.sessionPnl >= 0 ? "text-rise" : "text-fall"}
        />
        <StatCard
          label="Worst case"
          value={money(desk.worstCase)}
          sub="a loss costs the principal at any rung"
          tone="text-slate-300"
        />
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/8 bg-ink-850/60 p-1.5">
        {TABS.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`rounded-xl px-3.5 py-1.5 text-[11.5px] font-semibold transition ${
              tab === key ? "bg-white/6 text-white" : "text-slate-500 hover:text-slate-200"
            }`}
          >
            {label}
          </button>
        ))}
        <span className="ml-auto px-2 text-[10.5px] text-slate-500">
          {config.contractType === "DIGITUNDER" ? "Digit under" : "Digit over"} {config.barrier} ·{" "}
          {config.symbol}
        </span>
      </div>

      {tab === "bot" && (
        <div className="grid gap-4 lg:grid-cols-[1.1fr_1fr]">
          {/* Controls */}
          <section className="card p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Controls</h3>
              <span
                className={`pill ${running ? "pill-lime" : ""}`}
              >
                {running ? "live cycle" : "idle"}
              </span>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2">
              <label>
                <span className="field-label">Start mode</span>
                <select
                  value={shownMode}
                  onChange={(event) => setStartMode(event.target.value as EngineMode)}
                  disabled={running}
                  className="field !py-1.5"
                  aria-label="Start mode"
                >
                  <option value="paper">Paper · no token</option>
                  <option value="demo" disabled={!hasDemo}>
                    Demo · {hasDemo ? "VRTC token" : "connect"}
                  </option>
                  <option value="live" disabled={!hasLive}>
                    Live · real money
                  </option>
                </select>
              </label>
              <label>
                <span className="field-label">Account for this mode</span>
                <div className="field mono flex items-center !py-1.5 text-[11.5px]">
                  {accountForMode ? (
                    <span className="truncate">
                      {accountForMode.accountType} · {accountForMode.loginId}
                    </span>
                  ) : activeAccount ? (
                    <span className="truncate text-slate-500">
                      {activeAccount.accountType} · {activeAccount.loginId} — no {startMode} match
                    </span>
                  ) : (
                    <span className="text-slate-500">none connected</span>
                  )}
                </div>
              </label>
            </div>

            {startMode !== "paper" && !accountReady && (
              <p className="mt-1.5 text-[10.5px] leading-relaxed text-amber-300/90">
                {desk.accounts.length === 0 ? (
                  <>
                    No Deriv account linked yet. Add a token on the{" "}
                    <a href="/dashboard" className="underline hover:text-amber-200">
                      terminal
                    </a>{" "}
                    — demo (VRTC) and real accounts are both accepted, then come back and start.
                  </>
                ) : (
                  <>
                    No {startMode === "demo" ? "demo (VRTC)" : "real"} account is linked. The engine refuses
                    to start rather than spend the wrong one — link that token on the{" "}
                    <a href="/dashboard" className="underline hover:text-amber-200">
                      terminal
                    </a>
                    .
                  </>
                )}
              </p>
            )}

            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy !== null || running || (startMode !== "paper" && !accountReady)}
                onClick={() => void call("start", { mode: startMode })}
                className="btn btn-primary !py-1.5 text-[11.5px] disabled:opacity-40"
              >
                Start {shownMode} engine
              </button>
              <button
                type="button"
                disabled={busy !== null || !running}
                onClick={() => void call("stop")}
                className="btn !py-1.5 text-[11.5px] disabled:opacity-40"
              >
                Stop
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void call("cycle")}
                className="btn !py-1.5 text-[11.5px] disabled:opacity-40"
                title="Step the ladder once now"
              >
                Step once
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void call("reset")}
                className="btn !py-1.5 text-[11.5px] disabled:opacity-40"
              >
                Reset
              </button>
            </div>

            {/*
              Deriv's own order inputs, named the way its `proposal` message
              names them. Every control here maps one-to-one onto a field the
              gateway receives — change one and the payload changes with it —
              and nothing the venue does not take appears in this block.
            */}
            <div className="mt-4">
              <p className="text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                Order · what gets sent to Deriv
              </p>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                <label className="block sm:col-span-2">
                  <span className="field-label">underlying_symbol</span>
                  <select
                    value={config.symbol}
                    onChange={(e) => setConfig({ symbol: e.target.value })}
                    disabled={busy !== null}
                    className="field !py-1.5"
                    aria-label="Instrument"
                  >
                    {instruments.map(({ symbol, name }) => (
                      <option key={symbol} value={symbol}>
                        {symbol} · {name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="field-label">contract_type</span>
                  <select
                    value={config.contractType}
                    onChange={(e) => setConfig({ contractType: e.target.value })}
                    className="field !py-1.5"
                    aria-label="Contract type"
                  >
                    <option value="DIGITOVER">DIGITOVER — digit lands above</option>
                    <option value="DIGITUNDER">DIGITUNDER — digit lands below</option>
                  </select>
                </label>

                <label className="block">
                  <span className="field-label">
                    barrier · digit {config.contractType === "DIGITOVER" ? "0–8" : "1–9"}
                  </span>
                  <input
                    type="number"
                    min={config.contractType === "DIGITOVER" ? 0 : 1}
                    max={config.contractType === "DIGITOVER" ? 8 : 9}
                    step={1}
                    value={config.barrier}
                    onChange={(e) => setConfig({ barrier: Number(e.target.value) })}
                    className="field mono !py-1.5"
                  />
                </label>

                <label className="block">
                  <span className="field-label">amount · stake (USD)</span>
                  <input
                    type="number"
                    min={0.35}
                    step={0.25}
                    value={config.principal}
                    onChange={(e) => setConfig({ principal: Number(e.target.value) })}
                    className="field mono !py-1.5"
                  />
                </label>

                <DurationField
                  duration={config.duration}
                  durationUnit={config.durationUnit}
                  onChange={(patch) => setConfig(patch)}
                  label="duration + duration_unit"
                />
              </div>
              <p className="mt-1.5 text-[10.5px] leading-relaxed text-slate-500">
                Sent as <span className="mono text-slate-400">basis: &quot;stake&quot;</span> with{" "}
                <span className="mono text-slate-400">proposal: 1</span>; the currency comes from the connected
                account. The stake is the ladder&apos;s rung-1 principal — the first entry of every run.
              </p>
            </div>

            {/*
              Everything below is the bot's, not the venue's. Split out so the
              two can never be mistaken for each other: the block above is what
              Deriv receives, this one is what decides whether it is sent.
            */}
            <div className="mt-4">
              <p className="text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                Ladder &amp; rails · what decides whether to send it
              </p>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="field-label">Entries per run</span>
                  <input
                    type="number"
                    min={1}
                    max={40}
                    step={1}
                    value={config.entries}
                    onChange={(e) => setConfig({ entries: Number(e.target.value) })}
                    className="field mono !py-1.5"
                  />
                </label>
                <label className="block">
                  <span className="field-label">Failed attempts before stop</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    step={1}
                    value={config.maxFailedAttempts}
                    onChange={(e) => setConfig({ maxFailedAttempts: Number(e.target.value) })}
                    className="field mono !py-1.5"
                  />
                </label>
                <label className="block">
                  <span className="field-label">Min clearance (pts)</span>
                  <input
                    type="number"
                    min={0}
                    max={0.5}
                    step={0.005}
                    value={config.minClearance}
                    onChange={(e) => setConfig({ minClearance: Number(e.target.value) })}
                    className="field mono !py-1.5"
                  />
                </label>
                <label className="block">
                  <span className="field-label">Min win probability</span>
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    value={config.minWinProbability}
                    onChange={(e) => setConfig({ minWinProbability: Number(e.target.value) })}
                    className="field mono !py-1.5"
                  />
                </label>
              </div>
            </div>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <ToggleRow
                label="Auto-trade"
                hint="Place a contract whenever the gate clears"
                checked={config.autoTrade}
                onChange={(next) => setConfig({ autoTrade: next })}
              />
              <ToggleRow
                label="Money stops"
                hint={
                  config.stopLoss > 0 || config.takeProfit > 0
                    ? `stop ${money(config.stopLoss)} · target ${money(config.takeProfit)}`
                    : "off — no stop loss or take profit"
                }
                checked={config.stopLoss > 0 || config.takeProfit > 0}
                onChange={(next) => setConfig({ stopLoss: next ? 10 : 0, takeProfit: next ? 20 : 0 })}
              />
            </div>
          </section>

          {/* Measurement */}
          <section className="card p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Measurement</h3>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void measure()}
                className="btn !py-1.5 text-[11.5px] disabled:opacity-40"
              >
                {busy === "measure" ? "Measuring…" : "Measure now"}
              </button>
            </div>

            {!measurement ? (
              <p className="mt-3 text-[11.5px] leading-relaxed text-slate-500">
                Nothing measured yet. The gate needs two numbers before it can price anything: how often the
                digit actually clears the barrier on this tape, and what the venue charges for being right.
                Press <span className="text-slate-300">Measure now</span> to collect both — it quotes the
                contract without buying it.
              </p>
            ) : (
              <div className="mt-3 flex flex-col gap-3">
                <div className="grid gap-2 sm:grid-cols-3">
                  <MicroStat label="Measured" value={pct(measurement.probability)} />
                  <MicroStat label="Break-even" value={pct(measurement.breakEven)} />
                  <MicroStat
                    label="Clearance"
                    value={clearance === null ? "—" : `${clearance >= 0 ? "+" : ""}${(clearance * 100).toFixed(1)} pts`}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <Rail
                    label="Probability vs break-even"
                    value={`${pct(measurement.probability)} of ${pct(measurement.breakEven)}`}
                    progress={
                      measurement.probability !== null && measurement.breakEven
                        ? (measurement.probability / Math.max(measurement.breakEven, 0.01)) * 100
                        : 0
                    }
                    tone={gateAllowed ? "lime" : "fall"}
                  />
                </div>

                {/* The digit distribution, so the probability can be checked by eye. */}
                <div>
                  <p className="text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                    Last-digit counts · {measurement.samples} ticks · {measurement.decimals}dp
                  </p>
                  <div className="mt-1.5 grid grid-cols-10 gap-1">
                    {measurement.counts.map((count, digit) => {
                      const clears =
                        config.contractType === "DIGITOVER"
                          ? digit > config.barrier
                          : digit < config.barrier;
                      return (
                        <div
                          key={digit}
                          className={`rounded-md border px-1 py-1.5 text-center ${
                            clears
                              ? "border-lime/35 bg-lime/[0.07]"
                              : "border-white/8 bg-white/[0.02]"
                          }`}
                        >
                          <p className="mono text-[11px] font-semibold text-white">{digit}</p>
                          <p className="mono text-[9.5px] text-slate-500">{count}</p>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="rounded-lg border border-white/8 bg-black/25 px-3 py-2">
                  <p className="text-[10.5px] leading-relaxed text-slate-400">
                    {measurement.longcode ?? "No longcode returned."}
                  </p>
                  <p className="mt-1 text-[10.5px] text-slate-500">
                    Uniform baseline for this barrier: {pct(measurement.uniformProbability)} ·{" "}
                    {measurement.payoutRate !== null
                      ? `payout +${(measurement.payoutRate * 100).toFixed(0)}%`
                      : "payout not quoted"}
                  </p>
                </div>

                {!measurement.ok && measurement.error && (
                  <p className="text-[11px] text-rose-300">{measurement.error}</p>
                )}
              </div>
            )}

            {/* The gate's own verdict, verbatim */}
            <div
              className={`mt-3 rounded-xl border px-3 py-2.5 text-[11.5px] ${
                gateAllowed
                  ? "border-lime/35 bg-lime/[0.06] text-lime"
                  : "border-white/10 bg-black/25 text-slate-400"
              }`}
            >
              <span className="font-semibold">{gateAllowed ? "Gate clear — " : "Gate refused — "}</span>
              {decision?.gate ?? "no cycle has run yet"}
            </div>

            {/*
              An order that failed was recorded in `lastError` and then never
              shown anywhere — the desk sat looking idle while the engine had
              already explained why, and "not executing trades" had no visible
              cause. Both other desks surface this; this one does too.
            */}
            {state.lastError && (
              <div className="mt-2 rounded-xl border border-rose-400/30 bg-rose-500/[0.07] px-3 py-2.5 text-[11.5px] leading-relaxed text-rose-200">
                <span className="font-semibold">Last order error — </span>
                {state.lastError}
              </div>
            )}
          </section>
        </div>
      )}

      {tab === "ladder" && (
        <section className="card p-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">Compounding ladder</h3>
              <p className="mt-1 max-w-2xl text-[11.5px] leading-relaxed text-slate-400">
                Stake at rung 1 is the principal, and each next rung stakes the principal plus what the run has
                banked — so a loss at any rung costs exactly the principal, never the grown stake. A completed
                run pays out and the next one starts again at the principal.
              </p>
            </div>
            <div className="flex gap-2">
              <MicroStat label="Worst case" value={money(desk.worstCase)} />
              <MicroStat label="Loss at this rung" value={money(desk.lossCost)} />
            </div>
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-[11.5px]">
              <thead>
                <tr className="border-b border-white/8 text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                  <th className="py-2 pr-3">Rung</th>
                  <th className="py-2 pr-3">Stake</th>
                  <th className="py-2 pr-3">Profit if won</th>
                  <th className="py-2 pr-3">Cumulative</th>
                  <th className="py-2">State</th>
                </tr>
              </thead>
              <tbody>
                {desk.projection.map((rung) => {
                  const isNext = running && rung.entry === state.entry;
                  const isPast = running && rung.entry < state.entry;
                  return (
                    <tr
                      key={rung.entry}
                      className={`border-b border-white/5 ${isNext ? "bg-lime/[0.05]" : ""}`}
                    >
                      <td className="py-2 pr-3 mono text-slate-300">{rung.entry}</td>
                      <td className="py-2 pr-3 mono text-white">{money(rung.stake)}</td>
                      <td className="py-2 pr-3 mono text-rise">+{money(rung.profit)}</td>
                      <td className="py-2 pr-3 mono text-slate-400">{money(rung.cumulativeProfit)}</td>
                      <td className="py-2 text-[10.5px]">
                        {isNext ? (
                          <span className="text-lime">← next</span>
                        ) : isPast ? (
                          <span className="text-slate-600">won</span>
                        ) : (
                          <span className="text-slate-600">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="mt-3 grid gap-2 sm:grid-cols-3">
            <MicroStat label="Attempts used" value={`${state.failedAttempts} / ${config.maxFailedAttempts}`} />
            <MicroStat label="Runs completed" value={String(state.runsCompleted)} />
            <MicroStat label="Banked this run" value={money(state.earned)} />
          </div>
        </section>
      )}

      {tab === "ledger" && (
        <section className="card p-4">
          <h3 className="text-sm font-semibold text-white">Recent Over/Under contracts</h3>
          {desk.recent.length === 0 ? (
            <p className="mt-3 text-[11.5px] text-slate-500">
              Nothing settled yet. Every contract this bot opens lands here with its stake, barrier and
              outcome, so the win rate can be read against the break-even the payout implied rather than
              against 50%.
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-[11.5px]">
                <thead>
                  <tr className="border-b border-white/8 text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                    <th className="py-2 pr-3">Contract</th>
                    <th className="py-2 pr-3">Symbol</th>
                    <th className="py-2 pr-3">Barrier</th>
                    <th className="py-2 pr-3">Stake</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2">P&amp;L</th>
                  </tr>
                </thead>
                <tbody>
                  {desk.recent.map((row) => (
                    <tr key={row.id} className="border-b border-white/5">
                      <td className="py-2 pr-3 mono text-slate-300">
                        {row.contractType === "DIGITUNDER" ? "Under" : "Over"}
                      </td>
                      <td className="py-2 pr-3 text-slate-400">{row.symbol}</td>
                      <td className="py-2 pr-3 mono text-white">{row.barrier ?? "—"}</td>
                      <td className="py-2 pr-3 mono text-slate-300">{money(row.stake)}</td>
                      <td className="py-2 pr-3">
                        <span
                          className={
                            row.status === "won"
                              ? "text-rise"
                              : row.status === "lost"
                                ? "text-fall"
                                : "text-slate-500"
                          }
                        >
                          {row.status}
                        </span>
                      </td>
                      <td className="py-2 mono text-slate-300">
                        {row.profit === null ? "—" : money(row.profit)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
