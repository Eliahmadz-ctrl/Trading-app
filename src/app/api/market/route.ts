import { NextResponse } from "next/server";
import { ensureRows, getMarket, getAnalysisFor } from "@/lib/bot";
import { analyzeTicks, MARKETS, SYMBOLS } from "@/lib/analysis";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const requested = url.searchParams.get("symbol") ?? "R_100";
    const symbol = SYMBOLS.includes(requested) ? requested : "R_100";
    const count = Math.min(400, Math.max(80, Number(url.searchParams.get("count") ?? 220)));
    const minConfidence = Math.min(95, Math.max(40, Number(url.searchParams.get("minConfidence") ?? 68)));
    const duration = Math.min(10, Math.max(1, Number(url.searchParams.get("duration") ?? 5)));
    const payoutRate = 0.95;

    const market = await getMarket(symbol);
    const ticks = market.ticks.slice(-count);
    const analysis = analyzeTicks(ticks, {
      symbol,
      minConfidence,
      duration,
      payoutRate,
    });

    return NextResponse.json({
      ok: true,
      symbol,
      displayName: MARKETS[symbol]?.name ?? symbol,
      source: market.source,
      feedError: market.error,
      analysis,
      ticks,
      payoutRate,
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Market data unavailable";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const { config } = await ensureRows();
    const body = (await request.json().catch(() => ({}))) as { symbol?: string };
    const symbol = body.symbol && SYMBOLS.includes(body.symbol) ? body.symbol : config.symbol;
    const { analysis, source } = await getAnalysisFor(symbol, { ...config, symbol });
    return NextResponse.json({ ok: true, analysis, source, serverTime: new Date().toISOString() });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Analysis failed";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
