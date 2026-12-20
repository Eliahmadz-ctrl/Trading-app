/**
 * Strategy registry.
 *
 * The desk started as a single Rise/Fall engine with everything stacked on one
 * page. That works while there is one strategy and stops working the moment
 * there are two: a second strategy needs its own entry point, its own evidence,
 * and its own statement of what it is betting on.
 *
 * This registry is the list the navigation and the strategy picker both read.
 * Adding a strategy means adding an entry here and a page under /strategies —
 * not editing the header, the console, and the docs in three different places.
 *
 * `status` is deliberate and load-bearing:
 *
 *   live     — shipped, has its own page, evidence is being recorded
 *   research — analysis exists but the economics are not established enough to
 *              trade, so it is listed as a study rather than an option
 *
 * The distinction exists so "we support five strategies" can never quietly mean
 * "five ideas, none of which has a proven edge".
 */

export type StrategyId = "rise-fall" | "touch" | "contracts" | "over-under";

export type Strategy = {
  id: StrategyId;
  name: string;
  shortName: string;
  /** One line: what the strategy actually bets on. */
  premise: string;
  /** The contract families it trades, in Deriv's terms. */
  contracts: string[];
  /** What decides the bet. Deliberately not "indicators" for every strategy. */
  driver: "direction" | "volatility" | "pricing" | "digits";
  href: string;
  status: "live" | "research";
  /** The honest one-liner about whether an edge is established. */
  evidence: string;
};

export const STRATEGIES: Strategy[] = [
  {
    id: "rise-fall",
    name: "Rise / Fall",
    shortName: "Rise/Fall",
    premise: "Bet on whether the exit tick is above or below the entry tick.",
    contracts: ["CALL", "PUT"],
    driver: "direction",
    href: "/dashboard",
    status: "live",
    evidence:
      "Every decision is priced from measured volatility and drift: the probability that the exit tick lands on the "
      + "winning side is compared against the break-even the payout implies, and the trade is refused unless it "
      + "clears that by a margin. The confluence score shown on the dashboard is a diagnostic and opens nothing.",
  },
  {
    id: "touch",
    name: "Touch / No Touch",
    shortName: "Touch",
    premise:
      "Bet on whether price reaches a barrier before expiry — a volatility question, not a direction one.",
    contracts: ["ONETOUCH", "NOTOUCH"],
    driver: "volatility",
    href: "/strategies/touch",
    status: "live",
    evidence:
      "Runs as a desk with its own engine, rails and ledger. Priced from measured per-tick volatility via the reflection principle; the model is optimistic on Touch because Deriv samples ticks and a breach between samples is missed, so clearance is a hypothesis until the ledger's interval beats break-even.",
  },
  {
    id: "contracts",
    name: "Contract catalogue",
    shortName: "Contracts",
    premise:
      "Every Deriv option, priced against the probability it actually wins, so the venue's margin is visible per contract.",
    contracts: ["all"],
    driver: "pricing",
    href: "/strategies/contracts",
    status: "live",
    evidence:
      "Closed-form probabilities for 36 contract types, quoted live. Every priced contract to date is negative expectancy; the catalogue's value is showing which are least bad and why.",
  },
  {
    id: "over-under",
    name: "Over / Under",
    shortName: "Over/Under",
    premise:
      "Bet on whether the last digit of the exit tick lands above or below a barrier you choose.",
    contracts: ["DIGITOVER", "DIGITUNDER"],
    driver: "digits",
    href: "/strategies/over-under",
    status: "live",
    evidence:
      "The digit distribution is measured from the live tape rather than assumed uniform, and the trade is "
      + "refused unless the measured probability of clearing the barrier beats the break-even the payout "
      + "implies by a margin. Whether those digits are actually biased enough to clear Deriv's own price is "
      + "an empirical question this desk has not yet answered — the ledger is the test, and it is empty.",
  },
];

export const STRATEGY_BY_ID = new Map(STRATEGIES.map((strategy) => [strategy.id, strategy]));

/** The strategy a path belongs to, for highlighting the nav on nested routes. */
export function strategyForPath(pathname: string): Strategy | undefined {
  if (pathname.startsWith("/strategies/touch")) return STRATEGY_BY_ID.get("touch");
  if (pathname.startsWith("/strategies/over-under")) return STRATEGY_BY_ID.get("over-under");
  if (pathname.startsWith("/strategies/contracts")) return STRATEGY_BY_ID.get("contracts");
  if (pathname.startsWith("/dashboard")) return STRATEGY_BY_ID.get("rise-fall");
  return undefined;
}
