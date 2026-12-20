import { NextResponse } from "next/server";
import {
  ensureOverUnderRows,
  getOverUnderDeskState,
  measureOverUnder,
  resetOverUnderSession,
  runOverUnderCycle,
  startOverUnderBot,
  tickOverUnderIfDue,
  stopOverUnderBot,
  updateOverUnderConfig,
} from "@/lib/over-under";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * GET /api/over-under — the digit desk's state.
 *
 *   ?measure=1  also quote the contract and count the digits (no buy)
 *   ?tick=0     read only, skip the auto-cycle
 *
 * Reading never buys. Only `start` plus a due cycle, or an explicit `cycle`
 * while running, can place an order — the contract the other desk routes hold.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  try {
    await ensureOverUnderRows();

    if (url.searchParams.get("tick") !== "0") {
      // The poll is the scheduler on a serverless host, so it both drives the
      // engine AND has to be prevented from driving it twice at once — the
      // guard checks a persisted clock, not just an in-process flag.
      try {
        await tickOverUnderIfDue();
      } catch {
        /* the desk still renders; the failure surfaces on the next read */
      }
    }

    const desk = await getOverUnderDeskState();

    if (url.searchParams.get("measure") === "1") {
      // Measured at the rung the ladder would actually place next: the payout,
      // and therefore the break-even, changes with the stake.
      const measurement = await measureOverUnder({ stake: desk.nextStake });
      return NextResponse.json({ ok: true, desk, measurement });
    }

    return NextResponse.json({ ok: true, desk });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "Could not read the Over/Under desk" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/over-under — controls.
 *
 *   start    { mode }  begin in paper, demo or live
 *   stop               stop it, keeping the rung it reached
 *   reset              back to rung 1 at the principal, fresh attempt budget
 *   config   { ... }   change barrier, side, stake, ladder or rails
 *   cycle               one ladder step now
 */
export async function POST(request: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const action = typeof body.action === "string" ? body.action : "";

  try {
    switch (action) {
      case "start": {
        const mode = body.mode === "demo" || body.mode === "live" ? body.mode : "paper";
        await startOverUnderBot(mode);
        return NextResponse.json({ ok: true, desk: await getOverUnderDeskState() });
      }
      case "stop": {
        await stopOverUnderBot("stopped by operator");
        return NextResponse.json({ ok: true, desk: await getOverUnderDeskState() });
      }
      case "reset": {
        await resetOverUnderSession();
        return NextResponse.json({ ok: true, desk: await getOverUnderDeskState() });
      }
      case "cycle": {
        const { state } = await ensureOverUnderRows();
        if (!state.running) {
          return NextResponse.json({ ok: false, error: "Start the bot before stepping it." }, { status: 400 });
        }
        const result = await runOverUnderCycle("manual");
        return NextResponse.json({ ok: true, result, desk: await getOverUnderDeskState() });
      }
      case "config": {
        // Both call shapes arrive here: the settings form sends `{ config: {...} }`
        // and individual controls send the field at the top level. Reading only
        // one made the other report success while changing nothing.
        const topLevel = Object.fromEntries(
          Object.entries(body).filter(([key]) => key !== "action" && key !== "config"),
        );
        const patch = {
          ...topLevel,
          ...((body.config ?? {}) as Record<string, unknown>),
        } as Record<string, unknown>;
        if (Object.keys(patch).length === 0) {
          return NextResponse.json({ ok: false, error: "Nothing to change in that request." }, { status: 400 });
        }
        await updateOverUnderConfig(patch);
        return NextResponse.json({ ok: true, desk: await getOverUnderDeskState() });
      }
      default:
        return NextResponse.json({ ok: false, error: `Unknown action "${action}"` }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "Request failed" },
      { status: 500 },
    );
  }
}
