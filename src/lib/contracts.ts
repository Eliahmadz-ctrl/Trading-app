/**
 * The Deriv options catalogue, with the probability each contract actually wins.
 *
 * Why this file exists: every Deric option is a bet whose payout is set against
 * its true probability. To know whether a contract is worth trading you need both
 * numbers, and Deriv only publishes one of them (the payout). The probabilities
 * here are derived from the contract's definition and the structure of the
 * underlying process.
 *
 * The distinction that matters:
 *
 *  - SYMMETRIC contracts (Rise/Fall, Even/Odd, Higher/Lower) win exactly 50% of
 *    the time on a driftless random walk. There is no model to build: the payout
 *    is below even money, so expectancy is negative by a fixed, knowable amount.
 *    No indicator, filter or confidence score changes this.
 *
 *  - COUNTING contracts (digits) have probabilities that can be computed in
 *    closed form from the barrier. The payout is set against that same count, so
 *    again there is nothing to predict.
 *
 *  - PATH-DEPENDENT contracts (touch, range, accumulators, lookbacks) depend on
 *    the whole trajectory: whether a barrier was touched, how far price ran, what
 *    the maximum was. These are priced from a volatility model. That is the ONLY
 *    family where a trader's model can differ from the broker's, and therefore
 *    the only family where an edge is even conceptually possible.
 *
 * This module does not claim any contract has an edge. It makes the arithmetic
 * of each one explicit so the claim can be tested rather than assumed.
 */

/** Deriv's documented contract_type codes. */
export type ContractCode =
  | "CALL" | "PUT" | "CALLE" | "PUTE"
  | "HIGHER" | "LOWER"
  | "DIGITEVEN" | "DIGITODD" | "DIGITMATCH" | "DIGITDIFF" | "DIGITOVER" | "DIGITUNDER"
  | "TICKHIGH" | "TICKLOW"
  | "ONETOUCH" | "NOTOUCH"
  | "EXPIRYRANGE" | "EXPIRYMISS" | "EXPIRYRANGEE" | "EXPIRYMISSE"
  | "RANGE" | "UPORDOWN"
  | "ASIANU" | "ASIAND"
  | "RESETCALL" | "RESETPUT"
  | "CALLSPREAD" | "PUTSPREAD"
  | "RUNHIGH" | "RUNLOW"
  | "LBHIGH" | "LBLOW" | "LBHIGHLOW"
  | "ACCU"
  | "MULTUP" | "MULTDOWN"
  | "TURBOSLONG" | "TURBOSSHORT"
  | "VANILLALONGCALL" | "VANILLALONGPUT";

/**
 * How a contract's outcome is determined. This drives whether a probability can
 * be stated, and how much trust to place in it.
 */
export type OutcomeKind =
  /** Single comparison; exactly 50% on a symmetric random walk. */
  | "symmetric"
  /** Countable outcomes across the ten possible last digits. */
  | "counted"
  /** Depends on the whole price path within the contract window. */
  | "path"
  /** Continuous payoff, no fixed win/loss pair. */
  | "variable";

export type ContractFamily =
  | "Up/Down"
  | "Digits"
  | "High/Low Ticks"
  | "Touch/No Touch"
  | "In/Out"
  | "Only Ups/Downs"
  | "Asians"
  | "Reset Call/Put"
  | "Spreads"
  | "Lookbacks"
  | "Accumulators"
  | "Multipliers"
  | "Turbos"
  | "Vanillas";

export type ContractSpec = {
  code: ContractCode;
  name: string;
  family: ContractFamily;
  kind: OutcomeKind;
  /** Plain-English settlement rule, in Deriv's terms. */
  rule: string;
  /**
   * A conservative statement of what the contract's economics imply. Deliberately
   * not hype: the point is to tell the reader where *not* to look.
   */
  assessment: string;
};

