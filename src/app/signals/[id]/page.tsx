import Link from "next/link";
import { notFound } from "next/navigation";
import { SignalCard } from "@/components/signal-card";
import { Meter } from "@/components/charts";
import { getSignalByPublicId, listSignals } from "@/lib/bot";
import type { SignalDTO } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function SignalDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let signal: SignalDTO | null = null;
  let related: Awaited<ReturnType<typeof listSignals>> = [];
  try {
    signal = await getSignalByPublicId(decodeURIComponent(id).toUpperCase());
    related = (await listSignals(6)).filter((row) => row.publicId !== signal?.publicId).slice(0, 3);
  } catch {
    signal = null;
  }
  if (!signal) notFound();

  const isRise = signal.contractType === "RISE";
  const checks = signal.analysis?.checks ?? [];
  const breakdown = checks.map((check) => ({
    ...check,
    contribution: Math.round(check.bias * check.weight),
  }));
  const outcome =
    signal.status === "won"
      ? { label: "Target hit", tone: "text-emerald-300", body: "Exit settled above entry — the Rise call paid out." }
      : signal.status === "lost"
        ? { label: "Stopped out", tone: "text-rose-300", body: "Exit settled on the wrong side of entry. The tape is random; sizing is what protects you." }
        : { label: "Awaiting settlement", tone: "text-amber-200", body: "The engine grades this signal automatically once the contract duration elapses." };

  return (
    <main className="mx-auto max-w-[1320px] px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-slate-500">
        <Link href="/signals" className="hover:text-lime">Signals</Link>
        <span>/</span>
        <span className="mono text-slate-300">{signal.publicId}</span>
        <span className="pill ml-auto">{signal.source} issued</span>
        <span className="pill">{new Date(signal.entryTime).toUTCString()}</span>
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-[0.92fr_1.08fr]">
        <div>
          <SignalCard signal={signal} />
          <div className="mt-3 rounded-xl border border-white/8 bg-black/25 p-3 text-[11.5px] leading-relaxed text-slate-400">
            <p className="label">How to trade this call</p>
            <ol className="mt-2 list-inside list-decimal space-y-1">
              <li>Open the Deriv {isRise ? "Rise" : "Fall"} contract on <span className="text-white">{signal.displayName}</span>.</li>
              <li>Set duration to <span className="mono text-white">{signal.duration} {signal.durationUnit === "t" ? "ticks" : "seconds"}</span>.</li>
              <li>Enter close to <span className="mono text-white">{signal.entrySpot}</span>; skip if the spot has already drifted.</li>
              <li>Keep stake at 1–2% of balance. This is a confluence signal, not a guarantee.</li>
            </ol>
          </div>
        </div>

        <div className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-3">
            <div className="card px-3.5 py-3">
              <p className="label">Confidence</p>
              <p className={`mono mt-1 text-[22px] font-semibold ${isRise ? "text-emerald-300" : "text-rose-300"}`}>{signal.confidence}%</p>
              <div className="mt-2"><Meter value={signal.confidence} tone={isRise ? "rise" : "fall"} /></div>
            </div>
            <div className="card px-3.5 py-3">
              <p className="label">Entry → Exit</p>
              <p className="mono mt-1 text-[17px] font-semibold text-white">{signal.entrySpot.toLocaleString("en-US", { maximumFractionDigits: 2 })}</p>
              <p className="mono text-[11px] text-slate-500">→ {signal.exitSpot ? signal.exitSpot.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "pending"}</p>
            </div>
            <div className="card px-3.5 py-3">
              <p className="label">Bias score</p>
              <p className="mono mt-1 text-[22px] font-semibold text-white">{signal.bias >= 0 ? "+" : ""}{signal.bias.toFixed(2)}</p>
              <p className="text-[10px] text-slate-500">-1 fall · +1 rise</p>
            </div>
          </div>

          <div className="card p-4 sm:p-5">
            <div className="flex items-center justify-between">
              <p className="section-title">Engine breakdown</p>
              <span className="pill !px-2 !py-0.5 !text-[9px]">{checks.filter((c) => c.passed).length}/{checks.length} passed</span>
            </div>
            <div className="mt-3 space-y-2.5">
              {breakdown.map((check) => (
                <div key={check.key}>
                  <div className="flex items-center justify-between gap-2 text-[11.5px]">
                    <span className="flex items-center gap-2 text-slate-300">
                      <span className={`grid h-3.5 w-3.5 place-items-center rounded-full text-[8px] ${check.passed ? "bg-rise/20 text-rise" : "bg-white/8 text-slate-500"}`}>
                        {check.passed ? "✓" : "·"}
                      </span>
                      {check.label}
                      <span className="text-[9px] text-slate-600">w{check.weight}</span>
                    </span>
                    <span className="mono text-[10px] text-slate-400">{check.value}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-2">
                    <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/6">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.min(100, Math.abs(check.contribution) * 4)}%`,
                          marginLeft: check.contribution < 0 ? "auto" : undefined,
                          background: check.contribution >= 0 ? "#34d399" : "#fb7185",
                        }}
                      />
                    </div>
                    <span className="mono w-9 text-right text-[9.5px] text-slate-500">{check.contribution >= 0 ? "+" : ""}{check.contribution}</span>
                  </div>
                  <p className="mt-0.5 text-[10px] text-slate-600">{check.detail}</p>
                </div>
              ))}
              {breakdown.length === 0 && <p className="text-[11.5px] text-slate-500">Detailed breakdown is stored with signals generated by this engine build.</p>}
            </div>
            <p className={`mt-3 rounded-lg px-3 py-2 text-[11px] ${signal.status === "won" ? "bg-rise/8" : signal.status === "lost" ? "bg-fall/8" : "bg-amber-300/8"} ${outcome.tone}`}>
              <strong className="font-semibold">{outcome.label}.</strong> {outcome.body}
            </p>
          </div>

          <div className="card p-4 sm:p-5">
            <p className="section-title">Share or automate this signal</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link href="/dashboard" className="btn btn-primary !py-2 text-[12px]">Execute in terminal</Link>
              <a href={`/api/signals/${signal.publicId}`} className="btn btn-ghost !py-2 text-[12px]">Raw JSON</a>
              <Link href="/strategy#api" className="btn btn-ghost !py-2 text-[12px]">API docs</Link>
            </div>
            <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
              Public ID <span className="mono text-slate-300">{signal.publicId}</span> is permanent. Re-publishing this card does not
              change the entry spot, so followers should compare it against the live quote before entering.
            </p>
          </div>
        </div>
      </div>

      {related.length > 0 && (
        <div className="mt-8">
          <p className="section-title">More from the tape</p>
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            {related.map((row) => (
              <Link key={row.id} href={`/signals/${row.publicId}`} className="card card-hover p-3.5 transition">
                <div className="flex items-center justify-between">
                  <span className="mono text-[10px] text-slate-500">{row.publicId}</span>
                  <span className={`text-[10.5px] font-semibold ${row.contractType === "RISE" ? "text-emerald-300" : "text-rose-300"}`}>{row.contractType}</span>
                </div>
                <p className="mt-1.5 text-[12px] text-slate-200">{row.displayName}</p>
                <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
                  <span className="mono">{row.confidence}% · {row.duration}t</span>
                  <span className={`pill !px-1.5 !py-0.5 !text-[8px] ${row.status === "won" ? "pill-rise" : row.status === "lost" ? "pill-fall" : ""}`}>{row.status}</span>
                </div>
              </Link>
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
