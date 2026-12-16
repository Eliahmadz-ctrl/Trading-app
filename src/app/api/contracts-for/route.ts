import { NextResponse } from "next/server";
import { SYMBOLS } from "@/lib/analysis";
import { discoverContractsFor } from "@/lib/symbols";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Which contract types Deriv currently prices on one symbol, with each one's
 * barrier and duration limits.
 *
 *   GET /api/contracts-for?symbol=R_100          → cached
 *   GET /api/contracts-for?symbol=R_100&refresh=1 → fresh round trip
 *
 * This is the per-symbol half of the catalogue: `/api/contracts` says what a
 * contract *is*, this says what the gateway will actually sell you right now.
 * `source` is `unavailable` when Deriv could not be reached — the response is
 * still a 200 with an empty list and the reason, because "no contracts here"
 * and "cannot ask" are different facts and the caller has to tell them apart.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const symbol = (url.searchParams.get("symbol") ?? "").trim();
    if (!symbol) {
      return NextResponse.json({ ok: false, error: "symbol is required" }, { status: 400 });
    }
    if (!SYMBOLS.includes(symbol)) {
      return NextResponse.json({ ok: false, error: `Unknown symbol: ${symbol}` }, { status: 400 });
    }

    const refresh = url.searchParams.get("refresh") === "1";
    const result = await discoverContractsFor(symbol, { force: refresh });

    return NextResponse.json({
      ok: true,
      symbol,
      source: result.source,
      hitCount: result.hitCount,
      count: result.available.length,
      error: result.error,
      available: result.available,
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Contract discovery unavailable";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
