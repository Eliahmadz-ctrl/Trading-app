import { NextResponse } from "next/server";
import { MARKETS, SYMBOLS } from "@/lib/analysis";
import { discoverSynthetics } from "@/lib/symbols";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The tradable instrument catalogue.
 *
 *   GET /api/symbols          → cached discovery (bundled list until Deriv answers)
 *   GET /api/symbols?refresh=1 → force a fresh `active_symbols` round trip
 *
 * `source` is the honesty field: `live` means Deriv itself listed these
 * instruments, `bundled` means we are running on the shipped fallback and
 * `error` says why.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const refresh = url.searchParams.get("refresh") === "1";
    const discovery = await discoverSynthetics({ force: refresh });

    return NextResponse.json({
      ok: true,
      source: discovery.source,
      count: SYMBOLS.length,
      added: discovery.added,
      removed: discovery.removed,
      error: discovery.error,
      instruments: SYMBOLS.map((symbol) => ({ symbol, ...MARKETS[symbol] })),
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Instrument catalogue unavailable";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
