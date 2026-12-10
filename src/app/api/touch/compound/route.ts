import { NextResponse } from "next/server";
import {
  ensureCompoundRows,
  getCompoundDeskState,
  measureCompound,
  preflightCompound,
  resetCompoundSession,
  runCompoundCycle,
  startCompoundBot,
  setCompoundMode,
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

    if (url.searchParams.get("measure") === "1") {
      // Quoted at the rung's own stake: the payout, and therefore the break-even,
      // changes with the amount. Measuring at the principal would show the ladder
      // economics it is not going to get.
      const measurement = await measureCompound({
        symbol: desk.config.symbol,
        minutes: desk.config.durationMinutes,
        stake: desk.state.nextStake || desk.config.principal,
      });
      return NextResponse.json({ ok: true, desk, measurement });
    }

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
 *   mode     { mode }   remember the chosen mode without starting (persisted, so
 *                       a poll or refresh cannot snap it back to the last run)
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
      case "mode": {
        const mode = body.mode === "demo" || body.mode === "live" || body.mode === "paper" ? body.mode : null;
        if (!mode) return NextResponse.json({ ok: false, error: "mode must be paper, demo or live" }, { status: 400 });
        await setCompoundMode(mode);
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
        // Two call shapes arrive here, and for a long time only one of them
        // worked. The settings form sends `{ config: { ... } }`; every individual
        // control — the account picker, live arming, and the payout switches —
        // sends the field at the TOP level, `{ liveArmed: true }`. Reading only
        // `body.config` meant those requests arrived as an empty patch: the route
        // answered ok, the desk showed "saved", and nothing changed. A toggle that
        // reports success and does nothing is worse than one that errors.
        //
        // Accept both rather than fixing one caller: they are both reasonable, and
        // the desk should not be the place where this contract is enforced.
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
        // Arming is a real-money interlock, so it is checked here rather than
        // trusted from the client. Every other knob is a number or a string that
        // the engine clamps; this one decides whether a funded order may exist at
        // all, and a demo account can never satisfy it. Without this an operator
        // could set `liveArmed: true` against DOT… and the desk would show an
        // ARMED badge over an account that cannot trade live.
        if (patch.liveArmed === true) {
          const desk = await getCompoundDeskState();
          const target =
            desk.accounts.find((a) => a.id === (patch.activeAccountId ?? desk.activeAccountId)) ??
            desk.accounts.find((a) => a.status === "connected") ??
            null;
          if (!target) {
            return NextResponse.json(
              {
                ok: false,
                error: "Connect a Deriv account before arming — there is nothing to fund the ladder with.",
              },
              { status: 400 },
            );
          }
          // Deriv marks demo accounts `demo`; anything else (real/funded) is a
          // live-money login.
          if (target.accountType === "demo") {
            return NextResponse.json(
              {
                ok: false,
                error: `Arming needs a real account. ${target.loginId} is a demo account, so there is nothing for the arming step to unlock.`,
              },
              { status: 400 },
            );
          }
        }
        await updateCompoundConfig(patch as Parameters<typeof updateCompoundConfig>[0]);
        return NextResponse.json({ ok: true, desk: await getCompoundDeskState() });
      }
      case "preflight": {
        // The funded path has the same five failure points as the Touch desk's;
        // this names the broken one instead of leaving "nothing happened".
        const mode = body.mode === "live" ? "live" : "demo";
        const result = await preflightCompound(mode);
        if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: 400 });
        return NextResponse.json({
          ok: true,
          message: result.preflight.summary,
          preflight: result.preflight,
          desk: await getCompoundDeskState(),
        });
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
