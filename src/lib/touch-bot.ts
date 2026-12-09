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
  estimateVolatility,
  touchProbability,
  barrierDistanceAtBreakEven,
  requiredVolatilityMultiple,
  type VolatilityEstimate,
} from "@/lib/touch";

export type TouchSide = "touch" | "notouch";

/** How much modelled edge over break-even the bot insists on before trading. */
export type TouchPlan = {
  side: TouchSide;
  contractType: "ONETOUCH" | "NOTOUCH";
  /** Barrier to request. Absolute price level. */
  barrier: number;
  /** Signed distance from spot as a fraction of spot. */
  distanceRatio: number;
  distancePct: number;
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
};

export const DEFAULT_TOUCH_BOT: TouchBotConfig = {
  minClearance: 0.03,
  minDistancePct: 0.01,
  maxDistancePct: 2,
  allowTouch: true,
  allowNoTouch: true,
  minWinProbability: 0.5,
};

/**
 * Absolute precision a symbol quotes to, derived from observed ticks.
 *
 * Deriv rejects barriers finer than the symbol's own tick size, so this is not a
 * cosmetic detail — a 5-decimal barrier on a 2-decimal index is a validation
 * error and the trade never happens.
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
 * Choose the best Touch/No Touch trade, given measured volatility and the
 * payouts Deriv is actually quoting.
 *
 * `quotes` must be REAL proposals. The bot never assumes a payout: at 20% the
 * break-even is 83.3%, and at 92% it is 51.3%. Those are different strategies,
 * and deciding without a quote would mean guessing which one is being run.
 */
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

  const candidates: TouchPlan[] = [];

  for (const quote of input.quotes) {
    if (quote.side === "touch" && !config.allowTouch) continue;
    if (quote.side === "notouch" && !config.allowNoTouch) continue;
    if (!(quote.barrier > 0) || !(quote.payoutRate > -1)) continue;

    const distanceRatio = Math.abs(quote.barrier - spot) / spot;
    const distancePct = distanceRatio * 100;
    if (distancePct < config.minDistancePct || distancePct > config.maxDistancePct) continue;

    const pTouch = touchProbability(distanceRatio, vol.perSecond, horizonSeconds);
    if (pTouch === null) continue;
    const modelledProbability = quote.side === "touch" ? pTouch : 1 - pTouch;

    if (modelledProbability < config.minWinProbability) continue;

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
    return {
      action: "skip",
      reason:
        "No quoted barrier was both inside the allowed distance band and above the " +
        `${(config.minWinProbability * 100).toFixed(0)}% win-probability floor. A barrier closer than ` +
        `${config.minDistancePct}% is settled by a single tick of noise; beyond ${config.maxDistancePct}% ` +
        "no probability profile clears break-even; and below the floor the payout is a long shot.",
    };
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
  const best = candidates[0];

  if (best.clearance < config.minClearance) {
    return {
      action: "skip",
      reason:
        `Best available quote clears break-even by only ${(best.clearance * 100).toFixed(2)} points ` +
        `(needs ${(config.minClearance * 100).toFixed(1)}). ${best.side === "touch" ? "Touch" : "No Touch"} at ` +
        `${best.distancePct.toFixed(3)}% models ${(best.modelledProbability * 100).toFixed(1)}% against a ` +
        `${(best.breakEven * 100).toFixed(1)}% break-even — inside the model's own error, so not a trade.`,
      detail: { best },
    };
  }

  return {
    action: "trade",
    plan: best,
    reason:
      `${best.side === "touch" ? "Touch" : "No Touch"} at ${best.distancePct.toFixed(3)}% from spot ` +
      `(${best.barrier}) models ${(best.modelledProbability * 100).toFixed(1)}% against a ` +
      `${(best.breakEven * 100).toFixed(1)}% break-even: +${(best.clearance * 100).toFixed(1)} points clearance, ` +
      `EV ${(best.expectedValue * 100).toFixed(2)}% per trade. ` +
      `Treat the clearance as a hypothesis, not a result: the model is ${best.modelBias} on this side ` +
      `because it assumes continuous monitoring and real ticks are sampled.`,
  };
}

/**
 * Barrier levels to ask Deriv about, around spot on both sides.
 *
 * The bot does not choose which one to buy — Deriv does, by quoting a payout.
 * What matters is that the probe set spans from a couple of ticks out to well
 * beyond break-even, because the whole decision lives in that range and a probe
 * set that misses it would produce a confident "no trade" for the wrong reason.
 */
export function probeBarriers(spot: number, decimals: number, distancesPct = [0.02, 0.04, 0.06, 0.1, 0.15, 0.25]): number[] {
  const out = new Set<number>();
  for (const pct of distancesPct) {
    const offset = spot * (pct / 100);
    out.add(roundToSymbol(spot + offset, decimals));
    out.add(roundToSymbol(spot - offset, decimals));
  }
  return [...out].filter((level) => level > 0);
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

import { fetchDerivTicks, fetchProposal, placeDerivTrade } from "@/lib/deriv-trading";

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
}): Promise<TouchQuoteResult[]> {
  const sides: TouchSide[] = input.sides ?? ["touch", "notouch"];
  const out: TouchQuoteResult[] = [];

  for (const barrier of input.barriers) {
    for (const side of sides) {
      const contractType = side === "touch" ? "ONETOUCH" : "NOTOUCH";
      let payoutRate: number | null = null;
      let payoutAmount: number | null = null;
      let error: string | null = null;
      try {
        const quote = await fetchProposal({
          symbol: input.symbol,
          contractType,
          stake: input.stake,
          duration: input.durationMinutes,
          durationUnit: "m",
          currency: input.currency,
          barrier,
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
      out.push({ side, barrier, payoutRate, payoutAmount, error });
    }
  }
  return out;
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
  executed: { contractId: string; stake: number; payout: number | null } | null;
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
    executed: null,
    error: null,
  };

  let ticks: Array<{ epoch: number; quote: number }> = [];
  try {
    ticks = await fetchDerivTicks(input.symbol, 300);
  } catch (caught) {
    return { ...base, error: caught instanceof Error ? caught.message : "Tick feed unavailable" };
  }
  if (ticks.length < 31) {
    return { ...base, tickCount: ticks.length, error: "Fewer than 31 ticks — refusing to estimate volatility" };
  }

  const spot = ticks[ticks.length - 1].quote;
  const vol = estimateVolatility(ticks);
  if (!vol) return { ...base, spot, tickCount: ticks.length, error: "Volatility could not be estimated" };

  const decimals = symbolDecimals(ticks);
  const horizonSeconds = input.durationMinutes * 60;
  const barriers = probeBarriers(spot, decimals);

  let quotes: TouchQuoteResult[] = [];
  try {
    quotes = await quoteTouchLadder({
      symbol: input.symbol,
      spot,
      decimals,
      stake: input.stake,
      durationMinutes: input.durationMinutes,
      currency: input.account?.currency,
      barriers,
    });
  } catch (caught) {
    return {
      ...base,
      spot,
      tickCount: ticks.length,
      volatility: { perTickPct: vol.perTick * 100, samples: vol.samples, tickSeconds: vol.tickSeconds },
      error: caught instanceof Error ? caught.message : "Quoting failed",
    };
  }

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
      barrier: decision.plan.barrier,
      stake: orderStake,
      duration: input.durationMinutes,
      durationUnit: "m",
      currency: input.account.currency,
    });
    result.executed = { contractId: placed.contractId, stake: placed.buyPrice, payout: placed.payout };
  } catch (caught) {
    result.error = caught instanceof Error ? caught.message : "Order placement failed";
  }
  return result;
}
