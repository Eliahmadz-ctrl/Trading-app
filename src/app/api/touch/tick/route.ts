import { NextResponse } from "next/server";
import { tickTouchIfDue } from "@/lib/touch-engine";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * The Touch engine's heartbeat on a serverless host.
 *
 * Point a scheduler at this (see `vercel.json`). Without it the engine only
 * advances when someone loads the desk, because Vercel keeps no process alive
 * between requests — a `setInterval` started during one request is gone by the
 * end of it.
 *
 * It does nothing unless the engine is running AND its last cycle is older than
 * the staleness threshold, so a scheduler running more often than the engine
 * interval is safe: this is a "catch up if behind", not "run a cycle".
 *
 * Auth mirrors `/api/cron`: `CRON_SECRET` is required when set, and Vercel Cron
 * sends it as a bearer token automatically.
 */
async function handle(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const header = request.headers.get("authorization") ?? "";
    if (header !== `Bearer ${secret}`) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }
  }

  try {
    const outcome = await tickTouchIfDue();
    return NextResponse.json({ ok: true, ...outcome, serverTime: new Date().toISOString() });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Touch tick failed";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
