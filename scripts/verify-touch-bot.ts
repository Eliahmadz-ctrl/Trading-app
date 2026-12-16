// Verifies the Touch/No Touch bot's decision logic.
// Run: npx tsx scripts/verify-touch-bot.ts
//
// The headline case uses the REAL quote from the user's dtrader screen:
// $1.00 stake -> $1.20 payout at 2 minutes on Volatility 100. That is a +20%
// profit rate, so break-even is 83.3% - and the bot must behave correctly under
// that brutal hurdle, not under a flattering 92%.
import {
  chooseTouchTrade,
  DEFAULT_TOUCH_BOT,
  DRIFT_WARNING_SECONDS,
  noCandidateReason,
  probeBarriers,
  roundToSymbol,
  secondsOfDrift,
  symbolDecimals,
  touchBreakEvenReport,
} from "../src/lib/touch-bot";
import {
  anchorBarrier,
  estimateDrift,
  estimateVolatility,
  touchProbability,
  touchProbabilityToward,
} from "../src/lib/touch";

let pass = 0, fail = 0;
const check = (label: string, got: unknown, want: unknown, tol = 1e-9) => {
  const ok = typeof got === "number" && typeof want === "number" ? Math.abs(got - want) <= tol : JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", got, "want", want); }
};

// Real R_100 ticks, measured earlier: per-tick vol ~0.0251%, 2s spacing.
const ticks = Array.from({ length: 300 }, (_, i) => ({
  epoch: 1000 + i * 2,
  quote: 500 * Math.exp(0.0002508 * Math.sin(i * 1.7)),
}));
const vol = estimateVolatility(ticks)!;
check("vol measured", vol !== null, true);

// ---- the real dtrader quote ----------------------------------------
const DT = { spot: 500, vol, horizonSeconds: 120 };
const beAt20 = 1 / 1.20;
check("break-even at +20% payout", beAt20, 0.833333, 0.000001);

// The clearance over 83.3% collapses fast with distance: at 0.02% away the model
// says 92.3% (+9.0 points), and by 0.04% it is 84.6% (+1.3 points), which the
// bot must refuse because a 1.5-point model error flips the sign.
const p002 = touchProbability(0.0002, vol.perSecond, 120)!;
const p004 = touchProbability(0.0004, vol.perSecond, 120)!;
check("0.02% away models ~92%", p002, 0.923, 0.01);
check("0.04% away models ~85%", p004, 0.846, 0.01);

const quote004 = chooseTouchTrade({
  ...DT,
  quotes: [{ side: "touch", barrier: 500.1, payoutRate: 0.20 }],  // 0.02% away
});
check("close barrier is tradeable", quote004.action, "trade");
if (quote004.action === "trade") {
  check("picks touch", quote004.plan.side, "touch");
  check("clearance positive", quote004.plan.clearance > 0, true);
  check("contract type", quote004.plan.contractType, "ONETOUCH");
}

// ---- the refusal case: a barrier too far to ever clear 83.3% -------
const far = chooseTouchTrade({
  ...DT,
  quotes: [{ side: "touch", barrier: 502.0, payoutRate: 0.20 }], // 0.4% away
});
check("distant barrier refused", far.action, "skip");

// A barrier that models ABOVE break-even but only barely must still be refused:
// this is the case that separates a real margin of safety from a rounding
// difference dressed up as an edge.
const thin = chooseTouchTrade({
  ...DT,
  quotes: [{ side: "touch", barrier: 500.2, payoutRate: 0.20 }], // 0.04% -> +1.3 points
});
check("thin clearance refused", thin.action, "skip");

// ---- No Touch at a distant barrier, same economics ----------------
// At +20% payout No Touch needs 83.3% too, i.e. must be far away.
const noTouchFar = chooseTouchTrade({
  ...DT,
  quotes: [{ side: "notouch", barrier: 505.0, payoutRate: 0.20 }], // 1% away
});
check("distant no-touch tradeable", noTouchFar.action, "trade");
if (noTouchFar.action === "trade") check("picks notouch", noTouchFar.plan.side, "notouch");

