/**
 * Local Deriv WebSocket v3 simulator.
 *
 * Speaks the subset of the Deriv protocol Pulsebot uses for market data —
 * `ticks_history`, `ticks` + `subscribe`, `ping`/`pong` — so the persistent feed
 * hub, its reconnection logic and the engine can be exercised without reaching
 * Deriv's edge (blocked in some sandboxes/CI hosts).
 *
 *   node scripts/mock-deriv-feed.mjs            # ws://127.0.0.1:4001
 *
 * Point the app at it with DERIV_WS_URL=ws://127.0.0.1:4001/websockets/v3?app_id=1089
 * Never use this for trading: it fabricates prices and cannot authorise accounts.
 */
import { WebSocketServer } from "ws";

const PORT = Number(process.env.MOCK_DERIV_PORT ?? 4001);
const TICK_MS = Number(process.env.MOCK_DERIV_TICK_MS ?? 1000);
const DROP_AFTER_MS = Number(process.env.MOCK_DERIV_DROP_AFTER_MS ?? 0);

const MARKETS = {
  R_100: { start: 1600, pip: 0.12 },
  R_50: { start: 320, pip: 0.04 },
  R_75: { start: 2100, pip: 0.22 },
  "1HZ100V": { start: 1600, pip: 0.2 },
  "1HZ10V": { start: 160, pip: 0.05 },
};

const state = new Map();
function series(symbol) {
  const meta = MARKETS[symbol] ?? MARKETS.R_100;
  let entry = state.get(symbol);
  if (!entry) {
    entry = {
      price: meta.start,
      pip: meta.pip,
      ticks: [],
    };
    const now = Math.floor(Date.now() / 1000);
    for (let i = 320; i > 0; i -= 1) {
      entry.price += (Math.random() - 0.5) * meta.pip * 2;
      entry.ticks.push({ epoch: now - i, quote: Number(entry.price.toFixed(2)) });
    }
    state.set(symbol, entry);
  }
  return entry;
}

const wss = new WebSocketServer({ port: PORT, path: "/websockets/v3" });

wss.on("connection", (socket) => {
  const subscriptions = new Map(); // subscriptionId -> { symbol, timer }

  const send = (payload) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
  };

  const startStream = (reqId, symbol) => {
    const entry = series(symbol);
    const id = `sub-${symbol}-${reqId}`;
    const timer = setInterval(() => {
      entry.price = Math.max(1, entry.price + (Math.random() - 0.5) * entry.pip * 2);
      const tick = { epoch: Math.floor(Date.now() / 1000), quote: Number(entry.price.toFixed(2)) };
      entry.ticks.push(tick);
      if (entry.ticks.length > 600) entry.ticks.shift();
      send({ tick, subscription: { id } });
    }, TICK_MS);
    subscriptions.set(id, { symbol, timer });
    return id;
  };

  socket.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const reqId = msg.req_id;

    if (msg.ping) {
      send({ msg_type: "ping", ping: "pong" });
      return;
    }

    if (msg.ticks_history) {
      const symbol = msg.ticks_history;
      if (!MARKETS[symbol]) {
        send({ error: { code: "BadSymbol", message: "Unknown symbol" }, req_id: reqId });
        return;
      }
      const entry = series(symbol);
      const count = Math.min(Number(msg.count ?? 240), entry.ticks.length);
      const slice = entry.ticks.slice(-count);
      const subscription = msg.subscribe ? { id: startStream(reqId, symbol) } : undefined;
      send({
        echo_req: msg,
        msg_type: "history",
        history: {
          prices: slice.map((t) => t.quote),
          times: slice.map((t) => t.epoch),
        },
        subscription,
        req_id: reqId,
      });
      return;
    }

    if (msg.ticks) {
      const symbol = msg.ticks;
      const subscription = { id: startStream(reqId, symbol) };
      send({ echo_req: msg, msg_type: "ticks", subscription, req_id: reqId });
      return;
    }

    if (msg.forget) {
      const id = msg.forget;
      const entry = subscriptions.get(id);
      if (entry) {
        clearInterval(entry.timer);
        subscriptions.delete(id);
      }
      send({ echo_req: msg, msg_type: "forget", req_id: reqId });
      return;
    }

    send({ error: { code: "Unsupported", message: "Simulator: method not implemented" }, req_id: reqId });
  });

  socket.on("close", () => {
    for (const [, entry] of subscriptions) clearInterval(entry.timer);
    subscriptions.clear();
  });
});

console.log(`mock Deriv feed listening on ws://127.0.0.1:${PORT}/websockets/v3 (tick ${TICK_MS}ms)`);

// Optional chaos: drop every client connection once, to watch the hub recover.
if (DROP_AFTER_MS > 0) {
  setTimeout(() => {
    console.log(`chaos: terminating ${wss.clients.size} client socket(s)`);
    for (const client of wss.clients) client.terminate();
  }, DROP_AFTER_MS);
}

process.on("SIGINT", () => {
  wss.close();
  process.exit(0);
});
