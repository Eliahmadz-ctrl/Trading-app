/**
 * Expectancy ledger — measuring edge instead of assuming it.
 *
 * On Deriv's volatility indices each tick is an independent draw from a
 * cryptographically secure generator. Deriv's own documentation says technical
 * indicators are not well suited to them and that "any noticeable historical
 * patterns are purely coincidental". So a Rise/Fall contract wins with
 * probability ~50% regardless of what any indicator stack says.
 *
 * Every contract still pays less than even money. At a 0.92 payout a win returns
 * 0.92 of the stake, so the break-even win rate is
 *
 *     p* = 1 / (1 + r)
 *
 * which is 52.08% at r = 0.92 and 51.28% at r = 0.95. Winning half the time is
 * therefore losing: the gap between 50% and p* is the house margin.
 *
 * Nothing in this file can create an edge. What it can do is stop the app from
 * claiming one it does not have. Every bucket reports the observed win rate with
 * a Wilson score interval and compares the *lower* bound against break-even:
 * only a sample whose worst plausible case still clears p* is evidence of edge.
 *
 * Wilson is used rather than the normal approximation because win rates near 50%
 * with small samples are exactly where the naive interval misbehaves, and because
 * it never leaves [0, 1].
 */

/** Samples below this cannot evidence edge, whatever the win rate says. */
export const MIN_EVIDENCE_SAMPLE = 100;

/** z for a two-sided 95% interval. */
const Z_95 = 1.96;

export type Interval = { low: number; high: number };

/**
 * Wilson score interval for a binomial proportion.
 *
 * Returns a degenerate interval for n = 0 rather than NaN: an empty bucket has no
 * information, and `low = 0` correctly fails to clear any break-even threshold.
 */
export function wilsonInterval(wins: number, n: number, z = Z_95): Interval {
  if (n <= 0) return { low: 0, high: 1 };
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    low: Math.max(0, centre - margin),
    high: Math.min(1, centre + margin),
  };
}

/**
 * Win rate needed to break even at a given payout rate.
 *
 * `r` is the profit as a fraction of stake (Deriv returns payout of 1.92 on a
 * 1.00 stake, so r = 0.92). Falls back to 0.5 only if r is nonsense, which makes
 * an unknown payout look maximally demanding rather than flattering.
 */
export function breakEvenWinRate(r: number): number {
  if (!Number.isFinite(r) || r <= 0) return 1;
  return 1 / (1 + r);
}

export type LedgerTrade = {
  symbol: string;
  contractType: string;
  duration: number;
  durationUnit: string;
  stake: number;
  payout: number | null;
  profit: number | null;
  status: string;
  mode: string;
};

export type LedgerVerdict =
  /** Fewer than MIN_EVIDENCE_SAMPLE settled trades: nothing can be claimed. */
  | "insufficient"
  /** Even the pessimistic end of the interval beats break-even. */
  | "edge"
  /** Even the optimistic end of the interval loses to break-even. */
  | "negative"
  /** Interval straddles break-even: the sample cannot separate the two. */
  | "inconclusive";

export type LedgerBucket = {
  key: string;
  symbol: string;
  contractType: string;
  duration: number;
  durationUnit: string;
  settled: number;
  wins: number;
  losses: number;
  /** Trades that never executed (rejected, unreachable, errored). */
  failed: number;
  winRate: number;
  /** 95% Wilson interval on the win rate. */
  interval: Interval;
  /** Mean realised payout rate across winning trades. */
  payoutRate: number;
  breakEven: number;
  /** winRate - breakEven. Positive is not the same as proven. */
  gap: number;
  /** Modes this bucket was traded in, so funded and paper evidence stay separable. */
  modes: string[];
  netPnl: number;
  verdict: LedgerVerdict;
  /** One sentence a human can act on. */
  summary: string;
};

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

/**
 * Mean realised payout across winners.
 *
 * Computed from settled trades rather than a configured constant: the advertised
 * rate is not what a trade actually paid, and applying an advertised maximum to a
 * whole history overstates the payout — which understates break-even and flatters
 * every result in the ledger.
 */
