// Verifies the Deriv socket pool against a stub gateway that refuses handshakes
// with HTTP 429 — the exact failure the live desk reported.
// Run: npx tsx scripts/verify-deriv-socket.ts
//
// This is the only suite that opens a real socket, and it points at
// 127.0.0.1 so it never touches Deriv. It exists because the rate-limit story
// has three claims that are easy to assert and hard to *prove*:
//
//   * a refused handshake is retried and eventually connects;
//   * retries are bounded, and exhaustion produces readable copy, not `ws` text;
//   * a ladder of N requests costs ONE handshake, not N.
//
// The last one is the regression. Before this change every rung opened its own
// connection, so the ladder was the reason the limit was hit at all.
import http from "node:http";
import wsPkg from "ws";
import { DerivSocket, withPublicSocket } from "../src/lib/deriv-socket";

type Ws = { on: (e: string, f: (raw: unknown) => void) => void; send: (d: string) => void };
type Server = {
  on: (event: string, handler: (...args: unknown[]) => void) => void;
  emit: (event: string, ...args: unknown[]) => void;
  handleUpgrade: (req: unknown, socket: unknown, head: unknown, done: (ws: unknown) => void) => void;
  close: () => void;
};
const { WebSocketServer } = wsPkg as unknown as { WebSocketServer: new (o: unknown) => Server };

let pass = 0;
let fail = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else {
    fail++;
    console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want));
  }
};

async function main() {
  let handshakes = 0;
  let refuse = 0;
  let accepted = 0;

  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    handshakes += 1;
    if (refuse > 0) {
      refuse -= 1;
      socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      socket.destroy();
      return;
    }
    accepted += 1;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws) => {
    const client = ws as Ws;
    client.on("message", (raw) => {
      const req = JSON.parse(String(raw)) as { req_id?: number; ping?: number };
      if (req.ping) return;
      client.send(JSON.stringify({ req_id: req.req_id, proposal: { ask_price: 1, payout: 1.2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(4101, resolve));
  process.env.DERIV_WS_URL = "ws://127.0.0.1:4101";

  /* 1. Retry a burst of refusals and still connect. */
  refuse = 2;
  const retries: number[] = [];
  const socket = await DerivSocket.connectWithRetry(undefined, { onRetry: (n) => retries.push(n) });
  check("connects through two 429s", socket.isOpen, true);
  check("reported each retry", retries, [1, 2]);
  check("accepted once", accepted, 1);
  socket.close();

  /* 2. A ladder costs one handshake. */
  const before = handshakes;
  await withPublicSocket(async (s) => {
    for (let i = 0; i < 8; i += 1) await s.request({ proposal: 1, barrier: i });
  });
  check("eight requests on one connection", handshakes - before, 1);

  /* 3. Exhaustion is bounded and says something usable. */
  refuse = 99;
  const beforeExhaust = handshakes;
  let message = "";
  let code = "";
  try {
    await DerivSocket.connectWithRetry(undefined, { attempts: 3 });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
    code = (error as { code?: string }).code ?? "";
  }
  check("exhaustion is a rate limit", code, "rate_limited");
  check("exhaustion is capped at the attempt count", handshakes - beforeExhaust, 3);
  check("the raw ws string never escapes", message.includes("Unexpected server response"), false);
  check("the message names the cause", /rate-limiting/i.test(message), true);
  check("the message counts its attempts", /after 3 attempts/.test(message), true);

  /* 4. Exactly eight quotes, one connection, prices intact. */
  refuse = 0;
  const beforeLadder = handshakes;
  const prices = await withPublicSocket(async (s) => {
    const out: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const res = await s.request({ proposal: 1, barrier: i });
      out.push((res.proposal as { payout: number }).payout);
    }
    return out;
  });
  check("every rung was priced", prices.length, 8);
  check("one handshake for the whole ladder", handshakes - beforeLadder, 1);

  server.close();
  wss.close();
  console.log(`\nverify-deriv-socket: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

void main();
