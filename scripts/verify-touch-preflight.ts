// Verifies the funded-mode preflight: that it names the failing stage instead
// of reporting "nothing works", and that it never places an order.
// Run: npx tsx scripts/verify-touch-preflight.ts
//
// The preflight is a diagnostic, so it has to be trustworthy in the direction
// that matters: it must FAIL loudly at the right step. A diagnostic that says
// "all good" when the account cannot trade is worse than no diagnostic, because
// it sends the operator looking elsewhere.
//
// Steps that need the network are exercised against a local stub: a stub REST
// endpoint issuing an OTP, and a stub socket that answers `balance` and
// `proposal`. Nothing here touches Deriv.
import http from "node:http";
import wsPkg from "ws";
import { createServer } from "node:http";

type Ws = { on: (e: string, f: (raw: unknown) => void) => void; send: (d: string) => void };
const { WebSocketServer } = wsPkg as unknown as {
  WebSocketServer: new (o: unknown) => {
    on: (e: string, f: (...a: unknown[]) => void) => void;
    emit: (e: string, ...a: unknown[]) => void;
    handleUpgrade: (req: unknown, socket: unknown, head: unknown, done: (ws: unknown) => void) => void;
    close: () => void;
  };
};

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
const ok = (label: string, condition: boolean) => check(label, condition, true);

