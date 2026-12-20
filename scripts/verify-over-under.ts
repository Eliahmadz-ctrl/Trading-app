// Verifies the Over/Under (digit) strategy's decision layer.
// Run: npx tsx scripts/verify-over-under.ts
//
// The pure half of the engine — extracting digits at the symbol's own
// precision, counting them, turning the count into a probability, and comparing
// that against the break-even the payout implies — is where this strategy can be
// wrong without anything crashing. Everything here is arithmetic on fixtures;
// no database, no network, no Deriv.
//
// What it is guarding:
//   1. digits are read at the quote's real precision (a 2dp assumption on a 3dp
//      symbol scores every tick on the wrong digit);
//   2. a probability is never produced for a barrier the contract cannot be
//      built with;
//   3. the gate refuses, by name, when it lacks tape or lacks a price;
//   4. the ladder's invariant still holds under this strategy's settlements —
//      a loss costs exactly the principal at any rung.

import {
  accountForMode,
  breakEvenFromPayout,
  evaluateOverUnderGate,
  lastDigit,
  measureDigits,
  probabilityOf,
  settleDigitLeg,
  type DigitSide,
} from "../src/lib/over-under";
import { advanceLadder, stakeForRung, type LadderConfig } from "../src/lib/compound-ladder";
import { STRATEGIES, strategyForPath } from "../src/lib/strategies";
import type { Tick } from "../src/lib/analysis";

let pass = 0, fail = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};
const near = (label: string, got: number, want: number, tol: number) => {
  const ok = Number.isFinite(got) && Math.abs(got - want) <= tol;
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", got, "want", want, "±", tol); }
};
const ok = (label: string, cond: boolean, detail?: string) => {
  if (cond) { pass++; } else { fail++; console.log("FAIL", label, detail ?? ""); }
};

/* ---------------------------------------------------------------- */
/* 1. Reading the digit at the symbol's own precision                */
/* ---------------------------------------------------------------- */

check("a 2dp quote yields its last decimal digit", lastDigit(1234.56, 2), 6);
check("a 3dp quote yields its last decimal digit", lastDigit(1234.567, 3), 7);
check("a whole number ends in zero", lastDigit(1000, 2), 0);
check("precision is respected, not assumed", lastDigit(55.5, 1), 5);

/* ---------------------------------------------------------------- */
/* 2. Counting                                                       */
/* ---------------------------------------------------------------- */

