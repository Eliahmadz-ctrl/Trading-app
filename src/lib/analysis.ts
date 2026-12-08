/**
 * Multi-factor confluence engine for Deriv Rise/Fall contracts.
 *
 * Rise/Fall pays roughly 1.95x on a win (≈95% profit), so the break-even win
 * rate is ~51.3%. The engine therefore does NOT try to predict a random tick;
 * it filters for conditions where trend, momentum, positioning and volatility
 * agree, and it abstains (NO_TRADE) when they do not. Confidence is a
 * confluence score, never a probability of profit.
 */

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
  actionSide: "RISE" | "FALL";
  confidence: number;
  biasScore: number;
  actionable: boolean;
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
  minConfidence: number;
  duration: number;
  payoutRate: number;
  strategy?: string;
};

export const MARKETS: Record<string, { name: string; short: string; tickSeconds: number; base: number }> = {
  R_10: { name: "Volatility 10 Index", short: "V10", tickSeconds: 2, base: 6400 },
  R_25: { name: "Volatility 25 Index", short: "V25", tickSeconds: 2, base: 2700 },
  R_50: { name: "Volatility 50 Index", short: "V50", tickSeconds: 2, base: 280 },
  R_75: { name: "Volatility 75 Index", short: "V75", tickSeconds: 2, base: 95000 },
  R_100: { name: "Volatility 100 Index", short: "V100", tickSeconds: 2, base: 1600 },
  "1HZ10V": { name: "Volatility 10 (1s) Index", short: "V10(1s)", tickSeconds: 1, base: 9200 },
  "1HZ25V": { name: "Volatility 25 (1s) Index", short: "V25(1s)", tickSeconds: 1, base: 4100 },
  "1HZ50V": { name: "Volatility 50 (1s) Index", short: "V50(1s)", tickSeconds: 1, base: 340 },
  "1HZ75V": { name: "Volatility 75 (1s) Index", short: "V75(1s)", tickSeconds: 1, base: 12000 },
  "1HZ100V": { name: "Volatility 100 (1s) Index", short: "V100(1s)", tickSeconds: 1, base: 580 },
};

export const SYMBOLS = Object.keys(MARKETS);

export function displayNameFor(symbol: string): string {
  return MARKETS[symbol]?.name ?? symbol;
}

export function tickSecondsFor(symbol: string): number {
  return MARKETS[symbol]?.tickSeconds ?? 2;
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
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

/**
 * Deterministic fallback feed used only when the public Deriv feed cannot be
 * reached. Prices follow a seeded random walk; the UI labels the source so a
 * simulated quote can never be mistaken for a live market.
 */
export function simulatedTicks(symbol: string, count = 240): Tick[] {
  const meta = MARKETS[symbol] ?? MARKETS.R_100;
  const step = meta.tickSeconds;
  const nowTick = Math.floor(Date.now() / 1000 / step);
  const phase = (symbol.length % 7) * 0.9;
  const ticks: Tick[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    // Each absolute tick index maps to a fixed quote, so history is stable and
    // new ticks genuinely arrive as the clock advances.
    const n = nowTick - i;
    const wave =
      0.0112 * Math.sin(n / 31.7 + phase) +
      0.0061 * Math.sin(n / 12.3 + 1.7 + phase) +
      0.0029 * Math.sin(n / 4.7 + 0.4) +
      0.0013 * Math.sin(n / 1.7 + 2.2);
    const quote = meta.base * (1 + wave);
    ticks.push({ epoch: n * step, quote: round(quote, 4) });
  }
  return ticks;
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
  const actionSide: "RISE" | "FALL" = biasScore >= 0 ? "RISE" : "FALL";

  const agreement = checks.filter(
    (check) => check.passed && check.key !== "volatility" && Math.sign(check.bias) === Math.sign(biasScore),
  ).length;
  const conflicts = checks.filter(
    (check) => check.passed && check.key !== "volatility" && check.bias !== 0 && Math.sign(check.bias) !== Math.sign(biasScore),
  ).length;
  const volatilityOk = checks.find((c) => c.key === "volatility")?.passed ?? false;
  const neutralZone = Math.abs(biasScore) < 0.18;

  let confidence = Math.round(
    46 + Math.abs(biasScore) * 46 + agreement * 3.2 - conflicts * 7 + (volatilityOk ? 5 : -8),
  );
  if (neutralZone) confidence = Math.min(confidence, 58);
  if (!volatilityOk) confidence = Math.min(confidence, 61);
  confidence = Math.max(12, Math.min(97, confidence));

  const actionable = confidence >= options.minConfidence && volatilityOk && !neutralZone && agreement >= 3;
  const payoutRate = options.payoutRate;
  const breakEvenWinRate = round(100 / (1 + payoutRate), 2);

  const side: Side = actionable ? actionSide : "NO_TRADE";
  const summary = actionable
    ? `${actionSide === "RISE" ? "Rise" : "Fall"} confluence on ${displayNameFor(options.symbol)} — ${
        checks.filter((c) => c.passed).length
      }/${checks.length} filters passed, bias ${round(biasScore * 100, 0)}%.`
    : `No qualified ${displayNameFor(options.symbol)} entry — ${regime} tape, confidence ${confidence}% below the ${options.minConfidence}% gate.`;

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
