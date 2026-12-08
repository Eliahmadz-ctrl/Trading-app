import { ensureFeed } from "@/lib/bot";
import { feedHub } from "@/lib/feed-hub";
import { SYMBOLS, type Tick } from "@/lib/analysis";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/feed/stream?symbol=R_100 — Server-Sent Events carry of the hub buffer.
 *
 * The browser needs the *same* ticks the engine reasons about, including the
 * seed history, not just the ticks its own socket happens to see. This stream
 * pushes every tick the hub applies, immediately, in both data paths:
 *
 *   server socket open  → hub applies ticks → pushed here
 *   server egress blocked → a browser relays via POST /api/feed/ingest → pushed here
 *
 * Either way the payload is Deriv market data. `snapshot` events carry the
 * buffer on connect so a new tab renders a chart instantly instead of waiting.
 */
const HEARTBEAT_MS = 15_000;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const symbol = url.searchParams.get("symbol") ?? "R_100";
  if (!SYMBOLS.includes(symbol)) {
    return new Response(JSON.stringify({ ok: false, error: `Unknown symbol: ${symbol}` }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  ensureFeed();
  const hub = feedHub();
  // `connect=0` is used by clients that will supply ticks themselves.
  const allowConnect = url.searchParams.get("connect") !== "0";
  hub.ensure(symbol, { pinned: false, connect: allowConnect });
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };

      send("snapshot", {
        symbol,
        ticks: hub.peek(symbol).slice(-320),
        health: hub.health(symbol),
        serverTime: new Date().toISOString(),
      });

      const unsubscribe = hub.onTick(symbol, (tickSymbol: string, tick: Tick) => {
        if (tickSymbol === symbol) send("tick", tick);
      });

      const heartbeat = setInterval(() => {
        send("ping", { health: hub.health(symbol), serverTime: new Date().toISOString() });
      }, HEARTBEAT_MS);
      heartbeat.unref?.();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      request.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
