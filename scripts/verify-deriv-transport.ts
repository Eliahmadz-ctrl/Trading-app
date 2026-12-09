// Verifies the Deriv transport policy: rate-limit detection, error translation,
// and the fact that a ladder shares one connection instead of opening eight.
// Run: npx tsx scripts/verify-deriv-transport.ts
//
// Why this suite exists
// --------------------
// The live desk reported "Unexpected server response: 429" to the operator. That
// string is `ws` naming its own failure to complete a WebSocket handshake, and it
// reached the UI because three separate things were wrong:
//
//   1. Each ladder rung opened its own socket, so one Touch cycle cost nine
//      handshakes against a gateway that limits handshakes per source IP.
//   2. A rate limit — which is transient by definition — was thrown as a fatal
//      error and failed the whole cycle before anything was priced.
//   3. The raw message was rendered verbatim, so the panel explained the library
//      rather than the problem.
//
// These assertions pin all three. They are pure: no socket is opened, no network
// is touched. `withPublicSocket` reuse is proven structurally against the source,
// because the alternative — mocking `ws` to count handshakes — would test the
// mock. The structural check is narrower but it fails for the right reason: if
// someone reintroduces `fetchProposal` without a socket inside the ladder loop,
// this suite goes red.
import { readFileSync } from "node:fs";
import { isRateLimitError, explainDerivTransport } from "../src/lib/deriv-errors";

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

/* ------------------------------------------------------------------ */
/* 1. Recognising a rate limit                                         */
/* ------------------------------------------------------------------ */

// The exact string `ws` produces (node_modules/ws/lib/websocket.js:975).
ok("ws handshake 429 is a rate limit", isRateLimitError(new Error("Unexpected server response: 429")));
ok("lower-case 429 is a rate limit", isRateLimitError(new Error("unexpected server response: 429")));
ok("'too many requests' is a rate limit", isRateLimitError(new Error("429 Too Many Requests")));
ok("an object carrying status 429 is a rate limit", isRateLimitError({ status: 429 }));
ok("a 500 is not a rate limit", !isRateLimitError(new Error("Unexpected server response: 500")));
ok("a timeout is not a rate limit", !isRateLimitError(new Error("Deriv connection timed out")));
ok("a non-error is not a rate limit", !isRateLimitError("429"));
ok("null is not a rate limit", !isRateLimitError(null));

// "429" must not match inside an unrelated number — a contract id, say.
ok("a 4290 in another message is not a rate limit", !isRateLimitError(new Error("contract 42901 closed")));

/* ------------------------------------------------------------------ */
/* 2. Translating instead of leaking                                   */
/* ------------------------------------------------------------------ */

const rateCopy = explainDerivTransport(new Error("Unexpected server response: 429"));
ok("the raw ws string never survives translation", !rateCopy.includes("Unexpected server response"));
ok("the translation names the cause", /rate-limiting/i.test(rateCopy));
ok("the translation says it is not the strategy's fault", /nothing is wrong with the strategy/i.test(rateCopy));
ok("the translation says it retries", /retries automatically/i.test(rateCopy));

ok(
  "a timeout is explained as a timeout",
  explainDerivTransport(new Error("Deriv connection timed out")) ===
    "Deriv did not answer in time — the connection was closed and will be retried.",
);
ok(
  "a closed socket is explained as a close",
  explainDerivTransport(new Error("Deriv socket closed")) ===
    "Deriv closed the connection mid-request. It will be retried.",
);
ok(
  "the sandbox TLS failure has its own sentence",
  /TLS connection dropped/.test(
    explainDerivTransport(new Error("Client network socket disconnected before secure TLS connection was established")),
  ),
);
// An unrecognised error is passed through rather than swallowed: inventing copy
// for a failure we do not understand is how a real bug gets hidden.
ok("an unknown error is passed through unchanged", explainDerivTransport(new Error("weird failure")) === "weird failure");
ok("a non-error value is stringified", explainDerivTransport("boom") === "boom");

/* ------------------------------------------------------------------ */
/* 3. One connection per ladder                                        */
/* ------------------------------------------------------------------ */

const bot = readFileSync(new URL("../src/lib/touch-bot.ts", import.meta.url), "utf8");
const trading = readFileSync(new URL("../src/lib/deriv-trading.ts", import.meta.url), "utf8");

ok("the ladder runs inside withPublicSocket", /withPublicSocket/.test(bot));
ok("the cycle measures ticks on the shared socket", /fetchDerivTicksOn\(socket/.test(bot));
// The regression itself: a proposal sent without a socket opens a new one.
const ladderLoop = bot.slice(bot.indexOf("quoteTouchLadder"), bot.indexOf("export type TouchCycleResult"));
ok("no rung opens its own socket", !/fetchProposal\(\{[\s\S]*?\}\)/.test(ladderLoop) || /socket,\n/.test(ladderLoop));
ok("fetchProposal accepts a caller-supplied socket", /socket\?: DerivSocket/.test(trading));
ok("a supplied socket is left open for the caller", /if \(input\.socket\) return sendProposal/.test(trading));

/* ------------------------------------------------------------------ */
/* 4. A refusal is not a broken connection                             */
/* ------------------------------------------------------------------ */

// `fetchProposal` must return null when Deriv declines to quote (the caller tries
// another barrier) but must throw when the connection failed (the caller retries
// on a socket). Collapsing the two reported a rate-limited gateway as "nothing
// was quoted", which reads as an unprofitable market.
ok("fetchProposal separates transport from application errors", /function isTransportFailure/.test(trading));
ok("a transport failure is rethrown", /if \(isTransportFailure\(error\)\) throw error;/.test(trading));
ok("a Deriv refusal becomes null", /if \(isTransportFailure\(error\)\) throw error;\n\s*return null;/.test(trading));

/* ------------------------------------------------------------------ */
/* 5. Retry is bounded and only for reads                              */
/* ------------------------------------------------------------------ */

const socketSrc = readFileSync(new URL("../src/lib/deriv-socket.ts", import.meta.url), "utf8");
ok("handshake retries exist", /connectWithRetry/.test(socketSrc));
ok("retries are capped", /Math\.min\(6, Math\.max\(1,/.test(socketSrc));
ok("retries are jittered", /Math\.random\(\)/.test(socketSrc));
ok("only rate limits are retried", /const retryable = isRateLimitError\(error\)/.test(socketSrc));

console.log(`\nverify-deriv-transport: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
