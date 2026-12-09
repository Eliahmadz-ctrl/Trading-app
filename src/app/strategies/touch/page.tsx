import { StrategySwitcher } from "@/components/strategy-switcher";
import { TouchDesk } from "@/components/touch-desk";
import { ensureTouchRuntime, getTouchDeskState } from "@/lib/touch-engine";
import type { TouchDeskState } from "@/lib/touch-engine";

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

  return (
    <main>
      <div className="mx-auto max-w-[1440px] px-4 pt-4 sm:px-6">
        <StrategySwitcher activeId="touch" />
      </div>
      {desk ? (
        <TouchDesk initial={desk} />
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
