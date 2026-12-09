import { NextResponse } from "next/server";
import {
  ensureTouchRuntime,
  getTouchDeskState,
  measureTouch,
  resetTouchSession,
  runTouchEngineCycle,
  startTouchEngine,
  stopTouchEngine,
  updateTouchConfig,
} from "@/lib/touch-engine";
import type { TouchConfig } from "@/db/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * GET  /api/touch/engine          — full desk state (config, session, legs, ledger)
 * GET  /api/touch/engine?measure=1 — plus a fresh measurement of the chosen symbol
 *
 * The engine's own loop runs while the process is alive; this endpoint is how
 * the desk reads it and how a human triggers one cycle on demand. Reading state
 * never places an order — only starting the engine and letting its loop, or
 * pressing "run cycle" while it is running, can do that.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  try {
    ensureTouchRuntime();
    const desk = await getTouchDeskState();

    if (url.searchParams.get("measure") === "1") {
      const symbol = (url.searchParams.get("symbol") ?? desk.config.symbol).trim();
      const minutes = Number(url.searchParams.get("minutes") ?? desk.config.durationMinutes) || desk.config.durationMinutes;
      const stake = Number(url.searchParams.get("stake") ?? desk.config.stake) || desk.config.stake;
      const measurement = await measureTouch({ symbol, minutes, stake });
      return NextResponse.json({ ok: true, desk, measurement });
    }

    return NextResponse.json({ ok: true, desk });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read Touch state";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

type ActionBody = {
  action?: string;
  mode?: "paper" | "demo" | "live";
  config?: Partial<TouchConfig>;
};

export async function POST(request: Request) {
  let body: ActionBody;
  try {
    body = (await request.json()) as ActionBody;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    ensureTouchRuntime();
    const action = body.action ?? "";
    let message = "";

    switch (action) {
      case "start": {
        const state = await startTouchEngine(body.mode ?? "paper");
        message = `Touch engine running in ${state.engineMode.toUpperCase()} mode`;
        break;
      }
      case "stop": {
        await stopTouchEngine();
        message = "Touch engine stopped";
        break;
      }
      case "reset": {
        await resetTouchSession();
        message = "Touch session counters reset";
        break;
      }
      case "config": {
        if (!body.config) throw new Error("Missing config payload");
        await updateTouchConfig(body.config);
        message = "Touch configuration saved";
        break;
      }
      case "cycle": {
        const cycle = await runTouchEngineCycle("manual");
        if (!cycle) {
          message = "A cycle was already running";
        } else if (cycle.placed) {
          message = `Cycle placed a Touch leg (trade #${cycle.placed.tradeId})`;
        } else if (cycle.result.decision.action === "trade") {
          message = `Cycle measured a qualified barrier but did not trade: ${cycle.gate.reason}`;
        } else {
          message = `Cycle ran — no trade: ${cycle.result.decision.reason.slice(0, 160)}`;
        }
        break;
      }
      default:
        throw new Error(`Unknown action: ${action}`);
    }

    const desk = await getTouchDeskState();
    return NextResponse.json({ ok: true, message, desk });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Action failed";
    try {
      const desk = await getTouchDeskState();
      return NextResponse.json({ ok: false, error: message, desk }, { status: 400 });
    } catch {
      return NextResponse.json({ ok: false, error: message }, { status: 400 });
    }
  }
}
