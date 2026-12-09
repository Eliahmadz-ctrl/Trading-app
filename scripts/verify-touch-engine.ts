// Verifies the Touch engine's rails and its ledger maths.
// Run: npx tsx scripts/verify-touch-engine.ts
//
// These are the two places the engine can lose money without the model being
// wrong: a gate that lets an order through when a rail is tripped, and a ledger
// that reads a small sample as proof. Both are pure functions, so they are
// testable without a database or a socket.
import { readFileSync } from "node:fs";
import { evaluateTouchGate, buildTouchLedger, settleBarrierLeg } from "../src/lib/touch-engine";
import type { TouchConfig, TouchRuntime, Account } from "../src/db/schema";
import type { TouchTradeView } from "../src/lib/touch-engine";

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

const NOW = 1_700_000_000_000;

function config(over: Partial<TouchConfig> = {}): TouchConfig {
  return {
    id: 1,
    symbol: "R_100",
    durationMinutes: 2,
    stake: 1,
    minClearance: 0.03,
    minWinProbability: 0.5,
    barrierPolicy: "nearest",
    autoTrade: true,
    maxTradesPerSession: 6,
    takeProfit: 10,
    stopLoss: 10,
    maxConsecutiveLosses: 3,
    maxOpenTrades: 1,
    cooldownSeconds: 120,
    liveArmed: false,
    activeAccountId: null,
    updatedAt: new Date(),
    ...over,
  };
}

function state(over: Partial<TouchRuntime> = {}): TouchRuntime {
  return {
    id: 1,
    running: true,
    engineMode: "paper",
    startedAt: new Date(),
    stopReason: null,
    sessionPnl: 0,
    consecutiveLosses: 0,
    wins: 0,
    losses: 0,
    tradesCount: 0,
    dayKey: "2026-12-08",
    lastTradeAt: null,
    lastCycleAt: null,
    lastError: null,
    lastDecision: null,
    updatedAt: new Date(),
    ...over,
  };
}

const demoAccount: Account = {
  id: 1,
  label: "demo",
  loginId: "DOT92271950",
  loginIdAlias: null,
  token: "x",
  accountType: "demo",
  currency: "USD",
  balance: 10_000,
  isVirtual: true,
  status: "connected",
  lastError: null,
  lastSyncAt: null,
  api: "v1",
  appId: null,
  tokenKind: "pat",
  tokenExpiresAt: null,
  createdAt: new Date(),
};

const liveAccount: Account = { ...demoAccount, id: 2, loginId: "CR1", accountType: "live", isVirtual: false };

const gate = (c: Partial<TouchConfig> = {}, s: Partial<TouchRuntime> = {}, o: Partial<Parameters<typeof evaluateTouchGate>[2]> = {}) =>
  evaluateTouchGate(config(c), state(s), { openLegs: 0, account: null, now: NOW, ...o });

// ---- the happy path -------------------------------------------------
const open = gate();
check("paper with no account is allowed", open.allowed, true);
check("mode is paper", open.mode, "paper");
check("stake is the configured stake", open.stake, 1);

// ---- every rail, one at a time --------------------------------------
check("stopped engine refuses", gate({}, { running: false }).allowed, false);
ok("stopped engine says so", /stopped/i.test(gate({}, { running: false }).reason));
check("auto off refuses", gate({ autoTrade: false }).allowed, false);
check("open leg refuses", gate({}, {}, { openLegs: 1 }).allowed, false);
ok("open leg is named", /open/i.test(gate({}, {}, { openLegs: 1 }).reason));
check("trade cap refuses", gate({ maxTradesPerSession: 6 }, { tradesCount: 6 }).allowed, false);
check("below the cap allows", gate({ maxTradesPerSession: 6 }, { tradesCount: 5 }).allowed, true);
check("consecutive losses refuse", gate({ maxConsecutiveLosses: 3 }, { consecutiveLosses: 3 }).allowed, false);
check("one loss short allows", gate({ maxConsecutiveLosses: 3 }, { consecutiveLosses: 2 }).allowed, true);
check("stop-loss refuses", gate({ stopLoss: 10 }, { sessionPnl: -10 }).allowed, false);
check("inside the stop-loss allows", gate({ stopLoss: 10 }, { sessionPnl: -9.99 }).allowed, true);
check("take-profit refuses", gate({ takeProfit: 10 }, { sessionPnl: 10 }).allowed, false);
check("cooldown refuses", gate({ cooldownSeconds: 120 }, { lastTradeAt: new Date(NOW - 30_000) }).allowed, false);
check("cooldown expired allows", gate({ cooldownSeconds: 120 }, { lastTradeAt: new Date(NOW - 121_000) }).allowed, true);

