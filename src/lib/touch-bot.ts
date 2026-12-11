/**
 * Touch / No Touch trading bot — the decision layer.
 *
 * This file decides whether a Touch or No Touch contract is worth buying, and
 * which one. It is deliberately separate from `touch.ts`, which only does the
 * maths of first passage. Everything here is about the economics.
 *
 * The economics are brutal and worth stating up front. dtrader quotes Touch at
 * 2 minutes on Volatility 100 as $1.00 stake → $1.20 payout. That is a +20%
 * profit rate, so break-even is
 *
 *     p* = 1 / (1 + 0.20) = 83.3%
 *
 * A Touch contract therefore needs to win FIVE times out of six just to stand
 * still. For that to happen the barrier must be close enough that the true touch
 * probability exceeds 83.3%, which on measured R_100 volatility means a barrier
 * roughly 0.04-0.05% away — a couple of ticks. Deriv is willing to quote those,
 * and the payoff for being right about volatility is that this probability
 * genuinely can exceed 83.3%.
 *
 * That is the entire reason this bot is a different kind of object from the
 * Rise/Fall engine. Direction on a synthetic index is a coin flip and no filter
 * changes it. Touch probability is a function of distance and volatility, and
 * distance is chosen at entry. The bot's only real job is to choose a barrier
 * where the modelled probability clears break-even by enough to survive the
 * model being wrong — and to refuse to trade when no such barrier is quoted.
 *
 * The demand for margin over break-even is not decoration. It is the whole
 * safety margin: if the model says 84% and break-even is 83.3%, a 1% error in
 * the volatility estimate flips the trade to negative. Requiring several points
 * of clearance means the bot only acts when its own error bars do not reach
 * across break-even.
 */

import {
  estimateDrift,
  estimateVolatility,
  touchProbability,
  touchProbabilityToward,
  barrierDistanceAtBreakEven,
  requiredVolatilityMultiple,
  roundToSymbol,
  symbolDecimals,
  type VolatilityEstimate,
} from "@/lib/touch";

export type TouchSide = "touch" | "notouch";

/**
 * Which qualifying barrier to buy when more than one clears the hurdle.
 *
 *   nearest — the smallest barrier distance that still clears. Same money as the
 *             others in the qualifying set (or less), but the highest chance of
 *             winning: on Touch the nearest rung has the highest touch
 *             probability; on No Touch the nearest rung that still qualifies has
 *             the highest no-touch probability of any qualifying rung. A
 *             nearer win also settles sooner in practice, which shortens
 *             exposure.
 *   best-ev — the largest modelled expected value, which is what the bot did
 *             before this was configurable.
 *
 * The distinction matters because expected value and win probability are not the
 * same question. When the model is optimistic — which is exactly what it is on
 * Touch, because it assumes continuous monitoring of sampled ticks — a low-EV
 * high-probability bet is the safer error of the two.
 */
export type TouchBarrierPolicy = "nearest" | "best-ev";

/** How much modelled edge over break-even the bot insists on before trading. */
export type TouchPlan = {
  side: TouchSide;
  contractType: "ONETOUCH" | "NOTOUCH";
  /** Barrier to request. Absolute price level. */
  barrier: number;
  /** Signed distance from spot as a fraction of spot. */
  distanceRatio: number;
  distancePct: number;
  /**
   * Which side of spot the barrier sits on: +1 above, −1 below, 0 on spot.
   *
   * This is stored because the barrier is re-anchored at buy time and the ORDER
   * PATH must rebuild it on the same side. `anchorBarrier` computes
   * `spot · (1 + distanceRatio)` from an unsigned ratio, so every barrier it
   * rebuilt sat ABOVE spot — including a Touch barrier that had been chosen
   * BELOW it. The bot then bought a contract it had not analysed, which is why
   * a falling market failed the ladder while the analysis said it qualified.
   */
  barrierSide: -1 | 0 | 1;
  /** Modelled probability of winning, 0-1. */
  modelledProbability: number;
  /** Break-even probability implied by the quoted payout, 0-1. */
  breakEven: number;
  /** modelledProbability - breakEven. Must exceed the required margin. */
  clearance: number;
  /** Expected value per unit staked at the model's probability. */
  expectedValue: number;
  /** Volatility multiple needed to reach break-even. */
  requiredVolMultiple: number | null;
  payoutRate: number;
  /** Total payout Deriv quoted, including the stake returned. */
  payoutAmount: number | null;
  /**
   * The stake at which Deriv quotes this contract.
   *
   * Deriv prices these contracts at a fixed payout per contract, not
   * proportionally: a $1.73 stake on a +20% contract returned $2.08 (a +20%
   * profit), but a $1.00 stake on the same barrier returned $1.20 — a +20%
   * profit too, yet a different ratio than a naive pro-rata reading suggests.
   * Sizing to this figure is what makes the quoted percentage the percentage
   * actually received.
   */
  fixedStake: number;
  /**
   * Known direction of the model's error, so a reader does not have to take the
   * clearance at face value.
   *
   * The reflection principle assumes continuous monitoring of a constant-σ walk.
   * Real ticks are sampled every 2s, so a barrier can be breached between two
   * ticks and never observed — meaning the true touch probability is LOWER than
   * the model says. For Touch the model is therefore optimistic; for No Touch it
   * is conservative. This bias is systematic, not noise, and it is the main
   * reason a positive clearance should be treated as a hypothesis.
   */
  /**
   * Which side's ladder was searched, and how many rungs were offered.
   *
   * Only the chosen side's barriers are quoted in a cycle, so the nearest-
   * distance policy can walk all the way down. Quoting both sides would either
   * double the round trips or halve how fine the ladder is — and a ladder that
   * stops at 0.02% when the decision lives at 0.01% silently answers the wrong
   * question.
   */
  /** Number of barrier rungs quoted on that side. */
  rungs: number;
  /** How many of those rungs cleared the hurdle. */
  qualifying: number;
  /** How the winning rung was selected. */
  policy: TouchBarrierPolicy;
  /** The nearest barrier quoted on this side, for contrast with the one chosen. */
  nearestQuoted: { barrier: number; distancePct: number; modelledProbability: number; breakEven: number | null } | null;
  modelBias: "optimistic" | "conservative";
};

export type TouchDecision =
  | { action: "trade"; plan: TouchPlan; reason: string }
  | { action: "skip"; reason: string; detail?: Record<string, unknown> };

