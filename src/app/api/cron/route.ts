import { NextResponse } from "next/server";
import { ensureRuntime, ensureRows, runCycle } from "@/lib/bot";
import { ensureSchema } from "@/db/bootstrap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Serverless heartbeat.
 *
 * On a long-lived Node server the in-process interval drives the engine. On
 * serverless hosts (Vercel, etc.) there is no persistent loop, so point a cron
 * at this endpoint instead — it advances the same engine cycle, settles open
 * positions and grades pending signals.
 *
 * Protect it with CRON_SECRET: when set, requests must send
 * `Authorization: Bearer $CRON_SECRET` (Vercel Cron does this automatically).
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const header = request.headers.get("authorization") ?? "";
    if (header !== `Bearer ${secret}`) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }
  }

  try {
    await ensureSchema();
    ensureRuntime();
    const { running } = await ensureRows();
    if (!running.running) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "Engine is stopped",
        serverTime: new Date().toISOString(),
      });
    }
    const result = await runCycle("auto");
    return NextResponse.json({
      ok: true,
      skipped: false,
      symbol: result.symbol,
      side: result.analysis?.side ?? null,
      confidence: result.analysis?.confidence ?? null,
      signalId: result.signalId,
      tradeId: result.tradeId,
      mode: result.mode,
      gateReason: result.gateReason,
      source: result.source,
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Cron cycle failed";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return GET(request);
}
