"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ExpectancyLedger } from "@/components/expectancy-ledger";
import { useLiveSymbol } from "@/lib/deriv-stream";
import type { Analysis, Tick } from "@/lib/analysis";
import { MARKETS } from "@/lib/analysis";
import type { BacktestResult, BotState, ConfigDTO, OAuthStatusDTO } from "@/lib/types";
import { durationLimits } from "@/lib/deriv-proposal";
import { useInstruments } from "@/lib/use-instruments";
import { EquityCurve, Gauge, Meter, PriceChart } from "@/components/charts";
import { SignalCard } from "@/components/signal-card";
import { MicroStat, Rail, StatCard, ToggleRow } from "@/components/desk-widgets";

type FeedHealthView = {
  status: "idle" | "connecting" | "live" | "reconnecting" | "offline" | "blocked";
  buffered: number;
  ticksReceived: number;
  tickIntervalMs: number | null;
  reconnects: number;
  lastMessageAt: string | null;
  error: string | null;
  /** "market" = this server holds the Deriv socket; "relayed" = a browser relays real ticks. */
  dataPath?: "market" | "relayed" | "starting" | "offline";
  source?: "server" | "browser-relay";
};

type MarketResponse = {
  ok: boolean;
  analysis?: Analysis;
  source?: string;
  feedError?: string | null;
  feed?: FeedHealthView;
  ticks?: Tick[];
  error?: string;
};

/** Live = genuine Deriv ticks are arriving, by either real path. */
function feedIsLive(feed: FeedHealthView | null): boolean {
  return feed?.dataPath === "market" || feed?.dataPath === "relayed";
}

/**
 * Human label for the Deriv stream. It names the path rather than hiding it:
 * our own socket ("market") or a browser relaying real ticks ("relayed").
 */
function feedStatusLabel(feed: FeedHealthView | null): string {
  if (feedIsLive(feed)) {
    const cadence = feed?.tickIntervalMs ? ` · ${(feed.tickIntervalMs / 1000).toFixed(1)}s` : "";
    const path = feed?.dataPath === "relayed" ? " · relayed by browser" : "";
    return `Live Deriv feed${cadence}${path}`;
  }
  if (feed?.status === "connecting" || feed?.dataPath === "starting") return "Connecting…";
  if (feed?.status === "reconnecting") return "Reconnecting…";
  if (feed?.status === "offline" || feed?.dataPath === "offline") return "Feed offline";
  return "Deriv feed";
}

type Toast = { kind: "ok" | "err"; text: string; detail?: string } | null;

