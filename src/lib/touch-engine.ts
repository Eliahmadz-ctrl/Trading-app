/**
 * The Touch / No Touch engine — server-side, on a loop, with the same rails the
 * Rise/Fall terminal enforces before every order.
 *
 * Why this exists as a separate module from `touch-bot.ts`:
 *
 * `touch-bot.ts` answers "what is the best barrier to buy right now". That is a
 * single measurement. An engine has to answer a different and harder set of
 * questions — am I allowed to trade at all, how many have I already traded this
 * session, have I lost too many in a row, is the last order still open, has the
 * venue cooled me down — and it has to answer them from persisted state so a
 * cold start does not reset the session.
 *
 * The rails are deliberately the same rules as `evaluateGate` in `bot.ts`,
 * restated rather than imported: that function takes a Rise/Fall config and
 * runtime shape, and quietly reusing it here would mean one of the two
 * strategies could change the other's limits. What matters is that the *rules*
 * hold — trade cap, stop-loss, take-profit, consecutive losses, one open
 * position, cooldown, and a funded account that actually matches the mode.
 *
 * Without this file the Touch bot could never run unattended: it would measure a
 * qualified barrier, place one order when a human clicked, and stop. There would
 * be no session counters and therefore no way for the stop-loss to ever fire.
 */

import { and, desc, eq, ne } from "drizzle-orm";
import { db } from "@/db";
import { accounts, events, runtime, touchConfig, touchRuntime, trades } from "@/db/schema";
import type { Account, TouchConfig, TouchRuntime } from "@/db/schema";
import { decryptToken } from "@/lib/crypto";
import { DerivError } from "@/lib/deriv-auth";

/**
 * Decrypt a stored token, and refuse loudly if it comes back empty.
 *
 * `decryptToken` returns `""` when there is no `APP_SECRET` or when the ciphertext
 * was written with a different key. Sending that empty string to Deriv produces a
 * venue error about the token, which reads as "your token is bad" when the real
 * fault is local key management — and the operator has no way to tell the
 * difference. Paper mode never decrypts anything, so this failure is invisible
 * until someone starts a demo engine for the first time, which is precisely when
 * they are least able to debug it.
 */
function resolveAccountToken(account: { loginId: string; token: string }): string {
  const token = decryptToken(account.token);
  if (!token) {
    throw new DerivError(
      `The stored Deriv token for ${account.loginId} could not be decrypted. ` +
        "Nothing was sent to Deriv. APP_SECRET is missing or has changed since the account was connected — " +
        "restore that variable, or reconnect the account on the terminal.",
      "token_unreadable",
    );
  }
  return token;
}
import { fetchDerivBalance, fetchDerivContract, fetchDerivTicks } from "@/lib/deriv-trading";
import { explainDerivTransport } from "@/lib/deriv-socket";
import { chooseTouchTrade, estimateVolatility, symbolDecimals } from "@/lib/touch-bot";
import { touchProbability } from "@/lib/touch";
import { logEvent } from "@/lib/bot";
import type { TouchCycleResult } from "@/lib/touch-bot";

/** How often the loop wakes. One cycle costs ~8 Deriv round trips. */
const ENGINE_INTERVAL_MS = 20_000;
/** A Touch leg lasts minutes; nothing newer than this is worth quoting again. */
const MAX_OPEN_LEG_MS = 30 * 60 * 1000;

export type TouchGate = {
  allowed: boolean;
  reason: string;
  mode: "paper" | "demo" | "live";
  stake: number;
};

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */

/**
 * The second bot's strategy name in `trades`.
 *
 * Deliberately NOT "touch": both bots buy ONETOUCH/NOTOUCH contracts, but they
 * are separate runs with separate ledgers and their own settlement and counting.
 * Sharing the strategy value would let each engine settle the other's legs — the
 * Touch engine would apply a ladder leg's P&L to its own consecutive-loss rail,
 * and a ladder reset would be invisible. Every Touch query therefore excludes it
 * explicitly.
 */
export const COMPOUND_STRATEGY = "touch-compound";

export async function ensureTouchRows(): Promise<{ config: TouchConfig; state: TouchRuntime }> {
  await db.insert(touchConfig).values({ id: 1 }).onConflictDoNothing();
  await db.insert(touchRuntime).values({ id: 1 }).onConflictDoNothing();
  const [config] = await db.select().from(touchConfig).where(eq(touchConfig.id, 1)).limit(1);
  const [state] = await db.select().from(touchRuntime).where(eq(touchRuntime.id, 1)).limit(1);
  return { config, state };
}

async function freshState(): Promise<TouchRuntime> {
  const [state] = await db.select().from(touchRuntime).where(eq(touchRuntime.id, 1)).limit(1);
  return state;
}

async function freshConfig(): Promise<TouchConfig> {
  const [config] = await db.select().from(touchConfig).where(eq(touchConfig.id, 1)).limit(1);
  return config;
}

function utcDayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* The rails                                                           */
/* ------------------------------------------------------------------ */

/**
 * The single place an order is allowed or refused.
 *
 * Ordering is deliberate. Cheap, certain refusals come first: a stopped engine
 * should never be described as "stop-loss reached", because the operator then
 * goes looking at P&L instead of the thing they actually turned off.
 *
 * `openLegs` counts Touch trades that are still open. One open leg is the
 * default because a second Touch position on the same symbol is the same bet
 * twice — and correlated legs destroy the independence the per-trade sizing
 * assumes.
 */