function realisedPayoutRate(trades: LedgerTrade[]): number {
  const winners = trades.filter((t) => t.status === "won" && t.stake > 0 && t.payout != null);
  if (winners.length === 0) return 0;
  const rates = winners.map((t) => (Number(t.payout) - t.stake) / t.stake).filter((r) => Number.isFinite(r) && r > 0);
  if (rates.length === 0) return 0;
  return rates.reduce((sum, r) => sum + r, 0) / rates.length;
}

function verdictFor(settled: number, interval: Interval, breakEven: number): LedgerVerdict {
  if (settled < MIN_EVIDENCE_SAMPLE) return "insufficient";
  if (interval.low > breakEven) return "edge";
  if (interval.high < breakEven) return "negative";
  return "inconclusive";
}

function summarise(settled: number, wins: number, interval: Interval, breakEven: number, verdict: LedgerVerdict): string {
  const needed = `needs ${pct(breakEven)} to break even`;
  switch (verdict) {
    case "insufficient":
      return `${settled} settled trade${settled === 1 ? "" : "s"} — too few to conclude anything. ${needed}; ${MIN_EVIDENCE_SAMPLE} needed before this bucket can claim an edge.`;
    case "edge":
      return `Even the pessimistic end of the interval (${pct(interval.low)}) clears break-even (${pct(breakEven)}). This bucket has shown a real edge on this sample.`;
    case "negative":
      return `Even the optimistic end (${pct(interval.high)}) sits below break-even (${pct(breakEven)}). Trading this bucket at this payout loses money on average.`;
    default:
      return `Interval ${pct(interval.low)}–${pct(interval.high)} straddles break-even (${pct(breakEven)}). The sample cannot separate edge from noise.`;
  }
}

/**
 * Group settled and failed trades into (symbol, contract type, duration) buckets.
 *
 * Duration is part of the key because it changes the payout, and payout is the one
 * input a trader controls. Mixing durations would average different break-evens
 * into one meaningless threshold.
 */
export function buildLedger(trades: LedgerTrade[]): LedgerBucket[] {
  const groups = new Map<string, LedgerTrade[]>();

  for (const trade of trades) {
    const key = `${trade.symbol}|${trade.contractType}|${trade.duration}${trade.durationUnit}`;
    const list = groups.get(key);
    if (list) list.push(trade);
    else groups.set(key, [trade]);
  }

  const buckets: LedgerBucket[] = [];

  for (const [key, group] of groups) {
    const settledTrades = group.filter((t) => t.status === "won" || t.status === "lost");
    const failed = group.filter((t) => t.status === "failed").length;
    const wins = settledTrades.filter((t) => t.status === "won").length;
    const losses = settledTrades.filter((t) => t.status === "lost").length;
    const settled = wins + losses;

    // A bucket with no settled trades still appears: the failures are information,
    // and hiding the bucket would make an all-failing strategy look like no strategy.
    const winRate = settled > 0 ? wins / settled : 0;
    const interval = wilsonInterval(wins, settled);
    const payoutRate = realisedPayoutRate(settledTrades);
    const breakEven = breakEvenWinRate(payoutRate);
    const verdict = verdictFor(settled, interval, breakEven);
    const first = group[0];
    const netPnl = settledTrades.reduce((sum, t) => sum + (Number(t.profit) || 0), 0);

    buckets.push({
      key,
      symbol: first.symbol,
      contractType: first.contractType,
      duration: first.duration,
      durationUnit: first.durationUnit,
      settled,
      wins,
      losses,
      failed,
      winRate,
      interval,
      payoutRate,
      breakEven,
      gap: winRate - breakEven,
      modes: Array.from(new Set(group.map((t) => t.mode))).sort(),
      netPnl,
      verdict,
      summary: summarise(settled, wins, interval, breakEven, verdict),
    });
  }

  // Most-settled first: the bucket with the most evidence is the one to read.
  return buckets.sort((a, b) => b.settled - a.settled || b.failed - a.failed);
}

/**
 * Does any bucket justify funded execution?
 *
 * Deliberately strict: a single proven bucket is enough to allow the pair it
 * covers, and nothing else. The caller decides what to do with it; this returns
 * the evidence, not a permission slip.
 */
export function bucketsWithEdge(buckets: LedgerBucket[]): LedgerBucket[] {
  return buckets.filter((b) => b.verdict === "edge");
}
