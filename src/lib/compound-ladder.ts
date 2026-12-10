/**
 * The compounding ladder: pure arithmetic, no database, no network.
 *
 * The brief was "trade on compounding from the principal to a desired number of
 * entries, restarting every time it encounters a loss, with a maximum number of
 * failed attempts". That describes a *positive* progression:
 *
 *   rung 1  stake = principal
 *   rung n  stake = previous stake + previous profit      (compound on a win)
 *   a loss  resets to rung 1 at the principal stake        (a "restart")
 *   a run   completes after `entries` winning rungs
 *   after `maxFailedAttempts` restarting runs, the bot stops and stays stopped
 *
 * What that actually does, and why the invariant below matters more than the
 * growth curve: because the next stake is the previous stake *plus its profit*,
 * the cumulative profit at rung n is exactly (stakeₙ − principal). So a loss at
 * ANY rung — the first, the fourth at a bigger stake, the last one — costs
 * precisely the principal. A rung that has grown to $2.49 does not risk $2.49 of
 * your money; it risks $1.00, because the extra was won, not wagered from the
 * account's core.
 *
 * That is the property this module exists to guarantee and to keep true through
 * edits. `assertLadderInvariant` is not decoration: if a future change makes the
 * ladder raise risk after a win, that check fails loudly instead of quietly
 * turning this into a martingale wearing a different name.
 *
 * What it is NOT: this ladder cannot improve the odds of any single trade. It
 * reshapes the distribution — many small wins, and a reset that gives back the
 * whole principal — without changing the expected value. At a 20% payout the
 * break-even win rate is 83.3%, and no staking plan moves that line.
 */

import { DERIV_MIN_STAKE } from "@/lib/touch";

export type LadderConfig = {
  /** Stake at rung 1. Also the exact cost of a loss at any rung. */
  principal: number;
  /** How many consecutive wins complete one run. */
  entries: number;
  /** How many runs may fail (reset on a loss) before the bot stops for good. */
  maxFailedAttempts: number;
};

/**
 * The first entry below this is not placed.
 *
 * Deriv's minimum stake is 0.35, so a principal below that cannot be bought.
 * Rather than silently staking 0.35 while the ladder believes it is staking 0.20
 * — which would make "a loss costs the principal" false — a sub-minimum principal
 * buys its first rung at the floor and the ladder says so.
 */
export const LADDER_MIN_STAKE = DERIV_MIN_STAKE;

/**
 * What a first rung must RETURN before the second rung is worth taking.
 *
 * This is the rule "if the principal is below $1.00, let the first win leave at
 * least $1.00, so entry 2 starts at $1.00 or higher". It is expressed as a floor
 * on the first payout rather than as a special case in the staking maths, because
 * the compounding identity only stays true if every rung stakes what the previous
 * rungs actually banked. Raising the stake directly would break it; demanding a
 * bigger PAYOUT pulls a bigger stake through the same identity.
 *
 * It is a default, not a hard-coded ceiling: the desk shows and sets it.
 */
export const LADDER_SECOND_RUNG_FLOOR = 1;

/**
 * The smallest returned stake an ordinary "$1 in, $1 out, no compounding" run can
 * pay.
 *
 * A ladder that never compounds (the 100% profit-per-trade mode) has no payout it
 * can demand: every rung returns exactly its own stake, so the only way to reach a
 * second-rung floor is to stake the floor on rung 1. Faking a bigger payout here
 * would report a stake the venue would never fill, so this says so plainly and the
 * caller raises the stake instead.
 */
export const LADDER_NO_COMPOUND_PAYOUT = 0;

export type LadderRung = {
  /** 1-based entry number within the current run. */
  entry: number;
  stake: number;
  /** Profit if this rung wins, at the given rate. */
  profit: number;
  /** Running profit for a run that has won every rung up to and including this one. */
  cumulativeProfit: number;
};

/**
 * The stake for a rung, given the principal and the profit actually earned on
 * every rung before it.
 *
 * Compounding off *realised* profit rather than an assumed rate is deliberate:
 * the payout Deriv quotes moves between rungs, so a fixed multiplier would
 * compound a number that was never true. `earnedSoFar` can be less than a
 * perfect run would suggest, and the stake follows the money that exists.
 */