// ---- clearance threshold is enforced, not decorative --------------
// A quote at break-even exactly must be refused: zero clearance.
const pAtBarrier = touchProbability(0.0005, vol.perSecond, 120)!;
const zeroClearance = chooseTouchTrade({
  ...DT,
  quotes: [{ side: "touch", barrier: 500.25, payoutRate: 1 / pAtBarrier - 1 }],
  config: { minClearance: 0.03 },
});
check("zero-clearance quote refused", zeroClearance.action, "skip");

// ---- ranking: clearance over break-even, not raw probability ------
// A HIGH-probability contract with a terrible payout must lose to a
// lower-probability contract with a good payout, if clearance favours it.
const ranked = chooseTouchTrade({
  ...DT,
  quotes: [
    { side: "touch", barrier: 500.05, payoutRate: 0.02 },  // 0.01% -> ~96%, pays 2%
    { side: "touch", barrier: 500.1, payoutRate: 1.5 },    // 0.02% -> ~92%, pays 150%
  ],
});
if (ranked.action === "trade") {
  check("ranks by clearance not probability", ranked.plan.payoutRate, 1.5, 0.001);
}

// ---- distance band -------------------------------------------------
const tooClose = chooseTouchTrade({
  ...DT,
  quotes: [{ side: "touch", barrier: 500.001, payoutRate: 0.05 }],
  config: { minDistancePct: 0.01 },
});
check("sub-tick barrier refused", tooClose.action, "skip");

// ---- no quotes at all ----------------------------------------------
check("no quotes -> skip", chooseTouchTrade({ ...DT, quotes: [] }).action, "skip");
// ---- degenerate inputs ---------------------------------------------
check("zero vol -> skip", chooseTouchTrade({ ...DT, vol: { ...vol, perSecond: 0 }, quotes: [{ side: "touch", barrier: 500.2, payoutRate: 0.2 }] }).action, "skip");
check("zero spot -> skip", chooseTouchTrade({ ...DT, spot: 0, quotes: [{ side: "touch", barrier: 1, payoutRate: 0.2 }] }).action, "skip");

// ---- barrier helpers -----------------------------------------------
check("decimals from 2dp ticks", symbolDecimals([{ quote: 503.25 }]), 2);
check("decimals from 5dp ticks", symbolDecimals([{ quote: 41.12345 }]), 5);
check("round to 2dp", roundToSymbol(504.9371, 2), 504.94);
const probes = probeBarriers(500, 2);
check("probes on both sides", probes.some((b) => b > 500) && probes.some((b) => b < 500), true);
check("probes all above zero", probes.every((b) => b > 0), true);

// ---- report --------------------------------------------------------
const rep = touchBreakEvenReport(vol, 120, 0.20);
check("report break-even", rep.breakEven, 0.8333, 0.0001);
check("report touch distance", rep.touchDistancePct! > 0, true);
// a worse payout needs a much closer barrier
const repBad = touchBreakEvenReport(vol, 120, 0.05);
check("worse payout needs closer barrier", repBad.touchDistancePct! < rep.touchDistancePct!, true);

// ---- sizing to the quoted contract ---------------------------------
// The user's live screen: $1.73 stake -> $2.08 payout is +20.2%, while the bot
// modelled +7.23% on a $1 request. The bot must order at the stake that makes
// the quoted percentage the received one, or its own analysis describes a trade
// it is not placing.
const sized = chooseTouchTrade({
  ...DT,
  stake: 1,
  quotes: [{ side: "touch", barrier: 500.1, payoutRate: 0.2023, payoutAmount: 2.08 }],
});
check("sizing: decision made", sized.action, "trade");
if (sized.action === "trade") {
  // payoutAmount / (1 + rate) = 2.08 / 1.2023 = 1.73
  check("sizing: order stake backs out the quote", sized.plan.fixedStake, 1.73, 0.011);
  check("sizing: not the requested stake", sized.plan.fixedStake !== 1, true);
}

// A caller who asks for $1 on a contract Deriv prices at $1.73 would receive a
// different percentage than modelled; fixedStake is what stops that.
const sizedLarge = chooseTouchTrade({
  ...DT,
  stake: 10,
  quotes: [{ side: "touch", barrier: 500.1, payoutRate: 0.2023, payoutAmount: 2.08 }],
});
if (sizedLarge.action === "trade") {
  check("sizing ignores an inflated requested stake", sizedLarge.plan.fixedStake, 1.73, 0.011);
}