export type TouchBotConfig = {
  /** Minimum modelled clearance over break-even, in probability points. */
  minClearance: number;
  /** Reject if the barrier is closer than this (% of spot) — guards against
   *  barriers so tight that a single tick settles them by noise. */
  minDistancePct: number;
  /** Reject if the barrier is further than this (% of spot). */
  maxDistancePct: number;
  /** Which sides to consider. */
  allowTouch: boolean;
  allowNoTouch: boolean;
  /**
   * Reject contracts whose win probability is below this.
   *
   * Without a floor the ranking is dominated by long-shot contracts: a No Touch
   * at 7.7% can show a large clearance in probability *points* purely because a
   * 20% error on a 7.7% probability is two points, not because there is an edge.
   * Long shots also concentrate all the risk in a single rare event, where a
   * model error in the tail is unrecoverable. 50% keeps the bot on contracts
   * where being approximately right wins.
   */
  minWinProbability: number;
  /** Which qualifying barrier to buy. Defaults to the nearest. */
  barrierPolicy: TouchBarrierPolicy;
  /**
   * The smallest payout rate this cycle will accept, as a fraction (1 = +100%).
   *
   * 0 means "any payout the venue quotes", which is the behaviour every caller
   * had before this existed: the ladder compounded at whatever rate Deriv
   * happened to give at the nearest qualifying coarse barrier. The ladder's
   * 100%-per-trade switch and its sub-$1 second-rung floor both express
   * themselves here rather than as a special case in the barrier maths.
   *
   * It is a floor, not a target: a rung that cannot be quoted above it is
   * refused, and the refusal names the rate it needed.
   */
  minPayoutRate: number;
};

export const DEFAULT_TOUCH_BOT: TouchBotConfig = {
  minClearance: 0.03,
  minDistancePct: 0.01,
  maxDistancePct: 2,
  allowTouch: true,
  allowNoTouch: true,
  minWinProbability: 0.5,
  barrierPolicy: "nearest",
  minPayoutRate: 0,
};

/* Precision helpers live in `touch.ts` so the order path can share them without
 * importing this module, which imports the order path. */
export { symbolDecimals, roundToSymbol };

/**
 * Choose the best Touch/No Touch trade, given measured volatility and the
 * payouts Deriv is actually quoting.
 *
 * `quotes` must be REAL proposals. The bot never assumes a payout: at 20% the
 * break-even is 83.3%, and at 92% it is 51.3%. Those are different strategies,
 * and deciding without a quote would mean guessing which one is being run.
 */
/**
 * One sentence describing whether the barrier is on the side the market is
 * moving toward.
 *
 * Kept terse because it repeats on every cycle's decision line, but it has to be
 * there: the whole point of the drift term is that "0.03% away" means two
 * different things depending on which side of spot it sits.
 */
function driftNote(barrierSide: -1 | 0 | 1, drift: { perSecond: number; significance: number }): string {
  const strong = Math.abs(drift.significance) >= 2;
  if (barrierSide === 0 || !strong || drift.perSecond === 0) {
    return "No reliable trend, so both sides of spot are priced the same and the choice is on distance alone.";
  }
  const falling = drift.perSecond < 0;
  const toward = (falling && barrierSide < 0) || (!falling && barrierSide > 0);
  const lean = falling ? "falling" : "rising";
  const side = barrierSide > 0 ? "above" : "below";
  return toward
    ? `The market is ${lean} (t=${drift.significance.toFixed(1)}) and this barrier is ${side} spot, so the trend is carrying price toward it.`
    : `The market is ${lean} (t=${drift.significance.toFixed(1)}) and this barrier is ${side} spot, so price is being carried away from it — the drift model already discounts that, which is why the clearance here is thinner than the distance suggests.`;
}

