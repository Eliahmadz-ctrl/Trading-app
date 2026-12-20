import { OverUnderDesk } from "@/components/over-under-desk";
import { ensureOverUnderRows, getOverUnderDeskState } from "@/lib/over-under";
import type { OverUnderDesk as DeskState } from "@/lib/over-under";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = {
  title: "Over / Under desk — Pulsebot",
  description:
    "Digit strategy: the last-digit distribution counted off the live tape, priced against what the venue charges to clear a barrier, on a compounding ladder.",
};

/**
 * The Over/Under desk.
 *
 * Reads the engine once on the server so the first paint is the real state — a
 * client-side fetch would mount the desk with an empty ladder and then fill it
 * in, which on a slow gateway reads as "the bot is at rung 0" rather than "the
 * desk has not loaded yet".
 */
export default async function OverUnderStrategyPage() {
  await ensureOverUnderRows();

  let desk: DeskState | null = null;
  let error: string | null = null;
  try {
    desk = await getOverUnderDeskState();
  } catch (caught) {
    // The desk is the page, so a database failure has to say so plainly rather
    // than render a shell that looks like an idle engine.
    error = caught instanceof Error ? caught.message : "Could not read the Over/Under desk";
  }

  return (
    <main className="mx-auto max-w-[1440px] px-4 pb-16 sm:px-6">
      <div className="flex flex-col gap-4 py-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="pill pill-lime">Over / Under</span>
            <span className="pill">DIGITOVER · DIGITUNDER</span>
          </div>
          <h1 className="mt-3 text-[26px] font-semibold tracking-tight text-white sm:text-[30px]">
            Digit desk
          </h1>
          <p className="mt-1.5 max-w-2xl text-[12.5px] leading-relaxed text-slate-400">
            Bet on whether the last digit of the exit tick lands above or below a barrier you choose. The
            distribution is counted off the live tape rather than assumed uniform, and the contract is only
            bought when that count clears the break-even the payout implies.
          </p>
        </div>
      </div>

      {error ? (
        <div className="rounded-2xl border border-fall/35 bg-[#1a0f12]/70 p-5">
          <h2 className="text-sm font-semibold text-rose-200">The desk could not start</h2>
          <p className="mt-1.5 text-[12px] text-rose-200/80">{error}</p>
        </div>
      ) : desk ? (
        <OverUnderDesk initial={desk} />
      ) : (
        <div className="rounded-2xl border border-white/8 bg-ink-850/60 p-5 text-[12px] text-slate-500">
          Loading the Over/Under desk…
        </div>
      )}

      <section className="mt-8 rounded-2xl border border-white/8 bg-ink-850/60 p-5">
        <h2 className="text-sm font-semibold text-white">What this strategy claims — and does not</h2>
        <p className="mt-1.5 max-w-3xl text-[11.5px] leading-relaxed text-slate-400">
          Digit contracts are the one place where the null hypothesis is a real price: Deriv quotes{" "}
          <span className="mono text-slate-300">(9−b)/10</span> for Over and{" "}
          <span className="mono text-slate-300">b/10</span> for Under, which is exactly what a uniform
          distribution gives. This desk does not assume that — it counts the digits that actually appeared —
          but counting a distribution is not the same as proving it is biased. The tape may simply be uniform.
        </p>
        <p className="mt-2 max-w-3xl text-[11.5px] leading-relaxed text-slate-400">
          So the ladder here does what the other compounding ladder does: it reshapes the distribution of
          outcomes without changing the expected value of any single trade. A loss at any rung costs exactly
          the principal, and the failed-attempt budget caps the session before a dollar is risked. Whether the
          digits carry an edge at all is a question for the ledger, and the ledger is empty.
        </p>
      </section>

    </main>
  );
}
