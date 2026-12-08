import type { Analysis } from "@/lib/analysis";
import type { BotConfig } from "@/db/schema";

export type SignalDTO = {
  id: number;
  publicId: string;
  symbol: string;
  displayName: string;
  contractType: string;
  duration: number;
  durationUnit: string;
  confidence: number;
  bias: number;
  entrySpot: number;
  exitSpot: number | null;
  entryTime: string;
  expiresAt: string;
  status: string;
  source: string;
  summary: string;
  analysis: Analysis | null;
  createdAt: string;
};

export type TradeDTO = {
  id: number;
  signalId: number | null;
  mode: string;
  contractId: string | null;
  symbol: string;
  contractType: string;
  stake: number;
  entrySpot: number | null;
  exitSpot: number | null;
  payout: number | null;
  profit: number | null;
  status: string;
  confidence: number | null;
  error: string | null;
  openedAt: string;
  settledAt: string | null;
};

export type EventDTO = {
  id: number;
  level: string;
  message: string;
  createdAt: string;
};

export type AccountDTO = {
  id: number;
  label: string;
  loginId: string;
  accountType: string;
  currency: string;
  balance: number;
  status: string;
  lastError: string | null;
  lastSyncAt: string | null;
  /** Which Deriv API accepted the token: "v1" or "legacy". */
  api: string;
};

export type ConfigDTO = Omit<BotConfig, "updatedAt"> & { updatedAt: string };

export type RuntimeDTO = {
  running: boolean;
  engineMode: string;
  startedAt: string | null;
  stopReason: string | null;
  sessionPnl: number;
  consecutiveLosses: number;
  wins: number;
  losses: number;
  tradesCount: number;
  lastTradeAt: string | null;
  lastSignalAt: string | null;
  lastCycleAt: string | null;
  lastHeartbeat: string | null;
  lastError: string | null;
  feedSource: string;
  heartbeatAgoMs: number | null;
};

export type StatsDTO = {
  totalSignals: number;
  settledSignals: number;
  wins: number;
  losses: number;
  voids: number;
  winRate: number;
  openTrades: number;
  netPnl: number;
  avgConfidence: number;
  equity: { label: string; value: number }[];
  bySymbol: { symbol: string; wins: number; losses: number; winRate: number }[];
};

/**
 * The engine state a page renders before the database has answered.
 *
 * Deliberately all-zero and flagged `pending`: it is never presented as real
 * numbers, and the client replaces it on its first fetch. Used only so a slow
 * cold start paints the shell instead of a blank tab.
 */
export function pendingState(serverTime = new Date().toISOString()): BotState {
  return {
    config: {
      id: 1,
      symbol: "R_100",
      strategy: "confluence",
      duration: 5,
      durationUnit: "t",
      stake: 1,
      maxStake: 5,
      payoutRate: 0.95,
      minConfidence: 68,
      cooldownSeconds: 60,
      maxTradesPerSession: 20,
      takeProfit: 10,
      stopLoss: 10,
      maxConsecutiveLosses: 3,
      martingale: false,
      martingaleMultiplier: 2,
      maxMartingaleSteps: 2,
      maxOpenTrades: 1,
      autoTrade: true,
      publishSignals: true,
      liveArmed: false,
      activeAccountId: null,
      updatedAt: serverTime,
    },
    runtime: {
      running: false,
      engineMode: "paper",
      startedAt: null,
      stopReason: null,
      sessionPnl: 0,
      consecutiveLosses: 0,
      wins: 0,
      losses: 0,
      tradesCount: 0,
      lastTradeAt: null,
      lastSignalAt: null,
      lastCycleAt: null,
      lastHeartbeat: null,
      lastError: null,
      feedSource: "pending",
      heartbeatAgoMs: null,
    },
    analysis: null,
    accounts: [],
    activeAccount: null,
    signals: [],
    trades: [],
    events: [],
    stats: {
      totalSignals: 0,
      settledSignals: 0,
      wins: 0,
      losses: 0,
      voids: 0,
      winRate: 0,
      openTrades: 0,
      netPnl: 0,
      avgConfidence: 0,
      equity: [],
      bySymbol: [],
    },
    serverTime,
  };
}

export type BotState = {
  config: ConfigDTO;
  runtime: RuntimeDTO;
  analysis: Analysis | null;
  accounts: AccountDTO[];
  activeAccount: AccountDTO | null;
  signals: SignalDTO[];
  trades: TradeDTO[];
  events: EventDTO[];
  stats: StatsDTO;
  serverTime: string;
};

export type BacktestTrade = {
  epoch: number;
  side: "RISE" | "FALL";
  entrySpot: number;
  exitSpot: number;
  confidence: number;
  result: "won" | "lost" | "void";
};

export type BacktestResult = {
  symbol: string;
  displayName: string;
  ticksTested: number;
  trades: BacktestTrade[];
  wins: number;
  losses: number;
  voids: number;
  winRate: number;
  netPnl: number;
  maxDrawdown: number;
  breakEvenWinRate: number;
  expectancy: number;
  source: string;
  duration: number;
  minConfidence: number;
};

/** OAuth 2.0 authorisation state, safe to expose to the browser. */
export type OAuthStatusDTO = {
  configured: boolean;
  clientId: string | null;
  redirectUri: string | null;
  scopes: string | null;
  status: "ready" | "missing" | "expired";
  expiresAt: string | null;
  message: string | null;
  /** Client credentials come from env, so every instance has them. */
  credentialsFromEnv: boolean;
  /** False on the in-memory embedded database: a cold start loses stored tokens. */
  durableStorage: boolean;
};
