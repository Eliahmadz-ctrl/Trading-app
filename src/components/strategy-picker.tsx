import Link from "next/link";
import { STRATEGIES } from "@/lib/strategies";

/**
 * The strategy hub.
 *
 * Each card states what the strategy bets on, what decides it, and what the
 * evidence currently supports. The evidence line is not decoration: a strategy
 * page that only sells the upside is how a desk ends up running four bets it
 * cannot justify.
 */

const DRIVER_LABEL: Record<string, string> = {
  direction: "Direction",
  volatility: "Volatility",
  pricing: "Pricing",
  digits: "Digits",
};

const DRIVER_HINT: Record<string, string> = {
  direction: "Which way price ends up",
  volatility: "How far price travels",
  pricing: "How the venue prices it",
  digits: "Which digit price lands on",
};

export function StrategyPicker({ activeId }: { activeId?: string }) {
  return (
    <section className="mt-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Strategies</h2>
          <p className="mt-1 max-w-2xl text-[11.5px] leading-relaxed text-slate-400">
            Each strategy bets on something different, and each is judged by its own measure. A direction
            strategy is scored on win rate against break-even; a barrier strategy on modelled clearance over the
            quoted price. Mixing them into one page made both harder to read.
          </p>
        </div>
        <span className="pill">{STRATEGIES.length} registered</span>
      </div>

      <div className="mt-4 grid gap-3 md:grid-cols-3">
        {STRATEGIES.map((strategy) => {
          const active = strategy.id === activeId;
          return (
            <Link
              className={`group flex flex-col rounded-2xl border p-4 transition ${
                active
                  ? "border-lime/40 bg-lime/[0.06]"
                  : "border-white/8 bg-ink-850/60 hover:border-white/16 hover:bg-ink-850"
              }`}
              href={strategy.href}
              key={strategy.id}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-[0.09em] text-slate-500">
                    {DRIVER_LABEL[strategy.driver]} · {strategy.contracts.join(" · ")}
                  </p>
                  <h3 className="mt-1 text-[13.5px] font-semibold text-white">{strategy.name}</h3>
                </div>
                <span
                  className={`pill !px-2 !py-0.5 !text-[9px] ${
                    strategy.status === "live" ? "" : "opacity-70"
                  }`}
                >
                  {strategy.status === "live" ? "LIVE" : "RESEARCH"}
                </span>
              </div>

              <p className="mt-2 text-[11.5px] leading-relaxed text-slate-300">{strategy.premise}</p>

              <p className="mt-2 text-[10px] uppercase tracking-[0.08em] text-slate-600">
                {DRIVER_HINT[strategy.driver]}
              </p>

              <p className="mt-3 border-t border-white/6 pt-2.5 text-[10.5px] leading-relaxed text-slate-500">
                {strategy.evidence}
              </p>

              <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-semibold text-lime">
                {active ? "You are here" : "Open"}
                <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" aria-hidden>
                  <path
                    d="M3 8h9M8.5 4l4 4-4 4"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
            </Link>
          );
        })}
      </div>

      <p className="mt-3 text-[10.5px] leading-relaxed text-slate-500">
        Adding a strategy means registering it in <code className="text-slate-400">src/lib/strategies.ts</code> and
        adding a page under <code className="text-slate-400">/strategies</code>. The navigation and this picker both
        read that list, so there is one place to change.
      </p>
    </section>
  );
}