// ---- funded modes ---------------------------------------------------
check("demo without an account refuses", gate({}, { engineMode: "demo" }).allowed, false);
check("demo with a demo account allows", gate({}, { engineMode: "demo" }, { account: demoAccount }).allowed, true);
check(
  "demo mode with a real account refuses",
  gate({}, { engineMode: "demo" }, { account: liveAccount }).allowed,
  false,
);
check(
  "live mode with a demo account refuses",
  gate({}, { engineMode: "live" }, { account: demoAccount }).allowed,
  false,
);
check("live without arming refuses", gate({}, { engineMode: "live" }, { account: liveAccount }).allowed, false);
check(
  "live with arming allows",
  gate({ liveArmed: true }, { engineMode: "live" }, { account: liveAccount }).allowed,
  true,
);
check(
  "a suspended account refuses",
  gate({}, { engineMode: "demo" }, { account: { ...demoAccount, status: "error" } }).allowed,
  false,
);

// ---- sizing ---------------------------------------------------------
// 4% of 10,000 is 400, so the configured $1 stake stands.
check("stake survives a large balance", gate({}, { engineMode: "demo" }, { account: demoAccount }).stake, 1);
// A tiny balance caps the stake at 4% of it, with a $0.35 floor.
const tiny = gate({ stake: 50 }, { engineMode: "demo" }, { account: { ...demoAccount, balance: 5 } });
check("stake is capped by the balance", tiny.allowed, true);
check("cap is 4% of 5 = 0.20, floored at 0.35", tiny.stake, 0.35);
// The absolute cap applies before the balance cap.
check("stake cannot exceed 100", gate({ stake: 500 }).stake, 100);
// Balance below the minimum stake must refuse rather than round up into debt.
const broke = gate({ stake: 5 }, { engineMode: "demo" }, { account: { ...demoAccount, balance: 0.2 } });
check("stake above balance refuses", broke.allowed, false);

// A caller that passes an account but no explicit balance must still get the
// 4% cap. Losing it silently is how a sizing guard stops applying.
const implied = gate({ stake: 50 }, { engineMode: "demo" }, { account: { ...demoAccount, balance: 100 } });
check("balance defaults to the account's own", implied.stake, 4);

// ---- ordering: the cheapest, most certain refusal wins --------------
// A stopped engine must not be reported as a stop-loss, or the operator goes
// looking at P&L instead of the switch they turned off.
const stoppedAndLost = gate({ stopLoss: 10 }, { running: false, sessionPnl: -50 });
ok("stopped beats stop-loss in the message", /stopped/i.test(stoppedAndLost.reason));

/* ------------------------------------------------------------------ */
/* Ledger                                                             */
/* ------------------------------------------------------------------ */

function leg(over: Partial<TouchTradeView> = {}): TouchTradeView {
  return {
    id: 1,
    mode: "paper",
    contractType: "ONETOUCH",
    symbol: "R_100",
    stake: 1,
    barrier: 500,
    barrierDistancePct: 0.02,
    modelledProbability: 0.9,
    breakEvenProbability: 0.8,
    modelClearance: 0.1,
    entrySpot: 499,
    exitSpot: null,
    payout: 1.2,
    profit: null,
    status: "open",
    error: null,
    openedAt: new Date().toISOString(),
    settledAt: null,
    expiresAt: new Date().toISOString(),
    ...over,
  };
}

