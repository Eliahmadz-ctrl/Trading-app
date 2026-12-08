import Link from "next/link";
import { SignalBoard } from "@/components/signal-board";
import { ensureRuntime, listSignals } from "@/lib/bot";
import { withDeadline } from "@/lib/deadline";
import type { SignalDTO } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function SignalsPage() {
  ensureRuntime();
  let signals: SignalDTO[] = [];
  try {
    // Bounded: a cold database must not block the public tape from painting.
    signals = await withDeadline(listSignals(48), 2_500);
  } catch {
    signals = [];
  }

  return (
    <main className="mx-auto max-w-[1320px] px-4 py-8 sm:px-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">
              <span className="live-dot h-1.5 w-1.5 rounded-full bg-lime" />
              Public signal tape
            </span>
            <span className="pill">Free to consume</span>
            <span className="pill">Auto-graded</span>
          </div>
          <h1 className="mt-3 text-[30px] font-bold tracking-tight text-white sm:text-[36px]">Rise / Fall signals</h1>
          <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-slate-400">
            Every qualified setup, published the moment the confluence gate passes. Signals are open to everyone — the same
            tape powers the auto-trader. Outcomes are settled from the live tick stream after expiry, winners and losers alike.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/api/signals" className="btn btn-ghost !py-2 text-[12px]">JSON endpoint</Link>
          <Link href="/dashboard" className="btn btn-primary !py-2 text-[12px]">Trade with the bot</Link>
        </div>
      </div>

      <div className="mt-6">
        <SignalBoard initialSignals={signals} />
      </div>

      <div className="mt-10 grid gap-3 lg:grid-cols-3">
        <div className="card p-5">
          <p className="section-title">How to read a card</p>
          <ul className="mt-3 space-y-2 text-[11.5px] leading-relaxed text-slate-400">
            <li><span className="text-white">Direction</span> — Rise (CALL) or Fall (PUT) on the named synthetic index.</li>
            <li><span className="text-white">Entry spot</span> — the price when the signal fired. Execute close to it for a fair fill.</li>
            <li><span className="text-white">Duration</span> — ticks, not seconds. A 5-tick contract settles after five prints.</li>
            <li><span className="text-white">Confluence</span> — how many weighted filters agreed. Not a win probability.</li>
          </ul>
        </div>
        <div className="card p-5">
          <p className="section-title">Signal API</p>
          <pre className="mt-3 overflow-x-auto rounded-lg border border-white/8 bg-black/50 p-3 text-[10.5px] leading-relaxed text-slate-300">
{`GET /api/signals?limit=20
GET /api/signals/PUBLIC-ID
POST /api/signals  (fresh scan)`}
          </pre>
          <Link href="/strategy#api" className="mt-3 inline-block text-[11.5px] text-lime hover:underline">Read the API docs →</Link>
        </div>
        <div className="card border-amber-400/20 bg-amber-400/[0.04] p-5">
          <p className="section-title !text-amber-200">Before you copy anything</p>
          <p className="mt-2 text-[11.5px] leading-relaxed text-amber-200/80">
            At a 95% payout the break-even accuracy is 52.63%. Small samples can look profitable by luck. Verify on a demo
            account, size positions so a 10-trade losing streak is survivable, and never trade funds you cannot lose.
          </p>
        </div>
      </div>
    </main>
  );
}