export const CONTRACTS: ContractSpec[] = [
  // ---- Up/Down ----------------------------------------------------------
  {
    code: "CALL", name: "Rise", family: "Up/Down", kind: "symmetric",
    rule: "Win if the exit spot is strictly higher than the entry spot.",
    assessment: "Exactly 50% on a driftless walk (loss on exact tie). Payout is below even money, so expectancy is negative by a fixed amount that no indicator changes.",
  },
  {
    code: "PUT", name: "Fall", family: "Up/Down", kind: "symmetric",
    rule: "Win if the exit spot is strictly lower than the entry spot.",
    assessment: "Mirror of Rise: 50% with no model to improve on. Direction selection cannot create edge on an independent tick sequence.",
  },
  {
    code: "CALLE", name: "Rise (allow equals)", family: "Up/Down", kind: "symmetric",
    rule: "Win if the exit spot is higher than or equal to the entry spot.",
    assessment: "Slightly better than 50% because ties now win, but Deriv prices the tie back in with a lower payout. Net effect is the same negative expectancy.",
  },
  {
    code: "PUTE", name: "Fall (allow equals)", family: "Up/Down", kind: "symmetric",
    rule: "Win if the exit spot is lower than or equal to the entry spot.",
    assessment: "Same as Rise-with-equals: the tie is yours, the payout is smaller, expectancy is unchanged.",
  },
  {
    code: "HIGHER", name: "Higher", family: "Up/Down", kind: "symmetric",
    rule: "Win if the exit spot finishes strictly above the barrier you set.",
    assessment: "Rise/Fall measured against your own level instead of the entry spot. The barrier's distance from spot sets both the odds and the payout together, so moving it closer does not buy edge — it buys a different, correctly priced bet.",
  },
  {
    code: "LOWER", name: "Lower", family: "Up/Down", kind: "symmetric",
    rule: "Win if the exit spot finishes strictly below the barrier you set.",
    assessment: "Mirror of Higher. Same lesson: the barrier chooses the probability and Deriv prices against it.",
  },

  // ---- Digits -----------------------------------------------------------
  {
    code: "DIGITEVEN", name: "Digit Even", family: "Digits", kind: "symmetric",
    rule: "Win if the last digit of the exit tick is even (0, 2, 4, 6, 8).",
    assessment: "5 of 10 digits. Coin flip priced below even money.",
  },
  {
    code: "DIGITODD", name: "Digit Odd", family: "Digits", kind: "symmetric",
    rule: "Win if the last digit of the exit tick is odd (1, 3, 5, 7, 9).",
    assessment: "5 of 10 digits. Identical economics to Even.",
  },
  {
    code: "DIGITMATCH", name: "Digit Matches", family: "Digits", kind: "counted",
    rule: "Win if the last digit equals your prediction (0-9).",
    assessment: "1 of 10 digits = 10%. Pays a large multiple, which is exactly the inverse of the odds. High variance, negative expectancy.",
  },
  {
    code: "DIGITDIFF", name: "Digit Differs", family: "Digits", kind: "counted",
    rule: "Win if the last digit is anything except your prediction.",
    assessment: "9 of 10 digits = 90%, but pays a very small multiple. Highest win rate, lowest payout; the house margin is still there. Attractive-looking and still negative.",
  },
  {
    code: "DIGITOVER", name: "Digit Over", family: "Digits", kind: "counted",
    rule: "Win if the last digit is strictly greater than the barrier (0-8).",
    assessment: "Probability is exactly (9 - barrier) / 10. Payout tracks that count, so the product stays below 1.",
  },
  {
    code: "DIGITUNDER", name: "Digit Under", family: "Digits", kind: "counted",
    rule: "Win if the last digit is strictly less than the barrier (1-9).",
    assessment: "Probability is exactly barrier / 10. Same conclusion as Over: computable probability, payout set against it.",
  },

  // ---- High/Low Ticks ---------------------------------------------------
  {
    code: "TICKHIGH", name: "High Tick", family: "High/Low Ticks", kind: "counted",
    rule: "Win if the tick you selected is the highest of the next five ticks.",
    assessment: "By symmetry each of the five ticks is equally likely to be the maximum: 20% exactly. Fixed probability, priced accordingly, nothing to forecast.",
  },
  {
    code: "TICKLOW", name: "Low Tick", family: "High/Low Ticks", kind: "counted",
    rule: "Win if the tick you selected is the lowest of the next five ticks.",
    assessment: "20% by symmetry, same as High Tick. The choice of which tick is a free parameter that does not change the odds.",
  },

  // ---- Touch / No Touch -------------------------------------------------
  {
    code: "ONETOUCH", name: "Touch", family: "Touch/No Touch", kind: "path",
    rule: "Win if the market touches the barrier at any point during the contract.",
    assessment: "Path dependent: depends on barrier distance and time remaining, priced from a volatility model. This is one of the few families where a better volatility estimate could matter.",
  },
  {
    code: "NOTOUCH", name: "No Touch", family: "Touch/No Touch", kind: "path",
    rule: "Win if the market never touches the barrier during the contract.",
    assessment: "Complement of Touch. Same modelling dependence, so the same caveat applies in reverse.",
  },

  // ---- In/Out (ends) ----------------------------------------------------
  {
    code: "EXPIRYRANGE", name: "Ends Between", family: "In/Out", kind: "symmetric",
    rule: "Win if the exit spot is strictly between the low and high barriers.",
    assessment: "Two-barrier comparison at a single instant. Deriv prices it from the same distribution, so the payout already reflects the true probability.",
  },
  {
    code: "EXPIRYMISS", name: "Ends Outside", family: "In/Out", kind: "symmetric",
    rule: "Win if the exit spot is outside the two barriers.",
    assessment: "Complement of Ends Between, priced as such. No forecasting advantage available.",
  },
  {
    code: "EXPIRYRANGEE", name: "Ends Between (allow equals)", family: "In/Out", kind: "symmetric",
    rule: "Win if the exit spot is between the barriers, boundaries included.",
    assessment: "Boundary inclusion is priced back into a lower payout.",
  },
  {
    code: "EXPIRYMISSE", name: "Ends Outside (allow equals)", family: "In/Out", kind: "symmetric",
    rule: "Win if the exit spot is outside or on the barriers.",
    assessment: "Same boundary adjustment. Economics unchanged.",
  },

  // ---- Stays in / goes out ---------------------------------------------
  {
    code: "RANGE", name: "Stays In", family: "In/Out", kind: "path",
    rule: "Win if the market never leaves the range for the whole contract.",
    assessment: "A first-passage condition over the entire window, so it is genuinely volatility-model dependent rather than a single-tick bet.",
  },
  {
    code: "UPORDOWN", name: "Goes Out", family: "In/Out", kind: "path",
    rule: "Win if the market leaves the range at any point.",
    assessment: "Complement of Stays In. Same path dependence.",
  },

  // ---- Only Ups / Downs -------------------------------------------------
  {
    code: "RUNHIGH", name: "Only Ups", family: "Only Ups/Downs", kind: "counted",
    rule: "Win if every tick in the window rises above the previous one.",
    assessment: "Probability is (1/2)^n for n consecutive moves — 12.5% at three ticks, 3.1% at five. Closed form, and the payout is set against it.",
  },
  {
    code: "RUNLOW", name: "Only Downs", family: "Only Ups/Downs", kind: "counted",
    rule: "Win if every tick in the window falls below the previous one.",
    assessment: "Symmetric to Only Ups: (1/2)^n. Also ends early on the first break, which shortens the bet rather than improving it.",
  },

  // ---- Asians -----------------------------------------------------------
  {
    code: "ASIANU", name: "Asian Up", family: "Asians", kind: "symmetric",
    rule: "Win if the final tick is above the average of all ticks in the window.",
    assessment: "Comparing the last tick to the window average gives roughly 50% under a symmetric walk; the exact figure is not 50% but Deriv prices from the same distribution.",
  },
  {
    code: "ASIAND", name: "Asian Down", family: "Asians", kind: "symmetric",
    rule: "Win if the final tick is below the average of all ticks in the window.",
    assessment: "Mirror of Asian Up. No advantage from forecasting, because there is nothing to forecast.",
  },

  // ---- Reset ------------------------------------------------------------
  {
    code: "RESETCALL", name: "Reset Call", family: "Reset Call/Put", kind: "path",
    rule: "Win if exit is above both the entry spot and the reset spot.",
    assessment: "Uses the better of two levels for the buyer, so the probability depends on where the reset falls in the path.",
  },
  {
    code: "RESETPUT", name: "Reset Put", family: "Reset Call/Put", kind: "path",
    rule: "Win if exit is below both the entry spot and the reset spot.",
    assessment: "Symmetric counterpart. Path dependent through the reset level.",
  },

  // ---- Spreads ----------------------------------------------------------
  {
    code: "CALLSPREAD", name: "Call Spread", family: "Spreads", kind: "path",
    rule: "Win if exit is above the strike, with payout capped at a second barrier.",
    assessment: "A capped payoff between two barriers: part directional, part barrier-probability. Model dependent, and the cap limits the upside.",
  },
  {
    code: "PUTSPREAD", name: "Put Spread", family: "Spreads", kind: "path",
    rule: "Win if exit is below the strike, with payout capped at a lower second barrier.",
    assessment: "Mirror of the call spread. Same capped, model-priced structure.",
  },

  // ---- Lookbacks --------------------------------------------------------
  {
    code: "LBHIGH", name: "Lookback High", family: "Lookbacks", kind: "variable",
    rule: "Payout is a multiplier times the difference between the contract's highest and closing ticks.",
    assessment: "No fixed win or loss: you keep stake-times-multiplier of a price difference. Direction alone is not enough — you must be short at the high, which is a timing problem.",
  },
  {
    code: "LBLOW", name: "Lookback Low", family: "Lookbacks", kind: "variable",
    rule: "Payout is a multiplier times the difference between the closing and lowest ticks.",
    assessment: "You need the close to be far above the low you exit at. Same timing dependence as Lookback High.",
  },
  {
    code: "LBHIGHLOW", name: "Lookback High-Low", family: "Lookbacks", kind: "variable",
    rule: "Payout is a multiplier times the difference between the highest and lowest ticks.",
    assessment: "Pays on range regardless of direction, so it is a volatility bet. Volatility is fixed on these indices, which removes most of the uncertainty but also most of the opportunity.",
  },

  // ---- Accumulators -----------------------------------------------------
  {
    code: "ACCU", name: "Accumulator", family: "Accumulators", kind: "path",
    rule: "Stake grows by a chosen rate each tick that price stays inside the barrier; a breach ends the contract.",
    assessment: "Compounds a small edge per tick against a tail risk of losing the whole stake on one breach. The growth rate and barrier are priced so the expectation is negative; the structure hides this in the tails.",
  },

  // ---- Multipliers ------------------------------------------------------
  {
    code: "MULTUP", name: "Multiplier Up", family: "Multipliers", kind: "variable",
    rule: "Profit or loss is the multiplier times the move; loss is capped at the stake.",
    assessment: "Not a fixed-odds bet: the payout is proportional to distance. Deriv charges for the cap, so the expectancy is negative but the loss is bounded.",
  },
  {
    code: "MULTDOWN", name: "Multiplier Down", family: "Multipliers", kind: "variable",
    rule: "Mirror of Multiplier Up on the downside.",
    assessment: "Same structure and the same capped-loss, paid-for protection.",
  },

  // ---- Vanillas ---------------------------------------------------------
  {
    code: "VANILLALONGCALL", name: "Vanilla Call", family: "Vanillas", kind: "variable",
    rule: "Payout per point times the amount by which the final price exceeds the strike.",
    assessment: "A genuine option with a continuous payoff. Requires a view on distance moved, not just direction — which is a richer problem than the binary contracts above.",
  },
  {
    code: "VANILLALONGPUT", name: "Vanilla Put", family: "Vanillas", kind: "variable",
    rule: "Payout per point times the amount by which the strike exceeds the final price.",
    assessment: "Mirror of the vanilla call. Same distance-based structure.",
  },

  // ---- Turbos -----------------------------------------------------------
  {
    code: "TURBOSLONG", name: "Turbo Long", family: "Turbos", kind: "variable",
    rule: "Wins if price stays above a strike barrier that also stops you out; profit scales per point above it.",
    assessment: "Limited-risk directional bet with a live barrier. The strike is a stop as much as a reference, so the path between entry and expiry matters — a correct view can still be stopped out on the way.",
  },
  {
    code: "TURBOSSHORT", name: "Turbo Short", family: "Turbos", kind: "variable",
    rule: "Wins if price stays below a strike barrier that also stops you out; profit scales per point below it.",
    assessment: "Mirror of Turbo Long. Same barrier-as-stop structure, same path dependence.",
  },
];

