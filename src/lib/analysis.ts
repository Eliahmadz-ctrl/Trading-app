/**
 * Decision engine for Deriv Rise/Fall contracts.
 *
 * The TRADE DECISION uses the same machinery as the Touch desk
 * (`src/lib/touch.ts`), because that is the only machinery in this codebase
 * that has been checked against a break-even:
 *
 *   1. `estimateVolatility` — how far price actually moves, per second.
 *   2. `estimateDrift`      — which way it is being carried, shrunk toward zero
 *                             in proportion to how far the estimate stands out
 *                             from its own noise.
 *   3. `normalCdf`          — the probability that the exit tick lands on the
 *                             winning side of the entry tick.
 *   4. break-even = 1 / (1 + payoutRate), and a refusal unless the modelled
 *      probability clears it by `minClearance`.
 *
 * A Rise/Fall contract settles on the TERMINAL value — exit spot against entry
 * spot — so the probability is `Φ(drift·√T / vol)`, not a first-passage
 * formula. Touch needs first-passage because a barrier can be touched and then
 * abandoned; Rise/Fall does not care what the path did, only where it ended.
 * The shape of the decision (measure, model, compare to break-even, refuse)
 * is identical; only the payoff being modelled differs.
 *
 * The confluence score, its six filters, the regime and the indicator block are
 * all still computed and still displayed — as DIAGNOSTICS. They no longer open
 * a trade. A confluence score is not a win probability, and gating on one is
 * how a desk ends up trading a number that was never compared to anything.
 *
 * Every number this module produces is a model output, not a measurement of
 * edge. On a driftless walk `Φ(0) = 50%`, which is below the ~51.3% break-even
 * of a 95% payout, so the honest model REFUSES to trade most of the time. That
 * is the correct answer, not a bug to be tuned away.
 */

import { estimateDrift, estimateVolatility, normalCdf } from "./touch";

export type Tick = { epoch: number; quote: number };
export type Side = "RISE" | "FALL" | "NO_TRADE";

export type IndicatorCheck = {
  key: string;
  label: string;
  weight: number;
  passed: boolean;
  bias: number; // -1 (fall) .. +1 (rise)
  value: string;
  detail: string;
};

export type Analysis = {
  symbol: string;
  displayName: string;
  price: number;
  updatedAt: number;
  tickEpoch: number;
  side: Side;
  /**
   * The side the TRADE MODEL prefers. When `actionable` is true this is always
   * the model's side, never the confluence bias — confluence may only ever
   * influence this value when there is no model to speak of, and in that case
   * `actionable` is false.
   */
  actionSide: "RISE" | "FALL";
  /** Confluence score, 12–97. DIAGNOSTIC: rendered, never a gate. */
  confidence: number;
  biasScore: number;
  actionable: boolean;
  /** Modelled P(actionSide wins), as a probability 0–1. Null when unmodellable. */
  modelledProbability: number | null;
  /** `modelledProbability` − 1/(1+payoutRate), in probability points 0–1. */
  modelClearance: number | null;
  /** Per-second log drift the model used, after significance shrinkage. */
  driftPerSecond: number | null;
  /** t-statistic of the raw drift estimate. |t| < ~2 means the drift is noise. */
  driftSignificance: number | null;
  /**
   * Standard error of `driftPerSecond` — how far the drift estimate itself
   * wobbles. The horizon divides by it, so a contract longer than the tape can
   * support stops gaining confidence instead of running away towards 100%.
   */
  driftStandardError: number | null;
  /** Per-second log volatility the model used. */
  volPerSecond: number | null;
  /** Contract length in seconds — the horizon the probability was computed over. */
  horizonSeconds: number;
  regime: "trending" | "ranging" | "volatile";
  checks: IndicatorCheck[];
  indicators: {
    emaFast: number;
    emaSlow: number;
    emaTrend: number;
    rsi: number;
    atr: number;
    atrPct: number;
    stdDevPct: number;
    bbUpper: number;
    bbLower: number;
    bbMid: number;
    bbPosition: number;
    momentumPct: number;
    tickRun: number;
    trendStrength: number;
    volatilityState: string;
    relativeVol: number;
    changePct: number;
  };
  summary: string;
  suggestedDuration: number;
  payoutRate: number;
  breakEvenWinRate: number;
  ticks: Tick[];
};