const currency = (value: number | null | undefined, digits = 2) =>
  `$${(value ?? 0).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;

const spot = (value: number | null | undefined) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { maximumFractionDigits: value < 10 ? 4 : 2 });
};

function statusPill(status: string) {
  const map: Record<string, string> = {
    won: "pill pill-rise",
    lost: "pill pill-fall",
    open: "pill pill-lime",
    pending: "pill !text-amber-200 !border-amber-300/30 !bg-amber-300/10",
    failed: "pill pill-fall",
    void: "pill",
  };
  return map[status] ?? "pill";
}

export function BotConsole({ initialState }: { initialState: BotState }) {
  const [state, setState] = useState<BotState>(initialState);
  const [oauth, setOauth] = useState<OAuthStatusDTO | null>(null);
  const [viewSymbol, setViewSymbol] = useState<string>(initialState.config.symbol);
  const [tab, setTab] = useState<"signals" | "positions" | "activity" | "backtest">("signals");
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [form, setForm] = useState<Partial<ConfigDTO>>({});
  const [startMode, setStartMode] = useState<"paper" | "demo" | "live">(initialState.runtime.engineMode === "paper" ? "paper" : "paper");
  const [token, setToken] = useState("");
  const [armText, setArmText] = useState("");
  const [autoSaved, setAutoSaved] = useState<number | null>(null);
  const [backtest, setBacktest] = useState<BacktestResult | null>(null);
  const { instruments } = useInstruments();

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/bot", { cache: "no-store" });
      const json = (await response.json()) as { ok: boolean; state?: BotState };
      if (json.ok && json.state) setState(json.state);
    } catch {
      /* keep last good state */
    }
  }, []);

  useEffect(() => {
    const kickoff = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), 5_000);
    return () => {
      clearTimeout(kickoff);
      clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4_500);
    return () => clearTimeout(timer);
  }, [toast]);

  const call = useCallback(
    async (action: string, payload: Record<string, unknown> = {}) => {
      setBusy(action);
      try {
        const response = await fetch("/api/bot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...payload }),
        });
        const json = (await response.json()) as {
          ok: boolean;
          message?: string;
          error?: string;
          state?: BotState;
          oauth?: OAuthStatusDTO | null;
        };
        if (json.state) setState(json.state);
        if (json.oauth) setOauth(json.oauth);
        if (json.ok) {
          setToast({ kind: "ok", text: json.message ?? "Done" });
        } else {
          // Deriv's own explanation usually spans a paragraph; keep the first
          // line as the headline and the rest as readable detail.
          const message = json.error ?? "Action failed";
          const [headline, ...rest] = message.split("\n");
          setToast({ kind: "err", text: headline, detail: rest.join("\n").trim() || undefined });
        }
        return json.ok;
      } catch {
        setToast({ kind: "err", text: "Network error — could not reach the engine" });
        return false;
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  // The OAuth callback lands back here with ?oauth=connected|error. Report what
  // happened, then strip the flag so a refresh does not replay the message.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("oauth");
    if (!result) return;
    const reason = params.get("reason");
    const lifetime = params.get("expires");
    // Deferred like the refresh kickoff above: state updates belong outside the
    // synchronous effect body.
    setTimeout(() => {
      if (result === "connected") {
        setToast({
          kind: "ok",
          text: `Deriv authorisation stored${lifetime && lifetime !== "unknown" ? ` · valid for ${lifetime}` : ""}`,
        });
        void call("connect_oauth");
      } else {
        setToast({ kind: "err", text: "Deriv sign-in did not complete", detail: reason ?? "No reason was returned." });
      }
    }, 0);
    params.delete("oauth");
    params.delete("reason");
    params.delete("expires");
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
    // `call` is stable (useCallback with no deps); run this once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const config = state.config;

  // Live market data comes straight from Deriv in this browser tab, so the
  // tape, chart and verdict keep moving even on a serverless deployment.
  const live = useLiveSymbol(viewSymbol, {
    minClearance: config.minClearance,
    duration: config.duration,
    payoutRate: config.payoutRate,
  });
  const market: Analysis | null = live.analysis ?? null;
  const feedHealth: FeedHealthView = useMemo(
    () => ({
      status: live.status,
      buffered: live.ticks.length,
      ticksReceived: live.ticksReceived,
      tickIntervalMs: live.cadence,
      reconnects: live.reconnects,
      lastMessageAt: live.lastTickEpoch ? new Date(live.lastTickEpoch * 1000).toISOString() : null,
      error: live.error,
    }),
    [live.status, live.ticks.length, live.ticksReceived, live.cadence, live.reconnects, live.lastTickEpoch, live.error],
  );

  const value = <K extends keyof ConfigDTO>(key: K): ConfigDTO[K] =>
    (form[key] !== undefined ? form[key] : config[key]) as ConfigDTO[K];
  const setValue = <K extends keyof ConfigDTO>(key: K, next: ConfigDTO[K]) => setForm((prev) => ({ ...prev, [key]: next }));

  const saveConfig = async (patch?: Partial<ConfigDTO>) => {
    const ok = await call("config", { config: { ...form, ...patch } });
    if (ok) {
      setForm({});
      setAutoSaved(Date.now());
    }
  };

  const changeSymbol = async (symbol: string) => {
    setViewSymbol(symbol);
    setForm((prev) => ({ ...prev, symbol }));
    await call("config", { config: { ...form, symbol } });
  };

  const activeAccount = state.activeAccount;
  const latestSignal = state.signals[0] ?? null;
  const analysisForCard = market;
  const hasDemoAccount = state.accounts.some((account) => account.accountType === "demo");
  // Deriv reports `real`, not `live`, for a funded account — and `demo` for the
  // virtual one. Comparing to "live" matched nothing ever, so this was false even
  // with a real account linked: the Arm button stayed disabled, the Live start
  // mode stayed greyed out, and the page said "Connect a real account" over an
  // account already connected. Anything that is not demo is live money.
  const hasLiveAccount = state.accounts.some(
    (account) => account.accountType !== "demo" || (account as { isVirtual?: boolean }).isVirtual === false,
  );
  const engineRunning = state.runtime.running;
  const openPositions = useMemo(() => state.trades.filter((trade) => trade.status === "open"), [state.trades]);
  const displaySignal = useMemo(() => {
    if (analysisForCard?.actionable) {
      return {
        publicId: latestSignal?.publicId ?? "PREVIEW",
        symbol: analysisForCard.symbol,
        displayName: analysisForCard.displayName,
        contractType: analysisForCard.actionSide,
        confidence: analysisForCard.confidence,
        entrySpot: analysisForCard.price,
        duration: config.duration,
        durationUnit: config.durationUnit,
        entryTime: new Date(analysisForCard.tickEpoch * 1000).toISOString(),
        // Derived from the tick clock, not the render clock, so the render stays pure.
        expiresAt: new Date((analysisForCard.tickEpoch + config.duration * 2) * 1000).toISOString(),
        status: "pending",
        analysis: analysisForCard,
      };
    }
    if (latestSignal) return latestSignal;
    return null;
  }, [analysisForCard, config.duration, config.durationUnit, latestSignal]);

  const stats = state.stats;
  const engineTone = engineRunning ? (state.runtime.engineMode === "live" ? "text-fall" : "text-rise") : "text-slate-400";

  async function runBacktest() {
    setBusy("backtest");
    try {
      const response = await fetch("/api/backtest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: viewSymbol,
          minClearance: Number(value("minClearance")),
          duration: Number(value("duration")),
          payoutRate: Number(value("payoutRate")),
        }),
      });
      const json = (await response.json()) as { ok: boolean; result?: BacktestResult; error?: string };
      if (json.ok && json.result) {
        setBacktest(json.result);
        setToast({ kind: "ok", text: `Backtest complete — ${json.result.trades.length} replayed trades` });
      } else {
        setToast({ kind: "err", text: json.error ?? "Backtest failed" });
      }
    } catch {
      setToast({ kind: "err", text: "Backtest failed" });
    } finally {
      setBusy(null);
    }
  }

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
          {toast.detail && (
            <p className="mt-1.5 whitespace-pre-line text-[11.5px] font-normal leading-relaxed text-rose-200/75">
              {toast.detail}
            </p>
          )}
        </div>
      )}

      {/* header */}
      <div className="flex flex-col gap-4 py-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="pill pill-lime">Trading terminal</span>
            <span className="pill">Deriv Options API v1</span>
            <span
              className={`flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] ${
                feedIsLive(feedHealth)
                  ? "text-emerald-300"
                  : feedHealth?.status === "reconnecting" || feedHealth?.status === "connecting"
                    ? "text-sky-300"
                    : "text-amber-300"
              }`}
              title={
                feedHealth?.error ??
                (feedHealth?.dataPath === "relayed"
                  ? "Ticks are genuine Deriv market data, relayed to the server by a browser"
                  : "Persistent Deriv WebSocket (Options API v1 public gateway)")
              }
            >
              <span
                className={`live-dot h-1.5 w-1.5 rounded-full ${
                  feedIsLive(feedHealth)
                    ? "bg-rise"
                    : feedHealth?.status === "reconnecting" || feedHealth?.status === "connecting"
                      ? "bg-sky-400"
                      : "bg-amber-400"
                }`}
              />
              {feedStatusLabel(feedHealth)}
              {feedHealth && feedHealth.reconnects > 0 && feedIsLive(feedHealth) && (
                <span className="text-slate-500">· {feedHealth.reconnects}re</span>
              )}
            </span>
          </div>
          <h1 className="mt-2 text-[26px] font-bold tracking-tight text-white sm:text-[30px]">Rise / Fall command desk</h1>
          <p className="mt-1 max-w-2xl text-[13px] text-slate-500">
            Six-filter confluence engine, shareable signals and guarded auto-execution across paper, demo and live Deriv accounts.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void call("cycle")} disabled={busy !== null} className="btn btn-ghost !py-2 text-[12.5px]">
            {busy === "cycle" ? "Scanning…" : "Run scan now"}
          </button>
          <button type="button" onClick={() => void refresh()} className="btn btn-ghost !py-2 text-[12.5px]">
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none"><path d="M13 8a5 5 0 1 1-1.5-3.5M13 2v3.2H9.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            Refresh
          </button>
          {engineRunning ? (
            <button type="button" onClick={() => void call("stop")} disabled={busy !== null} className="btn btn-danger !py-2 text-[12.5px]">
              ■ Stop engine
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void call("start", { mode: startMode })}
              disabled={busy !== null}
              className="btn btn-primary !py-2 text-[12.5px]"
            >
              ▶ Start {startMode} engine
            </button>
          )}
        </div>
      </div>

      {(feedHealth.status === "connecting" || feedHealth.status === "reconnecting" || feedHealth.status === "offline") && (
        <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-sky-300/25 bg-sky-300/[0.06] px-4 py-2.5 text-[11.5px] text-sky-200/90">
          <span>
            {feedHealth.status === "connecting"
              ? "Opening the live Deriv WebSocket for this tab…"
              : "Deriv's live feed dropped — reconnecting with backoff. Prices resume automatically."}
          </span>
          {feedHealth.error && <span className="mono text-[10.5px] text-sky-300/70">· {feedHealth.error}</span>}
        </div>
      )}

      {/* stats strip */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <StatCard
          label="Engine"
          value={engineRunning ? "RUNNING" : "IDLE"}
          tone={engineTone}
          sub={`${state.runtime.engineMode.toUpperCase()} · ${config.symbol}`}
          dot
        />
        <StatCard
          label="Session P&L"
          value={`${state.runtime.sessionPnl >= 0 ? "+" : ""}${currency(state.runtime.sessionPnl)}`}
          tone={state.runtime.sessionPnl >= 0 ? "text-emerald-300" : "text-rose-300"}
          sub={`${state.runtime.tradesCount} trades · ${openPositions.length} open`}
        />
        <StatCard
          label="Signal hit rate"
          value={`${stats.winRate}%`}
          tone={stats.winRate >= 52.6 ? "text-lime" : "text-white"}
          sub={`${stats.wins}W / ${stats.losses}L · ${stats.settledSignals} settled`}
        />
        <StatCard
          label="Active account"
          value={activeAccount ? activeAccount.loginId : "PAPER MODE"}
          sub={activeAccount ? `${currency(activeAccount.balance)} · ${activeAccount.accountType}` : "No token connected"}
          tone={activeAccount ? "text-white" : "text-slate-300"}
        />
      </div>

      {/* chart + command */}
      <div className="mt-3 grid gap-3 xl:grid-cols-3">
        <div className="card p-4 sm:p-5 xl:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex -space-x-1">
                {["R_100", "1HZ100V", "R_50", "R_75", "1HZ10V"].map((symbol) => (
                  <button
                    key={symbol}
                    type="button"
                    onClick={() => void changeSymbol(symbol)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                      viewSymbol === symbol
                        ? "border-lime/40 bg-lime/12 text-lime"
                        : "border-white/8 bg-white/[0.03] text-slate-400 hover:text-white"
                    }`}
                  >
                    {MARKETS[symbol]?.short ?? symbol}
                  </button>
                ))}
              </div>
              <select
                value={viewSymbol}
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
                <p className="mono text-[19px] font-semibold leading-tight text-white">{spot(market?.price)}</p>
              </div>
              <div
                className={`rounded-lg px-2 py-1 text-[11px] font-semibold ${
                  (market?.indicators.changePct ?? 0) >= 0 ? "bg-rise/12 text-emerald-300" : "bg-fall/12 text-rose-300"
                }`}
              >
                {(market?.indicators.changePct ?? 0) >= 0 ? "+" : ""}
                {(market?.indicators.changePct ?? 0).toFixed(3)}%
              </div>
            </div>
          </div>
          <div className="mt-3 rounded-xl border border-white/6 bg-black/25 p-2">
            <PriceChart ticks={live.ticks.slice(-240)} analysis={market} height={280} />
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <MicroStat label="Regime" value={market?.regime ?? "—"} />
            <MicroStat label="RSI 14" value={market ? market.indicators.rsi.toFixed(1) : "—"} />
            <MicroStat label="ATR %" value={market ? `${market.indicators.atrPct.toFixed(3)}%` : "—"} />
            <MicroStat label="Momentum" value={market ? `${market.indicators.momentumPct >= 0 ? "+" : ""}${market.indicators.momentumPct.toFixed(3)}%` : "—"} />
          </div>
        </div>

        <div className="card flex flex-col p-4 sm:p-5">
          <div className="flex items-start justify-between">
            <div>
              <p className="section-title">Engine command</p>
              <p className="mt-0.5 text-[11px] text-slate-500">Rails enforced before every order</p>
            </div>
            <span className={`pill ${engineRunning ? "pill-lime" : ""}`}>{engineRunning ? "armed" : "standby"}</span>
          </div>

          <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-white/8 bg-black/25 p-3">
            <Gauge value={market?.confidence ?? 0} size={112} />
            <div className="min-w-0 flex-1">
              <p className="label">Live verdict</p>
              <p className={`text-[17px] font-bold leading-tight ${market?.actionable ? (market.actionSide === "RISE" ? "text-emerald-300" : "text-rose-300") : "text-slate-300"}`}>
                {market?.actionable ? `${market.actionSide} ✓` : "NO TRADE"}
              </p>
              <p className="mt-1 text-[11px] leading-snug text-slate-500">{market?.summary}</p>
              <div className="mt-2 flex items-center gap-2">
                <span className="pill !px-2 !py-0.5 !text-[9px]">
                  gate ≥ +{(Number(config.minClearance) * 100).toFixed(2)} pts
                </span>
                <span className="pill !px-2 !py-0.5 !text-[9px]">{market?.regime ?? "—"}</span>
              </div>
            </div>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <label>
              <span className="field-label">Start mode</span>
              <select value={startMode} onChange={(event) => setStartMode(event.target.value as "paper" | "demo" | "live")} className="field">
                <option value="paper">Paper · no token</option>
                <option value="demo" disabled={!hasDemoAccount}>Demo · {hasDemoAccount ? "token" : "connect"}</option>
                <option value="live" disabled={!hasLiveAccount}>Live · real money</option>
              </select>
            </label>
            <div>
              <span className="field-label">Execution</span>
              <button
                type="button"
                onClick={() => void saveConfig({ autoTrade: !config.autoTrade })}
                className={`field flex items-center justify-between !py-[7px] ${config.autoTrade ? "!border-lime/35" : ""}`}
              >
                <span className={config.autoTrade ? "text-lime" : "text-slate-400"}>{config.autoTrade ? "Auto ON" : "Auto OFF"}</span>
                <span className={`h-3.5 w-6 rounded-full p-0.5 ${config.autoTrade ? "bg-lime/30" : "bg-white/10"}`}>
                  <span className={`block h-2.5 w-2.5 rounded-full transition ${config.autoTrade ? "translate-x-2.5 bg-lime" : "bg-slate-400"}`} />
                </span>
              </button>
            </div>
          </div>

          <div className="mt-3 space-y-2 rounded-xl border border-white/8 bg-black/20 p-3 text-[11.5px]">
            <Rail label="Session trade cap" value={`${state.runtime.tradesCount} / ${config.maxTradesPerSession}`} progress={(state.runtime.tradesCount / config.maxTradesPerSession) * 100} />
            <Rail label="Stop-loss" value={`${currency(Math.min(0, state.runtime.sessionPnl))} / -${currency(config.stopLoss)}`} progress={(Math.abs(Math.min(0, state.runtime.sessionPnl)) / config.stopLoss) * 100} tone="fall" />
            <Rail label="Consecutive losses" value={`${state.runtime.consecutiveLosses} / ${config.maxConsecutiveLosses}`} progress={(state.runtime.consecutiveLosses / config.maxConsecutiveLosses) * 100} tone="fall" />
            <Rail label="Take-profit" value={`${currency(Math.max(0, state.runtime.sessionPnl))} / ${currency(config.takeProfit)}`} progress={(Math.max(0, state.runtime.sessionPnl) / config.takeProfit) * 100} />
          </div>

          <div className="mt-auto flex items-center justify-between gap-2 pt-3">
            <button type="button" onClick={() => void call("reset")} className="text-[11px] text-slate-500 underline-offset-4 hover:text-white hover:underline">
              Reset session counters
            </button>
            <Link href="/strategy" className="text-[11px] text-slate-500 underline-offset-4 hover:text-white hover:underline">
              Read the playbook →
            </Link>
          </div>
          {(state.runtime.stopReason || state.runtime.lastError) && (
            <p className={`mt-2 rounded-lg px-2.5 py-2 text-[11px] ${state.runtime.stopReason ? "bg-amber-300/8 text-amber-200" : "bg-fall/8 text-rose-200"}`}>
              {state.runtime.stopReason ?? state.runtime.lastError}
            </p>
          )}
        </div>
      </div>

      {/* signal + tables */}
      <div className="mt-3 grid gap-3 xl:grid-cols-3">
        <div>
          {displaySignal ? (
            <SignalCard signal={displaySignal} />
          ) : (
            <div className="card grid h-full place-items-center p-8 text-center">
              <div>
                <span className="mx-auto grid h-11 w-11 place-items-center rounded-full border border-white/10 bg-white/5 text-lg">◎</span>
                <p className="mt-3 text-[13px] font-semibold text-white">Engine scanning</p>
                <p className="mt-1 max-w-[230px] text-[11.5px] text-slate-500">No qualified Rise/Fall setup yet. The engine abstains instead of forcing a trade.</p>
              </div>
            </div>
          )}
        </div>

        <div className="card overflow-hidden xl:col-span-2">
          <div className="flex items-center gap-1 border-b border-white/8 px-3 pt-3">
            {([
              ["signals", `Signals · ${state.signals.length}`],
              ["positions", `Positions · ${openPositions.length}`],
              ["activity", "Activity"],
              ["backtest", "Backtest"],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`rounded-t-lg px-3 py-2 text-[12px] font-semibold transition ${
                  tab === key ? "bg-white/6 text-white" : "text-slate-500 hover:text-slate-200"
                }`}
              >
                {label}
              </button>
            ))}
            <Link href="/signals" className="ml-auto pb-1 pr-1 text-[11px] text-slate-500 hover:text-lime">
              Public feed →
            </Link>
          </div>

          <div className="max-h-[420px] overflow-auto">
            {tab === "signals" && (
              <table className="w-full text-left text-[11.5px]">
                <thead className="sticky top-0 bg-ink-900/95 text-[9.5px] uppercase tracking-[0.1em] text-slate-500 backdrop-blur">
                  <tr>
                    <th className="px-3 py-2 font-medium">Signal</th>
                    <th className="px-2 py-2 font-medium">Side</th>
                    <th className="px-2 py-2 font-medium">Conf.</th>
                    <th className="hidden px-2 py-2 font-medium sm:table-cell">Entry</th>
                    <th className="hidden px-2 py-2 font-medium sm:table-cell">Exit</th>
                    <th className="px-2 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 text-right font-medium">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {state.signals.map((signal) => (
                    <tr key={signal.id} className="border-t border-white/5 hover:bg-white/[0.025]">
                      <td className="px-3 py-2">
                        <Link href={`/signals/${signal.publicId}`} className="mono text-[11px] text-lime hover:underline">{signal.publicId}</Link>
                        <p className="text-[10px] text-slate-500">{signal.displayName}</p>
                      </td>
                      <td className={`px-2 py-2 font-semibold ${signal.contractType === "RISE" ? "text-emerald-300" : "text-rose-300"}`}>{signal.contractType}</td>
                      <td className="mono px-2 py-2 text-slate-300">{signal.confidence}%</td>
                      <td className="mono hidden px-2 py-2 text-slate-400 sm:table-cell">{spot(signal.entrySpot)}</td>
                      <td className="mono hidden px-2 py-2 text-slate-400 sm:table-cell">{spot(signal.exitSpot)}</td>
                      <td className="px-2 py-2"><span className={statusPill(signal.status)}>{signal.status}</span></td>
                      <td className="px-3 py-2 text-right text-[10px] text-slate-500">{new Date(signal.createdAt).toLocaleTimeString()} </td>
                    </tr>
                  ))}
                  {state.signals.length === 0 && (
                    <tr><td colSpan={7} className="px-4 py-10 text-center text-[12px] text-slate-500">No signals yet — start the engine or run a scan.</td></tr>
                  )}
                </tbody>
              </table>
            )}

            {tab === "positions" && (
              <table className="w-full text-left text-[11.5px]">
                <thead className="sticky top-0 bg-ink-900/95 text-[9.5px] uppercase tracking-[0.1em] text-slate-500 backdrop-blur">
                  <tr>
                    <th className="px-3 py-2 font-medium">Mode</th>
                    <th className="px-2 py-2 font-medium">Contract</th>
                    <th className="px-2 py-2 font-medium">Stake</th>
                    <th className="hidden px-2 py-2 font-medium sm:table-cell">Entry</th>
                    <th className="hidden px-2 py-2 font-medium sm:table-cell">Exit</th>
                    <th className="px-2 py-2 font-medium">P&L</th>
                    <th className="px-3 py-2 text-right font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {state.trades.map((trade) => (
                    <tr key={trade.id} className="border-t border-white/5 hover:bg-white/[0.025]">
                      <td className="px-3 py-2">
                        <span className="pill !px-1.5 !py-0.5 !text-[8.5px]">{trade.mode}</span>
                      </td>
                      <td className="px-2 py-2">
                        <span className={`font-semibold ${trade.contractType === "RISE" ? "text-emerald-300" : "text-rose-300"}`}>
                          {trade.contractType === "RISE" ? "▲" : "▼"} {trade.symbol}
                        </span>
                        <p className="mono text-[9.5px] text-slate-500">{trade.contractId ? `#${trade.contractId}` : trade.error ? trade.error.slice(0, 34) : `#${trade.id}`}</p>
                      </td>
                      <td className="mono px-2 py-2 text-slate-300">{currency(trade.stake)}</td>
                      <td className="mono hidden px-2 py-2 text-slate-400 sm:table-cell">{spot(trade.entrySpot)}</td>
                      <td className="mono hidden px-2 py-2 text-slate-400 sm:table-cell">{spot(trade.exitSpot)}</td>
                      <td className={`mono px-2 py-2 font-semibold ${(trade.profit ?? 0) > 0 ? "text-emerald-300" : (trade.profit ?? 0) < 0 ? "text-rose-300" : "text-slate-500"}`}>
                        {trade.profit === null ? "—" : `${trade.profit >= 0 ? "+" : ""}${currency(trade.profit)}`}
                      </td>
                      <td className="px-3 py-2 text-right"><span className={statusPill(trade.status)}>{trade.status}</span></td>
                    </tr>
                  ))}
                  {state.trades.length === 0 && (
                    <tr><td colSpan={7} className="px-4 py-10 text-center text-[12px] text-slate-500">No positions yet. The first trade appears the moment the gate passes.</td></tr>
                  )}
                </tbody>
              </table>
            )}

            {tab === "activity" && (
              <ul className="divide-y divide-white/5">
                {state.events.map((event) => (
                  <li key={event.id} className="flex items-start gap-2.5 px-4 py-2.5">
                    <span
                      className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                        event.level === "error" ? "bg-fall" : event.level === "warning" ? "bg-amber-400" : event.level === "success" ? "bg-rise" : "bg-slate-500"
                      }`}
                    />
                    <p className="flex-1 text-[11.5px] leading-snug text-slate-300">{event.message}</p>
                    <span className="mono shrink-0 text-[9.5px] text-slate-600">{new Date(event.createdAt).toLocaleTimeString()}</span>
                  </li>
                ))}
                {state.events.length === 0 && <li className="px-4 py-10 text-center text-[12px] text-slate-500">Engine events will stream here.</li>}
              </ul>
            )}

            {tab === "backtest" && (
              <div className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-[12.5px] font-semibold text-white">Replay the confluence engine on recent ticks</p>
                    <p className="text-[11px] text-slate-500">Entry on the signal tick, exit {config.duration} ticks later, flat stake, no martingale.</p>
                  </div>
                  <button type="button" onClick={() => void runBacktest()} disabled={busy !== null} className="btn btn-primary !py-1.5 text-[11.5px]">
                    {busy === "backtest" ? "Replaying…" : "Run backtest"}
                  </button>
                </div>
                {backtest ? (
                  <div className="mt-3">
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <MicroStat label="Win rate" value={`${backtest.winRate}%`} />
                      <MicroStat label="Break-even" value={`${backtest.breakEvenWinRate}%`} />
                      <MicroStat label="Net (R)" value={`${backtest.netPnl >= 0 ? "+" : ""}${backtest.netPnl}`} />
                      <MicroStat label="Max DD (R)" value={`${backtest.maxDrawdown}`} />
                    </div>
                    <p className={`mt-2 rounded-lg px-2.5 py-2 text-[11px] ${backtest.winRate > backtest.breakEvenWinRate ? "bg-rise/8 text-emerald-200" : "bg-amber-300/8 text-amber-200"}`}>
                      {backtest.trades.length} trades over {backtest.ticksTested} {backtest.source} ticks on {backtest.displayName}.{" "}
                      {backtest.winRate > backtest.breakEvenWinRate
                        ? "Above break-even for this sample — still inside noise on small samples. Re-test on fresh data."
                        : "Below the break-even rate: this sample shows no edge. Do not scale this configuration."}
                    </p>
                    <div className="mt-2 max-h-[190px] overflow-auto">
                      <table className="w-full text-left text-[11px]">
                        <thead className="text-[9px] uppercase tracking-[0.1em] text-slate-600">
                          <tr><th className="py-1 font-medium">Time</th><th className="py-1 font-medium">Side</th><th className="py-1 font-medium">Entry</th><th className="py-1 font-medium">Exit</th><th className="py-1 font-medium">Conf.</th><th className="py-1 text-right font-medium">Result</th></tr>
                        </thead>
                        <tbody>
                          {[...backtest.trades].reverse().slice(0, 40).map((trade, index) => (
                            <tr key={`${trade.epoch}-${index}`} className="border-t border-white/5">
                              <td className="mono py-1 text-slate-500">{new Date(trade.epoch * 1000).toLocaleTimeString()}</td>
                              <td className={`py-1 font-medium ${trade.side === "RISE" ? "text-emerald-300" : "text-rose-300"}`}>{trade.side}</td>
                              <td className="mono py-1 text-slate-400">{spot(trade.entrySpot)}</td>
                              <td className="mono py-1 text-slate-400">{spot(trade.exitSpot)}</td>
                              <td className="mono py-1 text-slate-400">{trade.confidence}%</td>
                              <td className={`py-1 text-right font-semibold ${trade.result === "won" ? "text-emerald-300" : trade.result === "lost" ? "text-rose-300" : "text-slate-500"}`}>{trade.result}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <p className="mt-3 rounded-lg border border-dashed border-white/10 px-3 py-8 text-center text-[11.5px] text-slate-500">
                    Run a backtest to compare the engine against the {((100 / (1 + config.payoutRate)) || 51.3).toFixed(1)}% break-even threshold.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* config + accounts */}
      <div className="mt-3 grid gap-3 xl:grid-cols-3">
        <div className="card p-4 sm:p-5 xl:col-span-2">
          <div className="flex items-center justify-between">
            <div>
              <p className="section-title">Strategy &amp; risk configuration</p>
              <p className="mt-0.5 text-[11px] text-slate-500">Every value is clamped server-side before it can reach the market.</p>
            </div>
            <div className="flex items-center gap-2">
              {autoSaved && <span className="text-[10px] text-emerald-300">saved</span>}
              <button type="button" onClick={() => void saveConfig()} disabled={busy !== null} className="btn btn-primary !py-1.5 text-[11.5px]">
                {busy === "config" ? "Saving…" : "Save config"}
              </button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <NumberField label="Stake (USD)" value={Number(value("stake"))} step={0.25} min={0.35} max={50} onChange={(next) => setValue("stake", next)} />
            <NumberField label="Max stake" value={Number(value("maxStake"))} step={0.5} min={0.35} max={200} onChange={(next) => setValue("maxStake", next)} />
            <DurationField
              duration={Number(value("duration"))}
              durationUnit={String(value("durationUnit") ?? "t")}
              onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
            />
            <NumberField label="Payout rate" value={Number(value("payoutRate"))} step={0.01} min={0.5} max={1.2} onChange={(next) => setValue("payoutRate", next)} />
            <NumberField
              label="Min clearance (pts)"
              value={Number(value("minClearance")) * 100}
              step={0.25}
              min={0}
              max={25}
              onChange={(next) => setValue("minClearance", next / 100)}
            />
            <NumberField label="Cooldown (sec)" value={Number(value("cooldownSeconds"))} step={5} min={5} max={3600} onChange={(next) => setValue("cooldownSeconds", Math.round(next))} />
            <NumberField label="Max trades / session" value={Number(value("maxTradesPerSession"))} step={1} min={1} max={200} onChange={(next) => setValue("maxTradesPerSession", Math.round(next))} />
            <NumberField label="Max open positions" value={Number(value("maxOpenTrades"))} step={1} min={1} max={5} onChange={(next) => setValue("maxOpenTrades", Math.round(next))} />
            <NumberField label="Take profit (USD)" value={Number(value("takeProfit"))} step={1} min={0.5} max={10000} onChange={(next) => setValue("takeProfit", next)} />
            <NumberField label="Stop loss (USD)" value={Number(value("stopLoss"))} step={1} min={0.5} max={10000} onChange={(next) => setValue("stopLoss", next)} />
            <NumberField label="Max consecutive losses" value={Number(value("maxConsecutiveLosses"))} step={1} min={1} max={20} onChange={(next) => setValue("maxConsecutiveLosses", Math.round(next))} />
            <NumberField label="Martingale steps" value={Number(value("maxMartingaleSteps"))} step={1} min={0} max={5} onChange={(next) => setValue("maxMartingaleSteps", Math.round(next))} />
          </div>

          <div className="mt-3 grid gap-2 sm:grid-cols-3">
            <ToggleRow
              label="Martingale"
              hint={`×${Number(value("martingaleMultiplier")).toFixed(2)} after a loss`}
              checked={Boolean(value("martingale"))}
              onChange={(next) => setValue("martingale", next)}
            />
            <ToggleRow
              label="Publish signals"
              hint="Broadcast every qualified signal"
              checked={Boolean(value("publishSignals"))}
              onChange={(next) => setValue("publishSignals", next)}
            />
            <div className="rounded-xl border border-white/8 bg-black/25 p-3">
              <span className="field-label">Martingale multiplier</span>
              <input
                type="number"
                step={0.1}
                min={1}
                max={4}
                value={Number(value("martingaleMultiplier"))}
                onChange={(event) => setValue("martingaleMultiplier", Number(event.target.value))}
                className="field !py-1.5"
              />
            </div>
          </div>
          <p className="mt-3 rounded-lg border border-white/8 bg-black/20 px-3 py-2 text-[10.5px] leading-relaxed text-slate-500">
            Risk rails: stake ≤ 4% of the account balance on funded modes · stake ≤ {currency(Number(value("maxStake")))} · one position at a time by
            default · engine halts on stop-loss, take-profit, the trade cap or {Number(value("maxConsecutiveLosses"))} straight losses. Martingale is
            off by default because it multiplies drawdown, not edge.
          </p>
        </div>

        <div className="space-y-3">
          <div className="card p-4 sm:p-5">
            <div className="flex items-center justify-between">
              <p className="section-title">Deriv accounts</p>
              <span className="pill">{state.accounts.length} linked</span>
            </div>
            <div className="mt-3 space-y-2">
              {state.accounts.map((account) => (
                <div
                  key={account.id}
                  className={`rounded-xl border p-2.5 ${activeAccount?.id === account.id ? "border-lime/35 bg-lime/[0.05]" : "border-white/8 bg-black/25"}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className={`pill !px-1.5 !py-0.5 !text-[8.5px] ${account.accountType === "live" ? "pill-fall" : "pill-rise"}`}>
                        {account.accountType}
                      </span>
                      <span className="mono text-[11.5px] text-white">{account.loginId}</span>
                    </div>
                    <span className="mono text-[11.5px] text-emerald-300">{currency(account.balance)}</span>
                  </div>
                  {account.status === "error" && account.lastError && (
                    <p className="mt-1.5 rounded-md border border-fall/30 bg-fall/[0.07] px-2 py-1 text-[10px] leading-relaxed text-rose-200">
                      {account.lastError}
                    </p>
                  )}
                  <div className="mt-2 flex items-center justify-between">
                    <span className="text-[10px] text-slate-500">
                      {account.label} · {account.currency} ·{" "}
                      <span title="Which Deriv API accepted this token">
                        {account.api === "v1" ? "Options API v1" : "legacy WS"}
                      </span>
                    </span>
                    <div className="flex gap-1.5">
                      {activeAccount?.id !== account.id && (
                        <button type="button" onClick={() => void call("select_account", { accountId: account.id })} className="rounded-md border border-white/10 px-2 py-1 text-[10px] text-slate-300 hover:bg-white/5">
                          Use
                        </button>
                      )}
                      <button type="button" onClick={() => void call("disconnect", { accountId: account.id })} className="rounded-md border border-fall/25 px-2 py-1 text-[10px] text-rose-300 hover:bg-fall/10">
                        Remove
                      </button>
                    </div>
                  </div>
                </div>
              ))}
              {state.accounts.length === 0 && (
                <p className="rounded-xl border border-dashed border-white/10 px-3 py-4 text-center text-[11px] text-slate-500">
                  No accounts connected. The bot runs in paper mode until you add a token.
                </p>
              )}
            </div>

            {/* ---- OAuth 2.0: the primary way in ---- */}
            <div className="mt-3 rounded-xl border border-lime/20 bg-lime/[0.04] p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-semibold text-white">Sign in with Deriv</p>
                <span
                  className={`pill !px-1.5 !py-0.5 !text-[8.5px] ${
                    oauth?.status === "ready" ? "pill-rise" : oauth?.status === "expired" ? "pill-fall" : ""
                  }`}
                >
                  {oauth?.status === "ready" ? "authorised" : oauth?.status === "expired" ? "expired" : "not linked"}
                </span>
              </div>
              <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
                OAuth 2.0 with PKCE. You approve this app on Deriv and never paste a credential — the access token is
                scoped, stored encrypted and expires. There is no refresh token, so you will sign in again when it lapses.
              </p>
              {oauth?.expiresAt && oauth.status === "ready" && (
                <p className="mt-1 text-[10px] text-slate-500">
                  Expires {new Date(oauth.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC
                </p>
              )}
              {oauth?.message && oauth.status !== "ready" && (
                <p className="mt-1 text-[10px] leading-relaxed text-amber-300">{oauth.message}</p>
              )}
              {oauth?.redirectUri && (
                <p className="mt-1 break-all text-[9.5px] leading-relaxed text-slate-500">
                  Redirect URI registered with Deriv: <span className="mono text-slate-400">{oauth.redirectUri}</span>
                </p>
              )}
              {oauth && !oauth.durableStorage && (
                <p className="mt-1 text-[9.5px] leading-relaxed text-amber-300/90">
                  This deployment has no durable database (embedded, in-memory Postgres). Market data and the paper
                  engine work, but a stored authorisation is lost when the instance recycles. Set{" "}
                  <span className="mono">DATABASE_URL</span> to keep it.
                </p>
              )}
              {oauth && !oauth.credentialsFromEnv && oauth.configured && (
                <p className="mt-1 text-[9.5px] leading-relaxed text-slate-500">
                  Using the app credentials registered from this dashboard. Setting{" "}
                  <span className="mono">DERIV_CLIENT_ID</span> / <span className="mono">DERIV_CLIENT_SECRET</span> makes
                  them available to every instance.
                </p>
              )}
              <div className="mt-2 flex gap-2">
                <a
                  href={oauth?.configured ? "/api/deriv/oauth/start" : "/api/deriv/oauth/start"}
                  target={oauth?.configured ? undefined : "_self"}
                  className="btn btn-ghost flex-1 !py-1.5 text-center text-[11.5px]"
                  title={
                    oauth?.configured
                      ? "Redirects to Deriv to approve this app"
                      : "Opens the one-time setup page: register a Deriv OAuth app"
                  }
                >
                  {oauth?.status === "ready"
                    ? "Re-authorise"
                    : oauth?.configured
                      ? "Sign in with Deriv"
                      : "Set up Deriv sign-in"}
                </a>
                <button
                  type="button"
                  onClick={() => void call("connect_oauth", { kind: "all" })}
                  disabled={busy !== null || oauth?.status !== "ready"}
                  className="btn btn-ghost !py-1.5 px-3 text-[11.5px]"
                  title="Attach every account this authorisation can reach — demo and real"
                >
                  {busy === "connect_oauth" ? "Linking…" : "Link all accounts"}
                </button>
                {oauth?.status !== "missing" && (
                  <button
                    type="button"
                    onClick={() => void call("disconnect_oauth")}
                    disabled={busy !== null}
                    className="rounded-md border border-fall/25 px-2 py-1 text-[10px] text-rose-300 hover:bg-fall/10"
                  >
                    Revoke
                  </button>
                )}
              </div>
              {!oauth?.configured && (
                <p className="mt-2 text-[9.5px] leading-relaxed text-slate-500">
                  No client ID on this deployment. <span className="mono text-slate-400">DERIV_CLIENT_ID</span> is unset,
                  so the sign-in button has nothing to identify the app with. Deriv publishes that value as the{" "}
                  <strong className="text-slate-400">App ID</strong> on your registered app at{" "}
                  <a
                    href="https://developers.deriv.com/dashboard"
                    target="_blank"
                    rel="noreferrer"
                    className="text-lime hover:underline"
                  >
                    developers.deriv.com
                  </a>{" "}
                  — it is not a UUID, and <span className="mono text-slate-400">DERIV_APP_ID</span> is a different
                  variable. Set the client id, register the redirect URI above on the same app, and redeploy. Scopes{" "}
                  <span className="mono text-slate-400">trade account_manage</span> are required; PKCE takes no client
                  secret.
                </p>
              )}
            </div>

            {/* ---- PAT: still supported, clearly secondary ---- */}
            <details className="mt-3 rounded-xl border border-white/8 bg-black/25 p-3">
              <summary className="cursor-pointer text-[11px] font-semibold text-slate-300">
                Or connect a Personal Access Token
              </summary>
              <div className="mt-2">
                <label className="field-label" htmlFor="deriv-token">Deriv API token</label>
                <input
                  id="deriv-token"
                  type="password"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder="Paste a PAT"
                  className="field mono !text-[11.5px]"
                  autoComplete="off"
                />
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await call("connect", { token });
                      if (ok) setToken("");
                    }}
                    disabled={busy !== null || token.length < 10}
                    className="btn btn-ghost flex-1 !py-1.5 text-[11.5px]"
                  >
                    {busy === "connect" ? "Verifying with Deriv…" : "Connect token"}
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      setBusy("diagnose");
                      try {
                        const response = await fetch("/api/deriv/diagnose", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ token }),
                        });
                        const json = (await response.json()) as {
                          ok?: boolean;
                          error?: string;
                          verdict?: string;
                          token?: string;
                          checks?: Array<{ label: string; ok: boolean; detail: string }>;
                        };
                        if (!json.ok) {
                          setToast({ kind: "err", text: json.error ?? "Could not test the token" });
                          return;
                        }
                        const lines = (json.checks ?? []).map(
                          (check) => `${check.ok ? "✓" : "✗"} ${check.label}\n   ${check.detail}`,
                        );
                        setToast({
                          kind: "ok",
                          text: json.verdict ?? "Token tested",
                          detail: [`Token ${json.token}`, ...lines].join("\n"),
                        });
                      } catch {
                        setToast({ kind: "err", text: "Could not reach the diagnostics endpoint" });
                      } finally {
                        setBusy(null);
                      }
                    }}
                    disabled={busy !== null || token.length < 10}
                    className="btn btn-ghost !py-1.5 px-3 text-[11.5px]"
                    title="Ask Deriv what it thinks of this token, before storing it"
                  >
                    {busy === "diagnose" ? "Testing…" : "Test"}
                  </button>
                </div>
                <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
                  A PAT works too, but it is a long-lived secret you have to copy by hand and it is bound to one app id.
                  OAuth is the better default. Tokens are AES-encrypted at rest and never returned to the browser.
                </p>
              </div>
            </details>
          </div>

          <div className={`card p-4 sm:p-5 ${config.liveArmed ? "!border-fall/35" : ""}`}>
            <div className="flex items-center justify-between">
              <p className="section-title">Live-money interlock</p>
              <span className={`pill !px-2 !py-0.5 !text-[9px] ${config.liveArmed ? "pill-fall" : ""}`}>{config.liveArmed ? "ARMED" : "LOCKED"}</span>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-500">
              Real-money orders stay blocked until you arm them here. The interlock resets whenever the active account changes or the engine stops.
            </p>
            {config.liveArmed ? (
              <button type="button" onClick={() => void call("arm_live", { armed: false })} className="btn btn-danger mt-3 w-full !py-1.5 text-[11.5px]">
                Disarm live trading
              </button>
            ) : (
              <div className="mt-3 flex gap-2">
                <input
                  value={armText}
                  onChange={(event) => setArmText(event.target.value.toUpperCase())}
                  placeholder="type LIVE"
                  className="field mono !py-1.5 !text-[11px]"
                  aria-label="Type LIVE to arm"
                />
                <button
                  type="button"
                  disabled={armText !== "LIVE" || !hasLiveAccount}
                  onClick={async () => {
                    const ok = await call("arm_live", { armed: true });
                    if (ok) setArmText("");
                  }}
                  className="btn btn-primary !py-1.5 text-[11.5px]"
                >
                  Arm
                </button>
              </div>
            )}
            {!hasLiveAccount && <p className="mt-2 text-[10px] text-slate-600">Connect a real account to enable this interlock.</p>}
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div className="card p-4 sm:p-5">
          <div className="flex items-center justify-between">
            <p className="section-title">Equity curve</p>
            <span className="mono text-[12px] text-slate-400">{currency(stats.netPnl)}</span>
          </div>
          <EquityCurve data={stats.equity} />
        </div>
        <div className="card p-4 sm:p-5">
          <p className="section-title">Market performance</p>
          <div className="mt-3 space-y-2.5">
            {(stats.bySymbol.length > 0 ? stats.bySymbol : [{ symbol: viewSymbol, wins: 0, losses: 0, winRate: 0 }]).map((row) => (
              <div key={row.symbol}>
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="text-slate-300">{MARKETS[row.symbol]?.name ?? row.symbol}</span>
                  <span className="mono text-slate-400">{row.wins}W / {row.losses}L · {row.winRate}%</span>
                </div>
                <div className="mt-1"><Meter value={row.winRate} tone={row.winRate >= 52.6 ? "rise" : "fall"} /></div>
              </div>
            ))}
            <p className="pt-1 text-[10px] text-slate-600">Break-even at a 95% payout is 51.3%. Samples under ~100 trades are statistical noise.</p>
          </div>
        </div>
      </div>

      {/* Measured evidence, directly under the by-symbol table that invites the
          opposite reading: that a win rate alone means something. */}
      <ExpectancyLedger buckets={state.ledger ?? []} />

      {/* Barrier and pricing strategies have their own pages. Keeping them here
          meant a direction engine and a volatility engine sharing one screen,
          each inviting the other's evidence to be misread. */}
      <p className="mt-4 rounded-2xl border border-white/8 bg-ink-850/60 p-3.5 text-[11.5px] leading-relaxed text-slate-400">
        This terminal runs one strategy: Rise / Fall, judged on direction.{" "}
        <a className="font-semibold text-lime hover:underline" href="/strategies">
          Other strategies
        </a>{" "}
        — Touch / No Touch (barrier) and the contract catalogue (pricing) — have their own pages, because they are
        decided by volatility and price rather than by direction.
      </p>
    </div>
  );
}