export function evaluateTouchGate(
  config: TouchConfig,
  state: TouchRuntime,
  opts: {
    openLegs: number;
    account: Account | null;
    now: number;
    /**
     * Account balance, when fresher than the stored one. Defaults to the
     * account's own balance — a caller that passes an account but forgets this
     * would otherwise silently lose the 4% cap, which is a sizing guard quietly
     * not applying rather than an obvious failure.
     */
    balance?: number | null;
  },
): TouchGate {
  const mode: TouchGate["mode"] =
    state.engineMode === "demo" || state.engineMode === "live" ? state.engineMode : "paper";
  const deny = (reason: string): TouchGate => ({ allowed: false, reason, mode, stake: config.stake });

  if (!state.running) return deny("Touch engine is stopped");
  if (!config.autoTrade) return deny("Auto-execution is switched off");
  if (opts.openLegs >= config.maxOpenTrades) {
    return deny(`A Touch leg is still open (max ${config.maxOpenTrades})`);
  }
  if (state.tradesCount >= config.maxTradesPerSession) {
    return deny(`Session trade cap reached (${state.tradesCount}/${config.maxTradesPerSession}) — reset to continue`);
  }
  if (state.consecutiveLosses >= config.maxConsecutiveLosses) {
    return deny(`${state.consecutiveLosses} consecutive losses (limit ${config.maxConsecutiveLosses})`);
  }
  if (state.sessionPnl <= -Math.abs(config.stopLoss)) return deny("Session stop-loss reached");
  if (state.sessionPnl >= Math.abs(config.takeProfit)) return deny("Session take-profit reached");
  if (state.lastTradeAt && opts.now - new Date(state.lastTradeAt).getTime() < config.cooldownSeconds * 1000) {
    const left = Math.ceil(
      (config.cooldownSeconds * 1000 - (opts.now - new Date(state.lastTradeAt).getTime())) / 1000,
    );
    return deny(`Cooldown ${left}s`);
  }

  if (mode !== "paper") {
    if (!opts.account) return deny("Connect a Deriv account before trading this mode");
    if (opts.account.status !== "connected") return deny(`Trading account is ${opts.account.status}`);
    if (mode === "demo" && !opts.account.isVirtual) {
      return deny("Engine is set to DEMO but the selected account is real");
    }
    if (mode === "live" && opts.account.isVirtual) {
      return deny("Engine is set to LIVE but the selected account is a demo account");
    }
    if (mode === "live" && !config.liveArmed) {
      return deny("Live account needs the explicit arming step in the desk");
    }
  }

  const balance = opts.balance ?? opts.account?.balance ?? null;
  let stake = config.stake;
  stake = Math.min(stake, 100);
  if (mode !== "paper" && balance && balance > 0) {
    stake = Math.min(stake, balance * 0.04);
  }
  // Floor at Deriv's minimum stake only AFTER the balance cap, so a balance too
  // small to fund that minimum is refused below rather than rounded up. Applying
  // the floor first let a $0.20 balance produce a $0.50 order, which only fails
  // at the venue — the worst place to discover a sizing bug.
  stake = Math.max(0.35, Number(stake.toFixed(2)));

  if (mode !== "paper" && balance != null && stake > balance) {
    return deny(`Insufficient balance for the next stake ($${stake.toFixed(2)} vs $${balance.toFixed(2)})`);
  }

  return { allowed: true, reason: "All guards passed", mode, stake };
}

/* ------------------------------------------------------------------ */
/* Settlement                                                          */
/* ------------------------------------------------------------------ */

/**
 * Settle open Touch legs.
 *
 * Paper legs are settled locally against the barrier rule, because there is no
 * contract to ask about — the engine invented the fill and must settle it the
 * same way it would be settled by the venue: did price reach the barrier at any
 * tick before expiry, on the side asked for.
 *
 * Funded legs ask Deriv. Guessing from ticks would be cheaper and wrong: Deriv
 * samples its own ticks, and only its own record of the contract says what
 * happened.
 */
/**
 * Did a barrier leg win, judged from the ticks in its window?
 *
 * Exported because it is the one piece of Touch P&L that is pure arithmetic and
 * therefore worth pinning. The convention is easy to get backwards: on a
 * NOTOUCH contract the *absence* of a touch is a win, which is the opposite
 * instinct to every other "did it go up" rule in this codebase.
 *
 * Returns null when the window is empty — an absent tick series is not evidence
 * that the barrier was never reached, and settling a No Touch as a win on no
 * data is exactly the kind of error that makes a backtest look great.
 */
export function settleBarrierLeg(input: {
  contractType: string;
  barrier: number;
  ticks: Array<{ epoch: number; quote: number }>;
}): "won" | "lost" | null {
  if (input.ticks.length === 0) return null;
  const touched = input.ticks.some((tick) => tick.quote >= input.barrier);
  return input.contractType === "ONETOUCH" ? (touched ? "won" : "lost") : touched ? "lost" : "won";
}

async function settlePaperLegs(): Promise<void> {
  const open = await db
    .select()
    .from(trades)
    // `ne` guards the second bot: the ladder writes strategy "touch-compound",
    // and a Touch cycle that settled those legs would grade them against the
    // wrong run — and worse, feed their P&L into this engine's counters.
    .where(
      and(eq(trades.strategy, "touch"), ne(trades.strategy, COMPOUND_STRATEGY), eq(trades.mode, "paper"), eq(trades.status, "open")),
    )
    .limit(20);
  if (open.length === 0) return;

  for (const leg of open) {
    const expiresAt = new Date(Number(leg.entryEpoch) * 1000 + leg.duration * 60_000);
    if (Date.now() < expiresAt.getTime()) continue;

    const ticks = await fetchTicksSince(leg.symbol, Number(leg.entryEpoch) - 60);
    if (ticks.length === 0) continue;
    const window = ticks.filter(
      (tick) => tick.epoch > Number(leg.entryEpoch) && tick.epoch <= Math.floor(expiresAt.getTime() / 1000),
    );
    const barrier = leg.barrier;
    if (barrier === null) continue;

    const outcome = settleBarrierLeg({ contractType: leg.contractType, barrier, ticks: window });
    if (outcome === null) continue; // no ticks in the window: not settleable
    const won = outcome === "won";
    const expirySpot = window.length > 0 ? window[window.length - 1].quote : null;
    const profit = won ? Number(((leg.payout ?? leg.stake * 1.2) - leg.stake).toFixed(2)) : -leg.stake;

    await db
      .update(trades)
      .set({
        status: won ? "won" : "lost",
        exitSpot: expirySpot,
        profit,
        settledAt: new Date(),
      })
      .where(eq(trades.id, leg.id));
    await applyTouchOutcome(won ? "won" : "lost", profit, leg.contractType, leg.symbol);
  }
}