export type EngineOptions = {
  symbol: string;
  /**
   * Minimum modelled clearance over the quoted break-even, as a probability
   * (0.03 = three points). This is the gate — the same rail the Touch desk
   * runs. It replaced the old confidence threshold, which compared a confluence
   * score to a number that was never measured against the payout.
   */
  minClearance: number;
  duration: number;
  /** How `duration` is read: `t` ticks (default), `s` seconds, `m` minutes. */
  durationUnit?: string;
  payoutRate: number;
  strategy?: string;
};

/** Everything the desk needs to know about one tradable instrument. */
export type MarketMeta = {
  name: string;
  short: string;
  /**
   * Seconds between ticks. Drives the model horizon (`√T` sits inside
   * `Φ(drift·√T/vol)`), so it has to match the symbol being traded.
   * Deriv's `active_symbols` does not report it — see `tickSecondsFor`.
   */
  tickSeconds: number;
  /** Reference spot level. Display only; Deriv's live quote is authoritative. */
  base?: number;
  /** Deriv's `market` / `subgroup` once discovery has run, for grouping. */
  market?: string;
  subgroup?: string;
  pipSize?: number;
  /**
   * `bundled` — shipped with the app, works with no network.
   * `live`    — came from Deriv's `active_symbols` at runtime.
   */
  source?: "bundled" | "live";
};

/**
 * Every synthetic index the desk can trade.
 *
 * This is the **bundled fallback**, not the authoritative list. It exists so
 * the app still works offline, in tests, and before the first discovery call
 * returns. At runtime `discoverSynthetics()` asks Deriv for `active_symbols`,
 * filters it to the synthetic market and calls `setInstruments`, which
 * replaces this wholesale — so anything Deriv adds and this block is missing
 * still reaches the desk.
 *
 * Entries are deliberately limited to symbols that can be defended from
 * Deriv's own documentation rather than recalled: a wrong symbol here would
 * retry forever against a gateway that does not know it. Nothing outside this
 * block hardcodes a symbol; `SYMBOLS` and every consumer read from here.
 */
