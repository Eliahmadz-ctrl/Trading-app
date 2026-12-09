import { NextResponse } from "next/server";
import {
  ensureTouchRuntime,
  getTouchDeskState,
  measureTouch,
  resetTouchSession,
  runTouchEngineCycle,
  startTouchEngine,
  tickTouchIfDue,
  stopTouchEngine,
  updateTouchConfig,
} from "@/lib/touch-engine";
import type { TouchConfig } from "@/db/schema";
import { preflightAccount } from "@/lib/touch-preflight";
import { getTouchAccountForPreflight } from "@/lib/touch-engine";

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
    // Reading the desk is what drives the engine on a host with no background
    // process. `tickTouchIfDue` is a no-op unless the engine is running and its
    // last cycle is genuinely stale, so a fast poll cannot turn into a cycle
    // storm — that guard is the whole reason this is safe to call here.
    //
    // `?tick=0` opts out, used by the desk's own frequent poll so that a single
    // page visit does not trigger two cycles (one from the page render, one from
    // the poll a second later).
    if (url.searchParams.get("tick") !== "0") {
      try {
        await tickTouchIfDue();
      } catch {
        /* the desk still renders; the engine's own error surfaces on next read */
      }
    }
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
      case "preflight": {
        // Why one click instead of a paragraph of instructions: the funded path
        // has five independent failure points and four of them look identical
        // from the outside (nothing happens). This names the broken one.
        const desk = await getTouchDeskState();
        const mode = body.mode === "live" ? "live" : "demo";
        const account =
          desk.accounts.find((row) => row.id === desk.activeAccountId) ??
          desk.accounts.find((row) => row.status === "connected") ??
          null;
        if (!account) {
          return NextResponse.json(
            {
              ok: false,
              error: "No Deriv account is connected. Connect a token on the terminal, then run the check again.",
            },
            { status: 400 },
          );
        }
        const full = await getTouchAccountForPreflight(account.id);
        if (!full) {
          return NextResponse.json({ ok: false, error: "That account no longer exists." }, { status: 400 });
        }
        const result = await preflightAccount({
          account: full,
          mode,
          symbol: desk.config.symbol,
          minutes: desk.config.durationMinutes,
          stake: desk.config.stake,
        });
        return NextResponse.json({ ok: true, message: result.summary, preflight: result });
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
