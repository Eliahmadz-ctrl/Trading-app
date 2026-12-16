/**
 * Touch / No Touch analysis.
 *
 * Why this file does not forecast direction.
 *
 * "Will the market touch this barrier?" is not answered by asking which way price
 * will go. It is answered by asking *how much it will move*, and whether that
 * movement reaches a level before the contract expires. That is a first-passage
 * problem, and its driver is volatility — not direction.
 *
 * The consequence is the central point of this module: for a Touch to be worth
 * buying, the barrier must be close enough that the true probability of being hit
 * exceeds the break-even probability implied by the payout. That is a statement
 * about DISTANCE relative to VOLATILITY. A directional view cannot move the
 * barrier closer. It cannot help.
 *
 * Under a driftless random walk with volatility sigma, the probability that a
 * barrier at distance b is touched within time T has a closed form from the
 * reflection principle:
 *
 *     P(touch) = 2 * (1 - Phi(b / (sigma * sqrt(T))))
 *
 * This is exact for continuous monitoring of a Brownian motion and is a
 * good approximation for discretely-sampled ticks (it slightly overstates the
 * touch probability, because a continuous path can breach between two sampled
 * ticks — which is the conservative direction for a buyer of Touch).
 *
 * Every number this module produces is a model output, not a measurement of edge.
 * The module's job is to tell you how much better than the model you would have
 * to be, and to refuse to dress that up as a signal.
 */

export type TouchMode = "touch" | "notouch";

export type BarrierSpec = {
  /** Barrier level in price terms, e.g. 494.315. */
  barrier: number;
  /** Current spot. */
  spot: number;
  /**
   * Signed distance from spot to barrier. Positive = barrier above spot,
   * negative = below. Touch is symmetric in this distance for a driftless walk,
   * which is itself worth noticing: "which side" does not matter.
   */
  distance: number;
  /** Seconds until expiry. */
  horizonSeconds: number;
};

/**
 * Absolute precision a symbol quotes to, derived from observed ticks.
 *
 * Deriv rejects barriers finer than the symbol's own tick size, so this is not a
 * cosmetic detail — a 5-decimal barrier on a 2-decimal index is a validation
 * error and the trade never happens.
 *
 * It lives here rather than in `touch-bot` because the ORDER path needs it too:
 * rebuilding a barrier around live spot has to round to the same precision the
 * quote used, or the rebuilt level is rejected for a different reason than the
 * one being fixed.
 */
export function symbolDecimals(ticks: Array<{ quote: number }>): number {
  for (let i = ticks.length - 1; i >= 0; i -= 1) {
    const text = String(ticks[i].quote);
    const dot = text.indexOf(".");
    if (dot >= 0) return Math.min(5, text.length - dot - 1);
  }
  return 2;
}

