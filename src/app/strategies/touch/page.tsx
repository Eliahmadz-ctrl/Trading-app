import { StrategySwitcher } from "@/components/strategy-switcher";
import { TouchDesk } from "@/components/touch-desk";
import { CompoundDesk } from "@/components/compound-desk";
import { ensureTouchRuntime, getTouchDeskState } from "@/lib/touch-engine";
import type { TouchDeskState } from "@/lib/touch-engine";
import { ensureCompoundRows, getCompoundDeskState, measureCompound } from "@/lib/compound-engine";
import type { CompoundDesk as CompoundDeskState } from "@/lib/compound-engine";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const metadata = {
  title: "Touch / No Touch desk — Pulsebot",
  description:
    "Barrier engine: measured volatility, a real quoted ladder, nearest qualifying barrier, and the rails that stop it.",
};

/**
 * The Touch desk.
 *
 * This replaces the old stack of three static panels (analyser, bot control,
 * catalogue) with the same shape as the Rise/Fall terminal, because a strategy
 * you cannot watch run is not running — it is a calculator. The engine cycles on
 * its own while the process is alive; this page is the window onto it.
 */
export default async function TouchStrategyPage() {
  ensureTouchRuntime();

  let desk: TouchDeskState | null = null;
  let error: string | null = null;
  try {
    desk = await getTouchDeskState();
  } catch (caught) {
    // The desk is the page, so a database failure has to say so plainly rather
    // than render a shell that looks like an idle engine.
    error = caught instanceof Error ? caught.message : "Could not read Touch engine state";
  }

  // The second bot is read separately: a failure in the ladder must not blank the
  // Touch desk above it, and vice versa. Two engines, two error paths.
  let compound: CompoundDeskState | null = null;
  let compoundError: string | null = null;
  let compoundMeasurement: Awaited<ReturnType<typeof measureCompound>> | null = null;
  try {
    await ensureCompoundRows();
    compound = await getCompoundDeskState();
    // Measured at the rung's own stake, and never allowed to fail the page: a
    // feed outage leaves the ladder card without a verdict rather than blanking
    // both desks.
    compoundMeasurement = await measureCompound({
      symbol: compound.config.symbol,
      minutes: compound.config.durationMinutes,
      stake: compound.state.nextStake || compound.config.principal,
    });
  } catch (caught) {
    compoundError = caught instanceof Error ? caught.message : "Could not read the compounding ladder";
  }

  return (
    <main>
      <div className="mx-auto max-w-[1440px] px-4 pt-4 sm:px-6">
        <StrategySwitcher activeId="touch" />
      </div>
      {desk ? (
        <>
          <TouchDesk initial={desk} />
          {compound ? (
            <div className="mx-auto max-w-[1440px] px-4 pb-16 sm:px-6">
              <CompoundDesk initial={compound} initialMeasurement={compoundMeasurement} />
            </div>
          ) : (
            <div className="mx-auto max-w-[1440px] px-4 pb-16 sm:px-6">
              <div className="mt-10 rounded-2xl border border-rose-400/25 bg-rose-400/[0.05] p-5">
                <p className="text-[13px] font-semibold text-rose-200">The compounding ladder could not be read</p>
                <p className="mt-1 text-[11.5px] leading-relaxed text-rose-200/75">
                  {compoundError ?? "Unknown error"} — the Touch desk above is unaffected.
                </p>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="mx-auto max-w-[1440px] px-4 py-10 sm:px-6">
          <div className="rounded-2xl border border-rose-400/25 bg-rose-400/[0.05] p-5">
            <p className="text-[13px] font-semibold text-rose-200">The Touch engine could not be read</p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-rose-200/75">
              {error ?? "Unknown error"} — no state is being shown rather than a plausible-looking empty one. The
              paper engine needs its database; check DATABASE_URL and reload.
            </p>
          </div>
        </div>
      )}
    </main>
  );
}
