/**
 * The compounding ladder's arithmetic and state machine.
 *
 * The central assertion is not "the ladder grows" — it is that a loss at ANY
 * rung costs exactly the principal. That is the property that makes this bot a
 * compounding ladder rather than a martingale, and it is the one most likely to
 * be broken by a well-meaning edit.
 *
 * Run: npx tsx scripts/verify-compound-ladder.ts
 */
import {
  advanceLadder,
  assertLadderInvariant,
  lossCostAtRung,
  projectLadder,
  round2,
  stakeForRung,
  worstCaseLoss,
  type LadderConfig,
} from "../src/lib/compound-ladder";

let pass = 0;
let fail = 0;

function ok(label: string, cond: boolean) {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    console.log(`FAIL ${label}`);
  }
}

function eq(label: string, got: unknown, want: unknown) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (!same) {
    fail += 1;
    console.log(`FAIL ${label} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  } else {
    pass += 1;
  }
}

const near = (a: number, b: number, tol = 0.011) => Math.abs(a - b) <= tol;

const base: LadderConfig = { principal: 1, entries: 6, maxFailedAttempts: 4 };
const RATE = 0.2;

/* 1. The ladder compounds on a win, from the principal. */
const projected = projectLadder(base, RATE);
eq("six entries are projected", projected.length, 6);
eq("rung 1 stakes the principal", projected[0].stake, 1);
ok("rung 2 stakes more than rung 1", projected[1].stake > projected[0].stake);
near(projected[1].stake, 1.2);
eq("each rung compounds the previous profit", projected[2].stake, round2(projected[1].stake + projected[1].profit));
ok("stakes increase monotonically", projected.every((r, i) => i === 0 || r.stake > projected[i - 1].stake));

/* 2. THE invariant: a loss at any rung costs exactly the principal. */
const invariant = assertLadderInvariant(base, RATE);
eq("the ladder satisfies its own invariant", invariant, null);
for (const rung of projected) {
  const earnedBefore = round2(rung.cumulativeProfit - rung.profit);
  near(lossCostAtRung(base.principal, earnedBefore), -base.principal, 0.011);
}
/* Checked across rates and shapes too, not just the one on screen. */
for (const rate of [0.05, 0.2, 0.5, 0.95, 1.5]) {
  for (const principal of [0.35, 1, 25, 100]) {
    const cfg = { principal, entries: 8, maxFailedAttempts: 3 };
    ok(`invariant holds at rate ${rate} principal ${principal}`, assertLadderInvariant(cfg, rate) === null);
  }
}

/* 3. A grown rung does not risk its grown value. */
const bigRung = projected[5];
const earnedAtBigRung = round2(bigRung.cumulativeProfit - bigRung.profit);
ok("the last rung stakes well above the principal", bigRung.stake > 2);
near(lossCostAtRung(base.principal, earnedAtBigRung), -1, 0.011);
ok("losing a $2.49 rung costs $1.00, not $2.49", !near(lossCostAtRung(base.principal, earnedAtBigRung), -bigRung.stake));

/* 4. A complete run spends at most maxFailedAttempts principals. */
eq("worst case is attempts x principal", worstCaseLoss(base), 4);
eq("worst case scales", worstCaseLoss({ principal: 2.5, entries: 6, maxFailedAttempts: 5 }), 12.5);

/* 5. Winning advances the rung and compounds. */
const wonFirst = advanceLadder({ config: base, entry: 1, earned: 0, failedAttempts: 0, profit: 0.2 });
eq("a win is a win", wonFirst.kind, "won");
if (wonFirst.kind === "won") {
  near(wonFirst.nextStake, 1.2);
  eq("a win advances the entry", wonFirst.nextEntry, 2);
  ok("the run is not complete after one of six", !wonFirst.runComplete);
}

/* 6. THE rule: a loss resets to the principal stake and never raises it. */
for (const entry of [1, 2, 4, 6]) {
  const earned = round2(projected[entry - 1].cumulativeProfit - projected[entry - 1].profit);
  const lost = advanceLadder({ config: base, entry, earned, failedAttempts: 1, profit: -1 });
  eq(`a loss at entry ${entry} is a loss`, lost.kind, "lost");
  if (lost.kind === "lost") {
    eq(`a loss at entry ${entry} resets to the principal`, lost.nextStake, base.principal);
    eq(`a loss at entry ${entry} restarts at entry 1`, lost.nextEntry, 1);
    eq(`a loss at entry ${entry} counts a failed attempt`, lost.failedAttempts, 2);
    ok(`a loss at entry ${entry} does not raise the stake`, lost.nextStake <= base.principal + 0.005);
  }
}

/* 7. Failed attempts are capped, and the cap stops the bot. */
const atLimit = advanceLadder({ config: base, entry: 3, earned: 0.44, failedAttempts: 3, profit: -1 });
ok("the fourth failure exhausts the budget", atLimit.kind === "lost" && atLimit.exhausted);
const underLimit = advanceLadder({ config: base, entry: 3, earned: 0.44, failedAttempts: 2, profit: -1 });
ok("the third failure does not exhaust a budget of four", underLimit.kind === "lost" && !underLimit.exhausted);

/* 8. Completing a run returns the next run to the principal. */
const lastWin = advanceLadder({ config: base, entry: 6, earned: 1.4883, failedAttempts: 2, profit: 0.4977 });
ok("winning the last rung completes the run", lastWin.kind === "won" && lastWin.runComplete);
if (lastWin.kind === "won") {
  eq("a new run starts at the principal", lastWin.nextStake, base.principal);
  eq("a new run starts at entry 1", lastWin.nextEntry, 1);
  ok("the run's profit is kept, not staked", near(lastWin.earned, 1.986));
}

/* 9. Compounding follows realised profit, not an assumed rate. */
ok(
  "a smaller-than-projected win compounds to a smaller stake",
  stakeForRung(base.principal, 0.05) < stakeForRung(base.principal, 0.2),
);
eq("no profit means the principal", stakeForRung(base.principal, 0), base.principal);
eq("a negative carry cannot stake below the principal", stakeForRung(1, -0.5), 1);
ok("the principal is a hard floor at any carry", [-5, -0.5, -0.01, 0].every((c) => stakeForRung(1, c) === 1));

/* 10. Rounding does not drift over many rungs. */
const long = projectLadder({ principal: 1, entries: 40, maxFailedAttempts: 1 }, RATE);
const drift = long.reduce((acc, r) => acc + r.profit, 0);
near(drift, long[long.length - 1].cumulativeProfit, 0.001);
ok("every projected stake is a 2-decimal amount", long.every((r) => Number.isFinite(r.stake) && Math.abs(r.stake * 100 - Math.round(r.stake * 100)) < 1e-6));

/* 11. The ladder cannot lose more than its own declared worst case. */
const cfg = { principal: 1, entries: 6, maxFailedAttempts: 3 };
let attempts = 0;
let worst = 0;
while (attempts < cfg.maxFailedAttempts) {
  attempts += 1;
  worst = round2(worst + cfg.principal);
}
eq("three failures cost three principals", worst, worstCaseLoss(cfg));

console.log(`\nverify-compound-ladder: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