async function settleFundedLegs(): Promise<void> {
  const open = await db
    .select()
    .from(trades)
    .where(and(eq(trades.strategy, "touch"), ne(trades.strategy, COMPOUND_STRATEGY), eq(trades.status, "open")))
    .limit(20);
  if (open.length === 0) return;

  for (const leg of open) {
    if (!leg.accountId || !leg.contractId || leg.mode === "paper") continue;
    const [account] = await db.select().from(accounts).where(eq(accounts.id, leg.accountId)).limit(1);
    if (!account) continue;
    try {
      const contract = await fetchDerivContract(
        resolveAccountToken(account),
        account.loginId,
        leg.contractId,
        account.appId,
      );
      if (!contract.isSold) {
        if (contract.currentSpot) {
          await db.update(trades).set({ exitSpot: contract.currentSpot }).where(eq(trades.id, leg.id));
        }
        continue;
      }
      const profit = contract.profit;
      const status = profit > 0 ? "won" : profit < 0 ? "lost" : "void";
      await db
        .update(trades)
        .set({ status, exitSpot: contract.exitSpot, profit, payout: contract.payout, settledAt: new Date() })
        .where(eq(trades.id, leg.id));
      await applyTouchOutcome(status, profit, leg.contractType, leg.symbol);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not read contract";
      await db.update(trades).set({ error: message.slice(0, 240) }).where(eq(trades.id, leg.id));
    }
  }
}

/**
 * Record an outcome against the Touch session counters, and stop the engine if
 * a rail is now tripped.
 *
 * The stop is written here rather than checked on the next tick because a
 * stop-loss that only takes effect one interval later can take one more trade
 * on the way down.
 */
async function applyTouchOutcome(status: string, profit: number, contractType: string, symbol: string): Promise<void> {
  const [state] = await db.select().from(touchRuntime).where(eq(touchRuntime.id, 1)).limit(1);
  const [config] = await db.select().from(touchConfig).where(eq(touchConfig.id, 1)).limit(1);
  if (!state || !config) return;

  const wins = state.wins + (status === "won" ? 1 : 0);
  const losses = state.losses + (status === "lost" ? 1 : 0);
  const consecutiveLosses =
    status === "lost" ? state.consecutiveLosses + 1 : status === "won" ? 0 : state.consecutiveLosses;
  const sessionPnl = Number((state.sessionPnl + profit).toFixed(2));

  let running = state.running;
  let stopReason = state.stopReason;
  if (running) {
    if (sessionPnl <= -Math.abs(config.stopLoss)) {
      running = false;
      stopReason = `Stop-loss hit (${sessionPnl.toFixed(2)})`;
    } else if (sessionPnl >= Math.abs(config.takeProfit)) {
      running = false;
      stopReason = `Take-profit hit (${sessionPnl.toFixed(2)})`;
    } else if (consecutiveLosses >= config.maxConsecutiveLosses) {
      running = false;
      stopReason = `${consecutiveLosses} consecutive losses — Touch engine paused`;
    } else if (state.tradesCount >= config.maxTradesPerSession) {
      running = false;
      stopReason = "Session trade cap reached";
    }
  }

  await db
    .update(touchRuntime)
    .set({ wins, losses, consecutiveLosses, sessionPnl, running, stopReason, updatedAt: new Date() })
    .where(eq(touchRuntime.id, 1));

  await logEvent(
    status === "won" ? "success" : status === "lost" ? "warning" : "info",
    `Touch ${contractType} on ${symbol}: ${status.toUpperCase()} ${profit >= 0 ? "+" : ""}${profit.toFixed(2)}`,
    { strategy: "touch", contractType, symbol },
  );
}

/**
 * Ticks covering a window, straight from Deriv.
 *
 * Returns [] rather than throwing so one unreadable symbol cannot stop
 * settlement of every other leg.
 */