// One tick per digit, 2dp quotes: 10.00 … 10.09.
const uniformTicks = Array.from({ length: 10 }, (_, i) => ({ quote: 10 + i / 100 }));
const uniform = measureDigits(uniformTicks);
check("ten ticks were counted", uniform.samples, 10);
check("each digit appeared exactly once", uniform.counts, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
check("decimals were inferred from the tape", uniform.decimals, 2);

// A 3dp tape must be read at 3dp: 10.000 … 10.009 would collapse to the same
// digit under a 2dp reading, which is the failure this guards.
const threeDp = measureDigits(Array.from({ length: 10 }, (_, i) => ({ quote: 10 + i / 1000 })));
check("a 3dp tape is read at 3dp", threeDp.decimals, 3);
check("…and still spreads across all ten digits", threeDp.counts.filter((c) => c === 1).length, 10);

/* ---------------------------------------------------------------- */
/* 3. Probability from the count                                     */
/* ---------------------------------------------------------------- */

const flat = measureDigits(uniformTicks);

// On a uniform tape the measured probability must equal Deriv's own closed
// form — that equivalence is the null hypothesis this strategy has to beat.
for (const barrier of [0, 2, 5, 7, 8]) {
  near(
    `Over ${barrier} on a uniform tape matches (9−b)/10`,
    probabilityOf(flat, barrier, "DIGITOVER")!,
    (9 - barrier) / 10,
    1e-12,
  );
}
for (const barrier of [1, 3, 5, 7, 9]) {
  near(
    `Under ${barrier} on a uniform tape matches b/10`,
    probabilityOf(flat, barrier, "DIGITUNDER")!,
    barrier / 10,
    1e-12,
  );
}

// A biased tape must NOT match — otherwise the measurement is decorative.
const biasedCounts = [0, 0, 0, 0, 0, 0, 0, 0, 0, 100];
const biased = { samples: 100, counts: biasedCounts, decimals: 2 };
check("Over 8 on an all-nines tape is certain", probabilityOf(biased, 8, "DIGITOVER"), 1);
check("Under 1 on an all-nines tape is impossible", probabilityOf(biased, 1, "DIGITUNDER"), 0);

// Barriers the contract cannot be built with return null, not a confident 0.
check("Over 9 is refused — nothing is above 9", probabilityOf(flat, 9, "DIGITOVER"), null);
check("Over −1 is refused", probabilityOf(flat, -1, "DIGITOVER"), null);
check("Under 0 is refused — nothing is below 0", probabilityOf(flat, 0, "DIGITUNDER"), null);
check("Under 10 is refused", probabilityOf(flat, 10, "DIGITUNDER"), null);
check("a fractional barrier is refused", probabilityOf(flat, 5.5, "DIGITOVER"), null);
check("an empty tape yields no probability", probabilityOf({ samples: 0, counts: new Array(10).fill(0), decimals: 2 }, 5, "DIGITOVER"), null);

/* ---------------------------------------------------------------- */
/* 4. Break-even from the venue's own price                          */
/* ---------------------------------------------------------------- */

near("a +20% payout breaks even at 83.33%", breakEvenFromPayout(0.2), 1 / 1.2, 1e-12);
near("a +92% payout breaks even at 52.08%", breakEvenFromPayout(0.92), 1 / 1.92, 1e-12);
near("a +100% payout breaks even at 50%", breakEvenFromPayout(1), 0.5, 1e-12);

/* ---------------------------------------------------------------- */
/* 5. The gate                                                       */
/* ---------------------------------------------------------------- */

const rails = { minSamples: 100, minWinProbability: 0.5, minClearance: 0.03 };

const refusedSamples = evaluateOverUnderGate({
  ...rails, samples: 40, probability: 0.7, payoutRate: 0.5,
});
check("too little tape is refused", refusedSamples.allowed, false);
ok("…and says how much tape it wanted", /need 100 ticks/.test(refusedSamples.reason), refusedSamples.reason);

const refusedNoProbability = evaluateOverUnderGate({
  ...rails, samples: 200, probability: null, payoutRate: 0.5,
});
check("an unmeasurable barrier is refused", refusedNoProbability.allowed, false);

const refusedNoPrice = evaluateOverUnderGate({
  ...rails, samples: 200, probability: 0.7, payoutRate: null,
});
check("an unquoted contract is refused", refusedNoPrice.allowed, false);
ok("…and says the price is missing", /no payout quoted/.test(refusedNoPrice.reason), refusedNoPrice.reason);

// 0.7 against a +50% payout → break-even 66.7%, clearance +3.33 pts.
const clear = evaluateOverUnderGate({ ...rails, samples: 200, probability: 0.7, payoutRate: 0.5 });
check("a real edge over break-even is allowed", clear.allowed, true);
near("…its break-even is 1/(1+payout)", clear.breakEven!, 1 / 1.5, 1e-12);
near("…its clearance is probability minus break-even", clear.clearance!, 0.7 - 1 / 1.5, 1e-12);
ok("…and the reason states the clearance", /clearance/.test(clear.reason), clear.reason);

// A probability above the floor but not above the price.
const tooThin = evaluateOverUnderGate({ ...rails, samples: 200, probability: 0.68, payoutRate: 0.5 });
check("a thin edge is refused", tooThin.allowed, false);
ok("…naming clearance as the cause", /clearance/.test(tooThin.reason), tooThin.reason);

// Under the absolute floor even though it beats break-even.
const tooLow = evaluateOverUnderGate({ ...rails, samples: 200, probability: 0.49, payoutRate: 1.5 });
check("a sub-floor probability is refused", tooLow.allowed, false);
ok("…naming the floor as the cause", /floor/.test(tooLow.reason), tooLow.reason);

/* ---------------------------------------------------------------- */
/* 6. Settlement reads the tick INSIDE the contract's window          */
/* ---------------------------------------------------------------- */

const ticks = (quotes: number[]): Tick[] =>
  quotes.map((quote, i) => ({ epoch: 1000 + i, quote }));

check(
  "Over wins when the expiry digit is above the barrier",
  settleDigitLeg({ contractType: "DIGITOVER", barrier: 5, ticks: ticks([10.01, 10.02, 10.09]) }),
  "won",
);
check(
  "Over loses when the expiry digit is at or below it",
  settleDigitLeg({ contractType: "DIGITOVER", barrier: 5, ticks: ticks([10.09, 10.05]) }),
  "lost",
);
check(
  "Under wins when the expiry digit is below the barrier",
  settleDigitLeg({ contractType: "DIGITUNDER", barrier: 5, ticks: ticks([10.09, 10.04]) }),
  "won",
);
check(
  "Under loses when the expiry digit is at or above it",
  settleDigitLeg({ contractType: "DIGITUNDER", barrier: 5, ticks: ticks([10.01, 10.07]) }),
  "lost",
);
// The digit that counts is the LAST one in the window — a later tick on the
// tape must not change a contract that has already expired.
check(
  "only the last tick inside the window decides",
  settleDigitLeg({ contractType: "DIGITOVER", barrier: 5, ticks: ticks([10.09, 10.01]) }),
  "lost",
);
check("an empty window settles nothing", settleDigitLeg({ contractType: "DIGITOVER", barrier: 5, ticks: [] }), null);
check("an unknown contract settles nothing", settleDigitLeg({ contractType: "CALL", barrier: 5, ticks: ticks([10.09]) }), null);

/* ---------------------------------------------------------------- */
/* 7. The ladder still holds under digit settlements                  */
/* ---------------------------------------------------------------- */

const ladder: LadderConfig = { principal: 1, entries: 6, maxFailedAttempts: 3 };

// A win at every rung compounds; a loss at any of them returns to the principal.
let entry = 1, earned = 0, failed = 0;
const stakes: number[] = [];
for (let i = 0; i < 3; i++) {
  stakes.push(stakeForRung(ladder.principal, earned));
  const outcome = advanceLadder({ config: ladder, entry, earned, failedAttempts: failed, profit: stakes[i] * 0.5 });
  if (outcome.kind !== "won") { fail++; console.log("FAIL expected a win at rung", i + 1); break; }
  entry = outcome.nextEntry;
  earned = outcome.earned;
  pass++;
}
check("three wins climb three rungs", stakes.length, 3);
check("each rung stakes principal plus what the run banked", stakes, [1, 1.5, 2.25]);

// A loss at the GROWN rung must cost exactly the principal — the invariant
// that separates this from a martingale.
const grownStake = stakeForRung(ladder.principal, earned);
const loss = advanceLadder({ config: ladder, entry, earned, failedAttempts: failed, profit: -grownStake });
check("a loss at a grown rung is a loss", loss.kind, "lost");
if (loss.kind === "lost") {
  check("…it resets to rung 1", loss.nextEntry, 1);
  check("…at the principal stake, not the grown one", loss.nextStake, ladder.principal);
  check("…and counts a failed attempt", loss.failedAttempts, failed + 1);
}

// The budget stops the bot rather than resetting it.
let attempts = 0;
let exhausted = false;
while (!exhausted && attempts < 10) {
  const out = advanceLadder({ config: ladder, entry: 1, earned: 0, failedAttempts: attempts, profit: -1 });
  if (out.kind === "lost") { attempts = out.failedAttempts; exhausted = out.exhausted; }
}
check("the attempt budget exhausts at the configured count", attempts, ladder.maxFailedAttempts);
check("…and says so", exhausted, true);

/* ---------------------------------------------------------------- */
/* 8. The strategy is registered with a real page                    */
/* ---------------------------------------------------------------- */

const registered = STRATEGIES.find((s) => s.id === "over-under");
check("the strategy is in the registry", Boolean(registered), true);
check("it is marked live, not research", registered?.status, "live");
check("it trades the digit contracts", registered?.contracts, ["DIGITOVER", "DIGITUNDER"]);
check("its path resolves back to itself", strategyForPath("/strategies/over-under")?.id, "over-under");

// The account a start mode trades. This decides whether a linked token is
// actually reachable: reading only the configured account meant picking Demo
// while a real account was active refused the start even with a VRTC token
// sitting in the rail.
const rail = [
  { id: 1, isVirtual: false, status: "connected", loginId: "ROT1" },
  { id: 2, isVirtual: true, status: "connected", loginId: "VRTC2" },
  { id: 3, isVirtual: true, status: "disabled", loginId: "VRTC3" },
];

check("paper never resolves an account", accountForMode("paper", 1, rail), null);
check(
  "demo with a real account configured still picks the demo token",
  accountForMode("demo", 1, rail)?.loginId,
  "VRTC2",
);
check("demo finds a token with nothing configured", accountForMode("demo", null, rail)?.loginId, "VRTC2");
check(
  "live with a demo account configured picks the real token",
  accountForMode("live", 2, rail)?.loginId,
  "ROT1",
);
check(
  "the configured account wins when it already matches",
  accountForMode("live", 1, rail)?.loginId,
  "ROT1",
);
check(
  "a disconnected account is never chosen",
  accountForMode("demo", 3, [{ id: 3, isVirtual: true, status: "disabled", loginId: "VRTC3" }]),
  null,
);
check(
  "no token of the right kind means no account, not the wrong one",
  accountForMode("live", 1, [rail[0]].map((r) => ({ ...r, isVirtual: true }))),
  null,
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