export function chooseTouchTrade(input: {
  spot: number;
  vol: VolatilityEstimate;
  horizonSeconds: number;
  quotes: Array<{
    side: TouchSide;
    barrier: number;
    /** Profit rate on a win: 0.20 for a $1 → $1.20 quote. */
    payoutRate: number;
    /** Total payout including stake, when known — used to derive fixedStake. */
    payoutAmount?: number | null;
  }>;
  /** The stake the caller intends to spend, for sizing to the quoted contract. */
  stake?: number;
  config?: Partial<TouchBotConfig>;
}): TouchDecision {
  const config: TouchBotConfig = { ...DEFAULT_TOUCH_BOT, ...input.config };
  const { spot, vol, horizonSeconds } = input;

  if (!(spot > 0)) return { action: "skip", reason: "No spot price" };
  if (!(vol.perSecond > 0)) return { action: "skip", reason: "Volatility is zero or unmeasurable" };
  if (!(horizonSeconds > 0)) return { action: "skip", reason: "No contract horizon" };
  if (input.quotes.length === 0) {
    return { action: "skip", reason: "Deriv quoted no Touch or No Touch contract at this horizon" };
  }

  type Candidate = Omit<TouchPlan, "rungs" | "qualifying" | "policy" | "nearestQuoted">;
  const candidates: Candidate[] = [];

  /*
   * Why each quote was dropped, so a refusal can name the filter that did it.
   *
   * This used to be a run of bare `continue`s and a single catch-all message
   * blaming the distance band and the win-probability floor. When a payout demand
   * was added the message was not updated, so a cycle blocked by the demand told
   * the operator that no barrier was inside the distance band — a specific,
   * confident, wrong answer about a completely different filter. A refusal that
   * misidentifies its own cause is worse than no message: it sends you looking in
   * the wrong place, which is precisely what happened here.
   */
  const dropped = {
    side: 0,
    invalid: 0,
    distance: 0,
    payout: 0,
    probability: 0,
  };
  /** Payouts seen, so a demand refusal can quote the best one offered. */
  const seenPayouts: number[] = [];

  /**
   * The trend the probability model is allowed to believe in.
   *
   * Shrunk toward zero by its own significance, so a short noisy lean barely
   * moves the ranking while a sustained move dominates it. When it is noise the
   * model is driftless, which is the same answer as before this existed — the
   * point is not to add a trend, it is to stop pretending every barrier above
   * spot is as good as the mirror one below it.
   */
  const drift = estimateDrift(vol);

  for (const quote of input.quotes) {
    if (quote.side === "touch" && !config.allowTouch) { dropped.side += 1; continue; }
    if (quote.side === "notouch" && !config.allowNoTouch) { dropped.side += 1; continue; }
    if (!(quote.barrier > 0) || !(quote.payoutRate > -1)) { dropped.invalid += 1; continue; }
    seenPayouts.push(quote.payoutRate);

    const distanceRatio = Math.abs(quote.barrier - spot) / spot;
    const distancePct = distanceRatio * 100;
    if (distancePct < config.minDistancePct || distancePct > config.maxDistancePct) {
      dropped.distance += 1;
      continue;
    }

    // Which side of spot this barrier is on, and the probability of TOUCHING it.
    //
    // Both are needed. The driftless model treats a barrier above and below spot
    // as equally likely, so it ranked them identically and picked whichever came
    // first — and in a market that was falling, the barrier it picked was the one
    // the trend was carrying price away from. Passing the side lets the model
    // credit a barrier the drift is moving toward and discount the mirror one.
    const barrierSide: -1 | 0 | 1 =
      quote.barrier > spot ? 1 : quote.barrier < spot ? -1 : 0;
    const pTouch = touchProbabilityToward(
      distanceRatio,
      vol.perSecond,
      horizonSeconds,
      drift.perSecond,
      barrierSide,
    );
    if (pTouch === null) continue;
    const modelledProbability = quote.side === "touch" ? pTouch : 1 - pTouch;

    // A demanded payout is a search instruction, not a second ranking rule: when
    // the caller insists on a +100% payout, quotes that pay less are not
    // candidates at all. Without this, the nearest-barrier policy would happily
    // return the +20% rung and report a request it never attempted to satisfy.
    if (config.minPayoutRate > 0 && quote.payoutRate + 1e-9 < config.minPayoutRate) {
      dropped.payout += 1;
      continue;
    }

    if (modelledProbability < config.minWinProbability) {
      dropped.probability += 1;
      continue;
    }

    const breakEven = 1 / (1 + quote.payoutRate);
    const clearance = modelledProbability - breakEven;
    const expectedValue = modelledProbability * quote.payoutRate - (1 - modelledProbability);

    // Deriv quotes a fixed total payout per contract. Back out the stake that
    // produces exactly that quote, so the advertised percentage is the one
    // actually received.
    const requestedStake = input.stake ?? 1;
    const fixedStake =
      quote.payoutAmount && quote.payoutAmount > 0
        ? quote.payoutAmount / (1 + quote.payoutRate)
        : requestedStake;

    candidates.push({
      side: quote.side,
      contractType: quote.side === "touch" ? "ONETOUCH" : "NOTOUCH",
      barrier: quote.barrier,
      distanceRatio,
      distancePct,
      barrierSide,
      modelledProbability,
      breakEven,
      clearance,
      expectedValue,
      requiredVolMultiple: requiredVolatilityMultiple(quote.side, distanceRatio, vol.perSecond, horizonSeconds, breakEven),
      payoutRate: quote.payoutRate,
      payoutAmount: quote.payoutAmount ?? null,
      fixedStake: Number(fixedStake.toFixed(2)),
      modelBias: quote.side === "touch" ? "optimistic" : "conservative",
    });
  }

  if (candidates.length === 0) {
    return { action: "skip", reason: noCandidateReason(input.quotes.length, dropped, seenPayouts, config) };
  }

  // Rank by expectancy in money terms, not by clearance in probability points.
  // Points are not comparable across contracts: +5 points on a 7.7% win rate is
  // a 65% relative mispricing, while +5 points on a 95% win rate is 5%. Ranking
  // on points puts long shots on top, which is exactly backwards.
  //
  // Ties (and near-ties) are broken toward the higher win probability, because
  // between two equal-expectancy bets the one that wins more often is the one
  // whose model error is less likely to be fatal.
  candidates.sort((a, b) => {
    const byEv = b.expectedValue - a.expectedValue;
    if (Math.abs(byEv) > 1e-9) return byEv;
    return b.modelledProbability - a.modelledProbability;
  });

  // Among the contracts that qualify on their own economics, prefer the nearest
  // barrier.
  //
  // Ordering the qualifying set by distance and taking the first is the same
  // thing as minimising distance over that set, and it is stated that way on
  // purpose: the barrier's stated distance is the number the user is choosing on,
  // so the rule should be readable in those terms and not merely agree with them
  // by coincidence of how the sort happens to be written.
  //
  // This does not loosen the hurdle. A nearer rung still has to clear break-even
  // by minClearance on its own quote, and Deriv pays less for it — the qualifying
  // set is often exactly one rung, in which case the policy changes nothing. It
  // changes the choice when several rungs qualify, and there the higher win
  // probability is the cheaper way to be wrong.
  // Distance first, then — for two rungs the SAME distance away — the one the
  // drift favours.
  //
  // Without that second key the tie is broken by insertion order, and the probe
  // set has always added `spot + offset` before `spot - offset`. So on a symbol
  // where the up and down rungs round to exactly the same distance, which is the
  // common case at tick resolution, EVERY tie was resolved above spot. In a
  // market that had been falling the bot then took the barrier the trend was
  // carrying price away from, at the same measured probability as the mirror —
  // the systematic "fails whenever the market drops" pattern, and not a tie at
  // all once the drift is taken into account.
  const byDistance = [...candidates].sort((a, b) => {
    const byDist = a.distanceRatio - b.distanceRatio;
    if (Math.abs(byDist) > 1e-12) return byDist;
    // Higher modelled probability first; on a true driftless tie this is a no-op
    // and the order is unchanged.
    return b.modelledProbability - a.modelledProbability;
  });
  const qualified = byDistance.filter((candidate) => candidate.clearance >= config.minClearance);
  const best =
    config.barrierPolicy === "nearest"
      ? qualified[0]
      : [...qualified].sort((a, b) => b.expectedValue - a.expectedValue)[0];

  if (!best) {
    // Nothing cleared. Report against the best-available quote in distance order
    // so the refusal names the rung the operator would have picked.
    const closest = byDistance[0];
    const byEv = candidates[0];
    return {
      action: "skip",
      reason:
        `No quoted barrier cleared break-even by ${(config.minClearance * 100).toFixed(1)} points. ` +
        `The nearest, ${closest.side === "touch" ? "Touch" : "No Touch"} at ${closest.distancePct.toFixed(3)}%, ` +
        `models ${(closest.modelledProbability * 100).toFixed(1)}% against a ` +
        `${(closest.breakEven * 100).toFixed(1)}% break-even ` +
        `(${closest.clearance >= 0 ? "+" : ""}${(closest.clearance * 100).toFixed(2)} points). ` +
        `The best on expectancy clears by ${(byEv.clearance * 100).toFixed(2)} points. ` +
        "Both are inside the model's own error, so this is not a trade.",
      detail: { nearest: closest, bestEv: byEv, quotes: candidates.length },
    };
  }

  const nearestSide = byDistance.find((candidate) => candidate.side === best.side) ?? best;

  return {
    action: "trade",
    plan: {
      ...best,
      rungs: input.quotes.length,
      qualifying: qualified.length,
      policy: config.barrierPolicy,
      nearestQuoted: {
        barrier: nearestSide.barrier,
        distancePct: nearestSide.distancePct,
        modelledProbability: nearestSide.modelledProbability,
        breakEven: nearestSide.breakEven,
      },
    },
    reason:
      `${best.side === "touch" ? "Touch" : "No Touch"} at ${best.distancePct.toFixed(3)}% from spot ` +
      `(${best.barrier}) models ${(best.modelledProbability * 100).toFixed(1)}% against a ` +
      `${(best.breakEven * 100).toFixed(1)}% break-even: +${(best.clearance * 100).toFixed(1)} points clearance, ` +
      `EV ${(best.expectedValue * 100).toFixed(2)}% per trade. ` +
      `${qualified.length} of ${input.quotes.length} quoted rungs qualified; this is the nearest of them. ` +
      // Say which way the market is leaning and which side of spot the barrier
      // sits on. Without this the desk cannot tell a trade WITH the trend from one
      // against it, and those are not the same bet at the same distance.
      `${driftNote(best.barrierSide, drift)} ` +
      `Treat the clearance as a hypothesis, not a result: the model is ${best.modelBias} on this side ` +
      `because it assumes continuous monitoring and real ticks are sampled.`,
  };
}

