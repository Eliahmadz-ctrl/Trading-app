import { NextResponse } from "next/server";
import { runBacktest } from "@/lib/bot";
import { SYMBOLS } from "@/lib/analysis";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      symbol?: string;
      minClearance?: number;
      duration?: number;
      payoutRate?: number;
    };
    const symbol = body.symbol && SYMBOLS.includes(body.symbol) ? body.symbol : "R_100";
    const result = await runBacktest({
      symbol,
      minClearance: Math.min(0.25, Math.max(0, Number(body.minClearance ?? 0.03))),
      duration: Math.min(10, Math.max(1, Number(body.duration ?? 5))),
      payoutRate: Math.min(1.2, Math.max(0.5, Number(body.payoutRate ?? 0.95))),
    });
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Backtest failed";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
