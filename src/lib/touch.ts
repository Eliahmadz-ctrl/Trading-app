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
export function anchorBarrier(spot: number, distanceRatio: number, decimals: number): number {
  return roundToSymbol(spot * (1 + distanceRatio), decimals);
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
 */
export function touchProbability(
  distanceRatio: number,
  perSecondVol: number,
  horizonSeconds: number,
): number | null {
  if (!(distanceRatio > 0)) return null;
  if (!(perSecondVol > 0)) return null;
  if (!(horizonSeconds > 0)) return null;

  const sigmaT = perSecondVol * Math.sqrt(horizonSeconds);
  if (!(sigmaT > 0)) return null;

  const z = distanceRatio / sigmaT;
  // 2 * (1 - Phi(z)) — the reflection principle for a driftless walk.
  const p = 2 * (1 - normalCdf(z));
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