/**
 * How long the market takes to travel the barrier's own distance, in seconds.
 *
 * This is the number that explains the rejections. A barrier 0.02% from spot on a
 * symbol moving 0.0134%/second is consumed by about 1.5 seconds of ordinary drift
 * — and the order path spends a handshake (retried up to three times) between
 * measuring the distance and sending the level. When that number is smaller than
 * a round trip, the trade was never placeable at that distance, no matter how
 * good the model looked.
 *
 * Reported alongside the decision so the desk can say "this barrier survives 1.5s
 * of drift" instead of leaving someone to discover it through a wall of venue
 * rejections. It is also why re-anchoring — recomputing the level from live spot
 * immediately before the buy — is the fix rather than a retry.
 */
export function secondsOfDrift(distancePct: number, perSecondPct: number): number | null {
  if (!(perSecondPct > 0) || !(distancePct > 0)) return null;
  return distancePct / perSecondPct;
}

/** A barrier this tight cannot survive a typical quote-then-buy round trip. */
export const DRIFT_WARNING_SECONDS = 5;

/**
 * Barrier levels to ask Deriv about, around spot on both sides.
 *
 * The bot does not choose which one to buy — Deriv does, by quoting a payout.
 * What matters is that the probe set spans from a couple of ticks out to well
 * beyond break-even, because the whole decision lives in that range and a probe
 * set that misses it would produce a confident "no trade" for the wrong reason.
 *
 * The set must therefore cover the whole distance filter, not part of it. It
 * used to stop at 0.25%, which on R_100 at 2 minutes is a No Touch crossover of
 * 0.273% — so No Touch could never be quoted a barrier it was allowed to buy,
 * and every No Touch cycle refused for reasons that had nothing to do with the
 * market. Rungs are spread geometrically out to the 2% ceiling the filter
 * enforces.
 */
export function probeBarriers(
  spot: number,
  decimals: number,
  distancesPct?: number[],
): number[] {
  // Geometric, not a hand-written list: the quotable range spans two orders of
  // magnitude (0.01% to 2%), and a fixed list either crowds the near end or
  // misses the far one. Density costs nothing — the ladder quotes at most ten of
  // these levels — so the candidate set can be fine everywhere and let the
  // window choose where to spend round trips.
  const distances =
    distancesPct ??
    (() => {
      const out: number[] = [];
      for (let pct = 0.01; pct <= 2.0001; pct *= 1.15) out.push(Number(pct.toFixed(4)));
      return out;
    })();
  const levels = new Set<number>();
  for (const pct of distances) {
    const offset = spot * (pct / 100);
    levels.add(roundToSymbol(spot + offset, decimals));
    levels.add(roundToSymbol(spot - offset, decimals));
  }
  return [...levels].filter((level) => level > 0);
}

/**
 * Name the filter that emptied the candidate list.
 *
 * Written as a pure function because it is the kind of thing that rots silently:
 * the reasons below have to be added alongside any future filter, and having them
 * in one ordered place makes the omission obvious. The specific failure this
 * replaces — a payout-demand refusal reported as a distance-band refusal — is the
 * reason the counts are tracked rather than the outcome being described generally.
 */
export function noCandidateReason(
  quoteCount: number,
  dropped: { side: number; invalid: number; distance: number; payout: number; probability: number },
  seenPayouts: number[],
  config: TouchBotConfig,
): string {
  if (quoteCount === 0) {
    return "Deriv quoted nothing at this horizon, so there was no trade to evaluate.";
  }

  const best = seenPayouts.length > 0 ? Math.max(...seenPayouts) : null;

  if (dropped.payout > 0 && dropped.payout >= dropped.distance && dropped.payout >= dropped.probability) {
    return (
      `Every quoted barrier paid less than the required +${(config.minPayoutRate * 100).toFixed(0)}% payout. ` +
      (best === null
        ? ""
        : `The best payout offered was +${(best * 100).toFixed(0)}%. `) +
      "The payout floor is either the ladder's 100%-per-trade switch or the sub-$1.00 rule that requires " +
      "entry 1 to leave enough for entry 2. Neither will be relaxed automatically: a rung is refused rather " +
      "than filled at a rate the ladder was not planning on."
    );
  }

  if (dropped.probability > 0 && dropped.probability >= dropped.distance) {
    return (
      `Every quoted barrier modelled below the ${(config.minWinProbability * 100).toFixed(0)}% ` +
      "win-probability floor. On a doubled payout the break-even is 50%, so clearing it needs a genuinely " +
      "favourable distance rather than merely a near one."
    );
  }

  if (dropped.distance > 0) {
    return (
      "No quoted barrier was inside the allowed distance band: a barrier closer than " +
      `${config.minDistancePct}% is settled by a single tick of noise, and beyond ` +
      `${config.maxDistancePct}% no probability profile clears break-even.`
    );
  }

  return "Nothing qualified — every quote was dropped before it could be compared.";
}

/**
 * Choose ONE side's ladder: the nearest rungs first, on the side where the
 * nearest barrier can clear break-even.
 *
 * The previous cycle quoted both sides at 12 barriers each — 24 round trips —
 * and each side got a coarse ladder starting at 0.02%. That is the opposite of
 * what a "nearest qualifying barrier" rule needs: the decision lives at the
 * short end, where a Touch barely clears its hurdle (a few tenths of a percent)
 * and a No Touch starts to clear further out, so quoting both sides thinly in the
 * same band gave neither side the resolution to find its own crossover.
 *
 * `sides` is empty when the measured volatility cannot clear break-even on
 * either side within the distance band — in which case nothing is quoted and the
 * refusal says why, instead of spending 24 round trips to discover it.
 */