export const CONTRACTS_BY_CODE = new Map(CONTRACTS.map((spec) => [spec.code, spec]));

/* ------------------------------------------------------------------ */
/* Probability and expectancy                                          */
/* ------------------------------------------------------------------ */

/**
 * True win probability for contracts where it can be stated in closed form.
 *
 * Returns null for path-dependent and variable contracts. Null is not "unknown,
 * assume 50%": those contracts genuinely require a volatility model, and
 * substituting a made-up number would be the same mistake as reading confidence
 * as probability.
 */
export function trueProbability(
  code: ContractCode,
  params: { barrier?: number; ticks?: number } = {},
): number | null {
  switch (code) {
    case "CALL":
    case "PUT":
    case "DIGITEVEN":
    case "DIGITODD":
    case "EXPIRYRANGE":
    case "EXPIRYMISS":
      // Symmetric comparisons, quoted as the DRIFTLESS BASELINE. That is the
      // honest closed-form answer for a contract whose payoff is a single
      // comparison, and it is what this catalogue needs: it compares Deriv's
      // own payout against a number Deriv did not supply. It is deliberately
      // not the Rise/Fall engine's number — `src/lib/analysis.ts` estimates
      // drift from the tape and will quote something other than 50% when the
      // tape carries one, then refuses to trade if that does not clear the
      // break-even. EXPIRYRANGE/EXPIRYMISS are only 50% at the boundaries
      // being placed symmetrically; the caller must supply the barrier
      // geometry, so this is an explicit approximation.
      return 0.5;

    case "CALLE":
    case "PUTE":
      // Ties now win. On a discrete tick grid a tie is not measure-zero; the
      // exact value needs the tick distribution. Slightly above 50% is the
      // honest statement, so return null rather than invent precision.
      return null;

    case "DIGITMATCH":
      return 0.1;
    case "DIGITDIFF":
      return 0.9;

    case "DIGITOVER": {
      const barrier = params.barrier;
      if (barrier === undefined || !Number.isInteger(barrier) || barrier < 0 || barrier > 8) return null;
      return (9 - barrier) / 10;
    }
    case "DIGITUNDER": {
      const barrier = params.barrier;
      if (barrier === undefined || !Number.isInteger(barrier) || barrier < 1 || barrier > 9) return null;
      return barrier / 10;
    }

    case "TICKHIGH":
    case "TICKLOW":
      // Each of the five ticks is exchangeable, so the maximum is uniform.
      return 0.2;

    case "RUNHIGH":
    case "RUNLOW": {
      const ticks = params.ticks;
      if (ticks === undefined || !Number.isInteger(ticks) || ticks < 1 || ticks > 10) return null;
      return 0.5 ** ticks;
    }

    case "HIGHER":
    case "LOWER":
      // A single comparison, but against a barrier the caller chose rather than
      // the entry spot, so the probability is not 50% unless the barrier sits
      // on spot. Without the spot next to the barrier there is no honest number.
      return null;

    default:
      // Touch, range, reset, spread, lookback, accumulator, multiplier, vanilla,
      // turbos: each requires a model of the whole path.
      return null;
  }
}

/**
 * Expected value per unit staked.
 *
 * `p` is the win probability, `payout` the profit rate on a win (0.92 for
 * "+92%"). A loss costs the full stake. Zero is fair; anything negative is a bet
 * you lose slowly.
 */
export function expectedValue(p: number, payout: number): number {
  return p * payout - (1 - p);
}

/** Break-even win rate for a payout rate: the p that makes EV exactly zero. */
export function breakEvenFor(payout: number): number {
  if (!Number.isFinite(payout) || payout <= 0) return 1;
  return 1 / (1 + payout);
}

/**
 * The house margin, in units of stake per trade, for a contract whose true
 * probability is known and whose payout has been quoted.
 *
 * Positive means the house wins by that much per unit staked; the trader's
 * expected result is the negative of it.
 */
export function houseEdge(p: number, payout: number): number {
  return -expectedValue(p, payout);
}