async function main() {
  // crypto.ts captures the key at module load, so APP_SECRET must be set before
  // anything imports it. A fixed test value, never a real secret.
  process.env.APP_SECRET ??= "verify-preflight-test-secret-not-a-real-key";

  // --- stub REST: OTP endpoint, controlled per case -----------------------
  let otpStatus = 200;
  let wsPort = 0;

  const rest = createServer((req, res) => {
    if (!req.url?.includes("/otp")) {
      res.writeHead(404);
      res.end("no");
      return;
    }
    if (otpStatus !== 200) {
      res.writeHead(otpStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ code: "InvalidToken", message: "Token is not valid" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { url: `ws://127.0.0.1:${wsPort}/session` } }));
  });
  await new Promise<void>((r) => rest.listen(0, r));
  const restPort = (rest.address() as { port: number }).port;
  process.env.DERIV_API_BASE = `http://127.0.0.1:${restPort}`;

  // --- stub socket -------------------------------------------------------
  let quoteBehaviour: "ok" | "none" = "ok";
  const wss = new WebSocketServer({ noServer: true });
  const upgradeServer = createServer((_q, r) => {
    r.writeHead(200);
    r.end("ok");
  });
  upgradeServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  await new Promise<void>((r) => upgradeServer.listen(0, r));
  wsPort = (upgradeServer.address() as { port: number }).port;
  // The proposal check runs on the PUBLIC market-data gateway (it needs no auth),
  // so that gateway has to be stubbed as well. `derivEndpoints()` reads this at
  // call time, which is why setting it here is enough.
  process.env.DERIV_WS_URL = `ws://127.0.0.1:${wsPort}/public`;

  // Every proposal the preflight sends, so the test can assert it carries a
  // barrier instead of relying on the stub being lenient.
  const proposalPayloads: Array<{ barrier?: string }> = [];

  wss.on("connection", (ws) => {
    const client = ws as Ws;
    client.on("message", (raw) => {
      const req = JSON.parse(String(raw)) as {
        req_id?: number;
        ping?: number;
        balance?: number;
        proposal?: number;
        ticks_history?: string;
        barrier?: string;
      };
      if (req.ping) return;
      if (req.ticks_history) {
        // A flat-ish series at a 2-decimal precision, so symbolDecimals() and the
        // volatility estimate both have real input to work from.
        const history = Array.from({ length: 60 }, (_, i) => ({
          epoch: 1_700_000_000 + i * 2,
          quote: Number((513.4 + Math.sin(i / 3) * 0.35).toFixed(2)),
        }));
        client.send(JSON.stringify({ req_id: req.req_id, history: { prices: history.map((h) => h.quote), times: history.map((h) => h.epoch) } }));
        return;
      }
      if (req.balance) {
        client.send(JSON.stringify({ req_id: req.req_id, balance: { balance: 10147.25 } }));
        return;
      }
      if (req.proposal) {
        proposalPayloads.push(req);
        if (quoteBehaviour === "none") {
          client.send(JSON.stringify({ req_id: req.req_id, proposal: { id: "p", ask_price: 0, payout: 0 } }));
          return;
        }
        client.send(
          JSON.stringify({
            req_id: req.req_id,
            proposal: { id: "p1", ask_price: 1, payout: 1.17, spot: 513.4, longcode: "stub" },
          }),
        );
        return;
      }
      client.send(JSON.stringify({ req_id: req.req_id }));
    });
  });

  // touch-preflight reads DERIV_API_BASE at call time via deriv-v1, so import
  // after the env is set.
  const { preflightAccount } = await import("../src/lib/touch-preflight");
  const { encryptToken } = await import("../src/lib/crypto");

  const account = (over: Record<string, unknown> = {}) => ({
    loginId: "DOT92271950",
    token: encryptToken("a-real-token"),
    appId: null as string | null,
    accountType: "demo",
    currency: "USD",
    status: "connected",
    ...over,
  });

  const base = { symbol: "R_100", minutes: 2, stake: 1 } as const;

  /* 1. The happy path reports every stage. */
  otpStatus = 200;
  quoteBehaviour = "ok";
  const good = await preflightAccount({ account: account(), mode: "demo", ...base });
  check("happy path passes", good.ok, true);
  check("no failing step", good.failed, null);
  const ids = good.steps.map((s) => s.id);
  check("checks token then account then otp then socket then balance then proposal", ids, [
    "token",
    "account",
    "otp",
    "socket",
    "balance",
    "proposal",
  ]);
  ok("the summary claims nothing about profitability", !/edge|profit guaranteed/i.test(good.summary));
  ok("the quote step reports the break-even", /break-even/i.test(good.steps.at(-1)!.detail));

  /* 1b. The proposal check must quote a real barrier.
        Regression: it used to send a bare ONETOUCH proposal with no barrier,
        which Deriv cannot price — a Touch contract is defined by its barrier. The
        check failed with a red cross and the desk told the operator that demo
        trading was impossible, when the engine prices a whole ladder of barriers
        every cycle. Assert the payload itself, not just that the step passed, so
        a stub that accepts anything cannot hide the regression. */
  ok("every proposal sends a barrier", proposalPayloads.length > 0 && proposalPayloads.every((p) => typeof p.barrier === "string" && p.barrier.length > 0));
  ok("the quoted barrier is numeric", proposalPayloads.every((p) => Number.isFinite(Number(p.barrier))));
  ok("the proposal step names the barrier it priced", /barrier/i.test(good.steps.at(-1)!.detail));
  ok("the failure detail does not claim the engine would abstain", !/engine would correctly abstain/i.test(good.summary));

  /* 2. A demo engine pointed at a real account fails BEFORE the network. */
  const mismatch = await preflightAccount({
    account: account({ accountType: "real" }),
    mode: "demo",
    ...base,
  });
  check("mode mismatch fails", mismatch.ok, false);
  check("mode mismatch is named", mismatch.failed, "account");
  ok("the mismatch explains itself", /real-money account/.test(mismatch.summary));
  ok("it did not reach the venue", mismatch.steps.every((s) => s.id === "token" || s.id === "account"));

  /* 3. An unreadable token fails first, and touches nothing. */
  const noKey = await preflightAccount({ account: account({ token: "not-ciphertext" }), mode: "demo", ...base });
  check("a bad token fails", noKey.failed, "token");
  ok("the bad-token message blames the local key", /APP_SECRET/.test(noKey.summary));
  check("nothing else ran", noKey.steps.length, 1);

  /* 4. Deriv refusing the token is reported as a venue refusal. */
  otpStatus = 401;
  const refused = await preflightAccount({ account: account(), mode: "demo", ...base });
  otpStatus = 200;
  check("a refused OTP fails at the token step", refused.failed, "otp");
  ok("it carries Deriv's reason", /Token is not valid|refused/i.test(refused.summary));

  /* 5. A disconnected account is caught without a request. */
  const offline = await preflightAccount({
    account: account({ status: "error" }),
    mode: "demo",
    ...base,
  });
  check("a disconnected account fails at the account step", offline.failed, "account");

  /* 6. An unquotable market is a failure the engine would also hit — and it
        must NOT be reported as "all passed". */
  quoteBehaviour = "none";
  const unquotable = await preflightAccount({ account: account(), mode: "demo", ...base });
  quoteBehaviour = "ok";
  check("no quote fails", unquotable.failed, "proposal");
  ok("it explains it as a refusal about the market", /real refusal|priced none/i.test(unquotable.summary));

  /* 7. The preflight can never place an order. */
  const source = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/lib/touch-preflight.ts", import.meta.url), "utf8"),
  );
  ok("it never imports the order path", !/placeDerivTrade/.test(source));
  ok("it never sends a buy", !/\bbuy\b\s*:/.test(source));

  rest.close();
  upgradeServer.close();
  wss.close();
  console.log(`\nverify-touch-preflight: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

void main();
