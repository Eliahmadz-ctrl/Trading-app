"use client";

import Link from "next/link";
import { useState } from "react";
import { useNow } from "@/lib/use-now";
import { publicSignalText, type Analysis } from "@/lib/analysis";

export type SignalCardData = {
  id?: number;
  publicId: string;
  symbol: string;
  displayName: string;
  contractType: string;
  confidence: number;
  entrySpot: number;
  duration: number;
  durationUnit: string;
  entryTime: string;
  expiresAt: string;
  status: string;
  analysis?: Analysis | null;
};

function fmt(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { maximumFractionDigits: value < 10 ? 4 : 2 });
}

function useCountdown(expiresAt: string) {
  const now = useNow();
  // Server render + first client paint keep the neutral placeholder until the
  // shared clock ticks, so hydration never disagrees with the HTML.
  if (now === 0) return "—";
  const diff = new Date(expiresAt).getTime() - now;
  if (diff <= 0) return "closed";
  const seconds = Math.floor(diff / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const statusStyles: Record<string, string> = {
  pending: "border-amber-300/30 bg-amber-300/10 text-amber-200",
  won: "border-rise/35 bg-rise/12 text-emerald-300",
  lost: "border-fall/35 bg-fall/12 text-rose-300",
  void: "border-white/15 bg-white/5 text-slate-400",
};

export function SignalCard({
  signal,
  showActions = true,
  compact = false,
}: {
  signal: SignalCardData;
  showActions?: boolean;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const countdown = useCountdown(signal.expiresAt);
  const isRise = signal.contractType === "RISE";
  const unit = signal.durationUnit === "t" ? "ticks" : "secs";
  const checks = signal.analysis?.checks ?? [];
  const passed = checks.filter((check) => check.passed).length;

  async function copySignal() {
    const text = publicSignalText({
      displayName: signal.displayName,
      publicId: signal.publicId,
      contractType: signal.contractType,
      confidence: signal.confidence,
      entrySpot: signal.entrySpot,
      duration: signal.duration,
      durationUnit: signal.durationUnit,
      expiresAt: signal.expiresAt,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-[linear-gradient(155deg,#0b111b_0%,#070a11_58%,#0a1014_100%)] shadow-[0_30px_80px_-40px_rgba(0,0,0,0.95)]">
      <div
        className="pointer-events-none absolute -right-16 -top-20 h-56 w-56 rounded-full blur-3xl"
        style={{ background: isRise ? "rgba(52,211,153,0.16)" : "rgba(251,113,133,0.16)" }}
      />
      <div className="scan-line absolute inset-x-0 top-0 opacity-60" />
      <div className={`relative ${compact ? "p-4" : "p-5 sm:p-6"}`}>
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-9 w-9 place-items-center rounded-lg border border-white/10 bg-white/5">
              <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" aria-hidden>
                <path d="M2 16h4l2.5-8 3.5 12 3-9 2 5h5" stroke="#c9f75c" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">Deriv · Rise / Fall</p>
              <p className="text-[13.5px] font-semibold text-white">{signal.displayName}</p>
            </div>
          </div>
          <div className="flex flex-col items-end gap-1.5">
            <span className="mono rounded-md border border-white/10 bg-black/40 px-2 py-1 text-[10px] text-slate-400">
              {signal.publicId}
            </span>
            <span className={`pill !px-2 !py-0.5 !text-[9px] ${statusStyles[signal.status] ?? statusStyles.void}`}>
              {signal.status}
            </span>
          </div>
        </div>

        <div className="mt-5 flex items-end justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span
                className={`grid h-11 w-11 place-items-center rounded-xl border text-xl ${
                  isRise ? "border-rise/35 bg-rise/12 text-rise" : "border-fall/35 bg-fall/12 text-fall"
                }`}
              >
                {isRise ? "▲" : "▼"}
              </span>
              <div>
                <p className={`text-[30px] font-bold leading-none tracking-tight ${isRise ? "text-emerald-300" : "text-rose-300"}`}>
                  {isRise ? "RISE" : "FALL"}
                </p>
                <p className="mt-1 text-[11px] text-slate-500">
                  Buy {isRise ? "Rise" : "Fall"} · {signal.duration} {unit} · {signal.symbol}
                </p>
              </div>
            </div>
          </div>
          <div className="text-right">
            <p className="label">Confluence</p>
            <p className="mono text-[26px] font-semibold leading-none text-lime">{signal.confidence}%</p>
            <div className="mt-2 h-1.5 w-24 overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full"
                style={{ width: `${signal.confidence}%`, background: isRise ? "#34d399" : "#fb7185" }}
              />
            </div>
          </div>
        </div>

        <div className={`mt-5 grid gap-2 ${compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-4"}`}>
          {[
            { label: "Entry spot", value: fmt(signal.entrySpot), tone: "text-white" },
            { label: "Duration", value: `${signal.duration} ${unit}`, tone: "text-white" },
            { label: "Expires in", value: countdown, tone: countdown === "closed" ? "text-slate-400" : "text-lime" },
            { label: "Checks", value: checks.length ? `${passed}/${checks.length}` : "—", tone: "text-white" },
          ].map((item) => (
            <div key={item.label} className="rounded-lg border border-white/8 bg-white/[0.035] px-2.5 py-2">
              <p className="text-[9px] uppercase tracking-[0.12em] text-slate-500">{item.label}</p>
              <p className={`mono mt-0.5 text-[13px] font-semibold ${item.tone}`}>{item.value}</p>
            </div>
          ))}
        </div>

        {!compact && checks.length > 0 && (
          <div className="mt-4 space-y-1.5 rounded-xl border border-white/8 bg-black/25 p-3">
            <div className="flex items-center justify-between">
              <p className="label !text-[9px]">Engine checklist</p>
              <p className="text-[9px] text-slate-500">confluence, not probability</p>
            </div>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {checks.map((check) => (
                <div key={check.key} className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="flex items-center gap-1.5 text-slate-400">
                    <span className={`grid h-3.5 w-3.5 place-items-center rounded-full text-[8px] ${check.passed ? "bg-rise/20 text-rise" : "bg-white/8 text-slate-500"}`}>
                      {check.passed ? "✓" : "·"}
                    </span>
                    {check.label}
                  </span>
                  <span className={`mono text-[10px] ${check.passed ? "text-slate-300" : "text-slate-600"}`}>{check.value}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {!compact && (
          <p className="mt-3 line-clamp-2 text-[11px] leading-relaxed text-slate-500">{signal.analysis?.summary ?? "Waiting for engine detail."}</p>
        )}

        {showActions && (
          <div className="mt-4 flex items-center gap-2">
            <button type="button" onClick={copySignal} className="btn btn-primary flex-1 !py-2 text-[12px]">
              {copied ? "Copied ✓" : "Copy signal"}
            </button>
            <Link href={`/signals/${signal.publicId}`} className="btn btn-ghost !py-2 text-[12px]">
              Open card
            </Link>
          </div>
        )}
      </div>
      <div className="flex items-center justify-between border-t border-white/8 bg-black/35 px-5 py-2 text-[9.5px] uppercase tracking-[0.12em] text-slate-600">
        <span>Pulsebot · verified signal</span>
        <span>{new Date(signal.entryTime).toUTCString().slice(5, 22)} UTC</span>
      </div>
    </div>
  );
}