// ---- nearest-barrier policy ----------------------------------------
// The user's rule: among barriers that clear break-even, buy the nearest. The
// point of these cases is that it must NOT become "buy any close barrier" — a
// nearer rung that does not clear still loses.
import { chooseQuoteLadder } from "../src/lib/touch-bot";

check("nearest is the default policy", DEFAULT_TOUCH_BOT.barrierPolicy, "nearest");

// Two rungs both clear comfortably. best-ev would take the valuable one at
// 0.05%; nearest must take the 0.02% rung despite its worse payout.
const twoRungs = chooseTouchTrade({
  ...DT,
  quotes: [
    { side: "touch", barrier: 500.05, payoutRate: 0.35 }, // 0.01% -> ~96%, pays +35%
    { side: "touch", barrier: 500.1, payoutRate: 3.0 },   // 0.02% -> ~92%, pays +300%
  ],
});
check("nearest policy trades", twoRungs.action, "trade");
if (twoRungs.action === "trade") {
  check("nearest beats higher EV", twoRungs.plan.distancePct, 0.01, 1e-9);
  check("nearest did not take the rich rung", twoRungs.plan.payoutRate, 0.35, 1e-9);
  check("nearest reports how many qualified", twoRungs.plan.qualifying, 2);
  check("nearest records the policy", twoRungs.plan.policy, "nearest");
}
const evPolicy = chooseTouchTrade({
  ...DT,
  quotes: [
    { side: "touch", barrier: 500.05, payoutRate: 0.35 },
    { side: "touch", barrier: 500.1, payoutRate: 3.0 },
  ],
  config: { barrierPolicy: "best-ev" },
});
if (evPolicy.action === "trade") {
  check("best-ev still available", evPolicy.plan.payoutRate, 3.0, 1e-9);
}

// The rule must never buy a near barrier that does not clear: 0.03% models
// ~88.5% which is fine, but 0.9% is unreachable for Touch, so the distant rung
// is the only one that could qualify and it does not.
const nearOnlyFails = chooseTouchTrade({
  ...DT,
  quotes: [
    { side: "touch", barrier: 500.2, payoutRate: 0.02 }, // 0.04% -> +? , pays 2%
  ],
});
check("near barrier with a bad payout is refused", nearOnlyFails.action, "skip");
if (nearOnlyFails.action === "skip") {
  check("refusal names the nearest rung", /nearest/i.test(nearOnlyFails.reason), true);
}

// No Touch: nearest qualifying rung is the SMALLEST distance beyond the
// crossover, not the widest barrier available.
const nt = chooseTouchTrade({
  ...DT,
  config: { allowTouch: false },
  quotes: [
    { side: "notouch", barrier: 500.6, payoutRate: 0.05 },  // 0.12% -> ~62% .. refused
    { side: "notouch", barrier: 501.5, payoutRate: 0.10 },  // 0.30% -> ~72% .. refused
    { side: "notouch", barrier: 505.0, payoutRate: 0.08 },  // 1.00% -> ~87% .. qualifies, small EV
    { side: "notouch", barrier: 510.0, payoutRate: 4.0 },   // 2.00% -> ~97% .. qualifies, big EV
  ],
});
check("no-touch nearest policy trades", nt.action, "trade");
if (nt.action === "trade") {
  check("no-touch takes the closest qualifying barrier", nt.plan.distancePct, 1.0, 0.01);
  check("no-touch not the widest", nt.plan.payoutRate, 0.08, 1e-9);
}

// ---- ladder placement ----------------------------------------------
const ladder = chooseQuoteLadder({ spot: 500, decimals: 2, vol, horizonSeconds: 120 });
check("ladder picks a side", ladder.side === "touch" || ladder.side === "notouch", true);
check("ladder is single-sided", ladder.sides.length, 1);
check("ladder rungs are capped", ladder.barriers.length <= 10, true);
check("ladder starts near spot", Math.min(...ladder.barriers.map((b) => (Math.abs(b - 500) / 500) * 100)) < 0.02, true);
check("ladder has resolution at the short end", ladder.barriers.length >= 4, true);