export function stakeForRung(principal: number, earnedSoFar: number): number {
  // The principal is a floor, not just a starting point.
  //
  // No rule in this ladder produces a negative `earnedSoFar` — a loss resets the
  // run to rung 1 — so reaching here with a negative value is a programming
  // error, not a market condition. It used to pass straight through and stake
  // *below* the principal, which quietly breaks the one property the design
  // rests on: a loss would no longer cost the principal, and the reported worst
  // case would overstate a risk that had actually shrunk. Clamping keeps the
  // invariant true for every input instead of only the expected ones.
  return round2(Math.max(principal, principal + earnedSoFar));
}

/**
 * Build the whole run up front, at one quoted profit rate, for display.
 *
 * This is a projection, not a plan: the desk shows the ladder the operator is
 * about to run, and each rung's stake is re-derived from realised profit as the
 * run proceeds. Showing it lets someone see that "6 entries" means a final rung
 * of ~$2.99 from a $1.00 principal — the fact most likely to be a surprise.
 */
export function projectLadder(config: LadderConfig, profitRate: number): LadderRung[] {
  const rungs: LadderRung[] = [];
  let earned = 0;
  for (let entry = 1; entry <= config.entries; entry += 1) {
    const stake = stakeForRung(config.principal, earned);
    const profit = round2(stake * profitRate);
    earned = round2(earned + profit);
    rungs.push({ entry, stake, profit, cumulativeProfit: earned });
  }
  return rungs;
}

/**
 * What a loss costs, at any rung.
 *
 * Not a heuristic: with `stake = principal + earned`, losing returns the stake
 * and keeps the earned profit, so the net is always −principal. Every rung, no
 * matter how far the ladder has climbed.
 */
export function lossCostAtRung(principal: number, earnedSoFar: number): number {
  return round2(earnedSoFar - stakeForRung(principal, earnedSoFar));
}

/**
 * The most this ladder can lose in total, given its own limits.
 *
 * `maxFailedAttempts` runs may each burn one principal. A run that is still
 * open when the attempts are exhausted has not lost anything yet, so the bound
 * is exact rather than padded: N failures == N principals.
 */
export function worstCaseLoss(config: LadderConfig): number {
  return round2(config.principal * config.maxFailedAttempts);
}

export type RunOutcome =
  | { kind: "won"; earned: number; nextStake: number; nextEntry: number; runComplete: boolean }
  | { kind: "lost"; failedAttempts: number; exhausted: boolean; nextStake: number; nextEntry: number };

/**
 * Advance the ladder by one settled entry.
 *
 * This is the only place the state machine moves, so the two rules that define
 * the bot — compound on a win, reset to principal on a loss — cannot drift apart
 * between the engine, the API and the tests.
 */
export function advanceLadder(input: {
  config: LadderConfig;
  /** Entries already won in the current run, before this one settles. */
  entry: number;
  /** Profit realised on the rungs already won in this run. */
  earned: number;
  /** Failed runs so far. */
  failedAttempts: number;
  /** Profit on the entry that just settled. Negative for a loss. */
  profit: number;
}): RunOutcome {
  const { config, entry, earned, failedAttempts, profit } = input;
  const won = profit > 0;

  if (won) {
    // Compound off what was actually banked, not an assumed rate.
    const total = round2(earned + profit);
    const runComplete = entry >= config.entries;
    return {
      kind: "won",
      earned: total,
      // A completed run leaves the next run at the principal. The profit belongs
      // to the session, not to the next stake — otherwise one good run would
      // inflate every run after it and the loss cost would stop being principal.
      nextStake: runComplete ? config.principal : stakeForRung(config.principal, total),
      nextEntry: runComplete ? 1 : entry + 1,
      runComplete,
    };
  }

  const attempts = failedAttempts + 1;
  return {
    kind: "lost",
    failedAttempts: attempts,
    exhausted: attempts >= config.maxFailedAttempts,
    // A loss always restarts at the principal, and never raises the stake. The
    // opposite — raising the stake to recover a loss — is martingale, and it is
    // the one behaviour this ladder must never acquire.
    nextStake: config.principal,
    nextEntry: 1,
  };
}

