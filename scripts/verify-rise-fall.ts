// Verifies the Rise/Fall decision engine prices a trade the way the Touch desk
// does: measured volatility + measured drift → win probability → compared to
// the break-even the payout implies → refused unless it clears by a margin.
// Run: npx tsx scripts/verify-rise-fall.ts
//
// The confluence score, its six filters and the gauge are still computed and
// still rendered, but they are diagnostics. Nothing here lets them open a
// trade — the old gate was `confidence >= minConfidence`, and a suite that
// only checked the model would have passed while that was still true.
import { readFileSync } from "node:fs";
import { analyzeTicks } from "../src/lib/analysis";
import { normalCdf } from "../src/lib/touch";

let pass = 0, fail = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};
const near = (label: string, got: number, want: number, tol: number) => {
  const ok = Number.isFinite(got) && Math.abs(got - want) <= tol;
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", got, "want", want, "±", tol); }
};

/* ---------------------------------------------------------------- */
/* Fixtures                                                          */
/* ---------------------------------------------------------------- */

// Deterministic pseudo-random so the suite is reproducible run to run.
function pseudo(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/** A tape whose per-tick log return is `driftPerTick` plus bounded noise. */
function tape(n: number, driftPerTick: number, noise: number, epochStep: number): { epoch: number; quote: number }[] {
  const out: { epoch: number; quote: number }[] = [];
  let logPrice = Math.log(1600);
  for (let i = 0; i < n; i += 1) {
    if (i > 0) logPrice += driftPerTick + (pseudo(i) - 0.5) * 2 * noise;
    out.push({ epoch: 1000 + i * epochStep, quote: Math.exp(logPrice) });
  }
  return out;
}

const base = { symbol: "R_100", minClearance: 0.03, duration: 5, payoutRate: 0.95 } as const;
const flat = tape(200, 0, 1e-4, 2);         // no trend at all
const down = tape(200, -1e-4, 5e-5, 2);     // sustained decline
const up = tape(200, 1e-4, 5e-5, 2);        // sustained rise

/* ---------------------------------------------------------------- */
/* 1. The gate is clearance, not confluence                           */
/* ---------------------------------------------------------------- */

const flatRun = analyzeTicks(flat, base);

// The old gate opened at confidence >= 68. This tape scores well above that
// and must still be refused: a confluence score that clears a threshold has
// never been compared to the payout.
check("a high confluence score does not clear the old 68% gate by itself", flatRun.confidence >= 68, true);
check("…and it still does not open a trade", flatRun.actionable, false);
check("a refused trade settles as NO_TRADE", flatRun.side, "NO_TRADE");

// Lowering the margin is what lets it through — proving `minClearance` is the
// gate rather than some other condition that happens to hold on this tape.
const looseRun = analyzeTicks(flat, { ...base, minClearance: 0.0001 });
check("the margin itself is the gate", looseRun.actionable, true);

// A worse payout raises the break-even, so the same tape must be refused harder.
const cheapRun = analyzeTicks(flat, { ...base, payoutRate: 0.5 });
check("a lower payout raises the break-even the model must beat", cheapRun.actionable, false);
check("…and the refusal says so", /break-even/.test(cheapRun.summary), true);
near("clearance falls when the payout does", cheapRun.modelClearance!, flatRun.modelClearance! - (1 / 1.5 - 1 / 1.95), 1e-6);

/* ---------------------------------------------------------------- */
/* 2. Direction comes from the model                                  */
/* ---------------------------------------------------------------- */

const downRun = analyzeTicks(down, base);
const upRun = analyzeTicks(up, base);

check("a downtrend is traded as FALL", downRun.actionSide, "FALL");
check("…and settles FALL", downRun.side, "FALL");
check("a downtrend clears the gate", downRun.actionable, true);
check("an uptrend is traded as RISE", upRun.actionSide, "RISE");
check("…and settles RISE", upRun.side, "RISE");
check("an uptrend clears the gate", upRun.actionable, true);

/* ---------------------------------------------------------------- */
/* 3. The probability is the terminal-value model, wired correctly    */
/* ---------------------------------------------------------------- */

for (const [label, run] of [["downtrend", downRun], ["uptrend", upRun], ["flat", flatRun]] as const) {
  if (run.modelledProbability === null) { fail++; console.log("FAIL", label, "has no modelled probability"); continue; }
  pass++;

  // z = μ·√T / √(σ² + T·seμ²), recomputed from the figures the analysis
  // reports. The seμ term is what stops a long horizon quoting a certainty the
  // tape cannot support; at these tick counts it moves the answer by ~0.02
  // points, but it has to be in the pin or the pin stops describing the model.
  const t = run.horizonSeconds;
  const recomputed = normalCdf(
    (run.driftPerSecond! * Math.sqrt(t)) /
      Math.sqrt(run.volPerSecond! ** 2 + t * run.driftStandardError! ** 2),
  );
  near(`${label}: probability is Φ(μ·√T / √(σ² + T·seμ²))`,
    run.modelledProbability, Math.max(recomputed, 1 - recomputed), 1e-6);

  // The gate is modelled probability minus 1/(1+payoutRate).
  near(`${label}: clearance is probability minus break-even`,
    run.modelClearance!, run.modelledProbability! - 1 / (1 + base.payoutRate), 1e-6);

  // The model always quotes the better of the two sides, so it is never below
  // a coin flip — a floor the break-even comparison then has to beat.
  check(`${label}: the model never quotes worse than a coin flip`, run.modelledProbability >= 0.5, true);
  check(`${label}: drift is reported`, Number.isFinite(run.driftPerSecond!), true);
  check(`${label}: volatility is reported`, Number.isFinite(run.volPerSecond!) && run.volPerSecond! > 0, true);
}

// The direction it quotes has to be the direction the drift actually points.
check("the quoted side follows the sign of the drift",
  Math.sign(downRun.driftPerSecond!) < 0 && downRun.actionSide === "FALL", true);
check("…in both directions",
  Math.sign(upRun.driftPerSecond!) > 0 && upRun.actionSide === "RISE", true);

/* ---------------------------------------------------------------- */
/* 4. The horizon is in seconds, from the symbol's own tick rate      */
/* ---------------------------------------------------------------- */

const slow = analyzeTicks(tape(60, 0, 1e-4, 2), base);                                    // R_100: 2 s ticks
const fast = analyzeTicks(tape(60, 0, 1e-4, 1), { ...base, symbol: "1HZ100V" });           // 1 Hz ticks
check("5 ticks on a 2-second symbol is a 10-second horizon", slow.horizonSeconds, 10);
check("5 ticks on a 1-second symbol is a 5-second horizon", fast.horizonSeconds, 5);
check("a minute unit is read as minutes", analyzeTicks(tape(60, 0, 1e-4, 2), { ...base, durationUnit: "m" }).horizonSeconds, 300);
check("a second unit is read as seconds", analyzeTicks(tape(60, 0, 1e-4, 2), { ...base, durationUnit: "s" }).horizonSeconds, 5);
check("an hour unit is read as hours", analyzeTicks(tape(60, 0, 1e-4, 2), { ...base, durationUnit: "h" }).horizonSeconds, 18000);
check("a day unit is read as days", analyzeTicks(tape(60, 0, 1e-4, 2), { ...base, durationUnit: "d" }).horizonSeconds, 432000);

/* ---------------------------------------------------------------- */
/* 4b. A long horizon cannot manufacture certainty                   */
/* ---------------------------------------------------------------- */

// The gate is Φ(μ·√T / √(σ² + T·seμ²)). Drop the seμ term and z grows without
// bound, so a five-day contract would quote ~100% from four minutes of tape
// and fire on every tick. With it, z is increasing in T but saturates at the
// trend's own significance, so confidence can never exceed what the tape's
// signal supports — and a weakly-trending tape stays weakly confident however
// long the contract runs.
const weaklyTrending = tape(200, 2e-6, 5e-5, 2);
const shortWeak = analyzeTicks(weaklyTrending, base);
const longWeak = analyzeTicks(weaklyTrending, { ...base, duration: 5, durationUnit: "d" });
check("the short contract still reads a 10-second horizon", shortWeak.horizonSeconds, 10);
check("a five-day horizon cannot quote certainty from four minutes of tape",
  longWeak.modelledProbability! < 0.999, true);
check("…and it never passes the trend's own t-statistic as a bound",
  longWeak.modelledProbability! <= normalCdf(Math.abs(longWeak.driftSignificance!)) + 1e-3, true);

/* ---------------------------------------------------------------- */
/* 5. Every refusal names its own cause                               */
/* ---------------------------------------------------------------- */

const shortRun = analyzeTicks(tape(20, -1e-4, 5e-5, 2), base);
check("too few ticks to measure says so", /31 ticks/.test(shortRun.summary), true);
check("…and refuses", shortRun.actionable, false);

const refusal = flatRun.summary;
check("a refusal names the break-even", /break-even/.test(refusal), true);
check("…names the margin it fell short of", /short of/.test(refusal), true);
check("…and quotes the actual numbers", /\d+\.\d{2}%/.test(refusal) && /\+\d+\.\d{2} pts/.test(refusal), true);
check("a refusal never blames a filter", /filters agree|neutral band|confidence \d+% is below/.test(refusal), false);

/* ---------------------------------------------------------------- */
/* 6. The diagnostics survive the rewrite                             */
/* ---------------------------------------------------------------- */

for (const [label, run] of [["flat", flatRun], ["downtrend", downRun]] as const) {
  check(`${label}: confluence score still computed`, run.confidence >= 12 && run.confidence <= 97, true);
  check(`${label}: all six indicator checks still present`, run.checks.length, 6);
  check(`${label}: regime still reported`, ["trending", "ranging", "volatile"].includes(run.regime), true);
  check(`${label}: indicators still reported`, Object.keys(run.indicators).length > 10, true);
}

/* ---------------------------------------------------------------- */
/* 7. Source guards — the things a behavioural test cannot see         */
/* ---------------------------------------------------------------- */

const analysisSrc = readFileSync(new URL("../src/lib/analysis.ts", import.meta.url), "utf8");
check("the engine imports its model from touch.ts", /from "\.\/touch"/.test(analysisSrc), true);
check("the old confluence gate is gone", /minConfidence/.test(analysisSrc), false);
const actionableExpr = /const actionable = ([^;]+);/.exec(analysisSrc)?.[1] ?? "";
check("the gate expression does not read the confluence score", /confidence/.test(actionableExpr), false);
check("the gate expression does read the model clearance", /modelClearance/.test(actionableExpr), true);

const registry = readFileSync(new URL("../src/lib/strategies.ts", import.meta.url), "utf8");
check("the registry no longer claims a fixed 50% truth", /independent CSPRNG draw/.test(registry), false);
check("…and describes the model that runs", /measured volatility and drift/.test(registry), true);

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
check("the README no longer advertises a confluence gate", /six-filter confluence engine/.test(readme), false);
check("…and states what the gate is", /modelled win probability/.test(readme), true);

const consoleSrc = readFileSync(new URL("../src/components/bot-console.tsx", import.meta.url), "utf8");
check("the terminal no longer shows a confluence gate pill", /gate \{config\.minConfidence\}%/.test(consoleSrc), false);
check("the terminal no longer offers a confluence threshold", /Min confluence/.test(consoleSrc), false);
check("the terminal shows the clearance gate instead", /Min clearance/.test(consoleSrc), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