function NumberField({
  label,
  value,
  onChange,
  step,
  min,
  max,
}: {
  label: string;
  value: number;
  onChange: (next: number) => void;
  step: number;
  min: number;
  max: number;
}) {
  return (
    <label>
      <span className="field-label">{label}</span>
      <input
        type="number"
        value={Number.isFinite(value) ? value : ""}
        step={step}
        min={min}
        max={max}
        onChange={(event) => onChange(Number(event.target.value))}
        className="field mono !py-1.5 !text-[12px]"
      />
    </label>
  );
}

/** Deriv's five `duration_unit` values, labelled the way its own form labels them. */
const DURATION_UNIT_CHOICES: Array<[string, string]> = [
  ["t", "Ticks"],
  ["s", "Seconds"],
  ["m", "Minutes"],
  ["h", "Hours"],
  ["d", "Days"],
];

/**
 * Duration exactly as Deriv's form asks for it: a quantity plus one of the five
 * units its proposal schema accepts.
 *
 * The unit is not cosmetic. "10" is ten ticks on one setting and ten days on
 * another, so both the gateway and `horizonSecondsFor` read the same pair — a
 * field that only ever offered ticks made every other unit unreachable, and the
 * server clamped against a single 1–10 range that only made sense for ticks.
 */
function DurationField({
  duration,
  durationUnit,
  onChange,
}: {
  duration: number;
  durationUnit: string;
  onChange: (patch: Partial<ConfigDTO>) => void;
}) {
  const unit = durationUnit || "t";
  const limits = durationLimits(unit);
  return (
    <label>
      <span className="field-label">Duration</span>
      <div className="flex gap-1.5">
        <input
          type="number"
          value={Number.isFinite(duration) ? duration : ""}
          step={1}
          min={limits.min}
          max={limits.max}
          onChange={(event) => {
            const raw = Number(event.target.value);
            if (!Number.isFinite(raw)) return;
            onChange({ duration: Math.max(limits.min, Math.min(limits.max, Math.round(raw))) });
          }}
          className="field mono !py-1.5 !text-[12px] min-w-0 flex-1"
        />
        <select
          value={unit}
          onChange={(event) => {
            const nextUnit = event.target.value;
            const nextLimits = durationLimits(nextUnit);
            // Carry the quantity across and re-clamp it: switching from Days to
            // Ticks must not leave "30" sitting in a field whose maximum is 10.
            const carried = Math.max(nextLimits.min, Math.min(nextLimits.max, Math.round(duration)));
            onChange({ durationUnit: nextUnit, duration: carried });
          }}
          className="field !py-1.5 !text-[12px] flex-1"
        >
          {DURATION_UNIT_CHOICES.map(([code, label]) => (
            <option key={code} value={code}>
              {label}
            </option>
          ))}
        </select>
      </div>
    </label>
  );
}