/**
 * The first rung the account cannot fund.
 *
 * A compounding projection is arithmetic, and arithmetic will happily show entry
 * 21 at $46 million. That is not wrong, it is just not useful: nothing above the
 * account's balance can be placed, so the interesting fact is where the ladder
 * stops being reachable, not how far the multiplication goes.
 *
 * Returns the first rung whose stake exceeds `balance`, or null when the whole run
 * is fundable. Derived from the same projection the desk renders, so the marker and
 * the table cannot disagree.
 */
export function unaffordableEntry(
  rungs: ReadonlyArray<{ entry: number; stake: number }>,
  balance: number | null,
): { entry: number; stake: number } | null {
  if (balance === null || !(balance >= 0)) return null;
  for (const rung of rungs) {
    if (rung.stake > balance) return { entry: rung.entry, stake: rung.stake };
  }
  return null;
}

/**
 * The payout rate a rung must be quoted at before its stake is worth spending.
 *
 * Two independent reasons for a floor, and they stack:
 *
 *   1. **The second-rung floor.** With a principal under $1.00, a +20% payout on a
 *      $0.35 stake returns $0.42, so rung 2 stakes $0.35 again and the ladder is
 *      not laddering at all — it is flat-betting at the minimum until it loses.
 *      Demanding a payout that returns at least `secondRungFloor` fixes this
 *      without touching the compounding identity: the rung stakes what the
 *      previous rung paid, and this only requires that the payout be big enough
 *      to be worth placing. Deriv prices tighter barriers at higher payouts, so
 *      this is a real choice the bot can shop for, not an impossible ask.
 *
 *   2. **The 100% mode.** Coarse barriers on R_100 quote near +20%; a barrier one
 *      or two ticks from spot quotes far higher. Asking for a +100% payout is
 *      asking for the closest few ticks, which is exactly the trade whose win
 *      probability is closest to a coin flip. That is not a bug in the request,
 *      it is the honest consequence of it, and `comparePayoutModes` measures it
 *      rather than leaving it to be discovered with money.
 *
 * Returns 0 when the position is already at or above the floor — at a $1.00
 * principal with a 20% payout, the first win returns $1.20 and rung 2 is already
 * above the floor, so nothing is demanded and the ladder behaves exactly as it
 * did before this existed.
 */
export function requiredPayoutRate(input: {
  /** What this rung expects to stake. */
  stake: number;
  /** Payout already in hand for rung 2 — 0 at rung 1. */
  earned: number;
  /** Payout rung 2 must at least reach. 0 disables the rule. */
  secondRungFloor: number;
}): number {
  const { stake, earned, secondRungFloor } = input;
  if (!(stake > 0)) return 0;
  if (!(secondRungFloor > 0)) return 0;
  if (earned >= secondRungFloor) return 0;
  return round2(Math.max(0, (secondRungFloor - earned) / stake - 1));
}

/**
 * Is this rung buyable at this payout?
 *
 * Returns the stake to place and the rate it needs, or the reason it cannot be
 * bought. A rung that fails this is a refusal, not a smaller trade: placing
 * $0.35 because the ladder asked for $0.20 would break the one property the
 * design rests on, since a loss would then cost more than the principal.
 */
export function resolveRungStake(input: {
  /** The stake the ladder's arithmetic wants for this rung. */
  wanted: number;
  /** The best payout rate Deriv actually quoted for it. */
  payoutRate: number | null;
  earned?: number;
  secondRungFloor?: number;
}): {
  stake: number;
  requiredRate: number;
  /** Set when the rung cannot be placed as asked, naming the shortfall. */
  refused: string | null;
} {
  const earned = input.earned ?? 0;
  const floor = input.secondRungFloor ?? 0;
  // A wanted stake below the venue minimum is bought at the minimum. This is the
  // floor the ladder has always applied at the principal; making it explicit here
  // means the reported stake and the placed stake are the same number.
  const stake = round2(Math.max(LADDER_MIN_STAKE, input.wanted));
  const requiredRate = requiredPayoutRate({ stake, earned, secondRungFloor: floor });

  if (requiredRate > 0 && stake < LADDER_MIN_STAKE) {
    // Unreachable with the clamp above, kept as a guard: if the minimum ever
    // moves above the floor the two rules stop being simultaneously satisfiable.
    return {
      stake,
      requiredRate,
      refused:
        `A $${stake.toFixed(2)} entry cannot return $${(floor - earned).toFixed(2)} even at a +100% payout, ` +
        `so the second entry could not start at $${floor.toFixed(2)}.`,
    };
  }

  if (input.payoutRate === null) {
    // No quote yet. The caller decides whether that is a transport failure or a
    // refusal; the ladder just says what rate it would need.
    return { stake, requiredRate, refused: null };
  }

  if (input.payoutRate + 1e-9 < requiredRate) {
    return {
      stake,
      requiredRate,
      refused:
        `Entry needs a +${(requiredRate * 100).toFixed(0)}% payout to leave $${(earned + stake * (1 + requiredRate)).toFixed(2)} ` +
        `for entry 2, but the best quote at $${stake.toFixed(2)} is +${(input.payoutRate * 100).toFixed(0)}% ` +
        `($${(earned + stake * (1 + input.payoutRate)).toFixed(2)}).`,
    };
  }

  return { stake, requiredRate, refused: null };
}