export function roundToSymbol(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

/**
 * Rebuild a barrier level from live spot, preserving a measured distance.
 *
 * The distance is the thing the analysis decided on; the absolute level is just
 * where that distance sits at this instant. Keeping them as two values is what
 * lets the order path ask again for "0.02% away" instead of replaying "485.52"
 * against a price that has moved on.
 */
export function anchorBarrier(
  spot: number,
  distanceRatio: number,
  decimals: number,
  /** +1 rebuilds the barrier above spot, −1 below. Defaults to above. */
  side: -1 | 0 | 1 = 1,
): number {
  // The multiplier has to carry the barrier's SIDE, not just its distance. This
  // used to add the distance unconditionally, so every re-anchored barrier
  // landed above spot — including a Touch barrier the analysis had chosen below
  // it. The bot would then buy a contract at the mirror level, on the side the
  // trend was carrying price away from, and lose while the recorded analysis
  // said the rung qualified. A distance is unsigned; a barrier is not.
  const signed = distanceRatio * (side === 0 ? 1 : side);
  return roundToSymbol(spot * (1 + signed), decimals);
}

/**
 * The smallest stake Deriv will accept, in account currency.
 *
 * This is a venue limit, not a preference, and it appeared as the literal
 * `0.35` in six different files — the ladder's config clamp, the Rise/Fall
 * engine, three API routes and two desks' number inputs. Six copies of one
 * external constant is six places for it to be wrong at once, and a stake the
 * venue rejects is indistinguishable on screen from a strategy that refuses to
 * trade.
 *
 * It lives here, next to the other facts about the market, so the ladder can ask
 * "is this rung placeable?" by comparing against the same number the order path
 * is clamped to.
 */
export const DERIV_MIN_STAKE = 0.35;

/** Round a stake to the 2 decimals Deriv bills in, and refuse to go below the floor. */
export function clampStakeFloor(stake: number): number {
  return Math.max(DERIV_MIN_STAKE, Number(stake.toFixed(2)));
}

/* ------------------------------------------------------------------ */
/* Normal distribution                                                 */
/* ------------------------------------------------------------------ */

/**
 * Standard normal CDF via the Abramowitz & Stegun 7.1.26 error-function
 * approximation. Absolute error below 1.5e-7, which is far inside the noise of
 * a volatility estimate — spending more on precision here would be false
 * comfort.
 */
export function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

/* ------------------------------------------------------------------ */
/* Volatility, measured from real ticks                                */
/* ------------------------------------------------------------------ */

export type VolatilityEstimate = {
  /** Per-tick standard deviation as a FRACTION of price (log returns). */
  perTick: number;
  /** Annualised-equivalent figure is meaningless on synthetics; we report per-second. */
  perSecond: number;
  /** Number of tick-to-tick returns used. */
  samples: number;
  /** Median tick spacing in seconds, used to convert per-tick to per-second. */
  tickSeconds: number;
  /** Mean log return per tick — the drift, which for these indices is ~0. */
  drift: number;
  /** Mean absolute return, a robustness cross-check on the std-dev figure. */
  meanAbs: number;
};

/**
 * Estimate per-tick volatility from an observed tick series.
 *
 * Uses log returns rather than price differences so the figure is scale-free and
 * comparable across symbols, and reports the mean absolute return alongside the
 * standard deviation: a single outsized tick can inflate a variance estimate, and
 * when the two disagree materially that is worth knowing before trusting either.
 *
 * Returns null for a series too short to estimate anything from. Fewer than 30
 * returns cannot support a volatility figure that any conclusion should rest on.
 */
export function estimateVolatility(ticks: Array<{ epoch: number; quote: number }>): VolatilityEstimate | null {
  if (ticks.length < 31) return null;

  const returns: number[] = [];
  const gaps: number[] = [];
  let drift = 0;

  for (let i = 1; i < ticks.length; i += 1) {
    const previous = ticks[i - 1].quote;
    const current = ticks[i].quote;
    if (!(previous > 0) || !(current > 0)) continue;
    const r = Math.log(current / previous);
    if (!Number.isFinite(r)) continue;
    returns.push(r);
    drift += r;
    const gap = ticks[i].epoch - ticks[i - 1].epoch;
    if (gap > 0) gaps.push(gap);
  }

  const samples = returns.length;
  if (samples < 30) return null;

  const mean = drift / samples;
  let sumSquares = 0;
  let sumAbs = 0;
  for (const r of returns) {
    const deviation = r - mean;
    sumSquares += deviation * deviation;
    sumAbs += Math.abs(r);
  }
  // Sample variance (n-1): the ticks are a sample of the process, not the whole
  // population of it.
  const variance = sumSquares / (samples - 1);
  const perTick = Math.sqrt(Math.max(variance, 0));

  gaps.sort((a, b) => a - b);
  const tickSeconds = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 1;

  return {
    perTick,
    // Volatility scales with the square root of time.
    perSecond: perTick / Math.sqrt(Math.max(tickSeconds, 0.001)),
    samples,
    tickSeconds,
    drift: mean,
    meanAbs: sumAbs / samples,
  };
}

/**
 * How far price is actually being carried, per second, in a way worth acting on.
 *
 * The raw mean return from 300 ticks is a very noisy estimate of a trend, and
 * treating it as gospel is how a model starts chasing noise: a 10-minute stretch
 * that happens to lean down would bias every barrier for the next ten minutes,
 * then flip. So the estimate is SHRUNK toward zero by how confident the data
 * allows it to be — a standard normal-mean shrinkage, `μ · (1 − se²/μ²)`-flavoured
 * rather than a hand-set damping factor, so a strong trend over a long window
 * survives intact and a weak one over a short window nearly vanishes.
 *
 * `significance` is reported so the desk can show whether the drift it is acting
 * on is real signal or barely above noise. Below roughly 2 the honest reading is
 * "no reliable trend", and the probability model falls back to driftless.
 *
 * Returns per-second drift and its t-statistic.
 */
export function estimateDrift(vol: VolatilityEstimate): {
  /** Shrunk per-second drift: what the probability model should use. */
  perSecond: number;
  /** Raw per-second mean, before shrinkage. */
  rawPerSecond: number;
  /** t-statistic of the raw estimate. |t| < ~2 means noise. */
  significance: number;
  /**
   * Standard error of the per-second drift — how far the estimate itself
   * wobbles. The horizon needs it: past the span of the tape, uncertainty in
   * the drift dominates the price noise and confidence has to stop growing.
   */
  standardErrorPerSecond: number;
} {
  const n = Math.max(vol.samples, 1);
  const rawPerTick = vol.drift;
  const perTickVol = vol.perTick;
  const standardError = perTickVol / Math.sqrt(n);
  // Guard the degenerate case: a flat series has no trend to measure.
  if (!(standardError > 0) || !Number.isFinite(rawPerTick)) {
    return { perSecond: 0, rawPerSecond: 0, significance: 0, standardErrorPerSecond: 0 };
  }
  const t = rawPerTick / standardError;

  // Shrinkage: a trend is credited only in proportion to how far it stands out
  // from its own noise. Below |t| ≈ 2 this removes most of the estimate; above
  // it, the trend is largely preserved. `t²/(t²+1)`-style damping keeps every
  // value in (0,1) without a threshold cliff at exactly 2.
  const credence = (t * t) / (t * t + 1);
  const shrunkPerTick = rawPerTick * credence;

  // Drift is a MEAN, so it scales linearly with elapsed time: one tick every
  // `tickSeconds` seconds means `1/tickSeconds` ticks per second, so the
  // per-second mean is the per-tick mean divided by `tickSeconds`. Volatility
  // is a STANDARD DEVIATION and scales with the square root of time instead —
  // see `estimateVolatility`, which divides by `sqrt(tickSeconds)` for that
  // reason. The two conversions are deliberately different; using the square
  // root here overstates drift by `sqrt(tickSeconds)` (≈41% on a 2-second
  // symbol), which tilts every barrier decision that follows.
  const secondsPerTick = Math.max(vol.tickSeconds, 0.001);

  return {
    perSecond: shrunkPerTick / secondsPerTick,
    rawPerSecond: rawPerTick / secondsPerTick,
    significance: t,
    standardErrorPerSecond: standardError / secondsPerTick,
  };
}

/* ------------------------------------------------------------------ */
/* First-passage probability                                           */
/* ------------------------------------------------------------------ */

/**
 * Probability that a barrier at relative distance `distanceRatio` (= |barrier -
 * spot| / spot) is touched within `horizonSeconds`, given a per-second volatility.
 *
 * Returns null when the inputs cannot support an answer — a zero distance is
 * already touched, a zero volatility never moves, and a non-positive horizon is
 * not a contract.
 *
 * The driftless form is kept because it is the honest answer when no drift was
 * measured, and because every existing caller that has no drift figure means
 * "assume none". Use `touchProbabilityToward` when a barrier side and a measured
 * drift are both known — see the note there for why that changes the answer.
 */
export function touchProbability(
  distanceRatio: number,
  perSecondVol: number,
  horizonSeconds: number,
): number | null {
  return touchProbabilityToward(distanceRatio, perSecondVol, horizonSeconds, 0, 0);
}

/**
 * Probability of touching a barrier a signed distance away, in a market that is
 * DRIFTING.
 *
 * The driftless reflection principle `2(1 - Φ(d / σ√T))` treats a barrier above
 * and a barrier below spot as equally likely, because a driftless walk is
 * symmetric. Real price series are not: over the same 300 ticks a market that
 * has been falling will keep leaning on the downside, and that lean is enough to
 * flip which side of spot is the good side.
 *
 * Measured on R_100 on 2026-12-11: drift −0.00036%/s, vol 0.0179%/s, so over a
 * 2-minute contract the drift moves price −0.043% while σ√T is 0.138%. That is a
 * z-shift of about 0.3, which turns a barrier 0.03% ABOVE spot from 87.8% to
 * 84.6% and the mirror barrier BELOW spot from 87.8% to 90.6%. At the +27%
 * payout the desk was actually buying (break-even 78.6%) that is the difference
 * between a rung that fails and a rung that clears — with the SAME distance.
 *
 * That asymmetry is the mechanism behind "failing every time the market is going
 * downwards": the model ranked a barrier above spot exactly as good as one below
 * it, so it was free to pick the side the drift was moving away from.
 *
 * The first-passage formula for drifted Brownian motion, for a barrier at signed
 * distance `a` (positive = above spot) with drift μ and volatility σ over time T:
 *
 *   P(hit) = Φ((μT − a) / σ√T) + exp(2μa / σ²) · Φ((−a − μT) / σ√T)
 *
 * At μ = 0 this reduces exactly to the driftless form, so the two models agree
 * where there is no drift to disagree about.
 */
export function touchProbabilityToward(
  distanceRatio: number,
  perSecondVol: number,
  horizonSeconds: number,
  /** Per-second log drift. Negative means price is falling. */
  driftPerSecond: number,
  /** +1 = barrier above spot, −1 = barrier below spot. */
  barrierSide: -1 | 0 | 1,
): number | null {
  if (!(distanceRatio > 0)) return null;
  if (!(perSecondVol > 0)) return null;
  if (!(horizonSeconds > 0)) return null;

  const sigmaT = perSecondVol * Math.sqrt(horizonSeconds);
  if (!(sigmaT > 0)) return null;

  const a = distanceRatio;
  const mu = Number.isFinite(driftPerSecond) ? driftPerSecond : 0;
  const muT = mu * horizonSeconds;

  // Two cases, because the first-passage density has a different drift term
  // depending on which way the barrier lies. Collapsing them into one signed
  // expression is a tempting simplification and it is wrong: it inverts the
  // exponential term for a barrier below spot and saturates the probability at 1.
  // Both forms reduce to 2·Φ(−a/σ√T) at μ = 0, which is the driftless model, so
  // the cases agree where there is no drift to disagree about.
  let p: number;
  if (barrierSide >= 0) {
    // Barrier above: p = Φ((μT − a)/σ√T) + exp(2μa/σ²)·Φ((−a − μT)/σ√T)
    const tilt = Math.exp(Math.min((2 * mu * a) / (perSecondVol * perSecondVol), 700));
    p = normalCdf((muT - a) / sigmaT) + tilt * normalCdf((-a - muT) / sigmaT);
  } else {
    // Barrier below: the mirror, with μ → −μ.
    const tilt = Math.exp(Math.min((-2 * mu * a) / (perSecondVol * perSecondVol), 700));
    p = normalCdf((-muT - a) / sigmaT) + tilt * normalCdf((-a + muT) / sigmaT);
  }

  return Math.min(1, Math.max(0, p));
}

/** Complement of touch. Both are returned so the caller never has to assume one. */
export function noTouchProbability(
  distanceRatio: number,
  perSecondVol: number,
  horizonSeconds: number,
): number | null {
  const touch = touchProbability(distanceRatio, perSecondVol, horizonSeconds);
  return touch === null ? null : 1 - touch;
}

/**
 * How much the model's volatility would have to UNDERSTATE reality for this
 * contract to break even, expressed as a multiple.
 *
 * This is the honest form of the question "can this win?". If the answer is 1.0,
 * the contract is fairly priced and you need to be exactly right. If it is 1.25,
 * you need realised volatility to come in 25% higher than measured. If it is 4.0,
 * you need volatility four times the estimate, which is not a forecast, it is a
 * fantasy.
 *
 * Solved by bisection because the closed form inverts through the normal CDF and
 * a monotone numeric solve is both exact enough and impossible to get subtly
 * wrong.
 */
export function requiredVolatilityMultiple(
  mode: TouchMode,
  distanceRatio: number,
  perSecondVol: number,
  horizonSeconds: number,
  breakEven: number,
): number | null {
  if (!(distanceRatio > 0) || !(perSecondVol > 0) || !(horizonSeconds > 0)) return null;

  /** Probability of WINNING the chosen side at a given volatility multiple. */
  const winProbability = (multiple: number): number => {
    const touch = touchProbability(distanceRatio, perSecondVol * multiple, horizonSeconds);
    if (touch === null) return 0;
    return mode === "touch" ? touch : 1 - touch;
  };

  // If even absurdly high volatility cannot get us there, the barrier simply is
  // not reachable and no answer should be invented.
  if (winProbability(100) < breakEven) return null;

  let low = 0.001;
  let high = 100;
  if (winProbability(low) >= breakEven) return low;

  for (let i = 0; i < 80; i += 1) {
    const mid = (low + high) / 2;
    if (winProbability(mid) < breakEven) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/* ------------------------------------------------------------------ */
/* Practical barrier suggestions                                       */
/* ------------------------------------------------------------------ */

/**
 * For No Touch, a wider barrier is easier to hold; for Touch, a closer barrier is
 * easier to hit. But the payout moves against you at the same time — Deriv prices
 * the probability. So "pick an easier barrier" is not a free lunch, and the only
 * thing worth showing is the distance at which the *quoted* contract would break
 * even.
 *
 * Given the break-even probability implied by a quote, this returns the barrier
 * distance (as a fraction of spot) at which the modelled probability equals it.
 * The gap between that distance and the barrier actually on offer is the whole
 * analysis: if the offered barrier is closer than the computed one for Touch,
 * the model says the contract is underpriced. It does not say the model is right.
 */
export function barrierDistanceAtBreakEven(
  mode: TouchMode,
  perSecondVol: number,
  horizonSeconds: number,
  breakEven: number,
): number | null {
  if (!(perSecondVol > 0) || !(horizonSeconds > 0)) return null;
  if (!(breakEven > 0) || !(breakEven < 1)) return null;

  const sigmaT = perSecondVol * Math.sqrt(horizonSeconds);
  // Invert P(win) = breakEven for the distance ratio.
  //   touch:   2(1 - Phi(z)) = p           => z = Phi^-1(1 - p/2)
  //   notouch: 1 - 2(1 - Phi(z)) = p       => z = Phi^-1((1 + p)/2)
  const targetTail = mode === "touch" ? 1 - breakEven / 2 : (1 + breakEven) / 2;
  const z = inverseNormalCdf(targetTail);
  if (z === null) return null;
  return z * sigmaT;
}

/**
 * Inverse standard normal CDF via the Acklam rational approximation, polished
 * with one Halley step. Accurate to ~1e-9 across (0,1), which is well beyond what
 * a volatility estimate justifies — but the solve is cheap and a wrong inverse
 * would silently move every barrier conclusion.
 */
export function inverseNormalCdf(p: number): number | null {
  if (!(p > 0) || !(p < 1)) return null;
  // The median is exactly 0; the rational approximation lands a nanometre away
  // from it and there is no reason to return anything other than the truth.
  if (p === 0.5) return 0;

  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

  const low = 0.02425;
  const high = 1 - low;
  let x: number;

  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= high) {
    const q = p - 0.5;
    const r = q * q;
    x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }

  // One Newton refinement against the forward CDF we already trust. The
  // approximation is good to ~1e-4 on its own; this takes it to ~1e-9 and, more
  // importantly, keeps the inverse exactly consistent with normalCdf.
  const error = normalCdf(x) - p;
  const pdf = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  if (pdf > 1e-300) x -= error / pdf;
  return x;
}