async function fetchTicksSince(symbol: string, sinceEpoch: number): Promise<Array<{ epoch: number; quote: number }>> {
  try {
    const ticks = await fetchDerivTicks(symbol, 900);
    return ticks.filter((tick) => tick.epoch >= sinceEpoch);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Order placement                                                     */
/* ------------------------------------------------------------------ */

export type TouchEngineCycle = {
  ranAt: string;
  result: TouchCycleResult;
  gate: TouchGate;
  placed: { tradeId: number; contractId: string | null } | null;
};

let cycleInFlight: Promise<TouchEngineCycle | null> | null = null;

export async function runTouchEngineCycle(trigger: "auto" | "manual"): Promise<TouchEngineCycle | null> {
  // Serialise: two cycles quoting the same ladder would double the order risk.
  if (cycleInFlight) return cycleInFlight;
  cycleInFlight = executeTouchCycle(trigger).finally(() => {
    cycleInFlight = null;
  });
  return cycleInFlight;
}

async function executeTouchCycle(trigger: "auto" | "manual"): Promise<TouchEngineCycle | null> {
  await ensureTouchRows();
  let state = await freshState();
  const config = await freshConfig();
  const now = Date.now();

  // Daily reset: session counters are a flat $10 stop-loss, not a lifetime one.
  const dayKey = utcDayKey();
  if (state.dayKey !== dayKey) {
    await db
      .update(touchRuntime)
      .set({ dayKey, wins: 0, losses: 0, sessionPnl: 0, consecutiveLosses: 0, tradesCount: 0, updatedAt: new Date() })
      .where(eq(touchRuntime.id, 1));
    state = { ...state, dayKey, wins: 0, losses: 0, sessionPnl: 0, consecutiveLosses: 0, tradesCount: 0 };
    await logEvent("info", "New UTC session — Touch counters reset");
  }

  // Settle first. The gate must see the outcome of the last leg before it
  // decides whether another is allowed, or a stop-loss fires one trade late.
  try {
    await settlePaperLegs();
    await settleFundedLegs();
  } catch {
    /* settlement failures are logged per-leg; the cycle continues */
  }

  state = await freshState();

  const [accountRows] = await Promise.all([db.select().from(accounts).orderBy(desc(accounts.id))]);
  const activeAccount =
    accountRows.find((row) => row.id === config.activeAccountId) ??
    accountRows.find((row) => row.status === "connected") ??
    null;

  const openLegs = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.strategy, "touch"), ne(trades.strategy, COMPOUND_STRATEGY), eq(trades.status, "open")));

  const gate = evaluateTouchGate(config, state, {
    openLegs: openLegs.length,
    account: activeAccount,
    now,
    balance: activeAccount?.balance ?? null,
  });

  // Even when the gate refuses, measure the market: the analysis is what tells
  // the operator whether the rails or the market are the reason nothing traded.
  const { runTouchCycle } = await import("@/lib/touch-bot");
  const result = await runTouchCycle({
    symbol: config.symbol,
    stake: gate.stake,
    durationMinutes: config.durationMinutes,
    // A dry run whenever the gate refuses, AND whenever the mode is paper.
    //
    // `dryRun` is the bot's instruction not to place an order. In paper mode the
    // *engine* records the leg from the decision, so the bot must still be dry —
    // passing `!gate.allowed` alone told the bot to trade with no account
    // attached, which it correctly refused, and the engine then saw a "skip"
    // decision and recorded nothing. Paper mode never opened a leg at all: the
    // desk sat at 0 trades while pricing barriers perfectly.
    dryRun: !gate.allowed || gate.mode === "paper",
    config: {
      minClearance: config.minClearance,
      minWinProbability: config.minWinProbability,
      barrierPolicy: config.barrierPolicy as "nearest" | "best-ev",
    },
    account:
      gate.allowed && gate.mode !== "paper" && activeAccount
        ? {
            token: resolveAccountToken(activeAccount),
            loginId: activeAccount.loginId,
            appId: activeAccount.appId,
            currency: activeAccount.currency,
          }
        : null,
  });

  let placed: TouchEngineCycle["placed"] = null;
  let engineResult = result;

  // A cycle that never reached the pricing stage leaves the placeholder reason
  // "cycle did not run", which tells the operator nothing. The actual cause is
  // almost always the feed, and saying so is the difference between "wait" and
  // "go fix the connection".
  if (result.error && result.decision.action === "skip" && result.decision.reason === "cycle did not run") {
    engineResult = {
      ...result,
      decision: {
        action: "skip",
        reason: `No measurement this cycle — ${result.error}. No probability is invented to fill the gap.`,
      },
    };
  }

  if (gate.allowed && result.decision.action === "trade" && gate.mode === "paper") {
    // Paper: record the leg with the barrier the decision chose, priced at the
    // quoted payout so the simulated P&L is the real economics.
    const plan = result.decision.plan;
    const expiresAt = new Date(now);
    expiresAt.setMinutes(expiresAt.getMinutes() + config.durationMinutes);
    const [leg] = await db
      .insert(trades)
      .values({
        strategy: "touch",
        mode: "paper",
        symbol: config.symbol,
        contractType: plan.contractType,
        stake: plan.fixedStake || gate.stake,
        barrier: plan.barrier,
        barrierDistancePct: plan.distancePct,
        modelledProbability: plan.modelledProbability,
        breakEvenProbability: plan.breakEven,
        modelClearance: plan.clearance,
        entrySpot: result.spot,
        entryEpoch: Math.floor(now / 1000),
        duration: config.durationMinutes,
        durationUnit: "m",
        payout: plan.payoutAmount ?? Number(((plan.fixedStake || gate.stake) * (1 + plan.payoutRate)).toFixed(2)),
        status: "open",
        confidence: Math.round(plan.modelledProbability * 100),
      })
      .returning();
    placed = { tradeId: leg.id, contractId: null };
    await db
      .update(touchRuntime)
      .set({ lastTradeAt: new Date(), tradesCount: state.tradesCount + 1, updatedAt: new Date() })
      .where(eq(touchRuntime.id, 1));
    await logEvent(
      "success",
      `Paper ONETOUCH-style leg: ${plan.contractType} ${config.symbol} @ barrier ${plan.barrier} ` +
        `(${plan.distancePct.toFixed(3)}%) · stake ${(plan.fixedStake || gate.stake).toFixed(2)}`,
      { strategy: "touch", contractType: plan.contractType },
    );
  } else if (gate.allowed && result.decision.action === "trade" && gate.mode !== "paper" && activeAccount) {
    // A funded decision already placed the order inside runTouchCycle, so the
    // contract id is on the result rather than created here. Record what
    // happened, and treat a missing contract id as a failure — a funded order
    // that produced no contract is not something to count as a trade.
    const plan = result.decision.plan;
    const executed = result.executed;
    const [leg] = await db
      .insert(trades)
      .values({
        strategy: "touch",
        accountId: activeAccount.id,
        mode: gate.mode,
        contractId: executed?.contractId ?? null,
        symbol: config.symbol,
        contractType: plan.contractType,
        stake: executed?.stake ?? plan.fixedStake ?? gate.stake,
        // The filled level, not the planned one: the barrier is re-anchored to
        // live spot immediately before the order, so these differ by however far
        // price travelled during the handshake.
        barrier: executed?.barrierUsed ?? plan.barrier,
        barrierDistancePct: plan.distancePct,
        modelledProbability: plan.modelledProbability,
        breakEvenProbability: plan.breakEven,
        modelClearance: plan.clearance,
        entrySpot: result.spot,
        entryEpoch: Math.floor(now / 1000),
        duration: config.durationMinutes,
        durationUnit: "m",
        payout: executed?.payout ?? plan.payoutAmount ?? null,
        status: executed ? "open" : "failed",
        error: executed ? null : (result.error ?? "Order returned no contract id"),
        confidence: Math.round(plan.modelledProbability * 100),
      })
      .returning();
    placed = executed ? { tradeId: leg.id, contractId: executed.contractId } : null;
    if (executed) {
      await db
        .update(touchRuntime)
        .set({ lastTradeAt: new Date(), tradesCount: state.tradesCount + 1, updatedAt: new Date() })
        .where(eq(touchRuntime.id, 1));
    }
  }

  // Record the decision so the desk can render a verdict between cycles even
  // when the loop is between ticks.
  await db
    .update(touchRuntime)
    .set({
      lastCycleAt: new Date(),
      lastDecision: {
        ...engineResult.decision,
        gate: gate.reason,
        gateAllowed: gate.allowed,
        mode: gate.mode,
        stake: gate.stake,
        symbol: config.symbol,
        spot: result.spot,
        neighbour: result.neighbour,
        ladder: result.ladder,
        breakEven: result.breakEven,
        breakEvenDistancePct: result.breakEvenDistancePct,
        volatility: result.volatility,
        quoted: result.quoted,
        quotedSides: result.quotedSides,
        trigger,
        at: new Date().toISOString(),
      } as unknown as Record<string, unknown>,
      lastError: result.error ?? null,
      updatedAt: new Date(),
    })
    .where(eq(touchRuntime.id, 1));

  // The mirror row the header reads for engine/feed status. Touch keeps its own
  // counters but must not look like a second Rise/Fall engine.
  await db
    .update(runtime)
    .set({ lastHeartbeat: new Date() })
    .where(eq(runtime.id, 1))
    .catch(() => undefined);

  engineResult = result;
  return {
    ranAt: new Date().toISOString(),
    result: engineResult,
    gate,
    placed,
  };
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                          */
/* ------------------------------------------------------------------ */

