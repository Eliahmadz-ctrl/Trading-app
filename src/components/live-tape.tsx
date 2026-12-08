"use client";

import { useMemo } from "react";
import { PriceChart } from "@/components/charts";
import { useLiveSymbol } from "@/lib/deriv-stream";
import { MARKETS } from "@/lib/analysis";
import type { Analysis } from "@/lib/analysis";

const SYMBOL = "R_100";

/**
 * Public landing-page tape. Opens its own live Deriv WebSocket in the browser
 * (Deriv's public tick feed needs no credentials and allows cross-origin
 * connections), so the hero chart and the "feed connected" line are real even
 * when this page is served as a static/edge asset.
 */
export function LiveTape({ minConfidence = 68, duration = 5 }: { minConfidence?: number; duration?: number }) {
  const live = useLiveSymbol(SYMBOL, { minConfidence, duration, payoutRate: 0.95 });
  const analysis: Analysis | null = live.analysis;
  const spot = analysis?.price ?? live.ticks[live.ticks.length - 1]?.quote ?? 0;
  const change = analysis?.indicators.changePct ?? 0;

  const status = useMemo(() => {
    if (live.status === "live") {
      const cadence = live.cadence ? ` · ${(live.cadence / 1000).toFixed(1)}s` : "";
      // Name the pipe, not just "connected": direct socket vs same-origin relay.
      const path = live.transport === "relay" ? " · via site relay" : live.transport === "direct" ? " · direct" : "";
      return { tone: "text-emerald-300", dot: "bg-rise", text: `Live Deriv ticks${cadence}${path}` };
    }
    if (live.status === "connecting") {
      return { tone: "text-sky-300", dot: "bg-sky-400", text: "Connecting to Deriv's live feed…" };
    }
    if (live.status === "reconnecting") {
      return { tone: "text-amber-300", dot: "bg-amber-400", text: "Live feed dropped — reconnecting" };
    }
    if (live.status === "offline") {
      return { tone: "text-rose-300", dot: "bg-fall", text: "Live feed offline in this browser" };
    }
    return { tone: "text-slate-500", dot: "bg-slate-500", text: "Starting live feed…" };
  }, [live.status, live.cadence, live.transport]);

  return (
    <div className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/6 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span className="grid h-8 w-8 place-items-center rounded-lg border border-lime/30 bg-lime/10">
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" aria-hidden>
              <path d="M2 15h4l2.5-7 3.5 11 3-8 2 4h5" stroke="#c9f75c" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <div>
            <p className="text-[12.5px] font-semibold text-white">{MARKETS[SYMBOL]?.name ?? SYMBOL}</p>
            <p className="text-[10px] uppercase tracking-[0.12em] text-slate-500">Deriv rise / fall · live ticks</p>
          </div>
        </div>
        <div className="text-right">
          <p className="mono text-[18px] font-semibold leading-tight text-white">
            {spot ? spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—"}
          </p>
          <p className={`text-[11px] font-semibold ${change >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {spot ? `${change >= 0 ? "+" : ""}${change.toFixed(3)}%` : "waiting for ticks"}
          </p>
        </div>
      </div>

      <div className="p-3">
        {live.ticks.length > 2 ? (
          <PriceChart ticks={live.ticks.slice(-240)} analysis={analysis} height={210} />
        ) : (
          <div className="grid h-[210px] place-items-center rounded-xl border border-white/8 bg-black/25 text-center">
            <div>
              <span className="mx-auto grid h-9 w-9 place-items-center rounded-full border border-white/10 bg-white/5 text-sm">◎</span>
              <p className="mt-2 text-[12px] text-slate-400">Waiting for the first live ticks from Deriv…</p>
              {live.error && <p className="mono mt-1 text-[10.5px] text-amber-300/80">{live.error}</p>}
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/6 px-4 py-2.5">
        <p className={`flex items-center gap-2 text-[11px] ${status.tone}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${status.dot} ${live.status === "live" ? "live-dot" : ""}`} />
          {status.text}
        </p>
        <p className="text-[10.5px] text-slate-500">
          {live.ticksReceived > 0 ? `${live.ticksReceived} ticks this session` : "no ticks yet"}
          {live.reconnects > 0 ? ` · ${live.reconnects} reconnect${live.reconnects === 1 ? "" : "s"}` : ""}
        </p>
      </div>
    </div>
  );
}

/** Compact live status line used under the hero stats. */
export function LiveStatusLine() {
  const live = useLiveSymbol(SYMBOL, { minConfidence: 68, duration: 5, payoutRate: 0.95 });
  const tone =
    live.status === "live"
      ? { dot: "bg-rise", text: "Live Deriv feed connected in your browser · streaming ticks", color: "text-slate-500" }
      : live.status === "connecting"
        ? { dot: "bg-sky-400", text: "Connecting to Deriv's live feed…", color: "text-sky-300/80" }
        : live.status === "reconnecting"
          ? { dot: "bg-amber-400", text: "Live feed dropped — reconnecting automatically", color: "text-amber-300/80" }
          : { dot: "bg-fall", text: "Live feed offline in this browser", color: "text-rose-300/80" };
  return (
    <p className={`mt-5 flex items-center gap-2 text-[11px] ${tone.color}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} />
      {tone.text}
    </p>
  );
}