// An empty bucket list is honest: no settled legs means no claim.
check("no legs -> no rows", buildTouchLedger([]).length, 0);

// A tiny sample must never be called an edge, even at 100%.
const tinySample = buildTouchLedger(
  Array.from({ length: 3 }, (_, i) => leg({ id: i + 1, status: "won", profit: 0.2, settledAt: new Date().toISOString() })),
);
check("tiny sample buckets", tinySample.length, 1);
check("tiny sample is too few", tinySample[0].verdict, "too few");
check("tiny sample counts legs", tinySample[0].settled, 3);

// A large, strong sample can prove one: 200 legs, 95% wins, +20% payout.
const strong = buildTouchLedger(
  Array.from({ length: 200 }, (_, i) =>
    leg({
      id: i + 1,
      status: i < 190 ? "won" : "lost",
      profit: i < 190 ? 0.2 : -1,
      settledAt: new Date().toISOString(),
      payout: 1.2,
    }),
  ),
);
check("strong sample is judged", strong[0].verdict, "edge");
check("strong sample win rate", Number(strong[0].winRate.toFixed(3)), 0.95);

// A large sample below break-even must be called out, not excused.
const losing = buildTouchLedger(
  Array.from({ length: 200 }, (_, i) =>
    leg({ id: i + 1, status: i < 120 ? "won" : "lost", profit: i < 120 ? 0.2 : -1, payout: 1.2 }),
  ),
);
check("losing sample has no edge", losing[0].verdict, "no edge");

// Break-even is derived from what the legs actually paid, not a constant.
check("break-even from a 20% payout", Number((losing[0].breakEven as number).toFixed(4)), 0.8333);

// The model-error column is the point of the ledger: it compares the claim to
// the outcome. 90% claimed against 95% realised is -5 points (conservative).
const conservative = buildTouchLedger(
  Array.from({ length: 200 }, (_, i) =>
    leg({ id: i + 1, status: i < 190 ? "won" : "lost", modelledProbability: 0.9, payout: 1.2 }),
  ),
);
check("model error is signed", Number((conservative[0].modelError as number).toFixed(3)), -0.05);

// Buckets split by contract type — Touch and No Touch are different bets and
// must never be pooled into one win rate.
const split = buildTouchLedger([
  ...Array.from({ length: 40 }, (_, i) => leg({ id: i + 1, status: "won", payout: 1.2 })),
  ...Array.from({ length: 40 }, (_, i) => leg({ id: 100 + i, contractType: "NOTOUCH", status: "lost", payout: 1.2 })),
]);
check("two buckets", split.length, 2);
ok("touch bucket kept separate", split.some((row) => row.contractType === "ONETOUCH"));
ok("no-touch bucket kept separate", split.some((row) => row.contractType === "NOTOUCH"));

// Open and failed legs must not enter the win-rate denominator.
const mixed = buildTouchLedger([
  leg({ id: 1, status: "won", payout: 1.2 }),
  leg({ id: 2, status: "open", profit: null }),
  leg({ id: 3, status: "failed", profit: null }),
]);
check("open and failed legs are excluded", mixed[0].settled, 1);

