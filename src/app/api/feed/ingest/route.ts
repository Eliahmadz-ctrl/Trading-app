import { NextResponse } from "next/server";
import { ensureFeed } from "@/lib/bot";
import { feedHub } from "@/lib/feed-hub";
import { SYMBOLS } from "@/lib/analysis";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/feed/ingest — relay path for browsers that can reach Deriv when the
 * deployment host cannot.
 *
 * A browser streaming `wss://api.derivws.com/trading/v1/options/ws/public`
 * forwards the ticks it receives here. They are real Deriv market data; the
 * server does not invent any. Every tick goes through the same hub buffer and
 * the same engine callbacks a server-side socket would use.
 *
 * Body: { symbol: "R_100", ticks: [{ epoch, quote }, …] }
 */
const MAX_BATCH = 200;
/** Reject anything wildly out of step with the clock — bad data must not win. */
const MAX_SKEW_S = 120;

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Body must be JSON" }, { status: 400 });
  }

  const payload = body as { symbol?: unknown; ticks?: unknown };
  const symbol = typeof payload.symbol === "string" ? payload.symbol : "";
  if (!SYMBOLS.includes(symbol)) {
    return NextResponse.json({ ok: false, error: `Unknown symbol: ${symbol || "(none)"}` }, { status: 400 });
  }
  if (!Array.isArray(payload.ticks) || payload.ticks.length === 0) {
    return NextResponse.json({ ok: false, error: "ticks must be a non-empty array" }, { status: 400 });
  }
  if (payload.ticks.length > MAX_BATCH) {
    return NextResponse.json({ ok: false, error: `Send at most ${MAX_BATCH} ticks per request` }, { status: 413 });
  }

  const nowEpoch = Math.floor(Date.now() / 1000);
  const ticks = payload.ticks
    .map((entry) => {
      const record = entry as { epoch?: unknown; quote?: unknown };
      return { epoch: Number(record.epoch), quote: Number(record.quote) };
    })
    .filter(
      (tick) =>
        Number.isFinite(tick.epoch) &&
        Number.isFinite(tick.quote) &&
        tick.epoch > nowEpoch - 86_400 &&
        tick.epoch < nowEpoch + MAX_SKEW_S,
    );

  if (ticks.length === 0) {
    return NextResponse.json({ ok: false, error: "No usable ticks in payload" }, { status: 422 });
  }

  ensureFeed();
  const applied = feedHub().ingest(symbol, ticks);
  const health = feedHub().health(symbol);

  return NextResponse.json(
    { ok: true, symbol, applied, buffered: health.buffered, source: health.source },
    { headers: { "Cache-Control": "no-store" } },
  );
}