export async function startTouchEngine(mode: "paper" | "demo" | "live" = "paper"): Promise<TouchRuntime> {
  await ensureTouchRows();
  const [row] = await db
    .update(touchRuntime)
    .set({
      running: true,
      engineMode: mode,
      startedAt: new Date(),
      stopReason: null,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(touchRuntime.id, 1))
    .returning();
  await logEvent("info", `Touch engine started in ${mode.toUpperCase()} mode`, { strategy: "touch" });
  return row;
}

export async function stopTouchEngine(reason = "Stopped from the desk"): Promise<void> {
  await ensureTouchRows();
  await db
    .update(touchRuntime)
    .set({ running: false, stopReason: reason, updatedAt: new Date() })
    .where(eq(touchRuntime.id, 1));
  await logEvent("info", `Touch engine stopped: ${reason}`, { strategy: "touch" });
}

export async function resetTouchSession(): Promise<void> {
  await ensureTouchRows();
  await db
    .update(touchRuntime)
    .set({
      wins: 0,
      losses: 0,
      sessionPnl: 0,
      consecutiveLosses: 0,
      tradesCount: 0,
      stopReason: null,
      dayKey: utcDayKey(),
      updatedAt: new Date(),
    })
    .where(eq(touchRuntime.id, 1));
  await logEvent("info", "Touch session counters reset", { strategy: "touch" });
}

export async function updateTouchConfig(patch: Partial<TouchConfig>): Promise<TouchConfig> {
  await ensureTouchRows();
  const clean: Record<string, unknown> = {};
  const numeric: Array<[keyof TouchConfig, number, number]> = [
    ["durationMinutes", 1, 60],
    ["stake", 0.35, 100],
    ["minClearance", 0, 0.5],
    ["minWinProbability", 0.5, 0.99],
    ["maxTradesPerSession", 1, 200],
    ["takeProfit", 1, 100_000],
    ["stopLoss", 1, 100_000],
    ["maxConsecutiveLosses", 1, 50],
    ["maxOpenTrades", 1, 5],
    ["cooldownSeconds", 0, 3600],
  ];
  for (const [key, lo, hi] of numeric) {
    const value = patch[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      clean[key] = Math.min(hi, Math.max(lo, value));
    }
  }
  if (typeof patch.symbol === "string" && patch.symbol.trim()) clean.symbol = patch.symbol.trim();
  if (typeof patch.autoTrade === "boolean") clean.autoTrade = patch.autoTrade;
  if (typeof patch.liveArmed === "boolean") clean.liveArmed = patch.liveArmed;
  if (patch.barrierPolicy === "nearest" || patch.barrierPolicy === "best-ev") clean.barrierPolicy = patch.barrierPolicy;
  if (typeof patch.activeAccountId === "number" || patch.activeAccountId === null) {
    clean.activeAccountId = patch.activeAccountId;
  }
  clean.updatedAt = new Date();
  const [row] = await db.update(touchConfig).set(clean).where(eq(touchConfig.id, 1)).returning();
  return row;
}

/* ------------------------------------------------------------------ */
/* State for the desk                                                  */
/* ------------------------------------------------------------------ */

export type TouchTradeView = {
  id: number;
  mode: string;
  contractType: string;
  symbol: string;
  stake: number;
  barrier: number | null;
  barrierDistancePct: number | null;
  modelledProbability: number | null;
  breakEvenProbability: number | null;
  modelClearance: number | null;
  entrySpot: number | null;
  exitSpot: number | null;
  payout: number | null;
  profit: number | null;
  status: string;
  error: string | null;
  openedAt: string;
  settledAt: string | null;
  /** When the leg expires, derived from entry plus duration. */
  expiresAt: string;
};

export type TouchLedgerRow = {
  contractType: string;
  symbol: string;
  settled: number;
  wins: number;
  losses: number;
  winRate: number;
  interval: { low: number; high: number };
  payoutRate: number | null;
  breakEven: number | null;
  averageModelled: number | null;
  /**
   * Modelled minus realised win rate. This is the only number on the panel that
   * tests the model rather than the venue: a large positive value means the
   * model was optimistic, which is exactly the bias documented for Touch.
   */
  modelError: number | null;
  verdict: "too few" | "no edge" | "edge" | "unproven";
};

export type TouchDeskState = {
  config: Omit<TouchConfig, "updatedAt"> & { updatedAt: string };
  state: {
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
    lastCycleAt: string | null;
    lastError: string | null;
    lastDecision: Record<string, unknown> | null;
  };
  accounts: Array<{
    id: number;
    loginId: string;
    label: string;
    accountType: string;
    currency: string;
    balance: number;
    status: string;
    api: string;
  }>;
  activeAccountId: number | null;
  legs: TouchTradeView[];
  ledger: TouchLedgerRow[];
  openLegs: number;
  serverTime: string;
};

/** Wilson score interval, 95%. Same method the Rise/Fall ledger uses. */
function wilson(wins: number, total: number): { low: number; high: number } {
  if (total === 0) return { low: 0, high: 1 };
  const z = 1.959964;
  const p = wins / total;
  const denom = 1 + (z * z) / total;
  const centre = p + (z * z) / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return {
    low: Math.max(0, (centre - spread) / denom),
    high: Math.min(1, (centre + spread) / denom),
  };
}

export function buildTouchLedger(legs: TouchTradeView[]): TouchLedgerRow[] {
  const groups = new Map<string, TouchTradeView[]>();
  for (const leg of legs) {
    const key = `${leg.symbol}|${leg.contractType}`;
    const list = groups.get(key);
    if (list) list.push(leg);
    else groups.set(key, [leg]);
  }

  const rows: TouchLedgerRow[] = [];
  for (const [, group] of groups) {
    const settled = group.filter((leg) => leg.status === "won" || leg.status === "lost");
    const wins = settled.filter((leg) => leg.status === "won").length;
    const losses = settled.filter((leg) => leg.status === "lost").length;
    const total = wins + losses;
    const interval = wilson(wins, total);

    // The payout each leg actually paid, not a configured constant.
    const rates = settled
      .map((leg) => (leg.payout && leg.stake > 0 ? leg.payout / leg.stake - 1 : null))
      .filter((rate): rate is number => rate !== null && Number.isFinite(rate) && rate > -1);
    const payoutRate = rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
    const breakEven = payoutRate !== null ? 1 / (1 + payoutRate) : null;

    const modelled = settled
      .map((leg) => leg.modelledProbability)
      .filter((p): p is number => p !== null && Number.isFinite(p));
    const averageModelled = modelled.length > 0 ? modelled.reduce((a, b) => a + b, 0) / modelled.length : null;
    const winRate = total > 0 ? wins / total : 0;
    const modelError = averageModelled !== null && total > 0 ? averageModelled - winRate : null;

    // A bucket proves an edge only when the pessimistic end of its interval
    // still beats break-even. Anything else is a sample, not a result.
    let verdict: TouchLedgerRow["verdict"] = "unproven";
    if (total < 30) verdict = "too few";
    else if (breakEven === null) verdict = "unproven";
    else if (interval.low > breakEven) verdict = "edge";
    else if (interval.high < breakEven) verdict = "no edge";

    rows.push({
      contractType: group[0].contractType,
      symbol: group[0].symbol,
      settled: total,
      wins,
      losses,
      winRate,
      interval,
      payoutRate,
      breakEven,
      averageModelled,
      modelError,
      verdict,
    });
  }
  return rows.sort((a, b) => b.settled - a.settled);
}

export async function getTouchDeskState(): Promise<TouchDeskState> {
  const { config, state } = await ensureTouchRows();
  const accountRows = await db.select().from(accounts).orderBy(desc(accounts.id));

  // The ledger needs every settled Touch leg, not the ones that fit the tape.
  const legRows = await db
    .select()
    .from(trades)
    .where(and(eq(trades.strategy, "touch"), ne(trades.strategy, COMPOUND_STRATEGY)))
    .orderBy(desc(trades.id))
    .limit(500);

  const legs: TouchTradeView[] = legRows.map((leg) => ({
    id: leg.id,
    mode: leg.mode,
    contractType: leg.contractType,
    symbol: leg.symbol,
    stake: leg.stake,
    barrier: leg.barrier,
    barrierDistancePct: leg.barrierDistancePct,
    modelledProbability: leg.modelledProbability,
    breakEvenProbability: leg.breakEvenProbability,
    modelClearance: leg.modelClearance,
    entrySpot: leg.entrySpot,
    exitSpot: leg.exitSpot,
    payout: leg.payout,
    profit: leg.profit,
    status: leg.status,
    error: leg.error,
    openedAt: leg.openedAt.toISOString(),
    settledAt: leg.settledAt ? leg.settledAt.toISOString() : null,
    expiresAt: new Date(Number(leg.entryEpoch) * 1000 + leg.duration * 60_000).toISOString(),
  }));

  const activeAccount =
    accountRows.find((row) => row.id === config.activeAccountId) ??
    accountRows.find((row) => row.status === "connected") ??
    null;

  return {
    config: { ...config, updatedAt: config.updatedAt.toISOString() },
    state: {
      running: state.running,
      engineMode: state.engineMode,
      startedAt: state.startedAt ? state.startedAt.toISOString() : null,
      stopReason: state.stopReason,
      sessionPnl: state.sessionPnl,
      consecutiveLosses: state.consecutiveLosses,
      wins: state.wins,
      losses: state.losses,
      tradesCount: state.tradesCount,
      lastTradeAt: state.lastTradeAt ? state.lastTradeAt.toISOString() : null,
      lastCycleAt: state.lastCycleAt ? state.lastCycleAt.toISOString() : null,
      lastError: state.lastError,
      lastDecision: (state.lastDecision as Record<string, unknown> | null) ?? null,
    },
    accounts: accountRows.map((row) => ({
      id: row.id,
      loginId: row.loginId,
      label: row.label,
      accountType: row.accountType,
      currency: row.currency,
      balance: row.balance,
      status: row.status,
      api: row.api,
    })),
    activeAccountId: activeAccount?.id ?? null,
    legs,
    ledger: buildTouchLedger(legs),
    openLegs: legs.filter((leg) => leg.status === "open").length,
    serverTime: new Date().toISOString(),
  };
}

/**
 * Re-measure one symbol without trading, for the analysis panel.
 *
 * Kept here so both the desk and the old GET endpoint read the same ladder and
 * the same volatility estimate. A second implementation would drift.
 */
/**
 * Last measurement, keyed by symbol/minutes/stake.
 *
 * A measurement is a live socket read, and the desk polls every 8 s while the
 * engine loop already measures every 20 s. Without a cache the poll is a second
 * connection stream to the same gateway for an answer that is seconds old —
 * which is exactly the churn that produced the 429. Ten seconds is shorter than
 * one tick interval of useful change for a 2-minute contract and long enough to
 * collapse a burst of polls into one read.
 *
 * `stale: true` on a cache hit is not cosmetic: the desk shows the timestamp, so
 * the operator can see the number is seconds old rather than assuming it is live.
 */
const MEASURE_CACHE_MS = 10_000;
const measureCache = new Map<
  string,
  { at: number; value: Awaited<ReturnType<typeof measureTouchFresh>> }
>();

export type TouchMeasurement = Awaited<ReturnType<typeof measureTouchFresh>> & {
  /** Age of the underlying reading in milliseconds. 0 = just taken. */
  ageMs?: number;
};

export async function measureTouch(input: {
  symbol: string;
  minutes: number;
  stake: number;
}): Promise<ReturnType<typeof measureTouchFresh>> {
  const key = `${input.symbol}|${input.minutes}|${input.stake}`;
  const hit = measureCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < MEASURE_CACHE_MS) {
    return { ...hit.value, error: hit.value.error ?? null };
  }
  const value = await measureTouchFresh(input);
  // A failed measurement is NOT cached: the whole point of the retry policy is
  // that the next attempt can succeed, and caching a rate-limit error for 10 s
  // would hold the desk in its broken state long after Deriv had recovered.
  if (value.ok) measureCache.set(key, { at: now, value });
  return value;
}