export const MARKETS: Record<string, MarketMeta> = {
  // Volatility indices — 2-second cadence.
  R_10: { name: "Volatility 10 Index", short: "V10", tickSeconds: 2, base: 6400, source: "bundled" },
  R_25: { name: "Volatility 25 Index", short: "V25", tickSeconds: 2, base: 2700, source: "bundled" },
  R_50: { name: "Volatility 50 Index", short: "V50", tickSeconds: 2, base: 280, source: "bundled" },
  R_75: { name: "Volatility 75 Index", short: "V75", tickSeconds: 2, base: 95000, source: "bundled" },
  R_100: { name: "Volatility 100 Index", short: "V100", tickSeconds: 2, base: 1600, source: "bundled" },

  // Volatility indices — 1-second cadence.
  "1HZ10V": { name: "Volatility 10 (1s) Index", short: "V10(1s)", tickSeconds: 1, base: 9200, source: "bundled" },
  "1HZ25V": { name: "Volatility 25 (1s) Index", short: "V25(1s)", tickSeconds: 1, base: 4100, source: "bundled" },
  "1HZ50V": { name: "Volatility 50 (1s) Index", short: "V50(1s)", tickSeconds: 1, base: 340, source: "bundled" },
  "1HZ75V": { name: "Volatility 75 (1s) Index", short: "V75(1s)", tickSeconds: 1, base: 12000, source: "bundled" },
  "1HZ100V": { name: "Volatility 100 (1s) Index", short: "V100(1s)", tickSeconds: 1, base: 580, source: "bundled" },

  // Range Break indices. These two are named in Deriv's own `proposal` schema
  // alongside R_10…R_100 as symbols whose tick-trade price is constant, which
  // is why they share the 2-second cadence rather than being guessed at.
  RDBULL: { name: "Range Break Bull Index", short: "RB Bull", tickSeconds: 2, source: "bundled" },
  RDBEAR: { name: "Range Break Bear Index", short: "RB Bear", tickSeconds: 2, source: "bundled" },

  // Crash / Boom indices — 2-second cadence with a periodic spike.
  //
  // Deriv's family runs 50 / 99 / 100 / 150 / 200 / 300 / 500 / 600 / 900 /
  // 1000, and the API code does not follow a pattern you can apply to the
  // number: the older 300 / 500 / 1000 (and 150) carry an `N`, while 50, 99,
  // 100 and 200 do not. Every code below is the one Deriv's own
  // `active_symbols` reports rather than a suffix guessed from the rest.
  // 600 and 900 are deliberately absent — their codes could not be confirmed
  // from here — and `discoverSynthetics()` adds them at runtime once Deriv
  // answers, which is also what keeps this list honest if a code changes.
  CRASH50: { name: "Crash 50 Index", short: "Crash 50", tickSeconds: 2, source: "bundled" },
  CRASH99: { name: "Crash 99 Index", short: "Crash 99", tickSeconds: 2, source: "bundled" },
  CRASH100: { name: "Crash 100 Index", short: "Crash 100", tickSeconds: 2, source: "bundled" },
  CRASH150N: { name: "Crash 150 Index", short: "Crash 150", tickSeconds: 2, source: "bundled" },
  CRASH200: { name: "Crash 200 Index", short: "Crash 200", tickSeconds: 2, source: "bundled" },
  CRASH300N: { name: "Crash 300 Index", short: "Crash 300", tickSeconds: 2, source: "bundled" },
  CRASH500N: { name: "Crash 500 Index", short: "Crash 500", tickSeconds: 2, source: "bundled" },
  CRASH1000N: { name: "Crash 1000 Index", short: "Crash 1000", tickSeconds: 2, source: "bundled" },
  BOOM50: { name: "Boom 50 Index", short: "Boom 50", tickSeconds: 2, source: "bundled" },
  BOOM99: { name: "Boom 99 Index", short: "Boom 99", tickSeconds: 2, source: "bundled" },
  BOOM100: { name: "Boom 100 Index", short: "Boom 100", tickSeconds: 2, source: "bundled" },
  BOOM150N: { name: "Boom 150 Index", short: "Boom 150", tickSeconds: 2, source: "bundled" },
  BOOM200: { name: "Boom 200 Index", short: "Boom 200", tickSeconds: 2, source: "bundled" },
  BOOM300N: { name: "Boom 300 Index", short: "Boom 300", tickSeconds: 2, source: "bundled" },
  BOOM500N: { name: "Boom 500 Index", short: "Boom 500", tickSeconds: 2, source: "bundled" },
  BOOM1000N: { name: "Boom 1000 Index", short: "Boom 1000", tickSeconds: 2, source: "bundled" },

  // Step and Jump indices.
  STEPSPD: { name: "Step Index", short: "Step", tickSeconds: 2, source: "bundled" },
  JD10: { name: "Jump 10 Index", short: "Jump 10", tickSeconds: 2, source: "bundled" },
  JD25: { name: "Jump 25 Index", short: "Jump 25", tickSeconds: 2, source: "bundled" },
  JD50: { name: "Jump 50 Index", short: "Jump 50", tickSeconds: 2, source: "bundled" },
  JD75: { name: "Jump 75 Index", short: "Jump 75", tickSeconds: 2, source: "bundled" },
  JD100: { name: "Jump 100 Index", short: "Jump 100", tickSeconds: 2, source: "bundled" },
};

/**
 * The live instrument list, in `MARKETS` order.
 *
 * Mutated **in place** by `setInstruments` rather than reassigned: every
 * caller holds a reference and reads it with `SYMBOLS.includes(...)`, so
 * rebinding the const would leave them validating against a stale snapshot.
 */
export const SYMBOLS: string[] = Object.keys(MARKETS);

