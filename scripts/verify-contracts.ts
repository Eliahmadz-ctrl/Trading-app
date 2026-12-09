// Verifies the closed-form probabilities in src/lib/contracts.ts.
// Run: npx tsx scripts/verify-contracts.ts

import {
  CONTRACTS, trueProbability, expectedValue, breakEvenFor, houseEdge,
} from "../src/lib/contracts";

let pass = 0, fail = 0;
function check(label: string, got: unknown, want: unknown, tol = 0) {
  const ok = typeof got === "number" && typeof want === "number"
    ? Math.abs(got - want) <= tol
    : JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log("PASS", label, "->", got); }
  else { fail++; console.log("FAIL", label, "got", got, "want", want); }
}

// --- catalogue integrity ---
check("catalogue size", CONTRACTS.length > 30, true);
check("all codes unique", new Set(CONTRACTS.map(c => c.code)).size, CONTRACTS.length);
check("every spec has an assessment", CONTRACTS.every(c => c.assessment.length > 20), true);
check("every spec has a rule", CONTRACTS.every(c => c.rule.length > 10), true);

// --- closed-form probabilities ---
check("CALL", trueProbability("CALL"), 0.5);
check("DIGITMATCH", trueProbability("DIGITMATCH"), 0.1);
check("DIGITDIFF", trueProbability("DIGITDIFF"), 0.9);
check("TICKHIGH", trueProbability("TICKHIGH"), 0.2);
check("TICKLOW", trueProbability("TICKLOW"), 0.2);

// Digit Over: (9 - barrier)/10
check("DIGITOVER 0 -> 90%", trueProbability("DIGITOVER", {barrier: 0}), 0.9);
check("DIGITOVER 4 -> 50%", trueProbability("DIGITOVER", {barrier: 4}), 0.5);
check("DIGITOVER 8 -> 10%", trueProbability("DIGITOVER", {barrier: 8}), 0.1);
// Digit Under: barrier/10
check("DIGITUNDER 1 -> 10%", trueProbability("DIGITUNDER", {barrier: 1}), 0.1);
check("DIGITUNDER 5 -> 50%", trueProbability("DIGITUNDER", {barrier: 5}), 0.5);
check("DIGITUNDER 9 -> 90%", trueProbability("DIGITUNDER", {barrier: 9}), 0.9);

// invalid barriers must not invent a number
check("DIGITOVER 9 invalid", trueProbability("DIGITOVER", {barrier: 9}), null);
check("DIGITUNDER 0 invalid", trueProbability("DIGITUNDER", {barrier: 0}), null);
check("DIGITOVER missing barrier", trueProbability("DIGITOVER"), null);

// Runs: (1/2)^n
check("RUNHIGH 3 ticks", trueProbability("RUNHIGH", {ticks: 3}), 0.125);
check("RUNHIGH 5 ticks", trueProbability("RUNHIGH", {ticks: 5}), 0.03125);

// path-dependent contracts refuse to invent probabilities
for (const code of ["ONETOUCH","NOTOUCH","RANGE","UPORDOWN","ACCU","LBHIGH","MULTUP","VANILLALONGCALL","CALLSPREAD","RESETCALL"] as const) {
  check(`${code} has no closed form`, trueProbability(code), null);
}
check("CALLE needs tie model", trueProbability("CALLE"), null);

// --- expectancy maths ---
check("EV at 50% and 92% payout", expectedValue(0.5, 0.92), -0.04, 1e-9);
check("EV at 90% and 23% payout (Over 2)", expectedValue(0.9, 0.23), 0.107, 1e-9);
check("EV at 10% and 800% payout (Match)", expectedValue(0.1, 8), -0.1, 1e-9);
check("fair at break-even", expectedValue(breakEvenFor(0.92), 0.92), 0, 1e-9);
check("breakEven 92%", breakEvenFor(0.92), 0.5208, 0.0001);
check("breakEven 95%", breakEvenFor(0.95), 0.5128, 0.0001);

// house edge is the trader's EV negated
check("houseEdge 50/0.92", houseEdge(0.5, 0.92), 0.04, 1e-9);

// --- the central point, stated as an assertion ---
// Any contract priced at p and payout r=(1-p)/p is exactly fair; Deriv prices below.
check("fair priced digit is zero EV",
  expectedValue(trueProbability("DIGITOVER",{barrier:2})!, (1-0.7)/0.7), 0, 1e-9);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