async function measureTouchFresh(input: {
  symbol: string;
  minutes: number;
  stake: number;
}): Promise<{
  ok: boolean;
  symbol: string;
  spot: number | null;
  volatility: { perTickPct: number; samples: number; tickSeconds: number } | null;
  breakEven: number | null;
  breakEvenDistancePct: { touch: number | null; notouch: number | null } | null;
  ladder: Array<{ distancePct: number; barrier: number; touch: number; notouch: number }>;
  decision: TouchCycleResult["decision"] | null;
  driftSeconds: number | null;
  quoted: { touch: number; notouch: number } | null;
  neighbour: TouchCycleResult["neighbour"];
  error: string | null;
}> {
  let ticks: Array<{ epoch: number; quote: number }> = [];
  try {
    ticks = await fetchDerivTicks(input.symbol, 300);
  } catch (error) {
    return {
      ok: false,
      symbol: input.symbol,
      spot: null,
      volatility: null,
      breakEven: null,
      breakEvenDistancePct: null,
      ladder: [],
      decision: null,
      quoted: null,
      neighbour: null,
    driftSeconds: null,
      // A transport failure is translated here, at the boundary where it stops
      // being a socket detail. `ws`'s handshake text ("Unexpected server
      // response: 429") reached the operator verbatim before this: it named the
      // library, not the problem, and told them nothing to do about it.
      error: explainDerivTransport(error),
    };
  }
  if (ticks.length < 31) {
    return {
      ok: false,
      symbol: input.symbol,
      spot: null,
      volatility: null,
      breakEven: null,
      breakEvenDistancePct: null,
      ladder: [],
      decision: null,
      quoted: null,
      neighbour: null,
    driftSeconds: null,
      error: "Fewer than 31 ticks — refusing to estimate volatility",
    };
  }

  const spot = ticks[ticks.length - 1].quote;
  const vol = estimateVolatility(ticks);
  if (!vol) {
    return {
      ok: false,
      symbol: input.symbol,
      spot,
      volatility: null,
      breakEven: null,
      breakEvenDistancePct: null,
      ladder: [],
      decision: null,
      quoted: null,
      neighbour: null,
    driftSeconds: null,
      error: "Volatility could not be estimated",
    };
  }

  const horizon = input.minutes * 60;
  const decimals = symbolDecimals(ticks);

  // One reference quote per side gives the headline break-even; the ladder below
  // is pure model output at the same distances, so the two never disagree about
  // which contract they describe.
  const { runTouchCycle } = await import("@/lib/touch-bot");
  const cycle = await runTouchCycle({
    symbol: input.symbol,
    stake: input.stake,
    durationMinutes: input.minutes,
    dryRun: true,
    config: { minClearance: 0 },
  });

  const ladder = [0.01, 0.02, 0.03, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2].flatMap((pct) => {
    const distanceRatio = pct / 100;
    const touch = touchProbability(distanceRatio, vol.perSecond, horizon);
    if (touch === null) return [];
    const offset = Math.round(spot * distanceRatio * 10 ** decimals) / 10 ** decimals;
    return [{ distancePct: pct, barrier: Number((spot + offset).toFixed(decimals)), touch, notouch: 1 - touch }];
  });

  return {
    ok: true,
    symbol: input.symbol,
    spot,
    volatility: { perTickPct: vol.perTick * 100, samples: vol.samples, tickSeconds: vol.tickSeconds },
    breakEven: cycle.breakEven,
    breakEvenDistancePct: cycle.breakEvenDistancePct,
    ladder,
    decision: cycle.decision,
    quoted: { touch: cycle.quotedSides.touch, notouch: cycle.quotedSides.notouch },
    neighbour: cycle.neighbour,
    // How long this barrier's distance lasts at the measured volatility. Carried
    // through to the desk so a barrier that a handshake can outlast is visible
    // before an order, not only after a rejection.
    driftSeconds: cycle.driftSeconds,
    // Translated at the source, not only in the component: this value is stored
    // and returned by the API, so anything that reads the endpoint directly —
    // the desk, a curl, a future client — gets the explanation rather than the
    // name of the library that produced the failure.
    error: cycle.error ? explainDerivTransport(cycle.error) : null,
  };
}

