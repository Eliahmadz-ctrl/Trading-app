import { NextResponse } from "next/server";
import { ensureFeed, getFeedHealth } from "@/lib/bot";
import { feedHub } from "@/lib/feed-hub";
import { SYMBOLS } from "@/lib/analysis";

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

  return NextResponse.json({
    ok: true,
    // "live" only once Deriv has confirmed the subscription and ticks are flowing.
    connected: requested
      ? (health as { status?: string })?.status === "live"
      : Object.values(feed as Record<string, { status?: string }>).some((entry) => entry.status === "live"),
    transport: "wss",
    endpoint: process.env.DERIV_WS_URL ?? "wss://ws.derivws.com/websockets/v3",
    appId: process.env.DERIV_APP_ID ?? "1089",
    feed,
    hubSymbols: Object.keys(feedHub().health() as Record<string, unknown>),
    serverTime: new Date().toISOString(),
  });
}
