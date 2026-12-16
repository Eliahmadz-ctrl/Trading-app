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

/** The expectancy ledger rides along with the rest of the console state. */
export type LedgerDTO = import("./expectancy").LedgerBucket;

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
  /**
   * Evidence per (symbol, contract, duration) bucket, with confidence intervals.
   * Present so the console can show what the sample can and cannot support --
   * a win-rate headline without an interval invites reading noise as edge.
   */
  ledger: LedgerDTO[];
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
  /** Minimum modelled clearance over break-even the replay used, as a probability. */
  minClearance: number;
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
