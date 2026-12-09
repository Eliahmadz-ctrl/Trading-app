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

export type LadderConfig = {
  /** Stake at rung 1. Also the exact cost of a loss at any rung. */
  principal: number;
  /** How many consecutive wins complete one run. */
  entries: number;
  /** How many runs may fail (reset on a loss) before the bot stops for good. */
  maxFailedAttempts: number;
};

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