// A payout so bad that nothing can clear must produce an empty ladder rather
// than ten round trips that all fail. With a 1-second horizon even a 100%
// barrier is inside one tick of noise, so neither crossover lands in the
// quotable band: Touch would need a barrier inside 0.001% (below tick size) and
// No Touch one beyond 2%, so neither side is quotable.
const hopeless = chooseQuoteLadder({ spot: 500, decimals: 2, vol, horizonSeconds: 3600, payoutRate: 0.0001 });
check("hopeless setup quotes nothing", hopeless.barriers.length, 0);
check("hopeless setup names no side", hopeless.side, null);
check("hopeless setup explains itself", /break-even/i.test(hopeless.reason), true);

// A poor payout is not hopeless on the wrong side: it just moves the trade to
// No Touch, further out. Checking only the ceiling and forgetting the floor was
// the earlier version's bug — a crossover below the tick band was treated as
// reachable because it was under the maximum.
const poorButReachable = chooseQuoteLadder({ spot: 500, decimals: 2, vol, horizonSeconds: 120, payoutRate: 0.0001 });
check("poor payout switches side rather than giving up", poorButReachable.side, "notouch");

// ---- the ladder must sit where the chosen payout can actually be paid ----
//
// Production, 2026-12-10T22:27Z, R_100: spot 499.08, perSecond vol 0.00018033,
// 2-minute contracts. The desk demanded +100% (the switch was on) and refused
// every rung because the best payout offered was +20%. The payout was not the
// problem. The LADDER was: it always quoted the nearest eight rungs, and the
// nearest eight rungs are where Deriv pays the least. These cases pin both
// halves of the fix — the band tracks the demand, and the probe set reaches the
// distances the filter already allowed.
const prodVol = {
  perTickPct: 0.025502126349876406,
  perSecond: 0.00018032726476673743,
  samples: 299,
  tickSeconds: 2,
  driftPerTick: 0,
} as unknown as typeof vol;

const asPct = (barrier: number, spot: number) => (Math.abs(barrier - spot) / spot) * 100;
const place = (minPayoutRate: number) =>
  chooseQuoteLadder({ spot: 499.08, decimals: 2, vol: prodVol, horizonSeconds: 120, minPayoutRate });
const edge = (l: ReturnType<typeof place>) => Math.max(...l.barriers.map((b) => asPct(b, 499.08)));

const p20 = place(0.2);
const p100 = place(1.0);
const p186 = place(1.86);

// The bug, stated as a number: the ladder has to move when the demand does.
check("a +100% demand reaches further out than +20%", edge(p100) > edge(p20), true);
check("a +186% demand reaches further out still", edge(p186) > edge(p100), true);
check("the +20% ladder stays near the tick", edge(p20) <= 0.1, true);
check("the +100% ladder reaches past 0.1%", edge(p100) >= 0.1, true);
check("the +186% ladder reaches 0.25%", edge(p186) >= 0.25, true);

// ...and it must not abandon the near end, which is the barrier the user's rule
// prefers. A ladder that only quotes the far end trades the rule away.
check("every demand keeps a rung inside 0.02%", Math.min(...p186.barriers.map((b) => asPct(b, 499.08))) <= 0.02, true);
check("the ladder stays within the 10-rung cap", p186.barriers.length <= 10, true);

// The reason has to say where it looked. This is the message the operator read
// as "the market is refusing", when the ladder had never quoted the band.
check(
  "placement reason names the band it quoted",
  /barriers from .*% to .*% from spot/.test(p186.reason),
  true,
);

// The probe set must cover the distance filter. It used to stop at 0.25% while
// the filter allowed 2%, so on R_100 at 2 minutes No Touch (break-even 0.273%)
// could never be quoted a barrier it was allowed to buy.
const probePcts = probeBarriers(499.08, 2).map((b) => asPct(b, 499.08));
check("probe set is denser than the band that was being quoted", probePcts.length >= 24, true);
check("probe set spans the filter's upper bound", Math.max(...probePcts) > 1, true);
// A poor payout pushes the trade to No Touch, and it now lands on real rungs.
const poor = chooseQuoteLadder({ spot: 499.08, decimals: 2, vol: prodVol, horizonSeconds: 120, payoutRate: 0.0001 });
check("poor payout switches to no-touch", poor.side, "notouch");
check(
  "no-touch rungs sit beyond its own crossover",
  poor.barriers.every((b) => asPct(b, 499.08) >= poor.breakEvenDistancePct.notouch - 1e-6),
  true,
);