/**
 * Swap in a discovered instrument set, keeping whatever the bundled entry
 * already knew about a symbol it has in common.
 *
 * Live discovery cannot supply `tickSeconds` (Deriv does not report it), so
 * the bundled cadence is carried across for known symbols and only genuinely
 * new symbols fall back to the measured tape.
 */
export function setInstruments(next: Record<string, MarketMeta>): void {
  const previous: Record<string, MarketMeta> = { ...MARKETS };
  for (const key of Object.keys(MARKETS)) delete MARKETS[key];
  for (const [symbol, meta] of Object.entries(next)) {
    MARKETS[symbol] = { ...previous[symbol], ...meta };
  }
  SYMBOLS.length = 0;
  SYMBOLS.push(...Object.keys(MARKETS));
}

export function displayNameFor(symbol: string): string {
  return MARKETS[symbol]?.name ?? symbol;
}

/**
 * Seconds between ticks for `symbol`.
 *
 * Bundled entries ship with a documented cadence and are trusted outright, so
 * behaviour on the original ten symbols is unchanged. A symbol Deriv added at
 * runtime has none — `active_symbols` does not report tick spacing — so when
 * the tape has already been measured, that spacing wins over a default.
 */
export function tickSecondsFor(symbol: string, measuredTickSeconds?: number): number {
  const meta = MARKETS[symbol];
  if (meta?.source === "bundled" && meta.tickSeconds > 0) return meta.tickSeconds;
  if (measuredTickSeconds && measuredTickSeconds > 0) return measuredTickSeconds;
  return meta?.tickSeconds ?? 2;
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** A probability as a percentage: `0.5428` → `"54.28%"`. */
function formatProbability(p: number): string {
  return `${(p * 100).toFixed(2)}%`;
}

/** Clearance in percentage points, always signed: `0.0305` → `"+3.05 pts"`. */
function formatPoints(p: number): string {
  return `${p >= 0 ? "+" : ""}${(p * 100).toFixed(2)} pts`;
}

/**
 * Contract length in seconds.
 *
 * Rise/Fall settles after `duration` ticks by default, and a tick is 2 seconds
 * on the R_* symbols but 1 second on the 1HZ* ones, so the horizon has to come
 * from the symbol rather than from `duration` alone. Getting this wrong moves
 * every probability in the model: `√T` is inside `Φ(drift·√T / vol)`.
 */
/** Seconds in one unit of Deriv's `duration_unit`. Tick spacing is symbol-specific. */
const SECONDS_PER_UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

/**
 * Contract length in seconds.
 *
 * Deriv takes a quantity and a unit — ticks, seconds, minutes, hours or days —
 * and all five have to be read, not just the two that used to be reachable from
 * the form. A tick is 2 seconds on the R_* symbols and 1 second on the 1HZ* ones,
 * so the tick branch has to come from the symbol rather than from `duration`
 * alone. Getting any of this wrong moves every probability in the model: `√T`
 * sits inside `Φ(drift·√T / vol)`.
 */
function horizonSecondsFor(
  options: { duration?: number; durationUnit?: string; symbol: string },
  measuredTickSeconds?: number,
): number {
  const duration = options.duration ?? 5;
  const unit = options.durationUnit ?? "t";
  if (unit === "t") return duration * tickSecondsFor(options.symbol, measuredTickSeconds);
  const perUnit = SECONDS_PER_UNIT[unit];
  if (perUnit !== undefined) return duration * perUnit;
  // Unrecognised unit → ticks, the model's documented default.
  return duration * tickSecondsFor(options.symbol, measuredTickSeconds);
}

/**
 * Why the engine declined.
 *
 * The gate is a single comparison — modelled probability against the break-even
 * the payout implies — so the refusal has to name both numbers and the margin
 * that fell short. A refusal that blames a filter instead sends the operator to
 * tune a setting that is not in the path; this one used to read "confidence 91%
 * below the 68% gate" while the real cause was a neutral-zone hold.
 */
function abstainReason(input: {
  volMeasured: boolean;
  volPerSecond: number | null;
  horizonSeconds: number;
  modelledProbability: number | null;
  modelClearance: number | null;
  breakEvenProbability: number;
  minClearance: number;
}): string {
  if (!input.volMeasured) return "fewer than 31 ticks, so volatility and drift cannot be measured";
  if (!(input.horizonSeconds > 0)) return "the configured duration is not a usable contract horizon";
  if (input.volPerSecond === null || !(input.volPerSecond > 0)) {
    return "the tape measured no volatility, so there is no distribution to model";
  }
  if (input.modelledProbability === null || input.modelClearance === null) {
    return "the probability model produced no answer for this tape";
  }
  return `modelled ${formatProbability(input.modelledProbability)} against a ${formatProbability(
    input.breakEvenProbability,
  )} break-even is ${formatPoints(input.modelClearance)}, short of the ${formatPoints(input.minClearance)} gate`;
}

export function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i += 1) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

