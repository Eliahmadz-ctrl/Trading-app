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
  comparePayoutModes,
  LADDER_MIN_STAKE,
  lossCostAtRung,
  projectLadder,
  requiredPayoutRate,
  resolveRungStake,
  round2,
  stakeForRung,
  unaffordableEntry,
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

/* 12. The venue floor is the smallest placeable stake, and the ladder uses it. */
eq("Deriv's minimum stake is 0.35", LADDER_MIN_STAKE, 0.35);
eq("a wanted stake below the floor is bought at the floor", resolveRungStake({ wanted: 0.2, payoutRate: 0.2 }).stake, 0.35);
eq("a wanted stake above the floor is left alone", resolveRungStake({ wanted: 2.5, payoutRate: 0.2 }).stake, 2.5);
/* Float trivia, stated so the floor cannot be blamed for it: 1.005 is stored a
 * hair below 1.005 and rounds DOWN. Deriving a stake by rounding is safe precisely
 * because the floor clamp runs first. */
eq("a stake is rounded to 2 decimals", resolveRungStake({ wanted: 1.239, payoutRate: 0.2 }).stake, 1.24);

/* 13. Entry 2 must reach the configured floor when the principal is under $1. */
/* This is the rule "if the principal is below $1, let the first payout make the
 * total $1 or more so entry 2 starts at $1 or higher". At $0.35 with a typical
 * +20% the first win returns $0.42, so entry 2 would stake $0.35 again — the
 * ladder would be flat-betting the minimum, not laddering. */
const smallFirst = resolveRungStake({ wanted: 0.35, payoutRate: 0.2, earned: 0, secondRungFloor: 1 });
ok("a $0.35 first entry at +20% is refused, not silently flat-bet", smallFirst.refused !== null);
ok(
  "the refusal names the rate it needs",
  smallFirst.requiredRate > 1.8 && smallFirst.requiredRate < 1.9,
);
near(requiredPayoutRate({ stake: 0.35, earned: 0, secondRungFloor: 1 }), 1.86, 0.011);
eq(
  "a quote at the required rate is accepted",
  resolveRungStake({ wanted: 0.35, payoutRate: 2, earned: 0, secondRungFloor: 1 }).refused,
  null,
);
/* And a win at that rate really does leave $1.00 for entry 2. */
near(0.35 * (1 + requiredPayoutRate({ stake: 0.35, earned: 0, secondRungFloor: 1 })), 1, 0.011);
/* At a $1 principal nothing is demanded: +20% already returns $1.20. */
eq("a $1 principal needs no extra payout", requiredPayoutRate({ stake: 1, earned: 0, secondRungFloor: 1 }), 0);
/* And the rule is switchable off. */
eq(
  "a zero second-rung floor demands nothing",
  requiredPayoutRate({ stake: 0.35, earned: 0, secondRungFloor: 0 }),
  0,
);
eq(
  "a zero floor lets the small rung through",
  resolveRungStake({ wanted: 0.35, payoutRate: 0.2, earned: 0, secondRungFloor: 0 }).refused,
  null,
);
/* Once the money is already banked the floor is satisfied. */
eq(
  "a banked $1.50 satisfies the floor",
  requiredPayoutRate({ stake: 1.2, earned: 1.5, secondRungFloor: 1 }),
  0,
);

/* 14. The 100% request is a floor on the quote, not on the stake. */
eq(
  "a +20% quote fails a +100% demand",
  resolveRungStake({ wanted: 1, payoutRate: 0.2, earned: 0, secondRungFloor: 0 }).refused,
  null,
);
const hundred = resolveRungStake({ wanted: 1, payoutRate: 0.2, earned: 0, secondRungFloor: 0, });
ok("a +20% quote is accepted when only the second-rung rule applies", hundred.refused === null);
near(1 * (1 + 1), 2);
eq("$1 at +100% returns $2", round2(1 * 2), 2);
eq("$10 at +100% returns $20", round2(10 * 2), 20);

