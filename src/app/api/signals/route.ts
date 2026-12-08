import { NextResponse } from "next/server";
import { createSignal, ensureRows, getAnalysisFor, listSignals, logEvent, ensureRuntime } from "@/lib/bot";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Public signal feed. GET is safe to share and to consume from other bots.
 * POST produces a fresh signal on demand (no token needed — signals are
 * generated from the public market feed).
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const limit = Math.min(60, Math.max(1, Number(url.searchParams.get("limit") ?? 24)));
    const symbol = url.searchParams.get("symbol");
    const status = url.searchParams.get("status");
    let rows = await listSignals(60);
    if (symbol) rows = rows.filter((row) => row.symbol === symbol);
    if (status) rows = rows.filter((row) => row.status === status);
    rows = rows.slice(0, limit).map((row) => ({ ...row, analysis: null }));
    return NextResponse.json({ ok: true, count: rows.length, signals: rows, generatedAt: new Date().toISOString() });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load signals";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    ensureRuntime();
    const { config } = await ensureRows();
    const body = (await request.json().catch(() => ({}))) as { symbol?: string };
    const symbol = symbolOr(body.symbol, config.symbol);
    const { analysis, source } = await getAnalysisFor(symbol, { ...config, symbol });
    const signal = await createSignal(analysis, { ...config, symbol }, "manual");
    if (!signal) {
      await logEvent("info", `Manual scan on ${symbol}: no qualified entry (${analysis.confidence}%)`);
      return NextResponse.json(
        {
          ok: false,
          error: analysis.actionable
            ? "Signal cooldown active — try again in a moment"
            : analysis.summary,
          analysis: { ...analysis, ticks: analysis.ticks.slice(-40) },
          source,
        },
        { status: 422 },
      );
    }
    return NextResponse.json({
      ok: true,
      signal: { ...signal, analysis: signal.analysis },
      analysis: { ...analysis, ticks: analysis.ticks.slice(-40) },
      source,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not generate a signal";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

function symbolOr(value: string | undefined, fallback: string): string {
  const allowed = ["R_10", "R_25", "R_50", "R_75", "R_100", "1HZ10V", "1HZ25V", "1HZ50V", "1HZ75V", "1HZ100V"];
  return value && allowed.includes(value) ? value : fallback;
}