// ---------------------------------------------------------------------------
// Drift: "failing every time the market is going downwards"
//
// The driftless reflection principle prices a barrier above spot the same as the
// mirror one below it. The production record says the bot then picked the side
// the trend was moving away from. These cases pin the asymmetry.
// ---------------------------------------------------------------------------

// The probability model must be symmetric when there is no drift to break the
// symmetry, and must agree with the existing driftless function exactly.
for (const pct of [0.02, 0.07, 0.3]) {
  for (const side of [1, -1] as const) {
    const drifted = touchProbabilityToward(pct / 100, vol.perSecond, 120, 0, side)!;
    check(`zero drift matches driftless (${pct}%, side ${side})`, drifted, touchProbability(pct / 100, vol.perSecond, 120)!, 1e-9);
  }
}

// With a measured downtrend the barrier BELOW spot is likelier to be touched and
// the one ABOVE is less likely. Live R_100 numbers: drift −3.6e-6/s, vol 1.785e-4/s.
const liveDrift = -7.2295775595055065e-6 / 2;
const aboveProb = touchProbabilityToward(0.0003, 0.0001785, 120, liveDrift, 1)!;
const belowProb = touchProbabilityToward(0.0003, 0.0001785, 120, liveDrift, -1)!;
check("a downtrend raises a below-spot barrier's probability", belowProb > aboveProb, true);
check("a downtrend lowers an above-spot barrier's probability", aboveProb < touchProbability(0.0003, 0.0001785, 120)!, true);
check("the asymmetry is material, not cosmetic", belowProb - aboveProb > 0.03, true);

// estimateDrift must shrink noise and preserve a real trend.
const noisy = Array.from({ length: 300 }, (_, i) => ({ epoch: 1000 + i * 2, quote: 500 * Math.exp(0.00025 * Math.sin(i * 1.7)) }));
const flatDrift = estimateDrift(estimateVolatility(noisy)!);
check("a series with no trend reports near-zero drift", Math.abs(flatDrift.rawPerSecond) < 1e-6, true);
const trending = Array.from({ length: 300 }, (_, i) => ({ epoch: 1000 + i * 2, quote: 500 * Math.exp(-0.00004 * i * 2 + 0.00025 * Math.sin(i * 1.7)) }));
const strongDrift = estimateDrift(estimateVolatility(trending)!);
check("a sustained decline has a real t-statistic", strongDrift.significance < -2, true);
check("the shrunk drift keeps its sign", strongDrift.perSecond < 0, true);
check("shrinkage does not invert or exaggerate the trend", Math.abs(strongDrift.perSecond) <= Math.abs(strongDrift.rawPerSecond), true);

// Drift is a MEAN, so it converts to per-second by dividing by tickSeconds —
// NOT by sqrt(tickSeconds), which is the volatility rule. On a 2-second symbol
// the square-root form overstates drift by ~41%, and no other assertion here
// pinned the scaling: the suite passed with the wrong divisor too.
const scalingVol = estimateVolatility(trending)!;
const scalingDrift = estimateDrift(scalingVol);
const perSecondIfWrongDivisor = scalingVol.drift / Math.sqrt(Math.max(scalingVol.tickSeconds, 0.001));
check(
  "rawPerSecond is the per-tick mean divided by tickSeconds",
  Math.abs(scalingDrift.rawPerSecond * scalingVol.tickSeconds - scalingVol.drift) < 1e-18,
  true,
);
check(
  "the divisor is tickSeconds, not sqrt(tickSeconds)",
  scalingVol.tickSeconds === 1 || Math.abs(scalingDrift.rawPerSecond - perSecondIfWrongDivisor) > 1e-12,
  true,
);

// The side must survive the order path's re-anchoring. anchorBarrier used to add
// the distance unconditionally, rebuilding every barrier ABOVE spot.
check("anchorBarrier rebuilds above spot", anchorBarrier(487.2, 0.0003, 2, 1) > 487.2, true);
check("anchorBarrier rebuilds below spot", anchorBarrier(487.2, 0.0003, 2, -1) < 487.2, true);
check("anchorBarrier preserves the distance either way",
  Math.abs(Math.abs(anchorBarrier(487.2, 0.0003, 2, 1) - 487.2) - Math.abs(anchorBarrier(487.2, 0.0003, 2, -1) - 487.2)) < 0.011,
  true);

