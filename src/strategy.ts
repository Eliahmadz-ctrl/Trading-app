export type Direction = 'RISE' | 'FALL' | 'WAIT';
export type Signal = {
  direction: Direction;
  reason: string;
  fast: number | null;
  slow: number | null;
  rsi: number | null;
  timestamp: number;
};

const ema = (values: number[], period: number): number[] => {
  if (values.length < period) return [];
  const alpha = 2 / (period + 1);
  const result = [values.slice(0, period).reduce((sum, value) => sum + value, 0) / period];
  for (const value of values.slice(period)) result.push(value * alpha + result[result.length - 1] * (1 - alpha));
  return result;
};

const rsi = (values: number[], period = 14): number | null => {
  if (values.length <= period) return null;
  const changes = values.slice(1).map((value, index) => value - values[index]);
  const recent = changes.slice(-period);
  const gains = recent.reduce((total, change) => total + Math.max(change, 0), 0) / period;
  const losses = recent.reduce((total, change) => total + Math.max(-change, 0), 0) / period;
  if (losses === 0) return gains === 0 ? 50 : 100;
  return 100 - 100 / (1 + gains / losses);
};

/**
 * Research-only baseline: 9/21 EMA direction + a fresh reclaim of the fast EMA
 * after a small pullback. RSI is a guardrail, not a predictive probability.
 * This intentionally returns WAIT without a recent trigger.
 */
export function getSignal(values: number[], timestamp = Date.now()): Signal {
  if (values.length < 40) {
    return { direction: 'WAIT', reason: 'Collecting enough ticks for the baseline filters.', fast: null, slow: null, rsi: null, timestamp };
  }
  const fastValues = ema(values, 9);
  const slowValues = ema(values, 21);
  const fast = fastValues.at(-1) ?? null;
  const slow = slowValues.at(-1) ?? null;
  const previousFast = fastValues.at(-2) ?? null;
  const current = values.at(-1)!;
  const previous = values.at(-2)!;
  const momentum = rsi(values);
  if (fast === null || slow === null || previousFast === null || momentum === null) {
    return { direction: 'WAIT', reason: 'Insufficient market history.', fast, slow, rsi: momentum, timestamp };
  }
  const bullish = fast > slow && previous <= previousFast && current > fast && momentum >= 45 && momentum <= 68;
  const bearish = fast < slow && previous >= previousFast && current < fast && momentum >= 32 && momentum <= 55;
  if (bullish) return { direction: 'RISE', reason: 'Uptrend filter with a fresh fast-EMA reclaim; RSI is within the test band.', fast, slow, rsi: momentum, timestamp };
  if (bearish) return { direction: 'FALL', reason: 'Downtrend filter with a fresh fast-EMA rejection; RSI is within the test band.', fast, slow, rsi: momentum, timestamp };
  return { direction: 'WAIT', reason: 'No fresh, fully aligned setup. Do not force a trade.', fast, slow, rsi: momentum, timestamp };
}