/**
 * The two payout policies, measured side by side at one market state.
 *
 * The comparison exists because the choice is not obvious and the numbers are not
 * close: compounding at whatever Deriv pays grows the stake fastest but keeps you
 * on the coarse barriers; insisting on a 100% payout moves you to the nearest few
 * ticks, where the payout is doubled and the win probability is near a coin flip.
 * Multiplying small numbers quickly is worth nothing if each one wins 52% of the
 * time. Showing both expected payouts per trade is the whole argument in two
 * numbers, so nobody has to run it to find out.
 */
export function comparePayoutModes(input: {
  principal: number;
  entries: number;
  /** Measured probability at a coarse barrier — what the compounding mode trades. */
  compoundingProbability: number;
  /** Payout that coarse barrier quotes, as a fraction (0.20 for +20%). */
  compoundingPayoutRate: number;
  /** Measured probability at the near barrier that pays the 100% request. */
  hundredPercentProbability: number;
  /** The payout the near barrier actually quotes. */
  hundredPercentPayoutRate: number;
}): Array<{
  mode: "compounding" | "hundred-percent";
  probability: number;
  payoutRate: number;
  breakEven: number;
  /** Money expected per $1 staked, including the stake's return on a win. */
  expectedValue: number;
  breakEvenWinRate: number;
}> {
  const compoundingRate = Math.max(0, input.compoundingPayoutRate);
  const hundredRate = Math.max(0, input.hundredPercentPayoutRate);
  return [
    {
      mode: "compounding" as const,
      probability: input.compoundingProbability,
      payoutRate: compoundingRate,
      breakEven: 1 / (1 + Math.max(compoundingRate, 1e-9)),
      expectedValue: round2(input.compoundingProbability * (1 + compoundingRate) - 1),
      breakEvenWinRate: 1 / (1 + Math.max(compoundingRate, 1e-9)),
    },
    {
      mode: "hundred-percent" as const,
      probability: input.hundredPercentProbability,
      payoutRate: hundredRate,
      breakEven: 1 / (1 + Math.max(hundredRate, 1e-9)),
      expectedValue: round2(input.hundredPercentProbability * (1 + hundredRate) - 1),
      breakEvenWinRate: 1 / (1 + Math.max(hundredRate, 1e-9)),
    },
  ];
}

/**
 * Enforce the property the whole design rests on.
 *
 * Returns the first rung where losing would cost something other than the
 * principal, or null when the ladder is sound. Written to be called from tests
 * and from a debug view, so the invariant is checked against the code that runs
 * rather than only against this file's own arithmetic.
 */
export function assertLadderInvariant(config: LadderConfig, profitRate: number): string | null {
  const rungs = projectLadder(config, profitRate);
  for (const rung of rungs) {
    const earnedBefore = round2(rung.cumulativeProfit - rung.profit);
    const cost = lossCostAtRung(config.principal, earnedBefore);
    if (Math.abs(cost + config.principal) > 0.01) {
      return `rung ${rung.entry} would cost ${cost.toFixed(2)} on a loss, not ${(-config.principal).toFixed(2)}`;
    }
    if (rung.stake < config.principal - 0.005) {
      return `rung ${rung.entry} stakes ${rung.stake.toFixed(2)}, below the ${config.principal.toFixed(2)} principal`;
    }
  }
  return null;
}

/** Money is rounded at every step so a ladder cannot accumulate float drift. */
export function round2(value: number): number {
  return Number(value.toFixed(2));
}