// End to end: two mirror Touch rungs at identical distance, one above and one
// below spot, in a falling market. The bot must buy the LOWER one.
const fallingTicks = Array.from({ length: 300 }, (_, i) => ({
  epoch: 1000 + i * 2,
  quote: 487.2 * Math.exp(-0.00004 * i * 2 + 0.00019 * Math.sqrt(2) * Math.sin(i * 1.7)),
}));
const fallingVol = estimateVolatility(fallingTicks)!;
const mirror = chooseTouchTrade({
  spot: 487.2,
  vol: fallingVol,
  horizonSeconds: 120,
  quotes: [
    { side: "touch", barrier: 487.2 * 1.0003, payoutRate: 0.2727 },
    { side: "touch", barrier: 487.2 * 0.9997, payoutRate: 0.2727 },
  ],
});
check("a falling market trades", mirror.action, "trade");
if (mirror.action === "trade") {
  check("in a falling market the barrier is below spot", mirror.plan.barrierSide, -1);
  check("the plan carries its side to the order path", mirror.plan.barrierSide < 0, true);
  check("the reason names the trend and the side", /falling/.test(mirror.reason) && /below spot/.test(mirror.reason), true);
}
// ...and the mirror case must choose above spot, so this is not a hardcoded bias.
const risingTicks = fallingTicks.map((t, i) => ({ epoch: t.epoch, quote: 487.2 * Math.exp(0.00004 * i * 2 + 0.00019 * Math.sqrt(2) * Math.sin(i * 1.7)) }));
const risingVol = estimateVolatility(risingTicks)!;
const mirrorUp = chooseTouchTrade({
  spot: 487.2,
  vol: risingVol,
  horizonSeconds: 120,
  quotes: [
    { side: "touch", barrier: 487.2 * 1.0003, payoutRate: 0.2727 },
    { side: "touch", barrier: 487.2 * 0.9997, payoutRate: 0.2727 },
  ],
});
check("a rising market trades", mirrorUp.action, "trade");
if (mirrorUp.action === "trade") check("in a rising market the barrier is above spot", mirrorUp.plan.barrierSide, 1);

// ---------------------------------------------------------------------------
// Barrier re-anchoring: the fix for "Barrier must be at least ... away from the
// spot".
//
// The real numbers from production: on R_75 the desk quoted Touch barriers at
// 0.020% with a per-second vol of 0.0134%, so the barrier's own distance was
// worth about 1.5 seconds of drift. The order path then opened an
// authenticated socket — retried up to three times — before sending the level
// measured when the ladder was quoted. By then price had moved through the
// barrier and Deriv correctly refused it. The quote succeeded; the price had
// simply moved on.
// ---------------------------------------------------------------------------

// The distance is preserved; the level follows the price.
const reAnchored = anchorBarrier(40000, 0.0002, 4);
check("re-anchoring puts the barrier 0.02% above the new spot", reAnchored, 40008);
check("re-anchoring preserves the distance, not the level", Math.abs(anchorBarrier(42552.5396, 0.0002, 4) - 42561.0501) < 0.01, true);

// A negative distance is a barrier below spot; the sign has to survive.
check("a below-spot barrier stays below", anchorBarrier(40000, -0.0002, 4), 39992);
check("a below-spot barrier is still below at another price", anchorBarrier(42552.5396, -0.0002, 4) < 42552.5396, true);

// Rounding has to land on the symbol's own precision, or the rebuilt level is
// rejected for a different reason than the one being fixed.
check("re-anchored levels round to the symbol's decimals", anchorBarrier(42552.5396, 0.0002, 2), 42561.05);
check("a 2-decimal symbol gets a 2-decimal barrier", String(anchorBarrier(42552.5396, 0.0002, 2)).split(".")[1].length, 2);

// The distance after re-anchoring is the distance that was asked for.
const rebuilt = anchorBarrier(42552.5396, 0.0002, 4);
const rebuiltPct = (Math.abs(rebuilt - 42552.5396) / 42552.5396) * 100;
check("the rebuilt barrier is 0.020% away, as measured", Math.round(rebuiltPct * 1000) / 1000, 0.02);

