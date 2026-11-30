import type {
  ConditionResult,
  EngineSnapshot,
  EngineStatus,
  ProjectionRow,
  Tick,
  TradeRecord,
  TradingConfig,
} from './types';

/* ------------------------------------------------------------------ */
/* Formatting helpers                                                  */
/* ------------------------------------------------------------------ */

export function fmtMoney(n: number, currency = 'USD'): string {
  if (!Number.isFinite(n)) return '—';
  return `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtPct(rateDecimal: number): string {
  const pct = rateDecimal * 100;
  return `${pct.toFixed(pct % 1 === 0 ? 0 : 2)}%`;
}

export function fmtTime(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleTimeString('en-GB', { hour12: false });
}

/* ------------------------------------------------------------------ */
/* Compound-interest mathematics  A = P(1+r)^n                          */
/* ------------------------------------------------------------------ */

export function buildProjection(principal: number, rateDecimal: number, entries: number): ProjectionRow[] {
  const rows: ProjectionRow[] = [];
  let balance = principal;
  for (let i = 1; i <= entries; i++) {
    const profit = balance * rateDecimal;
    const end = balance + profit;
    rows.push({ entry: i, start: balance, profit, end });
    balance = end;
  }
  return rows;
}

export function expectedFinal(principal: number, rateDecimal: number, entries: number): number {
  return principal * Math.pow(1 + rateDecimal, entries);
}

export function profitTargetAmount(principal: number, targetProfitPct: number): number {
  return principal * (1 + targetProfitPct / 100);
}

export function profitTargetValue(principal: number, targetProfitPct: number): number {
  return (principal * targetProfitPct) / 100;
}

/* ------------------------------------------------------------------ */
/* Tick-condition evaluation                                           */
/* ------------------------------------------------------------------ */

export function evaluateCondition(ticks: Tick[], config: TradingConfig): ConditionResult {
  const n = config.tickCount;
  const quotes = ticks.map((t) => t.quote);
  const window = quotes.slice(-n);

  const describe = (): string => {
    switch (config.tickCondition) {
      case 'below': return `last ${n} ticks ALL below ${config.threshold}`;
      case 'above': return `last ${n} ticks ALL above ${config.threshold}`;
      case 'rising': return `last ${n} ticks strictly rising`;
      case 'falling': return `last ${n} ticks strictly falling`;
      case 'even': return `last ${n} ticks ALL even (last digit)`;
      case 'odd': return `last ${n} ticks ALL odd (last digit)`;
    }
  };

  if (window.length < n) {
    return { met: false, satisfied: window.length, total: n, perTick: [], window, description: describe() };
  }

  const perTick: boolean[] = [];
  if (config.tickCondition === 'below') {
    for (const q of window) perTick.push(q < config.threshold);
  } else if (config.tickCondition === 'above') {
    for (const q of window) perTick.push(q > config.threshold);
  } else if (config.tickCondition === 'rising') {
    // first tick in window is the baseline; each subsequent must exceed previous
    perTick.push(true);
    for (let i = 1; i < window.length; i++) perTick.push(window[i] > window[i - 1]);
  } else if (config.tickCondition === 'falling') {
    perTick.push(true);
    for (let i = 1; i < window.length; i++) perTick.push(window[i] < window[i - 1]);
  } else if (config.tickCondition === 'even' || config.tickCondition === 'odd') {
    for (const q of window) {
      const lastDigit = Math.abs(Math.round(q * 100)) % 10;
      perTick.push(config.tickCondition === 'even' ? lastDigit % 2 === 0 : lastDigit % 2 === 1);
    }
  }

  const satisfied = perTick.filter(Boolean).length;
  return { met: satisfied === n, satisfied, total: n, perTick, window, description: describe() };
}

/* ------------------------------------------------------------------ */
/* Tick movement analysis                                              */
/* ------------------------------------------------------------------ */

export interface TickStats {
  count: number;
  last: number | null;
  prev: number | null;
  change: number | null;
  changePct: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  rising: number;
  falling: number;
  flat: number;
  even: number;
  odd: number;
  trend: 'rising' | 'falling' | 'flat' | 'unknown';
}

export function analyseTicks(ticks: Tick[]): TickStats {
  if (ticks.length === 0) {
    return { count: 0, last: null, prev: null, change: null, changePct: null, min: null, max: null, avg: null, rising: 0, falling: 0, flat: 0, even: 0, odd: 0, trend: 'unknown' };
  }
  const quotes = ticks.map((t) => t.quote);
  const last = quotes[quotes.length - 1];
  const prev = quotes.length > 1 ? quotes[quotes.length - 2] : null;
  const change = prev !== null ? last - prev : null;
  let rising = 0, falling = 0, flat = 0, even = 0, odd = 0;
  for (let i = 1; i < quotes.length; i++) {
    if (quotes[i] > quotes[i - 1]) rising++;
    else if (quotes[i] < quotes[i - 1]) falling++;
    else flat++;
  }
  for (const q of quotes) {
    const d = Math.abs(Math.round(q * 100)) % 10;
    if (d % 2 === 0) even++; else odd++;
  }
  const min = Math.min(...quotes);
  const max = Math.max(...quotes);
  const avg = quotes.reduce((a, b) => a + b, 0) / quotes.length;
  const trend: TickStats['trend'] = rising > falling ? 'rising' : falling > rising ? 'falling' : 'flat';
  return {
    count: quotes.length, last, prev, change,
    changePct: change !== null && prev ? (change / prev) * 100 : null,
    min, max, avg, rising, falling, flat, even, odd, trend,
  };
}

/* ------------------------------------------------------------------ */
/* Compounding engine (state machine)                                  */
/* ------------------------------------------------------------------ */

export class CompoundEngine {
  status: EngineStatus = 'idle';
  successfulEntries = 0;
  totalTrades = 0;
  wins = 0;
  losses = 0;
  compoundingBalance: number;
  currentStake: number;
  lastProfit: number | null = null;
  totalProfit = 0;
  consecutiveLosses = 0;
  openTrade: import('./types').OpenTrade | null = null;
  startedAt: number | null = null;
  finishedAt: number | null = null;
  finishReason: string | null = null;
  history: TradeRecord[] = [];

  constructor(private config: TradingConfig) {
    this.compoundingBalance = config.principal;
    this.currentStake = config.principal;
  }

  updateConfig(config: TradingConfig) {
    this.config = config;
    if (this.status === 'idle' || this.status === 'stopped' || this.status === 'completed' || this.status === 'target_hit') {
      this.compoundingBalance = config.principal;
      this.currentStake = config.principal;
    }
  }

  get configSnapshot(): TradingConfig {
    return this.config;
  }

  snapshot(): EngineSnapshot {
    return {
      status: this.status,
      successfulEntries: this.successfulEntries,
      totalTrades: this.totalTrades,
      wins: this.wins,
      losses: this.losses,
      compoundingBalance: this.compoundingBalance,
      currentStake: this.currentStake,
      lastProfit: this.lastProfit,
      totalProfit: this.totalProfit,
      consecutiveLosses: this.consecutiveLosses,
      openTrade: this.openTrade,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      finishReason: this.finishReason,
    };
  }

  reset() {
    this.status = 'idle';
    this.successfulEntries = 0;
    this.totalTrades = 0;
    this.wins = 0;
    this.losses = 0;
    this.compoundingBalance = this.config.principal;
    this.currentStake = this.config.principal;
    this.lastProfit = null;
    this.totalProfit = 0;
    this.consecutiveLosses = 0;
    this.openTrade = null;
    this.startedAt = null;
    this.finishedAt = null;
    this.finishReason = null;
    this.history = [];
  }

  start(): { ok: boolean; reason?: string } {
    if (this.status === 'monitoring' || this.status === 'waiting_signal' || this.status === 'in_position') {
      return { ok: false, reason: 'Engine is already running.' };
    }
    if (this.status === 'paused') return { ok: false, reason: 'Use Resume to continue a paused session.' };
    this.reset();
    this.status = 'waiting_signal';
    this.startedAt = Date.now();
    return { ok: true };
  }

  pause(): { ok: boolean; reason?: string } {
    if (this.status !== 'monitoring' && this.status !== 'waiting_signal' && this.status !== 'in_position') {
      return { ok: false, reason: 'Nothing to pause.' };
    }
    this.status = 'paused';
    return { ok: true };
  }

  resume(): { ok: boolean; reason?: string } {
    if (this.status !== 'paused') return { ok: false, reason: 'Engine is not paused.' };
    this.status = this.openTrade ? 'in_position' : 'waiting_signal';
    return { ok: true };
  }

  stop(reason = 'Stopped by user.'): { ok: boolean } {
    if (this.status === 'idle' || this.status === 'stopped' || this.status === 'completed' || this.status === 'target_hit') {
      return { ok: false };
    }
    this.status = 'stopped';
    this.finishedAt = Date.now();
    this.finishReason = reason;
    return { ok: true };
  }

  emergencyStop(reason = 'Emergency stop activated.'): { ok: boolean } {
    this.status = 'emergency';
    this.finishedAt = Date.now();
    this.finishReason = reason;
    return { ok: true };
  }

  get isActive(): boolean {
    return this.status === 'monitoring' || this.status === 'waiting_signal' || this.status === 'in_position';
  }

  /** Called on every tick. Returns true when a trade should be attempted now. */
  onTick(ticks: Tick[]): boolean {
    if (this.status !== 'waiting_signal') return false;
    if (this.openTrade) return false;
    const result = evaluateCondition(ticks, this.config);
    if (!result.met) return false;
    // Guard rails before signalling a trade
    if (this.currentStake < this.config.minStake) return false;
    if (this.currentStake > this.config.maxStake) return false;
    if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) return false;
    return true;
  }

  /** Mark that a purchase has been attempted. */
  beginTradeAttempt() {
    this.status = 'in_position';
  }

  /** Called when purchase is confirmed. */
  onTradeOpened(trade: import('./types').OpenTrade) {
    this.openTrade = trade;
    this.status = 'in_position';
  }

  /** Called when a trade settles (sold / expired). Applies REALISED result only. */
  onTradeSettled(record: TradeRecord): { finished: boolean; reason?: string } {
    this.openTrade = null;
    this.totalTrades++;
    this.lastProfit = record.profit;
    this.totalProfit += record.profit;

    const won = record.profit > 0;
    if (won) {
      this.wins++;
      this.successfulEntries++;
      this.consecutiveLosses = 0;
    } else {
      this.losses++;
      this.consecutiveLosses++;
    }

    // Compounding balance moves ONLY by the realised profit/loss.
    this.compoundingBalance = Math.max(0, this.compoundingBalance + record.profit);
    this.history.unshift(record);

    // Next stake = current compounding balance, clamped to guards.
    this.currentStake = Math.min(
      Math.max(this.compoundingBalance, 0),
      this.config.maxStake,
    );

    // Stopping conditions (checked in priority order)
    const target = profitTargetAmount(this.config.principal, this.config.targetProfitPct);
    if (this.compoundingBalance >= target) {
      this.status = 'target_hit';
      this.finishedAt = Date.now();
      this.finishReason = `Profit target reached: balance ${fmtMoney(this.compoundingBalance)} ≥ target ${fmtMoney(target)}.`;
      return { finished: true, reason: this.finishReason };
    }
    if (this.successfulEntries >= this.config.totalEntries) {
      this.status = 'completed';
      this.finishedAt = Date.now();
      this.finishReason = `All ${this.config.totalEntries} successful compounding entries completed.`;
      return { finished: true, reason: this.finishReason };
    }
    if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
      this.status = 'paused';
      this.finishReason = `Paused: ${this.config.maxConsecutiveLosses} consecutive losses reached the safety limit.`;
      return { finished: false, reason: this.finishReason };
    }
    if (this.currentStake < this.config.minStake) {
      this.status = 'stopped';
      this.finishedAt = Date.now();
      this.finishReason = `Stopped: next stake ${fmtMoney(this.currentStake)} is below the minimum stake ${fmtMoney(this.config.minStake)}.`;
      return { finished: true, reason: this.finishReason };
    }

    this.status = 'waiting_signal';
    return { finished: false };
  }

  /** Rejected / errored purchase: does not advance entries, does not change balance. */
  onTradeRejected(reason: string) {
    this.openTrade = null;
    if (this.status === 'in_position') this.status = 'waiting_signal';
    this.finishReason = reason;
  }
}