/* ------------------------------------------------------------------ */
/* Loop                                                               */
/* ------------------------------------------------------------------ */

const globalForTouchLoop = globalThis as typeof globalThis & {
  __pulsebotTouchLoop?: { timer: ReturnType<typeof setInterval> | null; inFlight: boolean };
  __pulsebotTouchBalance?: { at: number };
};

function loopState() {
  return (globalForTouchLoop.__pulsebotTouchLoop ??= { timer: null, inFlight: false });
}

/** How stale the last cycle may get before an incoming request advances it. */
const STALE_CYCLE_MS = 25_000;

/**
 * Advance the engine if it is running and overdue.
 *
 * On a long-lived server the interval below is the driver and this is a no-op.
 * On a serverless host (Vercel) there is **no process between requests**: the
 * `setInterval` is created, the request ends, and the timer dies with it. The
 * engine therefore only ever ticks when something asks it to — which is why a
 * running desk could sit with `lastCycleAt` frozen for six minutes while the
 * page reported "RUNNING" and the open leg passed its expiry unsettled.
 *
 * This is the honest fix for that shape of deployment: a cron hits
 * `/api/touch/tick`, whose handler calls this. It is also called by the desk's
 * polling GET, so the engine keeps moving even when no scheduler is configured —
 * slowly, but moving, instead of stopped.
 *
 * Deliberately NOT called by every route: settlement and quoting cost a socket,
 * and answering a page load with a trading cycle on every request would replace
 * the rate-limit problem this file just fixed with a worse one.
 */