// The diagnostic that explains it: a barrier consumed in under a round trip
// cannot be placed no matter how good the model looks.
check("R_75's 0.020% barrier lasts ~1.5s of drift", Math.round((secondsOfDrift(0.02, 0.0134) ?? 0) * 10) / 10, 1.5);
check("a barrier that survives the round trip is not warned about", (secondsOfDrift(0.2, 0.0134) as number) > DRIFT_WARNING_SECONDS, true);
check("a barrier consumed by the handshake is warned about", (secondsOfDrift(0.02, 0.0134) as number) < DRIFT_WARNING_SECONDS, true);
check("no volatility means no claim", secondsOfDrift(0.02, 0), null);
check("no distance means no claim", secondsOfDrift(0, 0.0134), null);

// ---------------------------------------------------------------------------
// A refusal has to name the filter that caused it.
//
// Production gave this reason for a cycle blocked by the payout demand:
//
//   "No quoted barrier was both inside the allowed distance band and above the
//    50% win-probability floor..."
//
// Neither was true. Every quote was inside the band and above the floor; they
// were dropped because none paid the required +186%. A confident, specific,
// wrong answer sends you looking in exactly the wrong place.
// ---------------------------------------------------------------------------
const cfgBase = { ...DEFAULT_TOUCH_BOT };

check(
  "a payout refusal says payout, not distance",
  /payout/i.test(
    noCandidateReason(
      8,
      { side: 0, invalid: 0, distance: 0, payout: 8, probability: 0 },
      [0.2, 0.21],
      { ...cfgBase, minPayoutRate: 1.86 },
    ),
  ),
  true,
);
check(
  "and it names the rate it wanted",
  /\+186%/.test(
    noCandidateReason(
      8,
      { side: 0, invalid: 0, distance: 0, payout: 8, probability: 0 },
      [0.2],
      { ...cfgBase, minPayoutRate: 1.86 },
    ),
  ),
  true,
);
check(
  "and the best payout actually offered",
  /\+21%/.test(
    noCandidateReason(
      8,
      { side: 0, invalid: 0, distance: 0, payout: 8, probability: 0 },
      [0.2, 0.21],
      { ...cfgBase, minPayoutRate: 1.86 },
    ),
  ),
  true,
);
check(
  "it does not blame the distance band",
  /distance band/i.test(
    noCandidateReason(
      8,
      { side: 0, invalid: 0, distance: 0, payout: 8, probability: 0 },
      [0.2],
      { ...cfgBase, minPayoutRate: 1.86 },
    ),
  ),
  false,
);

check(
  "a distance refusal says distance",
  /distance band/i.test(
    noCandidateReason(8, { side: 0, invalid: 0, distance: 8, payout: 0, probability: 0 }, [0.2], cfgBase),
  ),
  true,
);
check(
  "a probability refusal says probability",
  /win-probability floor/i.test(
    noCandidateReason(8, { side: 0, invalid: 0, distance: 0, payout: 0, probability: 8 }, [0.2], cfgBase),
  ),
  true,
);
check(
  "no quotes at all is reported as no quotes",
  /quoted nothing/i.test(noCandidateReason(0, { side: 0, invalid: 0, distance: 0, payout: 0, probability: 0 }, [], cfgBase)),
  true,
);

// The real R_75 shape that produced the wrong message: 8 Touch rungs quoted at
// +20%, and a $0.35 principal demanding +186% for entry 2.
const r75Skip = chooseTouchTrade({
  spot: 42552.5396,
  vol,
  horizonSeconds: 120,
  quotes: [42561.05, 42565.08, 42569.12, 42573.82, 42595.09, 42637.64, 42680.2, 42765.3].map((barrier) => ({
    side: "touch" as const,
    barrier,
    payoutRate: 0.2,
  })),
  config: { minPayoutRate: 1.86, minClearance: 0.015 },
});
check("the real R_75 setup is refused", r75Skip.action, "skip");
check(
  "and refused for the payout, which is the true cause",
  r75Skip.action === "skip" ? /payout/i.test(r75Skip.reason) : false,
  true,
);

console.log(`\n${pass} passed, ${fail} failed`);
console.log(`\nAt the dtrader quote ($1 -> $1.20, 2 min, 83.3% break-even):`);
console.log(`  Touch needs the barrier within ${rep.touchDistancePct!.toFixed(3)}% of spot`);
console.log(`  No Touch needs it beyond ${rep.notouchDistancePct!.toFixed(3)}%`);
process.exit(fail > 0 ? 1 : 0);