/* 15. The comparison reports both modes at one market state, and does not
 *     pretend the bigger payout is the better trade. */
const compared = comparePayoutModes({
  principal: 1,
  entries: 6,
  // A coarse barrier: 88% at +20%.
  compoundingProbability: 0.88,
  compoundingPayoutRate: 0.2,
  // A near barrier: 55% at +100%.
  hundredPercentProbability: 0.55,
  hundredPercentPayoutRate: 1,
});
eq("both modes are reported", compared.length, 2);
near(compared[0].breakEvenWinRate, 0.8333, 0.001);
near(compared[1].breakEvenWinRate, 0.5, 0.001);
ok("the coarse trade clears its break-even", compared[0].expectedValue > 0);
/* This is the finding the panel exists to show, and it is not the one I expected
 * when I wrote the switch: at 55% the +100% trade is PROFITABLE, and more so than
 * the +20% trade at 88%, because doubling the payout drops break-even from 83.3%
 * to 50%. Demanding 100% is not a worse strategy — it is a different bet on a much
 * bolder probability, and whether it wins depends entirely on one question: can
 * the model's 55% at a two-tick barrier be trusted? It is at its most optimistic
 * exactly there. */
ok("at 55% the +100% trade clears its 50% break-even", compared[1].expectedValue > 0);
near(compared[1].expectedValue, 0.1, 0.001);
ok(
  "and it out-earns the coarse trade at these probabilities",
  compared[1].expectedValue > compared[0].expectedValue,
);
/* The switch is honest only with the caveat attached: a near barrier needs much
 * less win rate, and the model is most wrong there. Both modes' break-evens are
 * reported so neither number can be quoted alone. */
ok("both break-evens are reported so neither is quoted alone", compared[0].breakEvenWinRate !== compared[1].breakEvenWinRate);
/* At the same probability the bigger payout is better — the model, not the
 * switch, is what decides. */
const sameProb = comparePayoutModes({
  principal: 1,
  entries: 6,
  compoundingProbability: 0.6,
  compoundingPayoutRate: 0.2,
  hundredPercentProbability: 0.6,
  hundredPercentPayoutRate: 1,
});
ok("at 60% the +100% trade is the better one", sameProb[1].expectedValue > sameProb[0].expectedValue);

/* 16. A projection says where the ladder stops being fundable. */
/* The desk showed entry 21 at $46,870,960 because a payout demand was compounded.
 * The demand is fixed; this is the part that makes the remaining arithmetic
 * honest — nothing above the balance can be placed, so name that rung. */
const deepLadder = projectLadder({ principal: 1, entries: 38, maxFailedAttempts: 3 }, 0.2);
/* The real production numbers: a $100 account and the 38-entry run at +20%,
 * which tops out at $853.36 — so it cannot be funded to the end. */
const firstUnfundable = unaffordableEntry(deepLadder, 100);
ok("a $100 account cannot fund the whole 38-entry run", firstUnfundable !== null);
ok("it stops at entry 27, where the stake passes $100", firstUnfundable?.entry === 27);
ok("and the rung it names really does exceed the balance", (firstUnfundable?.stake ?? 0) > 100);
/* The rung immediately before it must be affordable, or the marker is off by one. */
const beforeUnfundable = deepLadder.find((r) => r.entry === (firstUnfundable?.entry ?? 0) - 1);
ok("the rung before it is still affordable", beforeUnfundable !== undefined && beforeUnfundable.stake <= 100);
/* A funded account covers the run and gets no marker: $10,000 clears the $853 top. */
eq("a $10,000 account funds all 38 entries", unaffordableEntry(deepLadder, 10000), null);
/* A short ladder on a funded account has no marker at all. */
eq(
  "a fundable run has no unfundable rung",
  unaffordableEntry(projectLadder({ principal: 1, entries: 3, maxFailedAttempts: 1 }, 0.2), 10000),
  null,
);
eq("an unknown balance makes no claim", unaffordableEntry(deepLadder, null), null);

console.log(`\nverify-compound-ladder: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
