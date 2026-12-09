import Link from "next/link";
import { TouchAnalyser } from "@/components/touch-analyser";
import { TouchBot } from "@/components/touch-bot";
import { StrategySwitcher } from "@/components/strategy-switcher";
import { getState } from "@/lib/bot";
import type { BotState } from "@/lib/types";
import { STRATEGY_BY_ID } from "@/lib/strategies";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = {
  title: "Touch / No Touch — Pulsebot",
  description:
    "Barrier strategy: measured volatility, modelled touch probabilities, and a bot that trades clearance over the quoted break-even.",
};

/**
 * Touch / No Touch has its own page because it is a different kind of bet from
 * Rise/Fall. It does not ask which way price goes, so it does not belong beside
 * a direction engine whose whole diagnostic apparatus is directional.
 */
export default async function TouchStrategyPage() {
  let state: BotState | null = null;
  try {
    state = await getState();
  } catch {
    state = null; // the analyser works without accounts; only execution needs them
  }

  const strategy = STRATEGY_BY_ID.get("touch");

  return (
    <main className="mx-auto max-w-[1320px] px-4 pb-16 sm:px-6">
      <div className="flex flex-col gap-4 py-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">Strategy</span>
            <span className="pill">ONETOUCH · NOTOUCH</span>
            <span className="pill">Volatility</span>
          </div>
          <h1 className="mt-3 text-[26px] font-semibold tracking-tight text-white sm:text-[30px]">
            Touch / No Touch
          </h1>
          <p className="mt-1.5 max-w-2xl text-[12.5px] leading-relaxed text-slate-400">
            {strategy?.premise}
          </p>
        </div>
        <Link className="btn btn-ghost !py-1.5 text-[12px]" href="/strategies">
          All strategies
        </Link>
      </div>

      <StrategySwitcher activeId="touch" />

      {/* The evidence caveat sits above the tools, not below them. A reader who
          stops after the first chart should still have seen it. */}
      <div className="mt-4 rounded-2xl border border-amber-400/25 bg-amber-400/[0.05] p-4">
        <p className="text-[11.5px] leading-relaxed text-amber-100">
          <strong className="font-semibold">What is and is not established here.</strong> The probability model is
          sound as a model: it measures volatility from real ticks and inverts the reflection principle. What is
          not established is that Deriv misprices these barriers. A model showing clearance over the quoted
          break-even is more likely to be the model&apos;s error than free money — which is why the bot refuses
          thin clearance, states its own bias, and needs settled results before it can be believed.
        </p>
      </div>

      <TouchAnalyser />
      <TouchBot accounts={state?.accounts ?? []} />
    </main>
  );
}