export function chooseQuoteLadder(input: {
  spot: number;
  decimals: number;
  vol: VolatilityEstimate;
  horizonSeconds: number;
  /** Reference payout rate, only used to place the ladder. Defaults to +20%. */
  payoutRate?: number;
  /**
   * The payout the caller has demanded (0 or 1 for "+100%"), when it has.
   *
   * The ladder's two new switches ask for a specific payout, and the ladder is
   * placed around the crossover implied by the rate it is ASKING FOR. Leaving the
   * placement at the +20% default made the bot quote the wrong band entirely: it
   * searched for coarse barriers that clear a 83% break-even and then rejected
   * every one of them for paying less than 100%. The quote band has to follow the
   * demand, or the demand can never be met.
   */
  minPayoutRate?: number;
  maxRungs?: number;
}): {
  side: TouchSide | null;
  sides: TouchSide[];
  barriers: number[];
  breakEven: number;
  /** Distance at which each side would break even at the reference payout. */
  breakEvenDistancePct: { touch: number; notouch: number };
  reason: string;
} {
  const referenceRate = Math.max(input.payoutRate ?? 0.2, input.minPayoutRate ?? 0);
  const breakEven = 1 / (1 + referenceRate);
  const report = touchBreakEvenReport(input.vol, input.horizonSeconds, referenceRate);
  const touchPct = report.touchDistancePct;
  const notouchPct = report.notouchDistancePct;

  const all = probeBarriers(input.spot, input.decimals)
    .map((barrier) => ({ barrier, distancePct: (Math.abs(barrier - input.spot) / input.spot) * 100 }))
    .filter((rung) => rung.distancePct >= DEFAULT_TOUCH_BOT.minDistancePct && rung.distancePct <= DEFAULT_TOUCH_BOT.maxDistancePct)
    .sort((a, b) => a.distancePct - b.distancePct);

  // A short side's crossover is a ceiling: Touch only qualifies nearer than it.
  // A long side's is a floor: No Touch only qualifies beyond it. Prefer whichever
  // crossover actually lands inside the quotable band.
  //
  // Both bounds are checked, and the lower one is the one that matters for a bad
  // payout: at a +0.01% payout Touch breaks even at 99.99%, which requires a
  // barrier closer than the symbol can quote. Quoting there returns ten
  // rejections and reads as a venue outage rather than an unprofitable setup.
  const minPct = DEFAULT_TOUCH_BOT.minDistancePct;
  const maxPct = DEFAULT_TOUCH_BOT.maxDistancePct;
  const touchFits = touchPct !== null && touchPct >= minPct && touchPct <= maxPct;
  const notouchFits = notouchPct !== null && notouchPct >= minPct && notouchPct <= maxPct;
  const side: TouchSide | null = touchFits ? "touch" : notouchFits ? "notouch" : null;

  if (side === null) {
    return {
      side: null,
      sides: [],
      barriers: [],
      breakEven,
      breakEvenDistancePct: { touch: touchPct ?? 0, notouch: notouchPct ?? 0 },
      reason:
        `At a ${(breakEven * 100).toFixed(1)}% break-even neither side can clear within the quotable ` +
        `${minPct}–${maxPct}% band: Touch would need the barrier at ` +
        `${touchPct === null ? "an unreachable distance" : `${touchPct.toFixed(3)}%`} and No Touch at ` +
        `${notouchPct === null ? "an unreachable distance" : `${notouchPct.toFixed(3)}%`}. ` +
        "Nothing was quoted, because quoting barriers the maths has already ruled out only wastes round trips.",
    };
  }

  const maxRungs = Math.min(10, Math.max(4, input.maxRungs ?? 8));
  // The crossover for the side that was chosen: a ceiling for Touch, a floor for
  // No Touch. It is where the ladder has to sit.
  const crossoverPct = (side === "touch" ? touchPct : notouchPct) ?? minPct;
  const band = windowLadder(all, side, crossoverPct, maxRungs);
  const label = side === "touch" ? "Touch" : "No Touch";

  return {
    side,
    sides: [side],
    barriers: band.barriers,
    breakEven,
    breakEvenDistancePct: { touch: touchPct ?? 0, notouch: notouchPct ?? 0 },
    reason:
      `Quoting ${label} on ${band.rungs} barriers from ${band.nearestPct.toFixed(3)}% to ` +
      `${band.farthestPct.toFixed(3)}% from spot, around the ${crossoverPct.toFixed(3)}% where ${label} ` +
      `breaks even at this payout. Deriv's margin pushes the barrier that actually pays that rate ` +
      "further out than the model's crossover, so the ladder is placed around both.",
  };
}

/**
 * Place the ladder around the chosen side's crossover instead of at the tick.
 *
 * This is what stopped trades from starting. The rungs were filtered for
 * distance, ordered nearest-first, and then the first eight were handed to
 * whichever side the crossover had picked. Ordering by distance and taking a
 * prefix always means the same band — 0.010–0.030% on R_100 — no matter what
 * payout was demanded. But payout and distance are inversely related: the near
 * band is where Deriv pays the LEAST. So a +100% demand moved the crossover out
 * to 0.133% and the ladder kept quoting 0.010–0.030%, where the best quote was
 * +20%. The rung was refused for the payout floor, correctly, and the refusal
 * was true but useless: the bot was asking for a payout it had never quoted a
 * barrier capable of paying.
 *
 * The window is proportional to the crossover, not to the tick, and it brackets
 * it in both directions because the venue's own crossover is not the model's:
 * Deriv charges a margin, so the barrier that actually pays a demanded rate sits
 * somewhat beyond the model's break-even distance. Quoting only up to the model
 * crossover reproduces the refusal with better manners. Rungs inside the margin
 * are still subject to the clearance hurdle in `chooseTouchTrade`, so widening
 * cannot smuggle a bad rung through — it only lets the good one be found.
 */
export const LADDER_MARGIN = 1.6;

