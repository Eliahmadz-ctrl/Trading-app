import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { databaseKind, db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { accounts, botConfig, events, oauthTokens, runtime, signals, trades } from "@/db/schema";
import type { Account, BotConfig, Runtime, Signal, Trade } from "@/db/schema";
import {
  analyzeTicks,
  displayNameFor,
  settleRiseFall,
  SYMBOLS,
  type Analysis,
  type Tick,
} from "@/lib/analysis";
import { discoverSynthetics } from "@/lib/symbols";
import { decryptToken, encryptToken, maskToken } from "@/lib/crypto";
import { feedHub, type FeedHealth } from "@/lib/feed-hub";
import {
  fetchDerivBalance,
  fetchDerivTicks,
  fetchDerivTicksSince,
  placeDerivTrade,
  fetchDerivContract,
} from "@/lib/deriv-trading";
import {
  legacyBalance,
  legacyContract,
  legacyPlaceTrade,
  legacyTicks,
  legacyTicksSince,
} from "@/lib/deriv-legacy";
import { DerivError, explainDerivFailure, derivAppId } from "@/lib/deriv-auth";
import { durationLimits, isDurationUnit } from "@/lib/deriv-proposal";
import { resolveDerivAccounts } from "@/lib/deriv-accounts";
import { currentOAuthToken, resolveOAuthAccounts, revokeOAuthGrant } from "@/lib/deriv-oauth-accounts";
import { derivApps } from "@/db/schema";
import { DEFAULT_SCOPES, envClientCredentials } from "@/lib/deriv-oauth";
import { buildLedger, type LedgerTrade } from "@/lib/expectancy";
import type {
  AccountDTO,
  BacktestResult,
  BacktestTrade,
  BotState,
  ConfigDTO,
  EventDTO,
  RuntimeDTO,
  SignalDTO,
  StatsDTO,
  TradeDTO,
} from "@/lib/types";

const SIGNAL_COOLDOWN_MS = 30_000;
const SIGNAL_MAX_AGE_MS = 20 * 60_000;
const MARKET_CACHE_MS = 2_500;
const ENGINE_INTERVAL_MS = 6_000;

type MarketSnapshot = {
  ticks: Tick[];
  /** Only ever Deriv's real feed — this app does not fabricate prices. */
  source: "deriv";
  fetchedAt: number;
  error: string | null;
};

type EngineGlobals = typeof globalThis & {
  __pulsebotMarket?: Map<string, MarketSnapshot>;
  __pulsebotLoop?: { timer: ReturnType<typeof setInterval> | null; inFlight: boolean };
};

const engineGlobals = globalThis as EngineGlobals;

function marketCache(): Map<string, MarketSnapshot> {
  if (!engineGlobals.__pulsebotMarket) engineGlobals.__pulsebotMarket = new Map();
  return engineGlobals.__pulsebotMarket;
}

function loopState() {
  if (!engineGlobals.__pulsebotLoop) engineGlobals.__pulsebotLoop = { timer: null, inFlight: false };
  return engineGlobals.__pulsebotLoop;
}

/* ------------------------------------------------------------------ */
/* Bootstrap + logging                                                */
/* ------------------------------------------------------------------ */

export async function ensureRows(): Promise<{ config: BotConfig; running: Runtime }> {
  await ensureSchema();
  await db.insert(botConfig).values({ id: 1 }).onConflictDoNothing();
  await db.insert(runtime).values({ id: 1, dayKey: utcDayKey() }).onConflictDoNothing();
  const [config] = await db.select().from(botConfig).where(eq(botConfig.id, 1)).limit(1);
  const [state] = await db.select().from(runtime).where(eq(runtime.id, 1)).limit(1);
  return { config, running: state };
}

export async function logEvent(level: "info" | "success" | "warning" | "error", message: string, meta?: unknown) {
  await db.insert(events).values({ level, message, meta: meta ?? null });
}

function utcDayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* Market data with graceful fallback                                 */
/* ------------------------------------------------------------------ */

/** How long a request waits for the live tape before reporting no data. */
const FEED_GRACE_MS = 4_000;
/** Synthetics tick every 1–2 s; a buffer older than this is not a live tape. */
const STALE_TICK_SECONDS = 45;

export async function getMarket(symbol: string, force = false): Promise<MarketSnapshot> {
  const cache = marketCache();
  const cached = cache.get(symbol);
  if (!force && cached && Date.now() - cached.fetchedAt < MARKET_CACHE_MS) return cached;

  // The persistent hub owns the Deriv connection. It is opened once and kept
  // open, so this is a buffer read — not a request that can stall a cycle.
  const hub = feedHub();
  const health = hub.health(symbol) as FeedHealth;
  // "Live" = genuine Deriv ticks are in the buffer and still arriving. That is
  // true whether our own socket reached Deriv (`market`) or a visitor's browser
  // relayed them here (`relayed`) — both are real market data, neither is
  // synthesised. A stale buffer past the staleness window is not live.
  const fresh =
    health.lastTickAt !== null && Date.now() / 1000 - health.lastTickAt <= STALE_TICK_SECONDS;
  const live = (health.dataPath === "market" || health.dataPath === "relayed") && fresh;
  if (live && health.buffered >= 60) {
    const snapshot: MarketSnapshot = {
      ticks: hub.peek(symbol).slice(-260),
      source: "deriv",
      fetchedAt: Date.now(),
      error: null,
    };
    cache.set(symbol, snapshot);
    return snapshot;
  }

  // First call for a symbol: give the socket a moment to seed before giving up
  // on this cycle, and hold the last good Deriv tape meanwhile.
  const waitMs = cached && cached.ticks.length >= 60 ? 0 : FEED_GRACE_MS;
  hub.ensure(symbol);
  if (waitMs > 0 && !hub.has(symbol)) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const latest = hub.health(symbol) as FeedHealth;
  const latestFresh =
    latest.lastTickAt !== null && Date.now() / 1000 - latest.lastTickAt <= STALE_TICK_SECONDS;
  if ((latest.dataPath === "market" || latest.dataPath === "relayed") && latestFresh && latest.buffered >= 60) {
    const snapshot: MarketSnapshot = {
      ticks: hub.peek(symbol).slice(-260),
      source: "deriv",
      fetchedAt: Date.now(),
      error: null,
    };
    cache.set(symbol, snapshot);
    return snapshot;
  }

  if (cached && cached.ticks.length >= 60) {
    // Mid-reconnect: keep serving the real tape rather than inventing one.
    const snapshot: MarketSnapshot = { ...cached, fetchedAt: Date.now() };
    cache.set(symbol, snapshot);
    return snapshot;
  }

  // No live data at all. Return an empty tape so callers skip the cycle instead
  // of trading on prices that do not exist.
  const snapshot: MarketSnapshot = {
    ticks: [],
    source: "deriv",
    fetchedAt: Date.now(),
    error: latest.error ?? "Deriv feed is not connected yet",
  };
  cache.set(symbol, snapshot);
  return snapshot;
}

/** Live feed health for a symbol (or every symbol the hub is streaming). */
export function getFeedHealth(symbol?: string) {
  return feedHub().health(symbol);
}

export async function getAnalysisFor(symbol: string, config: BotConfig): Promise<{ analysis: Analysis; source: string }> {
  const market = await getMarket(symbol);
  const analysis = analyzeTicks(market.ticks, {
    symbol,
    minClearance: config.minClearance,
    duration: config.duration,
    durationUnit: config.durationUnit,
    payoutRate: config.payoutRate,
    strategy: config.strategy,
  });
  return { analysis, source: market.source };
}

function trimAnalysis(analysis: Analysis): Analysis {
  return { ...analysis, ticks: analysis.ticks.slice(-30) };
}

/* ------------------------------------------------------------------ */
/* Risk management                                                    */
/* ------------------------------------------------------------------ */

export type TradeGate = {
  allowed: boolean;
  reason: string;
  mode: "paper" | "demo" | "live";
  stake: number;
};

export async function evaluateGate(
  config: BotConfig,
  state: Runtime,
  opts: { openTrades: number; account: Account | null; now: number },
): Promise<TradeGate> {
  const { account, now, openTrades } = opts;
  const intended: TradeGate["mode"] =
    state.engineMode === "demo" || state.engineMode === "live" ? state.engineMode : "paper";
  const mode = intended;
  const deny = (reason: string): TradeGate => ({ allowed: false, reason, mode, stake: config.stake });

  if (!state.running) return deny("Engine is stopped");
  if (!config.autoTrade) return deny("Auto-execution is switched off");
  if (openTrades >= config.maxOpenTrades) return deny(`Max concurrent positions reached (${config.maxOpenTrades})`);
  if (state.tradesCount >= config.maxTradesPerSession) return deny("Session trade cap reached — reset to continue");
  if (state.consecutiveLosses >= config.maxConsecutiveLosses) return deny("Consecutive-loss limit reached");
  if (state.sessionPnl <= -Math.abs(config.stopLoss)) return deny("Session stop-loss reached");
  if (state.sessionPnl >= Math.abs(config.takeProfit)) return deny("Session take-profit reached");
  if (state.lastTradeAt && now - new Date(state.lastTradeAt).getTime() < config.cooldownSeconds * 1000) {
    return deny(`Cooldown active (${config.cooldownSeconds}s)`);
  }

  if (mode !== "paper") {
    if (!account) return deny("Connect a Deriv token before enabling funded execution");
    if (account.status !== "connected") return deny("Trading account is not connected");
    if (mode === "demo" && !account.isVirtual) return deny("Engine is set to DEMO but the active token belongs to a real account");
    if (mode === "live" && account.isVirtual) return deny("Engine is set to LIVE but the active token is a demo account");
    if (mode === "live" && !config.liveArmed) return deny("Live account needs an explicit arming step");
  }

  let stake = config.stake;
  if (config.martingale && state.consecutiveLosses > 0) {
    const steps = Math.min(state.consecutiveLosses, config.maxMartingaleSteps);
    stake = config.stake * config.martingaleMultiplier ** steps;
  }
  stake = Math.min(stake, config.maxStake);
  if (mode !== "paper" && account && account.balance > 0) {
    stake = Math.min(stake, Math.max(0.35, account.balance * 0.04));
  }
  stake = Math.max(0.35, Number(stake.toFixed(2)));

  if (mode !== "paper" && account && stake > account.balance) return deny("Insufficient balance for the next stake");

  return { allowed: true, reason: "All guards passed", mode, stake };
}

/* ------------------------------------------------------------------ */
/* Settlement                                                         */
/* ------------------------------------------------------------------ */

function firstTicksAfter(ticks: Tick[], epoch: number, duration: number): { exit: number | null; count: number } {
  const after = ticks.filter((tick) => tick.epoch > epoch);
  if (after.length >= duration) return { exit: after[duration - 1].quote, count: after.length };
  return { exit: null, count: after.length };
}

async function settlePaperTrades(openTrades: Trade[], tickCache: Map<string, Tick[]>): Promise<void> {
  if (openTrades.length === 0) return;
  const symbols = [...new Set(openTrades.map((trade) => trade.symbol))];
  for (const symbol of symbols) {
    let ticks = tickCache.get(symbol);
    if (!ticks) {
      const market = await getMarket(symbol, true);
      ticks = market.ticks;
      tickCache.set(symbol, ticks);
    }
    const relevant = openTrades.filter((trade) => trade.symbol === symbol);
    for (const trade of relevant) {
      const settlement = firstTicksAfter(ticks, Number(trade.entryEpoch), trade.duration);
      if (!settlement.exit || !trade.entrySpot) continue;
      const result = settleRiseFall(trade.contractType, trade.entrySpot, settlement.exit);
      const profit = result === "won" ? Number((trade.stake * 0.95).toFixed(2)) : result === "lost" ? -trade.stake : 0;
      await db
        .update(trades)
        .set({
          status: result,
          exitSpot: settlement.exit,
          profit,
          payout: Number((trade.stake + profit).toFixed(2)),
          settledAt: new Date(),
        })
        .where(eq(trades.id, trade.id));
      await applyOutcome(result, profit, `Paper ${trade.contractType} on ${trade.symbol}`, trade.confidence);
    }
  }
}

async function settleDerivTrades(
  openTrades: Trade[],
  accountBySymbol: Map<string, Account>,
): Promise<void> {
  for (const trade of openTrades) {
    const account = trade.accountId
      ? accountBySymbol.get(String(trade.accountId)) ?? null
      : null;
    if (!account || !trade.contractId) continue;
    const token = decryptToken(account.token);
    if (!token) continue;
    try {
      const contract =
        account.api === "legacy"
          ? await legacyContract(token, trade.contractId)
          : await fetchDerivContract(token, account.loginId, trade.contractId, account.appId);
      if (!contract.isSold) {
        if (contract.currentSpot) {
          await db.update(trades).set({ exitSpot: contract.currentSpot }).where(eq(trades.id, trade.id));
        }
        continue;
      }
      const profit = contract.profit;
      const status = profit > 0 ? "won" : profit < 0 ? "lost" : "void";
      await db
        .update(trades)
        .set({
          status,
          exitSpot: contract.exitSpot,
          profit,
          payout: contract.payout,
          settledAt: new Date(),
        })
        .where(eq(trades.id, trade.id));
      await db
        .update(accounts)
        .set({ balance: sql`GREATEST(0, ${accounts.balance} + ${profit})`, lastSyncAt: new Date() })
        .where(eq(accounts.id, account.id));
      await applyOutcome(status, profit, `Deriv ${trade.contractType} on ${trade.symbol}`, trade.confidence);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not read contract";
      await db.update(trades).set({ error: message.slice(0, 240) }).where(eq(trades.id, trade.id));
    }
  }
}

async function applyOutcome(status: string, profit: number, label: string, confidence: number | null): Promise<void> {
  const [state] = await db.select().from(runtime).where(eq(runtime.id, 1)).limit(1);
  const wins = state.wins + (status === "won" ? 1 : 0);
  const losses = state.losses + (status === "lost" ? 1 : 0);
  const consecutiveLosses = status === "lost" ? state.consecutiveLosses + 1 : status === "won" ? 0 : state.consecutiveLosses;
  let running = state.running;
  let stopReason = state.stopReason;
  const [config] = await db.select().from(botConfig).where(eq(botConfig.id, 1)).limit(1);
  const sessionPnl = Number((state.sessionPnl + profit).toFixed(2));
  if (running && config) {
    if (sessionPnl <= -Math.abs(config.stopLoss)) {
      running = false;
      stopReason = `Stop-loss hit (${sessionPnl.toFixed(2)})`;
    } else if (sessionPnl >= Math.abs(config.takeProfit)) {
      running = false;
      stopReason = `Take-profit hit (${sessionPnl.toFixed(2)})`;
    } else if (consecutiveLosses >= config.maxConsecutiveLosses) {
      running = false;
      stopReason = `${consecutiveLosses} consecutive losses — engine paused`;
    } else if (state.tradesCount >= config.maxTradesPerSession) {
      running = false;
      stopReason = "Session trade cap reached";
    }
  }
  await db
    .update(runtime)
    .set({
      wins,
      losses,
      consecutiveLosses,
      sessionPnl,
      running,
      stopReason,
      updatedAt: new Date(),
    })
    .where(eq(runtime.id, 1));
  await logEvent(status === "won" ? "success" : status === "lost" ? "warning" : "info", `${label}: ${status.toUpperCase()} ${profit >= 0 ? "+" : ""}${profit.toFixed(2)}`, {
    confidence,
  });
}

async function evaluatePendingSignals(pending: Signal[], tickCache: Map<string, Tick[]>): Promise<void> {
  if (pending.length === 0) return;
  const bySymbol = new Map<string, Signal[]>();
  for (const signal of pending) {
    const list = bySymbol.get(signal.symbol) ?? [];
    list.push(signal);
    bySymbol.set(signal.symbol, list);
  }
  for (const [symbol, list] of bySymbol) {
    const oldest = Math.min(...list.map((signal) => Number(signal.entryEpoch)));
    let ticks = tickCache.get(symbol);
    if (!ticks || ticks[0].epoch > oldest) {
      // The persistent feed already holds these ticks — read them from the
      // buffer instead of opening a second socket, and only reach for a
      // backfill request if the buffer does not reach back far enough.
      const buffered = feedHub().peek(symbol);
      if (buffered.length > 0 && buffered[0].epoch <= oldest) {
        ticks = buffered;
      } else {
        try {
          ticks = await fetchDerivTicksSince(symbol, oldest, 120);
        } catch {
          const market = await getMarket(symbol, true);
          ticks = market.ticks;
        }
      }
      tickCache.set(symbol, ticks);
    }
    for (const signal of list) {
      const settlement = firstTicksAfter(ticks, Number(signal.entryEpoch), signal.duration);
      if (settlement.exit !== null) {
        const result = settleRiseFall(signal.contractType, signal.entrySpot, settlement.exit);
        await db.update(signals).set({ status: result, exitSpot: settlement.exit }).where(eq(signals.id, signal.id));
      } else if (Date.now() - new Date(signal.entryTime).getTime() > SIGNAL_MAX_AGE_MS) {
        await db.update(signals).set({ status: "void" }).where(eq(signals.id, signal.id));
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Signal creation                                                    */
/* ------------------------------------------------------------------ */

function buildPublicId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let id = "";
  for (let i = 0; i < 8; i += 1) id += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${id.slice(0, 4)}-${id.slice(4)}`;
}

export async function createSignal(
  analysis: Analysis,
  config: BotConfig,
  source: "bot" | "manual" | "backtest" = "bot",
): Promise<Signal | null> {
  if (!analysis.actionable) return null;
  const [state] = await db.select().from(runtime).where(eq(runtime.id, 1)).limit(1);
  const now = Date.now();
  if (source === "bot" && state.lastSignalAt && now - new Date(state.lastSignalAt).getTime() < SIGNAL_COOLDOWN_MS) {
    return null;
  }
  const expiresAt = new Date(now + config.duration * (analysis.symbol.includes("HZ") ? 1000 : 2000) + 1500);
  const [created] = await db
    .insert(signals)
    .values({
      publicId: buildPublicId(),
      symbol: analysis.symbol,
      displayName: displayNameFor(analysis.symbol),
      contractType: analysis.actionSide,
      duration: config.duration,
      durationUnit: config.durationUnit,
      confidence: analysis.confidence,
      bias: analysis.biasScore,
      entrySpot: analysis.price,
      entryEpoch: analysis.tickEpoch,
      entryTime: new Date(analysis.tickEpoch * 1000),
      expiresAt,
      status: "pending",
      source,
      summary: analysis.summary,
      analysis: trimAnalysis(analysis),
    })
    .returning();
  await db.update(runtime).set({ lastSignalAt: new Date(), updatedAt: new Date() }).where(eq(runtime.id, 1));
  await logEvent("info", `Signal ${created.publicId} · ${analysis.actionSide} ${analysis.symbol} @ ${analysis.confidence}%`, {
    checks: analysis.checks.filter((c) => c.passed).map((c) => c.key),
  });
  return created;
}

/* ------------------------------------------------------------------ */
/* Engine cycle                                                       */
/* ------------------------------------------------------------------ */

export type CycleResult = {
  symbol: string;
  /** Null when the cycle was skipped because no live Deriv tape existed. */
  analysis: Analysis | null;
  source: string;
  signalId: string | null;
  tradeId: number | null;
  mode: string;
  gateReason: string;
};

let cyclePromise: Promise<CycleResult> | null = null;

export async function runCycle(trigger: "auto" | "manual" | "poll"): Promise<CycleResult> {
  if (cyclePromise) return cyclePromise;
  cyclePromise = executeCycle(trigger).finally(() => {
    cyclePromise = null;
  });
  return cyclePromise;
}

async function executeCycle(trigger: "auto" | "manual" | "poll"): Promise<CycleResult> {
  const { config, running: stateBefore } = await ensureRows();
  const now = Date.now();
  const tickCache = new Map<string, Tick[]>();

  let state = stateBefore;
  const dayKey = utcDayKey();
  if (state.dayKey !== dayKey) {
    await db
      .update(runtime)
      .set({ dayKey, wins: 0, losses: 0, sessionPnl: 0, consecutiveLosses: 0, tradesCount: 0, updatedAt: new Date() })
      .where(eq(runtime.id, 1));
    state = { ...state, dayKey, wins: 0, losses: 0, sessionPnl: 0, consecutiveLosses: 0, tradesCount: 0 };
    await logEvent("info", "New UTC session — daily counters reset");
  }

  const market = await getMarket(config.symbol, trigger === "manual");
  tickCache.set(config.symbol, market.ticks);

  // No live Deriv ticks (first boot or mid-reconnect). Skip the cycle rather
  // than analyse a feed that does not exist — this app never invents prices.
  if (market.ticks.length < 60) {
    const reason = market.error ?? "Deriv feed is not connected";
    await db
      .update(runtime)
      .set({ lastHeartbeat: new Date(), lastError: `Waiting for Deriv live feed: ${reason}`.slice(0, 240) })
      .where(eq(runtime.id, 1));
    return {
      symbol: config.symbol,
      analysis: null,
      source: market.source,
      signalId: null,
      tradeId: null,
      mode: stateBefore.engineMode,
      gateReason: `No live feed yet (${reason})`,
    };
  }

  const analysis = analyzeTicks(market.ticks, {
    symbol: config.symbol,
    minClearance: config.minClearance,
    duration: config.duration,
    durationUnit: config.durationUnit,
    payoutRate: config.payoutRate,
    strategy: config.strategy,
  });

  await db
    .update(runtime)
    .set({
      lastHeartbeat: new Date(),
      lastCycleAt: new Date(),
      lastAnalysis: analysis,
      lastPrice: analysis.price,
      feedSource: market.source,
      lastError: market.error ? `Feed fallback: ${market.error}` : null,
      updatedAt: new Date(),
    })
    .where(eq(runtime.id, 1));

  // 1. settle exits + pending public signals
  const openPaper = await db
    .select()
    .from(trades)
    .where(and(eq(trades.status, "open"), eq(trades.mode, "paper")))
    .limit(20);
  await settlePaperTrades(openPaper, tickCache);

  const openDeriv = await db
    .select()
    .from(trades)
    .where(and(eq(trades.status, "open"), inArray(trades.mode, ["demo", "live"])))
    .limit(20);
  let accountById = new Map<string, Account>();
  if (openDeriv.length > 0) {
    const ids = [...new Set(openDeriv.map((trade) => trade.accountId).filter((id): id is number => typeof id === "number"))];
    if (ids.length > 0) {
      const rows = await db.select().from(accounts).where(inArray(accounts.id, ids));
      accountById = new Map(rows.map((row) => [String(row.id), row]));
    }
    await settleDerivTrades(openDeriv, accountById);
  }

  const pending = await db.select().from(signals).where(eq(signals.status, "pending")).orderBy(desc(signals.id)).limit(30);
  await evaluatePendingSignals(pending, tickCache);

  // 2. fresh signal
  let createdSignal: Signal | null = null;
  if (config.publishSignals) {
    createdSignal = await createSignal(analysis, config, "bot");
  }

  // 3. risk gate + execution
  const [{ count: openCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(trades)
    .where(eq(trades.status, "open"));

  const activeAccount = config.activeAccountId
    ? (await db.select().from(accounts).where(eq(accounts.id, config.activeAccountId)).limit(1))[0] ?? null
    : null;

  const [freshRuntime] = await db.select().from(runtime).where(eq(runtime.id, 1)).limit(1);
  const gate = await evaluateGate(config, freshRuntime, { openTrades: openCount, account: activeAccount, now });

  let tradeId: number | null = null;
  const fundedBlocked = gate.mode !== "paper" && market.source !== "deriv";
  if (fundedBlocked && gate.allowed && analysis.actionable) {
    await logEvent("warning", "Funded execution blocked: no live Deriv feed, refusing to trade");
  }
  if (gate.allowed && analysis.actionable && !fundedBlocked) {
    if (gate.mode === "paper") {
      const [createdTrade] = await db
        .insert(trades)
        .values({
          signalId: createdSignal?.id ?? null,
          mode: "paper",
          symbol: config.symbol,
          contractType: analysis.actionSide,
          stake: gate.stake,
          entrySpot: analysis.price,
          entryEpoch: analysis.tickEpoch,
          duration: config.duration,
          durationUnit: config.durationUnit,
          confidence: analysis.confidence,
          status: "open",
        })
        .returning();
      tradeId = createdTrade.id;
      await db
        .update(runtime)
        .set({ lastTradeAt: new Date(), tradesCount: freshRuntime.tradesCount + 1, updatedAt: new Date() })
        .where(eq(runtime.id, 1));
      await logEvent("success", `Paper ${analysis.actionSide} ${config.symbol} opened @ ${analysis.price} · stake ${gate.stake}`);
    } else if (activeAccount) {
      const token = decryptToken(activeAccount.token);
      try {
        // Route to the API that accepted this token: legacy tokens authorise on
        // the socket itself, v1 tokens need the per-account OTP exchange.
        const result =
          activeAccount.api === "legacy"
            ? await legacyPlaceTrade({
                token,
                symbol: config.symbol,
                side: analysis.actionSide,
                stake: gate.stake,
                duration: config.duration,
                durationUnit: config.durationUnit,
                currency: activeAccount.currency,
              })
            : await placeDerivTrade({
                token,
                accountId: activeAccount.loginId,
                appId: activeAccount.appId,
                symbol: config.symbol,
                side: analysis.actionSide,
                stake: gate.stake,
                duration: config.duration,
                durationUnit: config.durationUnit,
                currency: activeAccount.currency,
              });
        const [createdTrade] = await db
          .insert(trades)
          .values({
            signalId: createdSignal?.id ?? null,
            accountId: activeAccount.id,
            mode: gate.mode,
            contractId: result.contractId,
            proposalId: result.proposalId,
            symbol: config.symbol,
            contractType: analysis.actionSide,
            stake: result.buyPrice || gate.stake,
            entrySpot: result.entrySpot || analysis.price,
            entryEpoch: result.entryEpoch,
            duration: config.duration,
            durationUnit: config.durationUnit,
            payout: result.payout,
            confidence: analysis.confidence,
            status: "open",
          })
          .returning();
        tradeId = createdTrade.id;
        await db
          .update(runtime)
          .set({ lastTradeAt: new Date(), tradesCount: freshRuntime.tradesCount + 1, updatedAt: new Date() })
          .where(eq(runtime.id, 1));
        await db
          .update(accounts)
          .set({
            balance: result.balanceAfter || activeAccount.balance,
            lastSyncAt: new Date(),
            status: "connected",
            lastError: null,
          })
          .where(eq(accounts.id, activeAccount.id));
        await logEvent(
          "success",
          `${gate.mode.toUpperCase()} ${analysis.actionSide} ${config.symbol} · contract ${result.contractId} · stake ${result.buyPrice.toFixed(2)} ${activeAccount.currency}`,
        );
      } catch (error) {
        const message = explainDerivFailure(error, {
          transport: activeAccount.api === "legacy" ? "ws" : "rest",
          api: activeAccount.api === "legacy" ? "legacy" : "v1",
          appId: derivAppId(),
        });
        // An auth failure means every later cycle would fail the same way:
        // mark the account so the console shows it instead of looping.
        const authFailure = error instanceof DerivError && (error.status === 401 || error.status === 403);
        if (authFailure) {
          await db
            .update(accounts)
            .set({ status: "error", lastError: message.slice(0, 240), lastSyncAt: new Date() })
            .where(eq(accounts.id, activeAccount.id));
        }
        await db.insert(trades).values({
          signalId: createdSignal?.id ?? null,
          accountId: activeAccount.id,
          mode: gate.mode,
          symbol: config.symbol,
          contractType: analysis.actionSide,
          stake: gate.stake,
          entrySpot: analysis.price,
          entryEpoch: analysis.tickEpoch,
          duration: config.duration,
          durationUnit: config.durationUnit,
          confidence: analysis.confidence,
          status: "failed",
          error: message.slice(0, 240),
        });
        await db.update(runtime).set({ lastError: message.slice(0, 240), updatedAt: new Date() }).where(eq(runtime.id, 1));
        await logEvent("error", `Deriv order rejected: ${message}`);
      }
    }
  }

  // 4. refresh balance occasionally
  if (activeAccount && (!activeAccount.lastSyncAt || now - new Date(activeAccount.lastSyncAt).getTime() > 45_000)) {
    try {
      const accountToken = decryptToken(activeAccount.token);
      const balance =
        activeAccount.api === "legacy"
          ? await legacyBalance(accountToken)
          : await fetchDerivBalance(accountToken, activeAccount.loginId, activeAccount.appId);
      if (balance !== null && Number.isFinite(balance)) {
        await db.update(accounts).set({ balance, lastSyncAt: new Date(), status: "connected", lastError: null }).where(eq(accounts.id, activeAccount.id));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Balance sync failed";
      await db.update(accounts).set({ lastSyncAt: new Date(), lastError: message.slice(0, 180) }).where(eq(accounts.id, activeAccount.id));
    }
  }

  return {
    symbol: config.symbol,
    analysis,
    source: market.source,
    signalId: createdSignal?.publicId ?? null,
    tradeId,
    mode: gate.mode,
    gateReason: gate.reason,
  };
}

/* ------------------------------------------------------------------ */
/* Engine control                                                     */
/* ------------------------------------------------------------------ */

export async function startEngine(mode?: "paper" | "demo" | "live") {
  const { config } = await ensureRows();
  const activeAccount = config.activeAccountId
    ? (await db.select().from(accounts).where(eq(accounts.id, config.activeAccountId)).limit(1))[0] ?? null
    : null;
  const resolvedMode = mode ?? (!activeAccount ? "paper" : activeAccount.isVirtual ? "demo" : "live");
  if (resolvedMode !== "paper" && !activeAccount) {
    throw new Error("Connect your Deriv token before starting a demo or live engine.");
  }
  if (resolvedMode === "demo" && activeAccount && !activeAccount.isVirtual) {
    throw new Error("Demo engine needs a demo-account token. Add or select your VRTC account first.");
  }
  if (resolvedMode === "live" && activeAccount?.isVirtual) {
    throw new Error("Live engine needs a real-account token. Add or select your real account first.");
  }
  if (resolvedMode === "live" && !config.liveArmed) {
    throw new Error("Live trading is locked. Arm the live account with the explicit confirmation first.");
  }
  if (resolvedMode !== "paper" && activeAccount?.status !== "connected") {
    throw new Error("The active account is not connected. Re-add its token.");
  }
  await db
    .update(runtime)
    .set({ running: true, engineMode: resolvedMode, startedAt: new Date(), stopReason: null, lastError: null, updatedAt: new Date() })
    .where(eq(runtime.id, 1));
  await logEvent("success", `Engine started in ${resolvedMode.toUpperCase()} mode · ${config.symbol} · ${config.duration} ticks`);
  await startLoop();
  return { mode: resolvedMode };
}

export async function stopEngine(reason = "Stopped from console") {
  const { running } = await ensureRows();
  await db
    .update(runtime)
    .set({ running: false, stopReason: reason, updatedAt: new Date() })
    .where(eq(runtime.id, 1));
  if (running.running) await logEvent("warning", `Engine stopped — ${reason}`);
}

export async function resetSession() {
  await ensureRows();
  await db
    .update(runtime)
    .set({
      sessionPnl: 0,
      consecutiveLosses: 0,
      wins: 0,
      losses: 0,
      tradesCount: 0,
      stopReason: null,
      dayKey: utcDayKey(),
      updatedAt: new Date(),
    })
    .where(eq(runtime.id, 1));
  await logEvent("info", "Session counters reset");
}

/** Markets the hub must always keep streaming, regardless of who is watching. */
const PINNED_SYMBOLS = ["R_100"];

/** In-flight discovery, so a burst of requests does not open parallel round trips. */
let discovery: Promise<unknown> | null = null;

/**
 * Keeps a live Deriv stream open for the whole instrument catalogue from
 * process start until shutdown, and advances a cycle as soon as a fresh tick
 * lands — the socket pushes, so the engine reacts in ~1 tick instead of
 * waiting out its poll interval.
 *
 * Every instrument is pinned, which is what makes the hub stream them all:
 * `evictIdle` only drops sockets that are unpinned *and* unreferenced, so the
 * cap on idle symbols never applies to the catalogue. `SYMBOLS` is re-read on
 * each call because discovery can widen it at runtime.
 */
export function ensureFeed() {
  const hub = feedHub();
  for (const symbol of SYMBOLS) hub.ensure(symbol, { pinned: true });

  if (!discovery) {
    discovery = discoverSynthetics()
      .then(() => {
        // Pin anything Deriv added that the bundled list did not know about.
        for (const symbol of SYMBOLS) hub.ensure(symbol, { pinned: true });
      })
      .catch(() => undefined)
      .finally(() => {
        discovery = null;
      });
  }

  const globals = globalThis as typeof globalThis & { __pulsebotFeedWired?: boolean };
  if (globals.__pulsebotFeedWired) return;
  globals.__pulsebotFeedWired = true;

  let lastTickEpoch = 0;
  let sinceLastCycle = 0;
  for (const symbol of PINNED_SYMBOLS) {
    hub.onTick(symbol, (_symbol, tick) => {
      if (tick.epoch === lastTickEpoch) return;
      lastTickEpoch = tick.epoch;
      sinceLastCycle += 1;
      // React on the first fresh tick, then every 3rd to stay within the
      // cycle's own cooldowns (signal cooldown, trade cooldown).
      if (sinceLastCycle < 3) return;
      sinceLastCycle = 0;
      const loop = loopState();
      if (loop.inFlight) return;
      loop.inFlight = true;
      void (async () => {
        try {
          const { running } = await ensureRows();
          if (running.running) await runCycle("auto");
        } catch {
          /* logged by the interval loop */
        } finally {
          loop.inFlight = false;
        }
      })();
    });
  }
}

export function startLoop() {
  const loop = loopState();
  ensureFeed();
  if (loop.timer) return;
  loop.timer = setInterval(() => {
    void (async () => {
      if (loop.inFlight) return;
      loop.inFlight = true;
      try {
        const { running } = await ensureRows();
        if (running.running) await runCycle("auto");
        else await db.update(runtime).set({ lastHeartbeat: new Date() }).where(eq(runtime.id, 1));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Engine cycle failed";
        try {
          await db.update(runtime).set({ lastError: message.slice(0, 240), lastHeartbeat: new Date() }).where(eq(runtime.id, 1));
        } catch {
          /* database unavailable */
        }
      } finally {
        loop.inFlight = false;
      }
    })();
  }, ENGINE_INTERVAL_MS);
  if (typeof loop.timer.unref === "function") loop.timer.unref();
  // Resume immediately after a restart if the engine was left running.
  void (async () => {
    if (loop.inFlight) return;
    loop.inFlight = true;
    try {
      const { running } = await ensureRows();
      if (running.running) await runCycle("auto");
    } catch {
      /* surfaced on the next interval tick */
    } finally {
      loop.inFlight = false;
    }
  })();
}

/** Called by API routes so the engine keeps cycling while the server is alive. */
export function ensureRuntime() {
  // Synchronous: sets the interval before returning, so a freshly started
  // process resumes trading on the first request instead of waiting for a tick.
  startLoop();
}

/* ------------------------------------------------------------------ */
/* Accounts                                                           */
/* ------------------------------------------------------------------ */

/**
 * Shared tail for both auth paths: persist the account, make it active, log it.
 * Kept in one place so OAuth and PAT connections cannot drift apart in their
 * risk behaviour (demo preferred, live never auto-armed).
 */
async function upsertAccount(input: {
  accountId: string;
  alias: string | null;
  token: string;
  isVirtual: boolean;
  currency: string;
  balance: number;
  api: "v1" | "legacy";
  appId: string | null;
  tokenKind: "oauth" | "pat" | "legacy";
  tokenExpiresAt: Date | null;
  label?: string;
  source: string;
}): Promise<Account> {
  const accountType = input.isVirtual ? "demo" : "live";
  const existing = (await db.select().from(accounts).where(eq(accounts.loginId, input.accountId)).limit(1))[0];
  const values = {
    label: input.label?.trim() || `${input.isVirtual ? "Demo" : "Real"} · ${input.accountId}`,
    loginId: input.accountId,
    loginIdAlias: input.alias,
    token: encryptToken(input.token),
    accountType,
    currency: input.currency,
    balance: input.balance,
    isVirtual: input.isVirtual,
    status: "connected",
    lastError: null,
    lastSyncAt: new Date(),
    // Remember which API accepted the token, and the app id it was accepted
    // under, so every later call routes correctly.
    api: input.api,
    appId: input.appId,
    tokenKind: input.tokenKind,
    tokenExpiresAt: input.tokenExpiresAt,
  };
  let row: Account;
  if (existing) {
    [row] = await db.update(accounts).set(values).where(eq(accounts.id, existing.id)).returning();
  } else {
    [row] = await db.insert(accounts).values(values).returning();
  }
  const { config } = await ensureRows();
  await db
    .update(botConfig)
    .set({ activeAccountId: row.id, liveArmed: input.isVirtual ? config.liveArmed : false, updatedAt: new Date() })
    .where(eq(botConfig.id, 1));
  await logEvent(
    "success",
    `${input.isVirtual ? "Demo" : "Real"} account ${input.accountId} connected via ${input.source} (${maskToken(input.token)})`,
    { currency: input.currency, balance: input.balance, api: input.api },
  );
  return row;
}

/**
 * Connect the account behind the current Deriv OAuth authorisation.
 *
 * This is the primary path: no token is pasted and no app-id header is needed,
 * because the access token identifies the application. A demo account is
 * preferred; live trading still stays disarmed until the operator arms it.
 */
/**
 * Link OAuth accounts — every one the grant can reach, unless a single kind is
 * asked for.
 *
 * This used to link exactly one account and always preferred demo
 * (`resolved.demo ?? resolved.real`). One Deriv login owns both a demo and a
 * real account, so authorising successfully still left the console with a demo
 * login and no way to reach the real one: `Link account` re-linked the demo
 * account it already had, and the live interlock stayed locked with "connect a
 * real account" pointing at a button that provably could not do it.
 *
 * The grant already covers both. Linking them both is the honest reading of
 * "authorise this app".
 */
export async function connectOAuthAccount(
  label?: string,
  kind: "all" | "demo" | "real" = "all",
): Promise<Account[]> {
  const resolved = await resolveOAuthAccounts();
  const targets =
    kind === "demo"
      ? resolved.demo
        ? [resolved.demo]
        : []
      : kind === "real"
        ? resolved.real
          ? [resolved.real]
          : []
        : resolved.available;

  if (targets.length === 0) {
    throw new Error(
      kind === "real"
        ? "This Deriv login has no real Options Trading account. Create one on Deriv, then authorise again."
        : "Deriv returned no Options Trading account for this authorisation.",
    );
  }

  const [tokenRow] = await db.select().from(oauthTokens).where(eq(oauthTokens.id, resolved.tokenId)).limit(1);
  await db.update(oauthTokens).set({ lastUsedAt: new Date() }).where(eq(oauthTokens.id, resolved.tokenId));

  const linked: Account[] = [];
  for (const target of targets) {
    linked.push(
      await upsertAccount({
        accountId: target.accountId,
        alias: target.alias ?? null,
        token: resolved.accessToken,
        isVirtual: target.accountType === "demo",
        currency: target.currency,
        balance: target.balance,
        api: "v1",
        appId: null,
        tokenKind: "oauth",
        tokenExpiresAt: tokenRow?.expiresAt ?? null,
        label: targets.length > 1 ? `${label ?? ""}`.trim() || undefined : label,
        source: "OAuth 2.0",
      }),
    );
  }
  return linked;
}

/**
 * Connect a pasted Personal Access Token. Still supported — Deriv documents PAT
 * as a first-class auth method — but OAuth is preferred because the credential
 * expires and never has to be copied by hand.
 */
export async function connectAccount(rawToken: string, label?: string): Promise<Account> {
  const token = rawToken.trim();
  if (token.length < 10) throw new Error("That does not look like a Deriv API token.");

  const set = await resolveDerivAccounts(token);
  if (!set.demo && !set.real) throw new Error("Deriv returned no Options Trading account for this token.");
  const chosen = set.demo ?? set.real!;

  return upsertAccount({
    accountId: chosen.accountId,
    alias: chosen.alias ?? null,
    token,
    isVirtual: chosen.accountType === "demo",
    currency: chosen.currency,
    balance: chosen.balance,
    api: set.api,
    appId: set.appId,
    tokenKind: set.api === "legacy" ? "legacy" : "pat",
    tokenExpiresAt: null,
    label,
    source: set.api === "v1" ? "Options API v1 (PAT)" : "legacy WebSocket API",
  });
}

/** OAuth connection status for the console, safe to expose. */
export async function oauthStatus() {
  const state = await currentOAuthToken();
  const [app] = await db.select().from(derivApps).orderBy(derivApps.id).limit(1);
  const fromEnv = envClientCredentials();
  // Env credentials count as configured: they are how a serverless deployment
  // keeps the app identity across instances.
  const clientId = fromEnv?.clientId ?? app?.clientId ?? null;
  return {
    configured: Boolean(clientId),
    clientId,
    redirectUri: app?.redirectUri ?? process.env.DERIV_REDIRECT_URI?.trim() ?? null,
    scopes: app?.scopes ?? DEFAULT_SCOPES,
    status: state.status,
    expiresAt: state.status === "ready" ? state.expiresAt?.toISOString() ?? null : null,
    message: state.status === "ready" ? null : state.message,
    credentialsFromEnv: Boolean(fromEnv),
    durableStorage: databaseKind === "postgres",
  };
}

/** Disconnect the OAuth grant and any accounts that were using it. */
export async function disconnectOAuth(): Promise<number> {
  await revokeOAuthGrant();
  const rows = await db.select().from(accounts).where(eq(accounts.tokenKind, "oauth"));
  for (const row of rows) await removeAccount(row.id);
  await logEvent("warning", `Deriv OAuth authorisation removed${rows.length ? ` · ${rows.length} account(s) disconnected` : ""}`);
  return rows.length;
}

export async function selectAccount(id: number) {
  const [row] = await db.select().from(accounts).where(eq(accounts.id, id)).limit(1);
  if (!row) throw new Error("Account not found");
  await db
    .update(botConfig)
    .set({ activeAccountId: row.id, liveArmed: row.isVirtual ? false : false, updatedAt: new Date() })
    .where(eq(botConfig.id, 1));
  await db.update(runtime).set({ running: false, stopReason: "Account switched", updatedAt: new Date() }).where(eq(runtime.id, 1));
  await logEvent("info", `Active account switched to ${row.loginId}`);
  return row;
}

export async function removeAccount(id: number) {
  const [row] = await db.select().from(accounts).where(eq(accounts.id, id)).limit(1);
  if (!row) return;
  await db.delete(accounts).where(eq(accounts.id, id));
  const { config } = await ensureRows();
  if (config.activeAccountId === id) {
    await db.update(botConfig).set({ activeAccountId: null, liveArmed: false, updatedAt: new Date() }).where(eq(botConfig.id, 1));
    await db.update(runtime).set({ running: false, stopReason: "Account disconnected", updatedAt: new Date() }).where(eq(runtime.id, 1));
  }
  await logEvent("warning", `Account ${row.loginId} disconnected`);
}

export async function armLive(armed: boolean) {
  await ensureRows();
  await db.update(botConfig).set({ liveArmed: armed, updatedAt: new Date() }).where(eq(botConfig.id, 1));
  if (!armed) {
    await db.update(runtime).set({ running: false, stopReason: "Live trading disarmed", updatedAt: new Date() }).where(eq(runtime.id, 1));
  }
  await logEvent(armed ? "warning" : "info", armed ? "LIVE trading armed — real funds can be used" : "Live trading disarmed");
}

/* ------------------------------------------------------------------ */
/* Config                                                             */
/* ------------------------------------------------------------------ */

export async function updateConfig(patch: Partial<BotConfig>): Promise<BotConfig> {
  const { config: current } = await ensureRows();
  const allowed: Partial<BotConfig> = {};
  const numericKeys: (keyof BotConfig)[] = [
    "symbol",
    "strategy",
    "duration",
    "durationUnit",
    "stake",
    "maxStake",
    "payoutRate",
    "minClearance",
    "cooldownSeconds",
    "maxTradesPerSession",
    "takeProfit",
    "stopLoss",
    "maxConsecutiveLosses",
    "martingaleMultiplier",
    "maxMartingaleSteps",
    "maxOpenTrades",
    "activeAccountId",
  ];
  const booleanKeys: (keyof BotConfig)[] = ["martingale", "autoTrade", "publishSignals", "liveArmed"];
  for (const key of numericKeys) {
    const value = patch[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      (allowed as Record<string, unknown>)[key] = value;
    } else if (typeof value === "string" && key === "symbol") {
      (allowed as Record<string, unknown>)[key] = value;
    } else if (typeof value === "string" && key === "strategy") {
      (allowed as Record<string, unknown>)[key] = value;
    } else if (typeof value === "string" && key === "durationUnit") {
      (allowed as Record<string, unknown>)[key] = value;
    } else if (value === null && key === "activeAccountId") {
      (allowed as Record<string, unknown>)[key] = null;
    }
  }
  for (const key of booleanKeys) {
    const value = patch[key];
    if (typeof value === "boolean") (allowed as Record<string, unknown>)[key] = value;
  }
  // Deriv's proposal schema accepts exactly five duration units and rejects the
  // whole request for anything else, so an unknown one is dropped rather than
  // written — the stored unit survives untouched instead of being corrupted.
  if (typeof allowed.durationUnit === "string" && !isDurationUnit(allowed.durationUnit)) {
    delete allowed.durationUnit;
  }
  // Duration bounds are per unit: "10" means ten ticks on one setting and ten
  // days on another. Clamping against one fixed range is what locked the form
  // to ticks in the first place.
  if (typeof allowed.duration === "number") {
    const unit = allowed.durationUnit ?? current.durationUnit ?? "t";
    const { min, max } = durationLimits(unit);
    allowed.duration = Math.max(min, Math.min(max, Math.round(allowed.duration)));
  }
  if (typeof allowed.stake === "number") allowed.stake = Math.max(0.35, Math.min(50, allowed.stake));
  if (typeof allowed.maxStake === "number") allowed.maxStake = Math.max(0.35, Math.min(200, allowed.maxStake));
  // Clearance is a probability, so it is clamped as one. Touch ships0.03;
  // 0 would mean "trade on any edge at all", which is not a gate.
  if (typeof allowed.minClearance === "number") {
    allowed.minClearance = Math.max(0, Math.min(0.25, Number(allowed.minClearance.toFixed(4))));
  }
  if (typeof allowed.maxOpenTrades === "number") allowed.maxOpenTrades = Math.max(1, Math.min(5, Math.round(allowed.maxOpenTrades)));
  if (typeof allowed.maxTradesPerSession === "number") allowed.maxTradesPerSession = Math.max(1, Math.min(200, Math.round(allowed.maxTradesPerSession)));
  if (typeof allowed.takeProfit === "number") allowed.takeProfit = Math.max(0.5, Math.min(10000, allowed.takeProfit));
  if (typeof allowed.stopLoss === "number") allowed.stopLoss = Math.max(0.5, Math.min(10000, allowed.stopLoss));
  if (typeof allowed.cooldownSeconds === "number") allowed.cooldownSeconds = Math.max(5, Math.min(3600, Math.round(allowed.cooldownSeconds)));
  allowed.updatedAt = new Date();
  const [row] = await db.update(botConfig).set(allowed).where(eq(botConfig.id, 1)).returning();
  return row;
}

/* ------------------------------------------------------------------ */
/* State assembly                                                     */
/* ------------------------------------------------------------------ */

function toSignalDTO(row: Signal): SignalDTO {
  return {
    id: row.id,
    publicId: row.publicId,
    symbol: row.symbol,
    displayName: row.displayName,
    contractType: row.contractType,
    duration: row.duration,
    durationUnit: row.durationUnit,
    confidence: row.confidence,
    bias: row.bias,
    entrySpot: row.entrySpot,
    exitSpot: row.exitSpot,
    entryTime: row.entryTime.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    status: row.status,
    source: row.source,
    summary: row.summary,
    analysis: row.analysis ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toTradeDTO(row: Trade): TradeDTO {
  return {
    id: row.id,
    signalId: row.signalId,
    mode: row.mode,
    contractId: row.contractId,
    symbol: row.symbol,
    contractType: row.contractType,
    stake: row.stake,
    entrySpot: row.entrySpot,
    exitSpot: row.exitSpot,
    payout: row.payout,
    profit: row.profit,
    status: row.status,
    confidence: row.confidence,
    error: row.error,
    openedAt: row.openedAt.toISOString(),
    settledAt: row.settledAt ? row.settledAt.toISOString() : null,
  };
}

function toEventDTO(row: typeof events.$inferSelect): EventDTO {
  return { id: row.id, level: row.level, message: row.message, createdAt: row.createdAt.toISOString() };
}

function toAccountDTO(row: Account): AccountDTO {
  return {
    id: row.id,
    label: row.label,
    loginId: row.loginId,
    accountType: row.accountType,
    currency: row.currency,
    balance: row.balance,
    status: row.status,
    lastError: row.lastError,
    lastSyncAt: row.lastSyncAt ? row.lastSyncAt.toISOString() : null,
    api: row.api,
  };
}

function toConfigDTO(row: BotConfig): ConfigDTO {
  return { ...row, updatedAt: row.updatedAt.toISOString() };
}

function toRuntimeDTO(row: Runtime): RuntimeDTO {
  return {
    running: row.running,
    engineMode: row.engineMode,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    stopReason: row.stopReason,
    sessionPnl: row.sessionPnl,
    consecutiveLosses: row.consecutiveLosses,
    wins: row.wins,
    losses: row.losses,
    tradesCount: row.tradesCount,
    lastTradeAt: row.lastTradeAt ? row.lastTradeAt.toISOString() : null,
    lastSignalAt: row.lastSignalAt ? row.lastSignalAt.toISOString() : null,
    lastCycleAt: row.lastCycleAt ? row.lastCycleAt.toISOString() : null,
    lastHeartbeat: row.lastHeartbeat ? row.lastHeartbeat.toISOString() : null,
    lastError: row.lastError,
    feedSource: row.feedSource,
    heartbeatAgoMs: row.lastHeartbeat ? Date.now() - row.lastHeartbeat.getTime() : null,
  };
}

/**
 * First-run enrichment: replay the real engine over the latest ticks so a fresh
 * deployment has a graded signal tape and a current analysis snapshot. Rows are
 * labelled `replay` and never counted as the live session.
 */
let seedPromise: Promise<void> | null = null;

export async function bootstrapIfEmpty(): Promise<void> {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    try {
      const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(signals);
      if (count > 0) return;
      const { config } = await ensureRows();
      const market = await getMarket(config.symbol, true);
      const ticks = market.ticks;
      if (ticks.length < 120) return; // wait for the live tape before seeding
      const duration = config.duration;
      const liveAnalysis = analyzeTicks(ticks, {
        symbol: config.symbol,
        minClearance: config.minClearance,
        duration,
        durationUnit: config.durationUnit,
        payoutRate: config.payoutRate,
      });
      await db
        .update(runtime)
        .set({
          lastAnalysis: liveAnalysis,
          lastPrice: liveAnalysis.price,
          lastHeartbeat: new Date(),
          lastCycleAt: new Date(),
          feedSource: market.source,
          lastError: market.error ? `Feed fallback: ${market.error}` : null,
          updatedAt: new Date(),
        })
        .where(eq(runtime.id, 1));

      const staging: {
        analysis: Analysis;
        entryTick: Tick;
        exitTick: Tick;
        result: "won" | "lost" | "void";
      }[] = [];
      let index = 110;
      while (index < ticks.length - duration - 2 && staging.length < 7) {
        const window = ticks.slice(Math.max(0, index - 180), index + 1);
        const analysis = analyzeTicks(window, {
          symbol: config.symbol,
          minClearance: config.minClearance,
          duration,
          durationUnit: config.durationUnit,
          payoutRate: config.payoutRate,
        });
        if (analysis.actionable) {
          const entryTick = ticks[index];
          const exitTick = ticks[index + duration];
          staging.push({
            analysis,
            entryTick,
            exitTick,
            result: settleRiseFall(analysis.actionSide, entryTick.quote, exitTick.quote),
          });
          index += 12;
        } else {
          index += 3;
        }
      }

      let created = 0;
      for (const [position, row] of staging.entries()) {
        try {
          const entryTime = new Date(row.entryTick.epoch * 1000);
          const [signal] = await db
            .insert(signals)
            .values({
              publicId: buildPublicId(),
              symbol: row.analysis.symbol,
              displayName: row.analysis.displayName,
              contractType: row.analysis.actionSide,
              duration,
              durationUnit: config.durationUnit,
              confidence: row.analysis.confidence,
              bias: row.analysis.biasScore,
              entrySpot: row.entryTick.quote,
              exitSpot: row.exitTick.quote,
              entryEpoch: row.entryTick.epoch,
              entryTime,
              expiresAt: new Date(row.exitTick.epoch * 1000),
              status: row.result,
              source: "replay",
              summary: row.analysis.summary,
              analysis: trimAnalysis(row.analysis),
              createdAt: entryTime,
            })
            .returning();
          created += 1;
          if (position < 5) {
            const profit = row.result === "won" ? Number((config.stake * config.payoutRate).toFixed(2)) : -config.stake;
            await db.insert(trades).values({
              signalId: signal.id,
              mode: "replay",
              symbol: row.analysis.symbol,
              contractType: row.analysis.actionSide,
              stake: config.stake,
              entrySpot: row.entryTick.quote,
              exitSpot: row.exitTick.quote,
              entryEpoch: row.entryTick.epoch,
              duration,
              durationUnit: config.durationUnit,
              payout: Number((config.stake + profit).toFixed(2)),
              profit,
              status: row.result,
              confidence: row.analysis.confidence,
              openedAt: entryTime,
              settledAt: new Date(row.exitTick.epoch * 1000),
            });
          }
        } catch {
          /* skip a colliding public id and continue */
        }
      }
      if (created > 0) {
        await logEvent(
          "info",
          `Replayed ${created} historical signals on ${config.symbol} from ${market.source} ticks to seed the tape`,
        );
      }
    } catch {
      /* bootstrap is best-effort */
    } finally {
      seedPromise = null;
    }
  })();
  return seedPromise;
}

export async function listSignals(limit = 24): Promise<SignalDTO[]> {
  await bootstrapIfEmpty();
  const rows = await db.select().from(signals).orderBy(desc(signals.id)).limit(limit);
  return rows.map(toSignalDTO);
}

export async function getSignalByPublicId(publicId: string): Promise<SignalDTO | null> {
  const [row] = await db.select().from(signals).where(eq(signals.publicId, publicId)).limit(1);
  return row ? toSignalDTO(row) : null;
}

export async function getState(): Promise<BotState> {
  await bootstrapIfEmpty();
  const { config, running } = await ensureRows();
  const accountRows = await db.select().from(accounts).orderBy(desc(accounts.id));
  const signalRows = await db.select().from(signals).orderBy(desc(signals.id)).limit(24);
  const tradeRows = await db.select().from(trades).orderBy(desc(trades.id)).limit(40);
  // The ledger needs every settled trade, not the 40 that fit the tape: an
  // interval computed from the visible window would understate the sample.
  const ledgerRows = await db
    .select({
      symbol: trades.symbol,
      contractType: trades.contractType,
      duration: trades.duration,
      durationUnit: trades.durationUnit,
      stake: trades.stake,
      payout: trades.payout,
      profit: trades.profit,
      status: trades.status,
      mode: trades.mode,
    })
    .from(trades)
    .orderBy(desc(trades.id))
    .limit(2_000);
  const eventRows = await db.select().from(events).orderBy(desc(events.id)).limit(18);

  const settled = tradeRows.filter((trade) => ["won", "lost", "void"].includes(trade.status));
  const closedSignals = signalRows.filter((signal) => ["won", "lost", "void"].includes(signal.status));
  const wins = closedSignals.filter((signal) => signal.status === "won").length;
  const losses = closedSignals.filter((signal) => signal.status === "lost").length;
  const voids = closedSignals.filter((signal) => signal.status === "void").length;
  const resolved = wins + losses;

  const equitySorted = [...settled].sort(
    (a, b) => (a.settledAt?.getTime() ?? 0) - (b.settledAt?.getTime() ?? 0),
  );
  let cumulative = 0;
  const equity = equitySorted.map((trade, index) => {
    cumulative += trade.profit ?? 0;
    return { label: `#${index + 1}`, value: Number(cumulative.toFixed(2)) };
  });

  const symbolMap = new Map<string, { wins: number; losses: number }>();
  for (const signal of closedSignals) {
    const entry = symbolMap.get(signal.symbol) ?? { wins: 0, losses: 0 };
    if (signal.status === "won") entry.wins += 1;
    if (signal.status === "lost") entry.losses += 1;
    symbolMap.set(signal.symbol, entry);
  }

  const stats: StatsDTO = {
    totalSignals: signalRows.length,
    settledSignals: closedSignals.length,
    wins,
    losses,
    voids,
    winRate: resolved === 0 ? 0 : Number(((wins / resolved) * 100).toFixed(1)),
    openTrades: tradeRows.filter((trade) => trade.status === "open").length,
    netPnl: Number(settled.reduce((acc, trade) => acc + (trade.profit ?? 0), 0).toFixed(2)),
    avgConfidence:
      signalRows.length === 0
        ? 0
        : Number((signalRows.reduce((acc, signal) => acc + signal.confidence, 0) / signalRows.length).toFixed(1)),
    equity,
    bySymbol: [...symbolMap.entries()].map(([symbol, row]) => ({
      symbol,
      wins: row.wins,
      losses: row.losses,
      winRate: row.wins + row.losses === 0 ? 0 : Number(((row.wins / (row.wins + row.losses)) * 100).toFixed(1)),
    })),
  };

  return {
    config: toConfigDTO(config),
    runtime: toRuntimeDTO(running),
    analysis: running.lastAnalysis ?? null,
    accounts: accountRows.map(toAccountDTO),
    activeAccount: accountRows.find((row) => row.id === config.activeAccountId)
      ? toAccountDTO(accountRows.find((row) => row.id === config.activeAccountId) as Account)
      : null,
    signals: signalRows.map(toSignalDTO),
    trades: tradeRows.map(toTradeDTO),
    events: eventRows.map(toEventDTO),
    stats,
    // Measured evidence, not a claim: see src/lib/expectancy.ts.
    ledger: buildLedger(ledgerRows as LedgerTrade[]),
    serverTime: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* Backtest                                                           */
/* ------------------------------------------------------------------ */

export async function runBacktest(input: {
  symbol: string;
  /** Minimum modelled clearance over break-even, as a probability (0.03 = 3 pts). */
  minClearance: number;
  duration: number;
  payoutRate: number;
  tickCount?: number;
}): Promise<BacktestResult> {
  const market = await getMarket(input.symbol, true);
  const ticks = market.ticks;
  const executed: BacktestTrade[] = [];
  let index = 90;
  const cooldown = Math.max(3, input.duration);
  while (index < ticks.length - input.duration) {
    const window = ticks.slice(Math.max(0, index - 180), index + 1);
    const analysis = analyzeTicks(window, {
      symbol: input.symbol,
      minClearance: input.minClearance,
      duration: input.duration,
      payoutRate: input.payoutRate,
    });
    if (analysis.actionable) {
      const entry = ticks[index].quote;
      const exit = ticks[index + input.duration].quote;
      const result = settleRiseFall(analysis.actionSide, entry, exit);
      executed.push({
        epoch: ticks[index].epoch,
        side: analysis.actionSide,
        entrySpot: entry,
        exitSpot: exit,
        confidence: analysis.confidence,
        result,
      });
      index += cooldown;
      continue;
    }
    index += 1;
  }

  const wins = executed.filter((trade) => trade.result === "won").length;
  const losses = executed.filter((trade) => trade.result === "lost").length;
  const voids = executed.filter((trade) => trade.result === "void").length;
  const resolved = wins + losses;
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const trade of executed) {
    cumulative += trade.result === "won" ? input.payoutRate : trade.result === "lost" ? -1 : 0;
    peak = Math.max(peak, cumulative);
    maxDrawdown = Math.min(maxDrawdown, cumulative - peak);
  }
  return {
    symbol: input.symbol,
    displayName: displayNameFor(input.symbol),
    ticksTested: ticks.length,
    trades: executed.slice(-200),
    wins,
    losses,
    voids,
    winRate: resolved === 0 ? 0 : Number(((wins / resolved) * 100).toFixed(1)),
    netPnl: Number(cumulative.toFixed(2)),
    maxDrawdown: Number(maxDrawdown.toFixed(2)),
    breakEvenWinRate: Number((100 / (1 + input.payoutRate)).toFixed(2)),
    expectancy: executed.length === 0 ? 0 : Number((cumulative / executed.length).toFixed(3)),
    source: market.source,
    duration: input.duration,
    minClearance: input.minClearance,
  };
}
