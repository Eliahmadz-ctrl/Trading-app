import { NextResponse } from "next/server";
import { ensureFeed, ensureRows, getFeedHealth, getMarket, getAnalysisFor } from "@/lib/bot";
import { analyzeTicks, MARKETS, SYMBOLS } from "@/lib/analysis";
import { feedHub } from "@/lib/feed-hub";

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

    // Keep the engine's market streaming permanently, and hold this symbol's
    // subscription open while the terminal is polling it.
    ensureFeed();
    const release = feedHub().retain(symbol);
    try {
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
        feed: getFeedHealth(symbol),
        analysis,
        ticks,
        payoutRate,
        serverTime: new Date().toISOString(),
      });
    } finally {
      release();
    }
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
    ensureFeed();
    const { analysis, source } = await getAnalysisFor(symbol, { ...config, symbol });
    return NextResponse.json({
      ok: true,
      analysis,
      source,
      feed: getFeedHealth(symbol),
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Analysis failed";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