export function windowLadder(
  rungs: Array<{ barrier: number; distancePct: number }>,
  side: TouchSide,
  crossoverPct: number,
  maxRungs: number,
): {
  barriers: number[];
  rungs: number;
  nearestPct: number;
  farthestPct: number;
  widerRungs: number;
} {
  if (rungs.length === 0) {
    return { barriers: [], rungs: 0, nearestPct: 0, farthestPct: 0, widerRungs: 0 };
  }

  const sorted = [...rungs].sort((a, b) => a.distancePct - b.distancePct);
  const nearest = sorted[0].distancePct;
  const farthest = sorted[sorted.length - 1].distancePct;

  // Both sides have to be quoted FURTHER OUT than the model's crossover, which is
  // the non-obvious part of this.
  //
  // Deriv charges a margin, so its quoted payout is always a little worse than
  // the model's fair rate at the same distance. Touch pays more the further out
  // it is, so the barrier that actually pays the demanded rate sits beyond the
  // model's crossover. No Touch also pays more the further out it is, for the
  // opposite reason — a distant barrier is unlikely to be touched — but its
  // break-even crossover is a FLOOR, so its paying band starts just past it too.
  // Quoting up to the model crossover and no further reproduces the refusal with
  // better manners.
  //
  // Touch additionally keeps the nearest quotable rung: that is the barrier the
  // user's rule prefers, and it is the whole point of the ladder being a ladder.
  const lo = side === "touch" ? nearest : crossoverPct;
  const hi = side === "touch" ? crossoverPct * LADDER_MARGIN : crossoverPct * LADDER_MARGIN;

  let window = sorted.filter((rung) => rung.distancePct >= lo - 1e-9 && rung.distancePct <= hi + 1e-9);
  // The proportional window can miss every rung when the crossover lands between
  // two probe distances. Fall back to the rungs on the qualifying side of it,
  // then to the closest band available, rather than quoting nothing.
  if (window.length === 0) {
    window = sorted.filter((rung) =>
      side === "touch" ? rung.distancePct <= crossoverPct + 1e-9 : rung.distancePct >= crossoverPct - 1e-9,
    );
  }
  if (window.length === 0) window = sorted;

  const ordered = spreadAcross(window, maxRungs).sort((a, b) => a.distancePct - b.distancePct);
  return {
    barriers: ordered.map((rung) => rung.barrier),
    rungs: ordered.length,
    nearestPct: ordered[0]?.distancePct ?? 0,
    farthestPct: ordered[ordered.length - 1]?.distancePct ?? 0,
    widerRungs: rungs.length - ordered.length,
  };
}

/**
 * Take `maxRungs` from an already distance-ordered list, always keeping the
 * first and last.
 *
 * Evenly spaced rather than contiguous on purpose: a contiguous slice of the
 * nearest rungs cannot reach a payout demand that is only met further out, and a
 * contiguous slice at the far end throws away the nearest barrier the rule is
 * built on. Both ends are the interesting ones; the middle is resolution.
 */
export function spreadAcross<T>(rows: T[], maxRungs: number): T[] {
  if (rows.length <= maxRungs) return rows;
  if (maxRungs <= 1) return rows.slice(0, 1);
  const out: T[] = [];
  for (let i = 0; i < maxRungs; i += 1) {
    out.push(rows[Math.round((i * (rows.length - 1)) / (maxRungs - 1))]);
  }
  return out;
}

/**
 * The barrier distance at which each side breaks even, for reporting.
 *
 * This is the number that tells an operator whether the venue is even quotable
 * for this strategy: if the break-even distance is smaller than the symbol's
 * tick size, no barrier exists that can clear break-even and the bot will never
 * trade — which is a fact worth surfacing before someone leaves it running.
 */
export function touchBreakEvenReport(
  vol: VolatilityEstimate,
  horizonSeconds: number,
  payoutRate: number,
): { breakEven: number; touchDistancePct: number | null; notouchDistancePct: number | null } {
  const breakEven = 1 / (1 + payoutRate);
  const touch = barrierDistanceAtBreakEven("touch", vol.perSecond, horizonSeconds, breakEven);
  const notouch = barrierDistanceAtBreakEven("notouch", vol.perSecond, horizonSeconds, breakEven);
  return {
    breakEven,
    touchDistancePct: touch === null ? null : touch * 100,
    notouchDistancePct: notouch === null ? null : notouch * 100,
  };
}

export { estimateVolatility };

/* ------------------------------------------------------------------ */
/* Live quoting and execution                                          */
/* ------------------------------------------------------------------ */

import { fetchDerivTicksOn, fetchProposal, placeDerivTrade, DerivSocket, withPublicSocket } from "@/lib/deriv-trading";

export type TouchQuoteResult = {
  side: TouchSide;
  barrier: number;
  payoutRate: number | null;
  payoutAmount: number | null;
  error: string | null;
};

/**
 * Ask Deriv what it would pay for each barrier, on both sides.
 *
 * Quoting is the expensive part of the cycle — one round trip per barrier — so
 * the probe set is deliberately small and centred where the decision lives.
 * Requests are sequential rather than parallel: Deriv rate-limits per
 * connection and a burst of rejections looks identical to "no such contract",
 * which would silently disable trading.
 */
export async function quoteTouchLadder(input: {
  symbol: string;
  spot: number;
  decimals: number;
  stake: number;
  durationMinutes: number;
  currency?: string;
  barriers: number[];
  sides?: TouchSide[];
  /**
   * Send the ladder down this socket instead of opening one.
   *
   * The cycle measures ticks and quotes barriers about the same market in the
   * same instant; doing both over one connection is both cheaper and more
   * coherent, and it is what stops a cycle costing nine Deriv handshakes.
   */
  socket?: DerivSocket;
}): Promise<TouchQuoteResult[]> {
  const sides: TouchSide[] = input.sides ?? ["touch", "notouch"];
  const out: TouchQuoteResult[] = [];

  // A caller-supplied socket means the cycle owns the connection; do not close it.
  if (input.socket) {
    const results: TouchQuoteResult[] = [];
    for (const barrier of input.barriers) {
      for (const side of sides) {
        results.push(
          await quoteOne(input.socket, {
            side,
            barrier,
            symbol: input.symbol,
            stake: input.stake,
            durationMinutes: input.durationMinutes,
            currency: input.currency,
          }),
        );
      }
    }
    return results;
  }

  // One connection for the whole ladder.
  //
  // This used to be one `fetchProposal` per rung, and each of those opened its
  // own socket — so a 4-rung ladder cost 4 handshakes and a both-sides ladder
  // cost 24. Deriv rate-limits handshakes per source IP and answered with a
  // rejected connection ("Unexpected server response: 429"), which failed the
  // entire cycle before a single quote was read. Sending the ladder down one
  // socket is also simply correct: they are eight questions about one market.
  try {
    out.push(
      ...(await withPublicSocket(async (socket) => {
        const results: TouchQuoteResult[] = [];
        for (const barrier of input.barriers) {
          for (const side of sides) {
            results.push(
              await quoteOne(socket, {
                side,
                barrier,
                symbol: input.symbol,
                stake: input.stake,
                durationMinutes: input.durationMinutes,
                currency: input.currency,
              }),
            );
          }
        }
        return results;
      })),
    );
  } catch (caught) {
    // A transport failure means no rung was priced. Return one row per barrier
    // carrying the reason, so the caller reports a connection problem rather
    // than "Deriv quoted nothing", which would read as an unprofitable market.
    const message = caught instanceof Error ? caught.message : "quote failed";
    for (const barrier of input.barriers) {
      for (const side of sides) {
        out.push({ side, barrier, payoutRate: null, payoutAmount: null, error: message });
      }
    }
  }
  return out;
}

