import { NextResponse } from "next/server";
import {
  ensureCompoundRows,
  getCompoundDeskState,
  resetCompoundSession,
  runCompoundCycle,
  startCompoundBot,
  stopCompoundBot,
  tickCompoundIfDue,
  updateCompoundConfig,
} from "@/lib/compound-engine";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * GET  /api/touch/compound — the ladder's full state.
 *
 * Reading never buys. Only `start` plus a due cycle, or an explicit `cycle` while
 * running, can place an order — the same contract the Touch engine route holds to.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  try {
    await ensureCompoundRows();
    if (url.searchParams.get("tick") !== "0") {
      try {
        await tickCompoundIfDue();
      } catch {
        /* the desk still renders; the failure surfaces on the next read */
      }
    }
    const desk = await getCompoundDeskState();
    return NextResponse.json({ ok: true, desk });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "Could not read the ladder" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/touch/compound — controls.
 *
 *   start    { mode }   begin the ladder in paper, demo or live
 *   stop                stop it, keeping the rung it reached
 *   reset               back to rung 1 at the principal, fresh attempt budget
 *   config   { ... }    change the principal, entries, attempt budget or rails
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
        await startCompoundBot(mode);
        return NextResponse.json({ ok: true, desk: await getCompoundDeskState() });
      }
      case "stop": {
        await stopCompoundBot();
        return NextResponse.json({ ok: true, desk: await getCompoundDeskState() });
      }
      case "reset": {
        await resetCompoundSession();
        return NextResponse.json({ ok: true, desk: await getCompoundDeskState() });
      }
      case "config": {
        const patch = (body.config ?? {}) as Record<string, unknown>;
        await updateCompoundConfig(patch);
        return NextResponse.json({ ok: true, desk: await getCompoundDeskState() });
      }
      case "cycle": {
        const cycle = await runCompoundCycle("manual");
        return NextResponse.json({ ok: true, cycle, desk: await getCompoundDeskState() });
      }
      default:
        return NextResponse.json({ ok: false, error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "The ladder command failed" },
      { status: 500 },
    );
  }
}