// ---- the failure is explained, not hidden ---------------------------
// A cycle that never reached pricing used to surface as "cycle did not run",
// which is indistinguishable from a bug. The engine must carry the real cause.
const engineSource = readFileSync(new URL("../src/lib/touch-engine.ts", import.meta.url), "utf8");
ok(
  "engine explains a cycle that could not measure",
  /No measurement this cycle/.test(engineSource),
);
ok(
  "engine keeps the placeholder out of the recorded decision",
  /lastDecision:\s*\{\s*\.\.\.engineResult\.decision/.test(engineSource),
);
// The rails must be checked before an order is placed, in that order.
// There is no direct `placeDerivTrade` call in this file — the order path lives
// inside runTouchCycle — so the ordering that matters is gate-before-write.
const gateCall = engineSource.indexOf("const gate = evaluateTouchGate");
const tradeInsert = engineSource.indexOf(".insert(trades)");
const executesOnlyWhenAllowed = /dryRun:\s*!gate\.allowed/.test(engineSource);
ok("the cycle only executes when the gate allowed it", executesOnlyWhenAllowed);
ok("no trade row is written before the gate", gateCall > 0 && gateCall < tradeInsert);
// Paper legs must be settled before the gate runs, or a stop-loss fires late.
const settleCall = engineSource.indexOf("await settlePaperLegs()");
ok("settlement precedes the gate", settleCall > 0 && settleCall < gateCall);

// ---- paper settlement ------------------------------------------------
// The convention that is easy to invert: a NOTOUCH wins when price never
// reached the level. Getting this backwards would invert every paper result.
const reach = [{ epoch: 1, quote: 500 }, { epoch: 3, quote: 505 }, { epoch: 5, quote: 502 }];
const stayLow = [{ epoch: 1, quote: 500 }, { epoch: 3, quote: 501 }, { epoch: 5, quote: 502 }];
check("touch wins when the barrier is reached", settleBarrierLeg({ contractType: "ONETOUCH", barrier: 504, ticks: reach }), "won");
check("touch loses when it is not", settleBarrierLeg({ contractType: "ONETOUCH", barrier: 510, ticks: reach }), "lost");
check("no touch wins when it is not reached", settleBarrierLeg({ contractType: "NOTOUCH", barrier: 510, ticks: stayLow }), "won");
check("no touch loses when it is reached", settleBarrierLeg({ contractType: "NOTOUCH", barrier: 504, ticks: reach }), "lost");
// Touch on the exact level counts as touched — Deriv settles on >=, not >.
check("touching exactly counts", settleBarrierLeg({ contractType: "ONETOUCH", barrier: 505, ticks: reach }), "won");
// No ticks is not evidence of anything, and must not settle as a win.
check("empty window does not settle", settleBarrierLeg({ contractType: "NOTOUCH", barrier: 510, ticks: [] }), null);

/* ------------------------------------------------------------------ */
/* Demo mode is reachable, and reachable for the right reasons         */
/* ------------------------------------------------------------------ */
//
// The desk shipped a start button whose mode was `config.autoTrade ? "paper" :
// "paper"` — a ternary with identical branches. It could only ever start in
// paper, so a connected demo account was decoration: the operator had no control
// anywhere that connected it to the engine. These assertions pin the wiring,
// because the failure mode is silent — paper works perfectly, so nothing looks
// broken while the funded path is unreachable.

const deskSrc = readFileSync(new URL("../src/components/touch-desk.tsx", import.meta.url), "utf8");
ok(
  "the start button sends the chosen mode",
  /call\("start", \{\s*mode:\s*startMode\s*\}\)/.test(deskSrc),
);
// Strip comments first: the old bug is quoted in an explanatory comment above the
// fix, and a naive match on the source reads that as a live call. Asserting over
// code only, not prose about code.
const deskCode = deskSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n");
const startCalls = deskCode.match(/call\("start",[^)]*\)/g) ?? [];
check("exactly one start call on the desk", startCalls.length, 1);
ok("that call is not hardcoded to paper", !/mode:\s*"paper"\s*:\s*"paper"/.test(deskCode));
// Deriv stores a real-money account as "real". Testing for "live" hid it.
ok(
  "a real account counts as live-mode capable",
  /accountType !== "demo"/.test(deskSrc),
);
ok("the desk offers a demo mode choice", /"demo",\s*"Demo"/.test(deskSrc));

// The gate must still refuse a mode/account mismatch — reachability must not
// have been bought by loosening the guard.
const mismatch = evaluateTouchGate(config(), state({ running: true, engineMode: "demo" }), {
  openLegs: 0,
  account: { ...liveAccount, isVirtual: false },
  now: NOW,
  balance: 1000,
});
check("demo refuses a real account", mismatch.allowed, false);
ok("the refusal names the mismatch", /selected account is real/.test(mismatch.reason));