/** One barrier, one side, one quote. Shared by the pooled and caller-supplied paths. */
async function quoteOne(
  socket: DerivSocket,
  input: {
    side: TouchSide;
    barrier: number;
    symbol: string;
    stake: number;
    durationMinutes: number;
    currency?: string;
  },
): Promise<TouchQuoteResult> {
  let payoutRate: number | null = null;
  let payoutAmount: number | null = null;
  let error: string | null = null;
  try {
    const quote = await fetchProposal({
      symbol: input.symbol,
      contractType: input.side === "touch" ? "ONETOUCH" : "NOTOUCH",
      stake: input.stake,
      duration: input.durationMinutes,
      durationUnit: "m",
      currency: input.currency,
      barrier: input.barrier,
      socket,
    });
    if (quote) {
      payoutRate = quote.payout;
      payoutAmount = quote.payoutAmount;
    } else {
      error = "not quoted";
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : "quote failed";
  }
  return { side: input.side, barrier: input.barrier, payoutRate, payoutAmount, error };
}

export type TouchCycleResult = {
  ok: boolean;
  symbol: string;
  spot: number | null;
  tickCount: number;
  volatility: { perTickPct: number; samples: number; tickSeconds: number } | null;
  breakEven: number | null;
  breakEvenDistancePct: { touch: number | null; notouch: number | null } | null;
  quoted: number;
  quotedSides: { touch: number; notouch: number };
  decision: TouchDecision;
  /** Best quote regardless of whether it cleared the hurdle — for diagnostics. */
  bestQuote: {
    side: TouchSide;
    barrier: number;
    payoutRate: number;
    distancePct: number;
    clearance: number;
    breakEven: number;
  } | null;
  /**
   * The nearest neighbour of the chosen barrier, on the same side.
   *
   * The analysis panel reports both the nearest qualifying barrier and the one
   * inside it, because they usually disagree — the rung inside is easier to win
   * and pays less, and at some point it stops clearing break-even. Showing only
   * the chosen rung hides that the trade sits on a knife edge between "closer"
   * and "not worth it".
   */
  neighbour: {
    side: TouchSide;
    barrier: number;
    distancePct: number;
    payoutRate: number;
    breakEven: number;
    modelledProbability: number;
    clearance: number;
    qualifies: boolean;
  } | null;
  /** Which side the ladder was placed on, and why. */
  ladder: { side: TouchSide | null; rungs: number; reason: string } | null;
  /**
   * How long the chosen barrier's own distance lasts at the measured volatility.
   *
   * The honest counterweight to a high modelled probability at a tiny distance:
   * a barrier consumed in 1.5 seconds has to survive the handshake that places it.
   * Null when there is no trade or no volatility to divide by.
   */
  driftSeconds: number | null;
  executed: {
    contractId: string;
    stake: number;
    payout: number | null;
    /** The barrier actually bought, after re-anchoring to live spot. */
    barrierUsed: number;
    anchorSpot: number | null;
  } | null;
  error: string | null;
};

/**
 * One full cycle: measure, quote, decide, optionally execute.
 *
 * `dryRun` quotes and decides but never places an order. That is the default
 * because Touch at Derival's quoted payouts needs an 83.3% win rate, and a bot
 * that can silently spend real money on a model is a worse object than one that
 * has to be switched on deliberately.
 */
export async function runTouchCycle(input: {
  symbol: string;
  stake: number;
  durationMinutes: number;
  dryRun: boolean;
  config?: Partial<TouchBotConfig>;
  /** Credentials for order placement. Omitted on a dry run. */
  account?: { token: string; loginId: string; appId?: string | null; currency: string } | null;
}): Promise<TouchCycleResult> {
  const base: TouchCycleResult = {
    ok: false,
    symbol: input.symbol,
    spot: null,
    tickCount: 0,
    volatility: null,
    breakEven: null,
    breakEvenDistancePct: null,
    quoted: 0,
    quotedSides: { touch: 0, notouch: 0 },
    decision: { action: "skip", reason: "cycle did not run" },
    bestQuote: null,
    neighbour: null,
    ladder: null,
    driftSeconds: null,
    executed: null,
    error: null,
  };

  // Measure and quote over ONE connection.
  //
  // This used to be a socket for the tick history plus one per ladder rung —
  // nine handshakes per cycle, and the desk runs a cycle every 20 s against an
  // 8 s poll. Deriv's public gateway limits handshakes per source IP and refused
  // them outright ("Unexpected server response: 429"), so the cycle died before
  // it priced anything. One connection per cycle is the fix.
  const measured = await withPublicSocket(async (socket) => {
    const ticks = await fetchDerivTicksOn(socket, input.symbol, 300);
    if (ticks.length < 31) {
      return { ticks, error: "Fewer than 31 ticks — refusing to estimate volatility" as string | null, quotes: null };
    }
    const spot = ticks[ticks.length - 1].quote;
    const vol = estimateVolatility(ticks);
    if (!vol) {
      return { ticks, error: "Volatility could not be estimated" as string | null, quotes: null };
    }
    const decimals = symbolDecimals(ticks);
    const ladder = chooseQuoteLadder({
      spot,
      decimals,
      vol,
      horizonSeconds: input.durationMinutes * 60,
      // Placed around the rate the caller demands, so a +100% request quotes the
      // near barriers that can actually pay it instead of the coarse ones that
      // never will.
      minPayoutRate: input.config?.minPayoutRate ?? 0,
    });
    const quotes = await quoteTouchLadder({
      symbol: input.symbol,
      spot,
      decimals,
      stake: input.stake,
      durationMinutes: input.durationMinutes,
      currency: input.account?.currency,
      barriers: ladder.barriers,
      sides: ladder.sides,
      socket,
    });
    return { ticks, error: null as string | null, quotes, ladder };
  }).catch((caught: unknown) => ({
    ticks: [] as Array<{ epoch: number; quote: number }>,
    error: caught instanceof Error ? caught.message : "Tick feed unavailable",
    quotes: null,
    ladder: undefined,
  }));

  const ticks = measured.ticks;
  if (measured.error) {
    return { ...base, tickCount: ticks.length, error: measured.error };
  }
  // Recomputed here from the same ticks the connection used — the values are
  // deterministic, so this is a re-derivation, not a second measurement.
  const spot = ticks[ticks.length - 1].quote;
  const vol = estimateVolatility(ticks);
  if (!vol) return { ...base, spot, tickCount: ticks.length, error: "Volatility could not be estimated" };
  const decimals = symbolDecimals(ticks);
  const horizonSeconds = input.durationMinutes * 60;
  const quotes: TouchQuoteResult[] = measured.quotes ?? [];

  const priced = quotes.filter((q) => q.payoutRate !== null);
  const decision = chooseTouchTrade({
    spot,
    vol,
    horizonSeconds,
    stake: input.stake,
    quotes: priced.map((q) => ({
      side: q.side,
      barrier: q.barrier,
      payoutRate: q.payoutRate as number,
      payoutAmount: q.payoutAmount,
    })),
    config: input.config,
  });

  // The headline break-even must describe the contract the bot would actually
  // buy, not whichever barrier happened to be quoted first. Taking priced[0]
  // reported 84.7% while the chosen Touch contract broke even at 63.3% - two
  // numbers that describe different trades, presented side by side as if they
  // described one.
  let bestQuote: TouchCycleResult["bestQuote"] = null;
  let bestClearance = -Infinity;
  for (const quote of priced) {
    const ratio = Math.abs(quote.barrier - spot) / spot;
    const pTouch = touchProbability(ratio, vol.perSecond, horizonSeconds);
    if (pTouch === null) continue;
    const p = quote.side === "touch" ? pTouch : 1 - pTouch;
    const clearance = p - 1 / (1 + (quote.payoutRate as number));
    if (clearance > bestClearance) {
      bestClearance = clearance;
      bestQuote = {
        side: quote.side,
        barrier: quote.barrier,
        payoutRate: quote.payoutRate as number,
        distancePct: ratio * 100,
        clearance,
        breakEven: 1 / (1 + (quote.payoutRate as number)),
      };
    }
  }

  // The rung immediately inside the chosen barrier, on the same side. This is the
  // answer to "you said nearest — why not nearer?", so it has to be reported
  // whether or not it qualifies.
  let neighbour: TouchCycleResult["neighbour"] = null;
  if (decision.action === "trade") {
    const chosen = decision.plan;
    const inner = priced
      .filter((quote) => quote.side === chosen.side)
      .map((quote) => {
        const ratio = Math.abs(quote.barrier - spot) / spot;
        const pTouch = touchProbability(ratio, vol.perSecond, horizonSeconds);
        if (pTouch === null) return null;
        const p = quote.side === "touch" ? pTouch : 1 - pTouch;
        const breakEvenAtRung = 1 / (1 + (quote.payoutRate as number));
        return {
          side: quote.side,
          barrier: quote.barrier,
          distancePct: ratio * 100,
          payoutRate: quote.payoutRate as number,
          breakEven: breakEvenAtRung,
          modelledProbability: p,
          clearance: p - breakEvenAtRung,
          qualifies: p - breakEvenAtRung >= 0.03,
        };
      })
      .filter((rung): rung is NonNullable<typeof rung> => rung !== null)
      .filter((rung) => rung.distancePct < chosen.distancePct - 1e-12)
      .sort((a, b) => b.distancePct - a.distancePct);
    neighbour = inner[0] ?? null;
  }

  const chosenPayout = decision.action === "trade" ? decision.plan.payoutRate : bestQuote?.payoutRate ?? null;
  const report = chosenPayout === null ? null : touchBreakEvenReport(vol, horizonSeconds, chosenPayout);

  const result: TouchCycleResult = {
    ...base,
    ok: true,
    spot,
    tickCount: ticks.length,
    volatility: { perTickPct: vol.perTick * 100, samples: vol.samples, tickSeconds: vol.tickSeconds },
    breakEven: report?.breakEven ?? null,
    breakEvenDistancePct: report
      ? { touch: report.touchDistancePct, notouch: report.notouchDistancePct }
      : null,
    quoted: priced.length,
    quotedSides: {
      touch: priced.filter((q) => q.side === "touch").length,
      notouch: priced.filter((q) => q.side === "notouch").length,
    },
    decision,
    bestQuote,
    neighbour,
    driftSeconds:
      decision.action === "trade"
        ? secondsOfDrift(decision.plan.distancePct, vol.perSecond * 100)
        : null,
    ladder: measured.ladder
      ? { side: measured.ladder.side, rungs: measured.ladder.barriers.length, reason: measured.ladder.reason }
      : null,
    executed: null,
  };

  if (input.dryRun || decision.action !== "trade" || !input.account) {
    if (!input.dryRun && decision.action === "trade" && !input.account) {
      result.decision = { action: "skip", reason: "A trade was signalled but no funded account is connected" };
    }
    return result;
  }

  // Live/demo placement. The decision has already been made; this is the same
  // order path the Rise/Fall engine uses, with a barrier and an explicit
  // contract type.
  try {
    // Size to the fixed-payout stake the quote implies. Spending a different
    // amount would earn a different percentage than the one the decision was
    // made on - at a $1.73 stake the contract returned +20%, not the +7.23%
    // that was modelled. The two must be the same number or the analysis is moot.
    const orderStake = decision.plan.fixedStake > 0 ? decision.plan.fixedStake : input.stake;
    const placed = await placeDerivTrade({
      token: input.account.token,
      accountId: input.account.loginId,
      appId: input.account.appId,
      symbol: input.symbol,
      side: decision.plan.side === "touch" ? "RISE" : "FALL",
      contractType: decision.plan.contractType,
      // The distance is the decision; the level is just where it happens to sit
      // right now. Sending the level measured at quote time is what got orders
      // refused with "barrier must be at least ... away from the spot" whenever the
      // handshake outlasted the barrier's own distance.
      barrierAnchor: {
        mode: "spot-relative",
        distanceRatio: decision.plan.distanceRatio,
        // Rebuild on the same side the analysis chose. Omitting this put every
        // re-anchored barrier above spot.
        side: decision.plan.barrierSide,
      },
      barrier: decision.plan.barrier,
      stake: orderStake,
      duration: input.durationMinutes,
      durationUnit: "m",
      currency: input.account.currency,
    });
    result.executed = {
      contractId: placed.contractId,
      stake: placed.buyPrice,
      payout: placed.payout,
      barrierUsed: placed.barrierUsed ?? decision.plan.barrier,
      anchorSpot: placed.anchorSpot,
    };
  } catch (caught) {
    result.error = caught instanceof Error ? caught.message : "Order placement failed";
  }
  return result;
}
