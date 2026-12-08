import { NextResponse } from "next/server";
import { ensureFeed, getFeedHealth } from "@/lib/bot";
import { feedHub } from "@/lib/feed-hub";
import { SYMBOLS } from "@/lib/analysis";
import { PUBLIC_WS } from "@/lib/deriv-v1";
import { derivAppId } from "@/lib/deriv-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Live feed diagnostics — the persistent Deriv socket's state per market:
 * connection status, ticks received, tick cadence, reconnects and last error.
 *
 *   GET /api/feed         → every streamed symbol
 *   GET /api/feed?symbol=R_100
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const requested = url.searchParams.get("symbol");
  if (requested && !SYMBOLS.includes(requested)) {
    return NextResponse.json({ ok: false, error: `Unknown symbol: ${requested}` }, { status: 400 });
  }

  ensureFeed();
  const feed = requested ? getFeedHealth(requested) : getFeedHealth();
  const health = requested ? (feed as ReturnType<typeof getFeedHealth>) : null;

  // `derivSocket`: this server itself holds a live socket to Deriv right now.
  // `live`: genuine Deriv ticks are flowing, by either path (socket or relay).
  const rows = requested
    ? [health as { status?: string; dataPath?: string }]
    : Object.values(feed as Record<string, { status?: string; dataPath?: string }>);

  return NextResponse.json({
    ok: true,
    derivSocket: rows.some((row) => row?.status === "live" && row?.dataPath === "market"),
    live: rows.some((row) => row?.dataPath === "market" || row?.dataPath === "relayed"),
    transport: "wss",
    endpoint: process.env.DERIV_WS_URL ?? PUBLIC_WS,
    api: "deriv-options-v1",
    appId: derivAppId(),
    appIdConfigured: Boolean(derivAppId()),
    feed,
    hubSymbols: Object.keys(feedHub().health() as Record<string, unknown>),
    serverTime: new Date().toISOString(),
  });
}
