"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { SignalDTO } from "@/lib/types";
import { SignalCard } from "@/components/signal-card";

const FILTERS = ["ALL", "RISE", "FALL"] as const;
const STATUS_FILTERS = ["all", "pending", "won", "lost"] as const;

export function SignalBoard({ initialSignals }: { initialSignals: SignalDTO[] }) {
  const [signals, setSignals] = useState<SignalDTO[]>(initialSignals);
  const [side, setSide] = useState<(typeof FILTERS)[number]>("ALL");
  const [status, setStatus] = useState<(typeof STATUS_FILTERS)[number]>("all");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/signals?limit=48", { cache: "no-store" });
      const json = (await response.json()) as { ok: boolean; signals?: SignalDTO[] };
      if (json.ok && json.signals) setSignals(json.signals);
    } catch {
      /* keep last */
    }
  }, []);

  useEffect(() => {
    // Kick the first fetch off the effect body so it never blocks paint.
    const kickoff = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 12_000);
    return () => {
      clearTimeout(kickoff);
      clearInterval(timer);
    };
  }, [load]);

  const filtered = useMemo(
    () =>
      signals.filter(
        (signal) =>
          (side === "ALL" || signal.contractType === side) && (status === "all" || signal.status === status),
      ),
    [signals, side, status],
  );

  const stats = useMemo(() => {
    const settled = signals.filter((signal) => signal.status === "won" || signal.status === "lost");
    const wins = settled.filter((signal) => signal.status === "won").length;
    const avg = signals.length ? signals.reduce((acc, signal) => acc + signal.confidence, 0) / signals.length : 0;
    return {
      total: signals.length,
      settled: settled.length,
      winRate: settled.length ? ((wins / settled.length) * 100).toFixed(1) : "0.0",
      avg: avg.toFixed(1),
    };
  }, [signals]);

  async function generate() {
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch("/api/signals", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const json = (await response.json()) as { ok: boolean; error?: string; signal?: SignalDTO };
      setNotice(json.ok ? "Fresh signal broadcast to the feed." : json.error ?? "No qualified setup right now.");
      if (json.ok) await load();
    } catch {
      setNotice("Could not reach the signal engine.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {[
          { label: "Signals on tape", value: `${stats.total}` },
          { label: "Graded", value: `${stats.settled}` },
          { label: "Hit rate", value: `${stats.winRate}%` },
          { label: "Avg confluence", value: `${stats.avg}%` },
        ].map((item) => (
          <div key={item.label} className="card px-3.5 py-3">
            <p className="label">{item.label}</p>
            <p className="mono mt-1 text-[18px] font-semibold text-white">{item.value}</p>
          </div>
        ))}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-white/10 bg-black/30 p-0.5">
          {FILTERS.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setSide(option)}
              className={`rounded-md px-3 py-1 text-[11px] font-semibold transition ${side === option ? "bg-white/10 text-white" : "text-slate-500 hover:text-white"}`}
            >
              {option === "ALL" ? "All calls" : option === "RISE" ? "Rise ▲" : "Fall ▼"}
            </button>
          ))}
        </div>
        <div className="flex rounded-lg border border-white/10 bg-black/30 p-0.5">
          {STATUS_FILTERS.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setStatus(option)}
              className={`rounded-md px-3 py-1 text-[11px] font-semibold capitalize transition ${status === option ? "bg-white/10 text-white" : "text-slate-500 hover:text-white"}`}
            >
              {option}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => void generate()} disabled={busy} className="btn btn-primary ml-auto !py-1.5 text-[11.5px]">
          {busy ? "Scanning…" : "Run a live scan"}
        </button>
      </div>

      {notice && (
        <p className="mt-3 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[11.5px] text-slate-300">{notice}</p>
      )}

      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {filtered.map((signal) => (
          <SignalCard key={signal.id} signal={signal} compact />
        ))}
      </div>

      {filtered.length === 0 && (
        <div className="mt-4 rounded-2xl border border-dashed border-white/12 bg-black/25 px-6 py-14 text-center">
          <p className="text-2xl">◎</p>
          <p className="mt-2 text-[13.5px] font-semibold text-white">Nothing matches these filters</p>
          <p className="mx-auto mt-1 max-w-md text-[12px] text-slate-500">
            The engine abstains unless at least three filters agree and confidence clears its gate. Run a scan, or loosen the
            filters — the tape will fill as the market qualifies.
          </p>
        </div>
      )}
    </div>
  );
}
