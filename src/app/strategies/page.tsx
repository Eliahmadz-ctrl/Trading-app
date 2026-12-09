import Link from "next/link";
import { StrategyPicker } from "@/components/strategy-picker";
import { STRATEGIES } from "@/lib/strategies";

export const metadata = {
  title: "Strategies — Pulsebot",
  description: "Registered Deriv option strategies, what each bets on, and what the evidence supports.",
};

/**
 * Strategy hub. The single place that answers "which strategies does this desk
 * actually run, and can it justify them".
 */
export default function StrategiesPage() {
  const live = STRATEGIES.filter((s) => s.status === "live").length;

  return (
    <main className="mx-auto max-w-[1320px] px-4 pb-16 sm:px-6">
      <div className="flex flex-col gap-4 py-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">Strategy book</span>
            <span className="pill">{live} live</span>
          </div>
          <h1 className="mt-3 text-[26px] font-semibold tracking-tight text-white sm:text-[30px]">
            Strategies
          </h1>
          <p className="mt-1.5 max-w-2xl text-[12.5px] leading-relaxed text-slate-400">
            A strategy is a claim about something the venue prices badly. Each entry here names its bet, the
            variable that decides it, and what the evidence currently supports — so a strategy can be read and
            rejected on its merits rather than by how good its chart looks.
          </p>
        </div>
        <Link className="btn btn-primary !py-1.5 text-[12px]" href="/dashboard">
          Rise/Fall terminal
        </Link>
      </div>

      <StrategyPicker />

      <section className="mt-8 rounded-2xl border border-white/8 bg-ink-850/60 p-5">
        <h2 className="text-sm font-semibold text-white">Why these are separate pages</h2>
        <p className="mt-1.5 max-w-3xl text-[11.5px] leading-relaxed text-slate-400">
          Direction and volatility strategies need different evidence. A Rise/Fall strategy is scored on win rate
          against a break-even implied by its payout; a barrier strategy is scored on modelled probability against
          the price the venue quotes for that specific barrier. Putting both on one page meant one of the two
          measures was always being read as if it were the other — which is how a 62% win rate gets mistaken for
          an edge when break-even is 83%.
        </p>
        <p className="mt-2 max-w-3xl text-[11.5px] leading-relaxed text-slate-400">
          Every strategy page carries the same floor: it states what is not established, and it reports its own
          sample size. None of them claim a proven edge, because none has one yet.
        </p>
      </section>
    </main>
  );
}