export async function tickTouchIfDue(): Promise<{ ran: boolean; reason: string }> {
  const loop = loopState();
  if (loop.inFlight) return { ran: false, reason: "A cycle is already running" };

  const { state } = await ensureTouchRows();
  if (!state.running) return { ran: false, reason: "Engine is stopped" };

  // `lastCycleAt` is the shared clock. It is written at the end of every cycle,
  // so it is accurate even across separate serverless invocations — unlike the
  // in-process timer, which is only accurate within one.
  const last = state.lastCycleAt ? new Date(state.lastCycleAt).getTime() : 0;
  const age = Date.now() - last;
  if (age < STALE_CYCLE_MS) {
    return { ran: false, reason: `Last cycle was ${Math.round(age / 1000)}s ago` };
  }

  loop.inFlight = true;
  try {
    const cycle = await runTouchEngineCycle("auto");
    if (!cycle) return { ran: false, reason: "A cycle was already in flight" };
    return {
      ran: true,
      reason: cycle.placed
        ? `Placed a Touch leg (trade #${cycle.placed.tradeId})`
        : `Cycle ran — ${cycle.gate.allowed ? cycle.result.decision.action : `gate: ${cycle.gate.reason}`}`,
    };
  } finally {
    loop.inFlight = false;
  }
}

/**
 * Keep the Touch engine cycling while the process is alive.
 *
 * Same shape as the Rise/Fall loop: one interval, an in-flight flag so a slow
 * cycle cannot overlap itself, and an immediate resume after a restart if the
 * engine was left running.
 *
 * This only works where the process outlives the request. `tickTouchIfDue` is the
 * path that works on serverless; see its note.
 */
export function startTouchLoop(): void {
  const loop = loopState();
  if (loop.timer) return;
  loop.timer = setInterval(() => {
    void (async () => {
      if (loop.inFlight) return;
      loop.inFlight = true;
      try {
        const { state } = await ensureTouchRows();
        if (state.running) {
          await runTouchEngineCycle("auto");
          await refreshTouchBalances();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Touch cycle failed";
        try {
          await db
            .update(touchRuntime)
            .set({ lastError: message.slice(0, 240), updatedAt: new Date() })
            .where(eq(touchRuntime.id, 1));
        } catch {
          /* database unavailable */
        }
      } finally {
        loop.inFlight = false;
      }
    })();
  }, ENGINE_INTERVAL_MS);
  if (typeof loop.timer.unref === "function") loop.timer.unref();

  void (async () => {
    if (loop.inFlight) return;
    loop.inFlight = true;
    try {
      const { state } = await ensureTouchRows();
      if (state.running) await runTouchEngineCycle("auto");
    } catch {
      /* surfaced on the next interval tick */
    } finally {
      loop.inFlight = false;
    }
  })();
}

/** Balance refresh, at most every 45s — the desk shows a live number. */
async function refreshTouchBalances(): Promise<void> {
  const cache = (globalForTouchLoop.__pulsebotTouchBalance ??= { at: 0 });
  if (Date.now() - cache.at < 45_000) return;
  cache.at = Date.now();
  const rows = await db.select().from(accounts).where(eq(accounts.status, "connected"));
  for (const row of rows) {
    try {
      const balance = await fetchDerivBalance(resolveAccountToken(row), row.loginId, row.appId);
      if (balance !== null && Number.isFinite(balance)) {
        await db
          .update(accounts)
          .set({ balance, lastSyncAt: new Date(), lastError: null })
          .where(eq(accounts.id, row.id));
      }
    } catch {
      /* one unreachable account must not stop the others */
    }
  }
}

/** Called by API routes so the loop exists even before anyone presses start. */
export function ensureTouchRuntime(): void {
  startTouchLoop();
}

/**
 * The raw account row a preflight needs.
 *
 * The desk DTO deliberately omits the token — it is painted into the browser —
 * so the preflight runs server-side against the stored row instead. Returning
 * only the fields the preflight uses keeps the encrypted token out of the DTO
 * and out of the JSON the browser receives.
 */
export async function getTouchAccountForPreflight(
  accountId: number,
): Promise<{ loginId: string; token: string; appId: string | null; accountType: string; currency: string; status: string } | null> {
  const [row] = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
  if (!row) return null;
  return {
    loginId: row.loginId,
    token: row.token,
    appId: row.appId,
    accountType: row.accountType,
    currency: row.currency,
    status: row.status,
  };
}