export function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let current = values[0] ?? 0;
  for (let i = 0; i < values.length; i += 1) {
    current = i === 0 ? values[0] : values[i] * k + current * (1 - k);
    out.push(current);
  }
  return out;
}

export function rsi(values: number[], period = 14): number {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

export function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, value) => acc + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export function atr(values: number[], period = 14): number {
  if (values.length < 2) return 0;
  const ranges: number[] = [];
  for (let i = Math.max(1, values.length - period); i < values.length; i += 1) {
    ranges.push(Math.abs(values[i] - values[i - 1]));
  }
  return ranges.reduce((a, b) => a + b, 0) / ranges.length;
}

function lastRun(values: number[]): number {
  let run = 0;
  for (let i = values.length - 1; i > 0; i -= 1) {
    const dir = Math.sign(values[i] - values[i - 1]);
    if (dir === 0) break;
    if (run === 0) run = dir;
    else if (Math.sign(run) === dir) run += dir;
    else break;
  }
  return run;
}

export function analyzeTicks(ticks: Tick[], options: Omit<EngineOptions, "duration"> & { duration?: number }): Analysis {
  const clean = ticks.filter((t) => Number.isFinite(t.quote)).sort((a, b) => a.epoch - b.epoch);
  const quotes = clean.map((t) => t.quote);
  const price = quotes[quotes.length - 1] ?? 0;
  const emaFast = ema(quotes.slice(-40), 9);
  const emaSlow = ema(quotes.slice(-80), 21);
  const emaTrend = ema(quotes.slice(-160), 55);
  const rsiValue = rsi(quotes.slice(-120), 14);
  const atrValue = atr(quotes.slice(-60), 14);
  const window20 = quotes.slice(-20);
  const bbMid = window20.reduce((a, b) => a + b, 0) / Math.max(1, window20.length);
  const bbSd = standardDeviation(window20);
  const bbUpper = bbMid + bbSd * 2;
  const bbLower = bbMid - bbSd * 2;
  const bbPosition = bbSd === 0 ? 0.5 : (price - bbLower) / (bbUpper - bbLower);
  const lookback = Math.min(10, quotes.length - 1);
  const past = quotes[quotes.length - 1 - lookback] ?? price;
  const momentumPct = past === 0 ? 0 : ((price - past) / past) * 100;
  const tickRun = lastRun(quotes.slice(-16));
  const atrPct = price === 0 ? 0 : (atrValue / price) * 100;
  const stdDevPct = bbMid === 0 ? 0 : (bbSd / bbMid) * 100;
  const trendStrength = atrValue === 0 ? 0 : Math.abs(emaFast - emaSlow) / atrValue;
  const changePct = quotes.length > 1 && quotes[0] !== 0 ? ((price - quotes[0]) / quotes[0]) * 100 : 0;

  // Volatility is normalised against this market's own recent movement so the
  // same rules work on V10 (tiny ticks) and V100 (large ticks).
  const moveWindow = quotes.slice(-100);
  let moveSum = 0;
  for (let i = 1; i < moveWindow.length; i += 1) {
    if (moveWindow[i - 1] === 0) continue;
    moveSum += Math.abs(moveWindow[i] - moveWindow[i - 1]) / moveWindow[i - 1];
  }
  const avgMovePct = moveWindow.length > 1 ? (moveSum / (moveWindow.length - 1)) * 100 : atrPct;
  const relativeVol = avgMovePct > 0 ? atrPct / avgMovePct : 1;

  const regime: Analysis["regime"] =
    relativeVol > 2.4 ? "volatile" : trendStrength > 0.55 ? "trending" : "ranging";
  const volatilityState =
    relativeVol < 0.55 ? "compressed" : relativeVol > 2.4 ? "expanded" : "normal";

  const checks: IndicatorCheck[] = [];

  const trendUp = emaFast > emaSlow && emaSlow >= emaTrend * 0.999;
  const trendDown = emaFast < emaSlow && emaSlow <= emaTrend * 1.001;
  checks.push({
    key: "ema",
    label: "EMA 9 / 21 / 55 stack",
    weight: 25,
    passed: trendUp || trendDown,
    bias: trendUp ? 1 : trendDown ? -1 : 0,
    value: `${trendUp ? "bull" : trendDown ? "bear" : "flat"}`,
    detail: `Fast ${round(emaFast, 2)} · slow ${round(emaSlow, 2)} · trend ${round(emaTrend, 2)}`,
  });

  const momentumSide = momentumPct > 0 ? 1 : momentumPct < 0 ? -1 : 0;
  const momentumEnough = Math.abs(momentumPct) > Math.max(0.008, atrPct * 0.25);
  checks.push({
    key: "momentum",
    label: "10-tick momentum",
    weight: 20,
    passed: momentumEnough,
    bias: momentumSide * Math.min(1, Math.abs(momentumPct) / 0.08),
    value: `${momentumPct > 0 ? "+" : ""}${round(momentumPct, 4)}%`,
    detail: "Directional thrust must exceed a quarter of average true range",
  });

  const rsiBullish = rsiValue >= 48 && rsiValue <= 72;
  const rsiBearish = rsiValue <= 52 && rsiValue >= 28;
  checks.push({
    key: "rsi",
    label: "RSI(14) momentum band",
    weight: 15,
    passed: rsiBullish || rsiBearish,
    bias: rsiBullish ? 1 : rsiBearish ? -1 : 0,
    value: round(rsiValue, 1).toString(),
    detail: "Rise band 48–72 · Fall band 28–52 · extremes are excluded",
  });

  const bbBullish = bbPosition > 0.55 && bbPosition < 1.05;
  const bbBearish = bbPosition < 0.45 && bbPosition > -0.05;
  checks.push({
    key: "bands",
    label: "Bollinger position",
    weight: 15,
    passed: (bbBullish || bbBearish) && !(bbPosition > 1 || bbPosition < 0),
    bias: bbBullish ? 1 : bbBearish ? -1 : 0,
    value: round(bbPosition, 2).toString(),
    detail: "Price must sit in the directional half of the 20-tick band, not outside it",
  });

  checks.push({
    key: "run",
    label: "Tick persistence",
    weight: 10,
    passed: Math.abs(tickRun) >= 2,
    bias: Math.max(-1, Math.min(1, tickRun / 4)),
    value: tickRun === 0 ? "flat" : `${Math.abs(tickRun)} ${tickRun > 0 ? "up" : "down"}`,
    detail: "Consecutive same-direction ticks confirm short-term pressure",
  });

  checks.push({
    key: "volatility",
    label: "Volatility regime",
    weight: 15,
    passed: volatilityState === "normal",
    bias: 0,
    value: `${volatilityState} · ${round(relativeVol, 2)}×`,
    detail: "Short ATR must sit near this market's own baseline move — a compressed or spiking tape is skipped",
  });

  const directionalWeight = checks.reduce((acc, check) => acc + (check.key === "volatility" ? 0 : check.weight), 0);
  const rawBias = checks.reduce((acc, check) => acc + check.bias * check.weight, 0) / directionalWeight;
  const biasScore = Math.max(-1, Math.min(1, rawBias));

  const agreement = checks.filter(
    (check) => check.passed && check.key !== "volatility" && Math.sign(check.bias) === Math.sign(biasScore),
  ).length;
  const conflicts = checks.filter(
    (check) => check.passed && check.key !== "volatility" && check.bias !== 0 && Math.sign(check.bias) !== Math.sign(biasScore),
  ).length;
  const volatilityOk = checks.find((c) => c.key === "volatility")?.passed ?? false;
  const neutralZone = Math.abs(biasScore) < 0.18;

  // Confluence score — DIAGNOSTIC ONLY (see the module header). It is rendered,
  // charted and stored on signals, and nothing below this line reads it: the
  // six filters and the gauge cannot open a trade.
  let confidence = Math.round(
    46 + Math.abs(biasScore) * 46 + agreement * 3.2 - conflicts * 7 + (volatilityOk ? 5 : -8),
  );
  if (neutralZone) confidence = Math.min(confidence, 58);
  if (!volatilityOk) confidence = Math.min(confidence, 61);
  confidence = Math.max(12, Math.min(97, confidence));

  /* ---- The trade model: the same four steps the Touch desk runs ----
   *  1. measure how far price actually moves      → `estimateVolatility`
   *  2. measure which way it is carried, shrunk toward nothing when the
   *     estimate sits inside its own noise        → `estimateDrift`
   *  3. turn both into a win probability           → `normalCdf`
   *  4. refuse unless it clears the break-even the payout implies, by a margin
   *
   * A Rise/Fall contract settles on the TERMINAL quote, so the probability is
   * Φ(drift·√T / vol): the log-price move over T seconds is normal with mean
   * drift·T and standard deviation vol·√T, and the contract wins when that draw
   * lands above zero. Touch needs a first-passage formula instead because a
   * barrier can be touched and then abandoned — a different payoff, the same
   * decision shape. Pricing Rise/Fall with the barrier formula would quote a
   * contract that is not the one being traded.
   */
  const payoutRate = options.payoutRate;
  const breakEvenProbability = 1 / (1 + payoutRate);
  const breakEvenWinRate = round(breakEvenProbability * 100, 2);
  const vol = estimateVolatility(clean);
  // Measured before the horizon so a runtime-discovered symbol can use its own
  // tape spacing; bundled symbols ignore it and keep their documented cadence.
  const horizonSeconds = horizonSecondsFor(options, vol?.tickSeconds);
  const drift = vol ? estimateDrift(vol) : null;
  const volPerSecond = vol?.perSecond ?? null;
  const driftPerSecond = drift?.perSecond ?? null;
  const driftSignificance = drift?.significance ?? null;
  const driftStandardError = drift?.standardErrorPerSecond ?? null;

  let pRise: number | null = null;
  let modelledProbability: number | null = null;
  if (vol && drift && vol.perSecond > 0 && horizonSeconds > 0) {
    // z = μ·√T / √(σ² + T·seμ²)
    //
    // The denominator carries two different uncertainties: ordinary price noise
    // (σ² — the only term the model used to have) and the error in the drift
    // estimate itself (T·seμ²). The second is what keeps a long contract honest.
    // Without it z grows without bound, so a 30-day horizon would quote ~100%
    // from a ten-minute tape and the gate would fire on every tick. With it,
    // confidence saturates at the t-statistic: no contract can be more certain
    // than the data that priced it supports.
    //
    // At the1–10 tick horizons the engine actually trades, T·seμ² is a few
    // percent of σ², so this reduces to the original μ·√T/σ — the gate's
    // behaviour on short Rise/Fall contracts is unchanged, and it can only
    // ever lower confidence, never manufacture it.
    const priceVariance = vol.perSecond * vol.perSecond;
    const driftVariance = horizonSeconds * drift.standardErrorPerSecond * drift.standardErrorPerSecond;
    pRise = normalCdf(
      (drift.perSecond * Math.sqrt(horizonSeconds)) / Math.sqrt(priceVariance + driftVariance),
    );
    const pFall = 1 - pRise;
    modelledProbability = Math.max(pRise, pFall);
  }
  const modelClearance = modelledProbability === null ? null : modelledProbability - breakEvenProbability;

  // The side comes from the model. Where there is no model there is no trade
  // either, so the confluence bias is only a display fallback for a verdict the
  // UI will render as NO TRADE regardless.
  const actionSide: "RISE" | "FALL" =
    pRise === null ? (biasScore >= 0 ? "RISE" : "FALL") : pRise >= 0.5 ? "RISE" : "FALL";

  const actionable = modelClearance !== null && modelClearance >= options.minClearance;
  const side: Side = actionable ? actionSide : "NO_TRADE";
  const summary = actionable
    ? `${actionSide === "RISE" ? "Rise" : "Fall"} on ${displayNameFor(options.symbol)} — modelled ${formatProbability(
        modelledProbability!,
      )} against a ${formatProbability(breakEvenProbability)} break-even, clearance ${formatPoints(
        modelClearance!,
      )}.`
    : `No qualified ${displayNameFor(options.symbol)} entry — ${abstainReason({
        volMeasured: vol !== null,
        volPerSecond,
        horizonSeconds,
        modelledProbability,
        modelClearance,
        breakEvenProbability,
        minClearance: options.minClearance,
      })}.`;

  return {
    symbol: options.symbol,
    displayName: displayNameFor(options.symbol),
    price,
    updatedAt: Math.floor(Date.now() / 1000),
    tickEpoch: clean[clean.length - 1]?.epoch ?? Math.floor(Date.now() / 1000),
    side,
    actionSide,
    confidence,
    biasScore: round(biasScore, 3),
    actionable,
    modelledProbability: modelledProbability === null ? null : round(modelledProbability, 6),
    modelClearance: modelClearance === null ? null : round(modelClearance, 6),
    driftPerSecond,
    driftSignificance: driftSignificance === null ? null : round(driftSignificance, 3),
    // 12 dp: this feeds a recomputation, not a display, so rounding it to the
    // precision the other fields use would break the pin that checks the model.
    driftStandardError: driftStandardError === null ? null : round(driftStandardError, 12),
    volPerSecond,
    horizonSeconds,
    regime,
    checks,
    indicators: {
      emaFast: round(emaFast, 4),
      emaSlow: round(emaSlow, 4),
      emaTrend: round(emaTrend, 4),
      rsi: round(rsiValue, 2),
      atr: round(atrValue, 5),
      atrPct: round(atrPct, 4),
      stdDevPct: round(stdDevPct, 4),
      bbUpper: round(bbUpper, 4),
      bbLower: round(bbLower, 4),
      bbMid: round(bbMid, 4),
      bbPosition: round(bbPosition, 3),
      momentumPct: round(momentumPct, 4),
      tickRun,
      trendStrength: round(trendStrength, 3),
      volatilityState,
      relativeVol: round(relativeVol, 3),
      changePct: round(changePct, 4),
    },
    summary,
    suggestedDuration: options.duration ?? 5,
    payoutRate,
    breakEvenWinRate,
    ticks: clean.slice(-180),
  };
}

export function settleRiseFall(
  side: "RISE" | "FALL" | string,
  entrySpot: number,
  exitSpot: number,
): "won" | "lost" | "void" {
  if (exitSpot === entrySpot) return "void";
  const rose = exitSpot > entrySpot;
  return (side === "RISE" && rose) || (side === "FALL" && !rose) ? "won" : "lost";
}

export function publicSignalText(input: {
  displayName: string;
  publicId: string;
  contractType: string;
  confidence: number;
  entrySpot: number;
  duration: number;
  durationUnit: string;
  expiresAt: string;
}): string {
  const unit = input.durationUnit === "t" ? "ticks" : "s";
  return [
    `⚡ ${input.displayName} — ${input.contractType === "RISE" ? "RISE ▲" : "FALL ▼"}`,
    `Entry: ${input.entrySpot}`,
    `Duration: ${input.duration} ${unit}`,
    `Confluence: ${input.confidence}%`,
    `Expires: ${new Date(input.expiresAt).toUTCString()}`,
    `Signal: ${input.publicId}`,
    "Shared from Pulsebot — demo first. Not financial advice.",
  ].join("\n");
}
