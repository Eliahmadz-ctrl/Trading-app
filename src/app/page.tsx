import Link from "next/link";
import { PriceChart, Gauge, Meter } from "@/components/charts";
import { SignalCard, type SignalCardData } from "@/components/signal-card";
import { ensureRuntime, getState } from "@/lib/bot";
import type { BotState } from "@/lib/types";
import { MARKETS } from "@/lib/analysis";

export const dynamic = "force-dynamic";

const FACTORS = [
  {
    weight: "25%",
    title: "EMA stack alignment",
    body: "EMA 9 / 21 / 55 must be stacked in the trade direction. Flat or crossed averages produce an automatic abstain.",
  },
  {
    weight: "20%",
    title: "10-tick momentum",
    body: "Directional thrust must clear a quarter of average true range — enough movement to matter, not a drifting tape.",
  },
  {
    weight: "15%",
    title: "RSI(14) band",
    body: "Rise only between 48–72, Fall only between 28–52. Extreme readings are treated as exhaustion, not entry.",
  },
  {
    weight: "15%",
    title: "Bollinger position",
    body: "Price must sit in the directional half of the 20-tick band — never outside the band chasing a spike.",
  },
  {
    weight: "10%",
    title: "Tick persistence",
    body: "A run of same-direction ticks confirms short-term pressure. The engine does not counter a live run.",
  },
  {
    weight: "15%",
    title: "Volatility regime",
    body: "Compressed tape is skipped for lack of movement; expanded tape is skipped for whipsaw. Normal only.",
  },
];

const TOUR = [
  {
    tag: "01 · SIGNALS",
    title: "Broadcast-ready signal cards",
    body: "Every qualified setup becomes a timestamped card with entry spot, duration, expiry countdown, confidence and the full engine checklist. Copy it, link it, or consume the JSON API and route it to your own channels.",
    points: ["Shareable public pages", "Public JSON feed", "Settled win/loss track record"],
  },
  {
    tag: "02 · EXECUTION",
    title: "Paper, demo and live engines",
    body: "Start in paper with zero credentials and watch the exact logic execute. Add a VRTC token for demo, or arm a real token behind a typed confirmation. One switch, three risk surfaces.",
    points: ["Server-side order placement", "Real proposal → buy → settle loop", "Encrypted tokens, server only"],
  },
  {
    tag: "03 · SURVIVAL",
    title: "Rails that stop the bleeding",
    body: "Stake caps, a 4% balance guard, cooldown, session trade cap, consecutive-loss halt, take-profit and stop-loss are evaluated before any proposal is requested. The engine can refuse to trade — and frequently should.",
    points: ["Hard server-side clamps", "Auto-halt on loss streaks", "Live interlock resets on account switch"],
  },
];

function sampleSignal(state: BotState | null): SignalCardData {
  const latest = state?.signals[0];
  if (latest) return latest;
  const analysis = state?.analysis ?? null;
  const spot = analysis?.price ?? 1602.34;
  const side = analysis?.actionSide ?? "RISE";
  return {
    publicId: "PREVIEW",
    symbol: analysis?.symbol ?? "R_100",
    displayName: analysis?.displayName ?? "Volatility 100 Index",
    contractType: side,
    confidence: analysis?.confidence ?? 78,
    entrySpot: spot,
    duration: state?.config.duration ?? 5,
    durationUnit: "t",
    entryTime: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 12_000).toISOString(),
    status: "pending",
    analysis: analysis,
  };
}

function safeNumber(value: number, digits = 1): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "0.0";
}