const okDemo = evaluateTouchGate(config(), state({ running: true, engineMode: "demo" }), {
  openLegs: 0,
  account: { ...demoAccount, isVirtual: true },
  now: NOW,
  balance: 1000,
});
check("demo accepts a virtual account", okDemo.allowed, true);
check("demo is not silently downgraded to paper", okDemo.mode, "demo");

// An unreadable token must fail loudly and locally, not reach Deriv as "".
const tokenSource = readFileSync(new URL("../src/lib/touch-engine.ts", import.meta.url), "utf8");
ok("an unreadable token is refused before any venue call", /function resolveAccountToken/.test(tokenSource));
ok("the refusal says the cause is local", /APP_SECRET is missing or has changed/.test(tokenSource));
// `resolveAccountToken` is allowed to call decryptToken — it is the wrapper. What
// must not exist is a call site that talks to Deriv straight from a raw decrypt.
// One call inside the wrapper, one in a doc comment above it.
check("only the wrapper decrypts", (tokenSource.match(/decryptToken\(/g) ?? []).length, 1);
// The declaration plus the three call sites that used to decrypt inline.
check("every venue call goes through the wrapper", (tokenSource.match(/resolveAccountToken\(/g) ?? []).length, 4);

/* ------------------------------------------------------------------ */
/* The engine must be driven by something on a serverless host         */
/* ------------------------------------------------------------------ */
//
// The live bug: `engineMode: paper`, `running: true`, and `lastCycleAt` frozen
// for six minutes while the open leg sat past its expiry. The 20-second interval
// is created during a request and dies with it — Vercel keeps no process alive
// between requests. A running engine therefore only ticked when someone loaded
// the page, and the page said "RUNNING" the whole time.
//
// The fix is a staleness-gated tick that works from a cron and from the desk's
// own poll. What must not regress is the gate: a fast poll must never turn into
// a cycle storm, because that is the rate-limit problem again.

const tickSource = readFileSync(new URL("../src/lib/touch-engine.ts", import.meta.url), "utf8");
ok("a due-checked tick exists", /export async function tickTouchIfDue/.test(tickSource));
ok("the tick refuses while stopped", /if \(!state\.running\) return \{ ran: false/.test(tickSource));
ok("the tick is gated on staleness", /const STALE_CYCLE_MS = 25_000/.test(tickSource));
ok(
  "staleness is measured from lastCycleAt, not the in-process timer",
  /const last = state\.lastCycleAt/.test(tickSource),
);
ok("the tick cannot overlap itself", /if \(loop\.inFlight\) return \{ ran: false/.test(tickSource));

const tickRoute = readFileSync(new URL("../src/app/api/touch/tick/route.ts", import.meta.url), "utf8");
ok("a cron endpoint exists", /tickTouchIfDue/.test(tickRoute));
ok("the cron endpoint is secret-guarded", /CRON_SECRET/.test(tickRoute));

// No cron is configured, and that is deliberate. Vercel's Hobby plan rejects any
// expression more frequent than daily ("would run more than once per day"), which
// for a 2-minute contract is the same as not scheduling it. Adding one back would
// break the deploy, so this assertion protects the deployment itself.
const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
  crons?: Array<{ path: string; schedule: string }>;
};
check("no sub-daily cron is configured", vercel.crons ?? [], []);

const engineRoute = readFileSync(new URL("../src/app/api/touch/engine/route.ts", import.meta.url), "utf8");
ok("the desk read advances the engine", /tickTouchIfDue\(\)/.test(engineRoute));

// The desk's poll must actually drive the engine, not opt out of it: with no
// scheduler, opting out is what makes the engine stop.
const watch = readFileSync(new URL("../src/components/touch-desk.tsx", import.meta.url), "utf8");
ok("the poll does not opt out of ticking", !/tick", "0"/.test(watch));
ok(
  "the desk says it is the driver",
  /cycles run while the page is open/.test(watch),
);

// And the desk has to show the staleness it is now able to detect.
ok("the desk warns about a stalled engine", /has not run a cycle for/.test(watch));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
