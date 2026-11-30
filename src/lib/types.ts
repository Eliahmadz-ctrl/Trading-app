export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'authorized'
  | 'demo'
  | 'error';

export type EngineStatus =
  | 'idle'
  | 'monitoring'
  | 'waiting_signal'
  | 'in_position'
  | 'paused'
  | 'stopped'
  | 'emergency'
  | 'completed'
  | 'target_hit';

export type TickConditionType = 'below' | 'above' | 'rising' | 'falling' | 'even' | 'odd';

export interface Tick {
  epoch: number;
  quote: number;
  symbol: string;
}

export interface SymbolInfo {
  symbol: string;
  displayName: string;
  market: string;
  submarket: string;
  pip: number;
}

export interface GrowthOption {
  /** decimal rate, e.g. 0.05 = 5% */
  rate: number;
  label: string;
  source: 'live-api' | 'demo' | 'fallback';
}

export interface TradingConfig {
  symbol: string;
  growthRate: number; // decimal
  principal: number;
  targetProfitPct: number;
  totalEntries: number;
  tickCount: number;
  tickCondition: TickConditionType;
  threshold: number;
  maxStake: number;
  minStake: number;
  maxConsecutiveLosses: number;
  /** sell open accumulator when contract profit >= stake * growthRate * multiple */
  takeProfitMultiple: number;
  /** sell open accumulator after this many ticks if still open (0 = never) */
  maxHoldTicks: number;
}

export interface OpenTrade {
  contractId: string;
  proposalId: string;
  symbol: string;
  growthRate: number;
  stake: number;
  buyPrice: number;
  currentValue: number;
  sellPrice: number;
  profit: number;
  openedAt: number;
  ticksHeld: number;
  entryNo: number; // successful-entry number this trade is attempting (wins+1)
}

export interface TradeRecord {
  id: string;
  entryNo: number;
  symbol: string;
  growthRate: number;
  stake: number;
  buyPrice: number;
  sellPrice: number;
  profit: number;
  status: 'won' | 'lost' | 'sold' | 'rejected' | 'error';
  openedAt: number;
  closedAt: number;
  reason: string;
  balanceAfter: number;
  compoundingBalanceAfter: number;
}

export interface EngineSnapshot {
  status: EngineStatus;
  successfulEntries: number;
  totalTrades: number;
  wins: number;
  losses: number;
  compoundingBalance: number;
  currentStake: number;
  lastProfit: number | null;
  totalProfit: number;
  consecutiveLosses: number;
  openTrade: OpenTrade | null;
  startedAt: number | null;
  finishedAt: number | null;
  finishReason: string | null;
}

export interface ConditionResult {
  met: boolean;
  satisfied: number;
  total: number;
  perTick: boolean[];
  window: number[];
  description: string;
}

export interface ProjectionRow {
  entry: number;
  start: number;
  profit: number;
  end: number;
}

export interface LogEntry {
  id: string;
  time: number;
  level: 'info' | 'success' | 'warn' | 'error' | 'trade';
  message: string;
}

export const DEFAULT_CONFIG: TradingConfig = {
  symbol: 'R_100',
  growthRate: 0.05,
  principal: 10,
  targetProfitPct: 20,
  totalEntries: 10,
  tickCount: 5,
  tickCondition: 'rising',
  threshold: 0,
  maxStake: 100,
  minStake: 0.35,
  maxConsecutiveLosses: 3,
  takeProfitMultiple: 2,
  maxHoldTicks: 40,
};

export const FALLBACK_SYMBOLS: SymbolInfo[] = [
  { symbol: 'R_100', displayName: 'Volatility 100 Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.01 },
  { symbol: 'R_75', displayName: 'Volatility 75 Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: 'R_50', displayName: 'Volatility 50 Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: 'R_25', displayName: 'Volatility 25 Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: 'R_10', displayName: 'Volatility 10 Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: '1HZ100V', displayName: 'Volatility 100 (1s) Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.01 },
  { symbol: '1HZ75V', displayName: 'Volatility 75 (1s) Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: '1HZ50V', displayName: 'Volatility 50 (1s) Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: '1HZ25V', displayName: 'Volatility 25 (1s) Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
  { symbol: '1HZ10V', displayName: 'Volatility 10 (1s) Index', market: 'synthetic_index', submarket: 'random_index', pip: 0.001 },
];

/** Deriv's standard Accumulator growth rates. Only used as a labelled fallback
 *  when the live contracts_for response cannot be parsed — the UI always shows
 *  the source of the rates so nothing is silently invented. */
export const FALLBACK_GROWTH_RATES: GrowthOption[] = [0.01, 0.02, 0.03, 0.05, 0.1].map((r) => ({
  rate: r,
  label: `${(r * 100).toFixed(r * 100 % 1 === 0 ? 0 : 1)}%`,
  source: 'fallback' as const,
}));

export const DEMO_GROWTH_RATES: GrowthOption[] = [0.01, 0.02, 0.03, 0.05, 0.1].map((r) => ({
  rate: r,
  label: `${(r * 100).toFixed(r * 100 % 1 === 0 ? 0 : 1)}%`,
  source: 'demo' as const,
}));