export default async function HomePage() {
  // Opening any public page keeps the Deriv socket and the engine alive.
  ensureRuntime();
  let state: BotState | null = null;
  try {
    state = await getState();
  } catch {
    state = null;
  }
  const signal = sampleSignal(state);
  const stats = state?.stats;
  const analysis = state?.analysis ?? null;
  const ticks = analysis?.ticks ?? [];
  const winRate = stats?.winRate ?? 0;
  const recent = state?.signals.slice(0, 4) ?? [];

  return (
    <main>
      {/* HERO */}
      <section className="relative overflow-hidden">
        <div className="grid-lines pointer-events-none absolute inset-0 opacity-70" />
        <div className="relative mx-auto max-w-[1320px] px-4 pb-14 pt-12 sm:px-6 lg:pt-16">
          <div className="grid items-center gap-10 lg:grid-cols-[1.06fr_0.94fr]">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="pill pill-lime">
                  <span className="live-dot h-1.5 w-1.5 rounded-full bg-lime" />
                  Deriv rise / fall intelligence
                </span>
                <span className="pill">Paper-first</span>
                <span className="pill">WebSocket v3</span>
              </div>
              <h1 className="mt-5 text-[40px] font-bold leading-[1.02] tracking-[-0.035em] text-white sm:text-[56px] lg:text-[62px]">
                Trade the tick.
                <br />
                <span className="bg-gradient-to-r from-lime via-[#d8ff74] to-mint bg-clip-text text-transparent">Not the noise.</span>
              </h1>
              <p className="mt-5 max-w-xl text-[15px] leading-relaxed text-slate-400">
                Pulsebot runs a six-filter confluence engine across Deriv&apos;s synthetic indices, publishes
                screenshot-ready signals the second a setup qualifies, and executes on your own demo or live account
                behind risk rails that can say <span className="text-slate-200">no</span>.
              </p>
              <div className="mt-7 flex flex-wrap items-center gap-3">
                <Link href="/dashboard" className="btn btn-primary px-5 py-2.5 text-[13.5px]">
                  Launch the terminal
                  <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none"><path d="M3 8h9M8.5 4l4 4-4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </Link>
                <Link href="/signals" className="btn btn-ghost px-5 py-2.5 text-[13.5px]">
                  Browse live signals
                </Link>
              </div>
              <div className="mt-8 grid max-w-lg grid-cols-3 gap-3">
                {[
                  { label: "Signals generated", value: stats?.totalSignals ? `${stats.totalSignals}` : "—" },
                  { label: "Signal hit rate", value: stats?.settledSignals ? `${winRate}%` : "—" },
                  { label: "Break-even line", value: "51.3%" },
                ].map((item) => (
                  <div key={item.label}>
                    <p className="mono text-[22px] font-semibold text-white">{item.value}</p>
                    <p className="mt-0.5 text-[10.5px] uppercase tracking-[0.1em] text-slate-500">{item.label}</p>
                  </div>
                ))}
              </div>
              <p className="mt-5 flex items-center gap-2 text-[11px] text-slate-500">
                <span className={`h-1.5 w-1.5 rounded-full ${state?.runtime.feedSource === "simulated" ? "bg-amber-400" : "bg-rise"}`} />
                {state?.runtime.feedSource === "simulated"
                  ? "Public Deriv feed unreachable from this node — engine running on labelled simulated ticks"
                  : "Engine heartbeat live · public Deriv feed connected"}
              </p>
            </div>

            <div className="relative">
              <div className="pointer-events-none absolute -inset-8 rounded-[36px] bg-[radial-gradient(circle_at_70%_20%,rgba(201,247,92,0.16),transparent_55%)]" />
              <div className="relative">
                <div className="mb-2 flex items-center justify-between px-1">
                  <span className="label !text-[9.5px]">Latest qualified signal</span>
                  <Link href="/signals" className="text-[10.5px] text-slate-400 hover:text-lime">All signals →</Link>
                </div>
                <SignalCard signal={signal} />
                <div className="mt-3 grid grid-cols-3 gap-2">
                  {[
                    { label: "Reaction", value: analysis ? `${analysis.indicators.rsi.toFixed(1)} RSI` : "—" },
                    { label: "Regime", value: analysis?.regime ?? "—" },
                    { label: "Confidence", value: `${signal.confidence}%` },
                  ].map((item) => (
                    <div key={item.label} className="rounded-lg border border-white/8 bg-black/35 px-2.5 py-2 backdrop-blur">
                      <p className="text-[8.5px] uppercase tracking-[0.12em] text-slate-500">{item.label}</p>
                      <p className="mono mt-0.5 text-[11.5px] capitalize text-slate-200">{item.value}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* LIVE STRIP */}
      <section className="border-y border-white/6 bg-black/25">
        <div className="mx-auto grid max-w-[1320px] gap-4 px-4 py-5 sm:px-6 lg:grid-cols-[1.4fr_1fr]">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <div>
              <p className="label">Engine market</p>
              <p className="mono text-[13px] text-white">{analysis?.displayName ?? MARKETS.R_100.name}</p>
            </div>
            <div className="h-8 w-px bg-white/10" />
            <div>
              <p className="label">Spot</p>
              <p className="mono text-[13px] text-lime">{analysis ? analysis.price.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "waiting"}</p>
            </div>
            <div className="h-8 w-px bg-white/10" />
            <div>
              <p className="label">Confluence</p>
              <p className="mono text-[13px] text-white">{analysis ? `${analysis.confidence}%` : "—"}</p>
            </div>
            <div className="h-8 w-px bg-white/10" />
            <div>
              <p className="label">Verdict</p>
              <p className={`mono text-[13px] ${analysis?.actionable ? "text-emerald-300" : "text-slate-400"}`}>
                {analysis?.actionable ? analysis.actionSide : "ABSTAIN"}
              </p>
            </div>
            <div className="min-w-[160px] flex-1">
              <div className="flex justify-between text-[9px] uppercase tracking-[0.1em] text-slate-500">
                <span>Session P&L</span>
                <span className="mono">{stats ? `${stats.netPnl >= 0 ? "+" : ""}${safeNumber(stats.netPnl, 2)}` : "—"}</span>
              </div>
              <div className="mt-1"><Meter value={Math.min(100, Math.abs((stats?.netPnl ?? 0) * 4))} tone={(stats?.netPnl ?? 0) >= 0 ? "lime" : "fall"} /></div>
            </div>
          </div>
          <div className="flex items-center gap-4">
            {ticks.length > 2 && <div className="min-w-0 flex-1"><PriceChart ticks={ticks.slice(-90)} height={72} /></div>}
            <Gauge value={analysis?.confidence ?? 0} size={92} />
          </div>
        </div>
      </section>

      {/* STRATEGY */}
      <section className="mx-auto max-w-[1320px] px-4 py-16 sm:px-6">
        <div className="grid gap-10 lg:grid-cols-[0.85fr_1.15fr]">
          <div>
            <span className="pill">The engine</span>
            <h2 className="mt-4 text-[30px] font-bold leading-[1.1] tracking-tight text-white sm:text-[36px]">
              Confluence, not
              <br />
              coin-flipping.
            </h2>
            <p className="mt-4 text-[14px] leading-relaxed text-slate-400">
              A Rise/Fall contract needs the exit spot on the right side of the entry after a handful of ticks. On
              synthetic indices that outcome is random — so Pulsebot&apos;s job is not to predict it. The job is to
              decline every setup where momentum, trend, positioning and volatility disagree, and only publish the rare
              windows where all six filters line up.
            </p>
            <div className="mt-6 rounded-xl border border-white/8 bg-white/[0.025] p-4">
              <p className="label">Why risk-first matters</p>
              <p className="mt-2 text-[12.5px] leading-relaxed text-slate-400">
                At Deriv&apos;s typical 95% payout, a win returns $0.95 per $1 staked. You need{" "}
                <span className="mono text-white">52.63%</span> accuracy just to break even. A 78% confidence score does not
                mean a 78% chance of winning — it means six filters agreed. That distinction is the whole product.
              </p>
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                {[
                  ["Payout", "1.95×"],
                  ["Break-even", "52.6%"],
                  ["Default mode", "Paper"],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-lg bg-black/35 px-2 py-2">
                    <p className="mono text-[13px] font-semibold text-white">{value}</p>
                    <p className="text-[8.5px] uppercase tracking-[0.1em] text-slate-500">{label}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {FACTORS.map((factor) => (
              <div key={factor.title} className="card card-hover p-4 transition">
                <div className="flex items-center justify-between">
                  <span className="grid h-7 w-7 place-items-center rounded-md border border-lime/25 bg-lime/10 text-[10px] font-bold text-lime">
                    {factor.weight}
                  </span>
                  <span className="text-[9px] uppercase tracking-[0.12em] text-slate-600">filter</span>
                </div>
                <p className="mt-3 text-[13px] font-semibold text-white">{factor.title}</p>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-500">{factor.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* PRODUCT TOUR */}
      <section className="border-y border-white/6 bg-black/20">
        <div className="mx-auto max-w-[1320px] px-4 py-16 sm:px-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <span className="pill">One platform</span>
              <h2 className="mt-3 text-[28px] font-bold tracking-tight text-white sm:text-[34px]">Signal desk, execution desk, risk desk.</h2>
            </div>
            <Link href="/dashboard" className="btn btn-ghost self-start text-[12.5px]">Inspect the terminal →</Link>
          </div>
          <div className="mt-8 grid gap-3 lg:grid-cols-3">
            {TOUR.map((item) => (
              <div key={item.tag} className="card flex flex-col p-5">
                <span className="mono text-[10px] tracking-[0.16em] text-lime">{item.tag}</span>
                <p className="mt-3 text-[17px] font-semibold leading-tight tracking-tight text-white">{item.title}</p>
                <p className="mt-2 flex-1 text-[12px] leading-relaxed text-slate-400">{item.body}</p>
                <ul className="mt-4 space-y-1.5">
                  {item.points.map((point) => (
                    <li key={point} className="flex items-center gap-2 text-[11.5px] text-slate-300">
                      <span className="grid h-3.5 w-3.5 place-items-center rounded-full bg-rise/15 text-[8px] text-rise">✓</span>
                      {point}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* CONNECTION */}
      <section className="mx-auto max-w-[1320px] px-4 py-16 sm:px-6">
        <div className="grid items-start gap-8 lg:grid-cols-2">
          <div>
            <span className="pill">Connection</span>
            <h2 className="mt-4 text-[30px] font-bold leading-tight tracking-tight text-white sm:text-[36px]">
              Demo and live.
              <br />
              One authorisation each.
            </h2>
            <p className="mt-4 text-[13.5px] leading-relaxed text-slate-400">
              Deriv issues API tokens per account. Create one with <span className="text-slate-200">Read</span> and{" "}
              <span className="text-slate-200">Trade</span> scope, paste it into the terminal, and Pulsebot authorises
              over Deriv&apos;s WebSocket, reads the account type and stores the token AES-encrypted. Nothing is sent to
              any third party.
            </p>
            <div className="mt-5 space-y-3">
              {[
                ["Demo account", "Login IDs beginning with VRTC are virtual. Perfect for validating the full order loop without risking a cent."],
                ["Live account", "Real tokens stay behind a typed LIVE interlock. The engine also caps each stake at 4% of the account balance."],
                ["Paper mode", "No token at all. Signals execute against a local simulator so you can inspect the logic first."],
              ].map(([title, body]) => (
                <div key={title} className="flex gap-3 rounded-xl border border-white/7 bg-white/[0.02] p-3.5">
                  <span className="mt-0.5 h-2 w-2 shrink-0 rounded-full bg-lime" />
                  <div>
                    <p className="text-[12.5px] font-semibold text-white">{title}</p>
                    <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">{body}</p>
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-5 flex flex-wrap gap-2">
              <Link href="/strategy#connection" className="btn btn-ghost text-[12.5px]">Full connection guide</Link>
              <Link href="/dashboard" className="btn btn-primary text-[12.5px]">Connect an account</Link>
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="flex items-center justify-between border-b border-white/8 px-4 py-3">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-fall/70" />
                <span className="h-2.5 w-2.5 rounded-full bg-amber-400/70" />
                <span className="h-2.5 w-2.5 rounded-full bg-rise/70" />
                <span className="ml-2 text-[11px] text-slate-500">pulsebot · live engine feed</span>
              </div>
              <span className="pill pill-lime !px-2 !py-0.5 !text-[8.5px]">{state?.runtime.feedSource === "simulated" ? "simulated" : "live"}</span>
            </div>
            <div className="p-4">
              {ticks.length > 2 ? (
                <PriceChart ticks={ticks} analysis={analysis} height={210} />
              ) : (
                <div className="grid h-[210px] place-items-center rounded-xl border border-white/8 bg-black/25 text-center">
                  <div>
                    <p className="text-[25px]">📈</p>
                    <p className="mt-2 text-[12px] text-slate-400">Live chart initialises on first terminal visit</p>
                    <Link href="/dashboard" className="mt-1 inline-block text-[11px] text-lime hover:underline">Start the engine →</Link>
                  </div>
                </div>
              )}
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  ["Fast EMA", analysis ? analysis.indicators.emaFast.toFixed(2) : "—"],
                  ["Slow EMA", analysis ? analysis.indicators.emaSlow.toFixed(2) : "—"],
                  ["Tick run", analysis ? `${analysis.indicators.tickRun}` : "—"],
                  ["ATR %", analysis ? `${analysis.indicators.atrPct.toFixed(3)}%` : "—"],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-lg border border-white/7 bg-black/25 px-2.5 py-2">
                    <p className="text-[8.5px] uppercase tracking-[0.1em] text-slate-500">{label}</p>
                    <p className="mono mt-0.5 text-[11px] text-slate-200">{value}</p>
                  </div>
                ))}
              </div>
              <div className="mt-3 space-y-1.5">
                {(analysis?.checks ?? []).slice(0, 6).map((check) => (
                  <div key={check.key} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="flex items-center gap-2 text-slate-400">
                      <span className={`grid h-3.5 w-3.5 place-items-center rounded-full text-[8px] ${check.passed ? "bg-rise/20 text-rise" : "bg-white/8 text-slate-500"}`}>
                        {check.passed ? "✓" : "·"}
                      </span>
                      {check.label}
                    </span>
                    <span className={`mono text-[10px] ${check.passed ? "text-slate-300" : "text-slate-600"}`}>{check.value}</span>
                  </div>
                ))}
                {!analysis && <p className="py-3 text-center text-[11.5px] text-slate-500">Checklist loads from the engine on the terminal.</p>}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* RECENT SIGNALS */}
      <section className="border-y border-white/6 bg-black/20">
        <div className="mx-auto max-w-[1320px] px-4 py-14 sm:px-6">
          <div className="flex items-end justify-between gap-3">
            <div>
              <span className="pill">Signal tape</span>
              <h2 className="mt-3 text-[26px] font-bold tracking-tight text-white">Every call, timestamped and settled.</h2>
              <p className="mt-1 text-[12.5px] text-slate-500">Signals are graded against the actual tick stream after expiry — including the losers.</p>
            </div>
            <Link href="/signals" className="btn btn-ghost hidden text-[12px] sm:inline-flex">Open feed</Link>
          </div>
          <div className="mt-6 overflow-hidden rounded-xl border border-white/8 bg-black/25">
            <table className="w-full text-left text-[12px]">
              <thead className="border-b border-white/8 text-[9.5px] uppercase tracking-[0.12em] text-slate-500">
                <tr>
                  <th className="px-3 py-2.5 font-medium">ID</th>
                  <th className="px-3 py-2.5 font-medium">Market</th>
                  <th className="px-3 py-2.5 font-medium">Call</th>
                  <th className="hidden px-3 py-2.5 font-medium sm:table-cell">Entry</th>
                  <th className="px-3 py-2.5 font-medium">Conf.</th>
                  <th className="px-3 py-2.5 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((row) => (
                  <tr key={row.id} className="border-b border-white/5 last:border-0 hover:bg-white/[0.02]">
                    <td className="px-3 py-2.5"><Link href={`/signals/${row.publicId}`} className="mono text-[10.5px] text-lime hover:underline">{row.publicId}</Link></td>
                    <td className="px-3 py-2.5 text-slate-300">{row.displayName}</td>
                    <td className={`px-3 py-2.5 font-semibold ${row.contractType === "RISE" ? "text-emerald-300" : "text-rose-300"}`}>{row.contractType}</td>
                    <td className="mono hidden px-3 py-2.5 text-slate-400 sm:table-cell">{row.entrySpot.toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
                    <td className="mono px-3 py-2.5 text-slate-300">{row.confidence}%</td>
                    <td className="px-3 py-2.5 text-right">
                      <span className={`pill !px-2 !py-0.5 !text-[8.5px] ${row.status === "won" ? "pill-rise" : row.status === "lost" ? "pill-fall" : ""}`}>{row.status}</span>
                    </td>
                  </tr>
                ))}
                {recent.length === 0 && (
                  <tr><td colSpan={6} className="px-3 py-8 text-center text-[12px] text-slate-500">No signals broadcast yet. Launch the terminal and start the paper engine.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="mx-auto max-w-[1320px] px-4 py-16 sm:px-6">
        <div className="relative overflow-hidden rounded-2xl border border-lime/20 bg-[linear-gradient(135deg,rgba(201,247,92,0.12),rgba(7,10,17,0.6)_55%)] p-8 sm:p-10">
          <div className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-lime/15 blur-3xl" />
          <div className="relative flex flex-col items-start justify-between gap-6 lg:flex-row lg:items-center">
            <div>
              <h2 className="max-w-xl text-[28px] font-bold leading-tight tracking-tight text-white sm:text-[34px]">
                Start in paper. Prove it in demo. Then decide.
              </h2>
              <p className="mt-2 max-w-xl text-[13px] text-slate-400">
                The engine, the signals and the risk rails are ready. No card, no token needed to see exactly how it thinks.
              </p>
            </div>
            <div className="flex flex-wrap gap-2.5">
              <Link href="/dashboard" className="btn btn-primary px-5 py-2.5 text-[13px]">Open the terminal</Link>
              <Link href="/strategy" className="btn btn-ghost px-5 py-2.5 text-[13px]">Read the playbook</Link>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
