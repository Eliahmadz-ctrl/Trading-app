/**
 * Over/Under (digit) strategy — its own bot, its own ledger, its own gate.
 *
 * The bet: the last digit of the exit tick lands above (DIGITOVER) or below
 * (DIGITUNDER) a barrier you choose. Unlike Rise/Fall there is no direction to
 * model and unlike Touch there is no path to integrate — the whole question is
 * whether the *distribution of last digits* on this tape clears the barrier often
 * enough to beat what the venue charges for it.
 *
 * Three things this module refuses to do, each of which would make it dishonest:
 *
 *   1. Assume digits are uniform. The closed-form `(9-b)/10` is what Deriv's own
 *      catalogue quotes, and it is the null hypothesis — not a measurement. Every
 *      probability here is counted off the live tape.
 *   2. Guess the payout. The break-even is `1/(1+payoutRate)`, so the payout IS
 *      the decision. It comes from a real proposal; with none, the cycle refuses.
 *   3. Reimplement the ladder. `compound-ladder.ts` owns "compound on a win,
 *      reset to principal on a loss" and its invariant — a loss at any rung costs
 *      exactly the principal — is asserted there. This file only calls it.
 *
 * What it does own: extracting digits at the symbol's own precision, counting
 * them, and turning that count into a gate the same shape as the Rise/Fall one
 * (`probability` vs `breakEven` vs `minClearance`), so the two desks can be read
 * side by side without one measure being mistaken for the other.
 */

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { accounts, overUnderConfig, overUnderRuntime, trades } from "@/db/schema";
import type { OverUnderConfig, OverUnderRuntime } from "@/db/schema";
import { decryptToken } from "@/lib/crypto";
import {
  fetchDerivContract,
  fetchDerivTicks,
  fetchDerivTicksOn,
  fetchProposal,
  placeDerivTrade,
  type ProposalQuote,
} from "@/lib/deriv-trading";
import { withPublicSocket } from "@/lib/deriv-socket";
import { durationLimits } from "@/lib/deriv-proposal";
import { logEvent } from "@/lib/bot";
import { symbolDecimals } from "@/lib/touch";
import type { Tick } from "@/lib/analysis";
import {
  advanceLadder,
  lossCostAtRung,
  projectLadder,
  stakeForRung,
  worstCaseLoss,
  type LadderConfig,
} from "@/lib/compound-ladder";

/** The strategy name written to `trades.strategy`. */
export const OVER_UNDER_STRATEGY = "over-under";

export type DigitSide = "DIGITOVER" | "DIGITUNDER";

/* ------------------------------------------------------------------ */
/* Pure layer — digits, probabilities, the gate. No DB, no network.     */
/* ------------------------------------------------------------------ */

export type DigitStats = {
  /** Ticks observed. */
  samples: number;
  /** How often each digit 0–9 appeared. */
  counts: number[];
  /** Decimal places the quotes were read at — the symbol's own precision. */
  decimals: number;
};

/**
 * The last digit of a quote at a given precision.
 *
 * R_100 quotes 2dp, so `1234.56` → 6; a 3dp symbol quotes `1234.567` → 7.
 * Deriv's digit contracts read the same digit, which is why this takes the
 * precision rather than assuming one: hardcoding 2dp would score every tick on
 * the wrong digit for a 3dp symbol and produce a confident, wrong distribution.
 */
export function lastDigit(quote: number, decimals: number): number {
  const scaled = Math.round(Math.abs(quote) * 10 ** decimals);
  return scaled % 10;
}

/** Count the last digit of every tick on the tape. */
export function measureDigits(ticks: Array<{ quote: number }>): DigitStats {
  const decimals = symbolDecimals(ticks);
  const counts = new Array<number>(10).fill(0);
  for (const tick of ticks) counts[lastDigit(tick.quote, decimals)] += 1;
  return { samples: ticks.length, counts, decimals };
}

/**
 * Measured probability that the final digit satisfies the contract.
 *
 * Returns null for a barrier the contract cannot be built with: DIGITOVER only
 * accepts 0–8 (nothing is "over 9") and DIGITUNDER only 1–9 (nothing is "under
 * 0"). Passing those through would silently price an impossible contract at 0.
 */
export function probabilityOf(
  stats: DigitStats,
  barrier: number,
  side: DigitSide,
): number | null {
  if (stats.samples <= 0) return null;
  if (side === "DIGITOVER") {
    if (!Number.isInteger(barrier) || barrier < 0 || barrier > 8) return null;
    let wins = 0;
    for (let digit = barrier + 1; digit <= 9; digit += 1) wins += stats.counts[digit];
    return wins / stats.samples;
  }
  if (!Number.isInteger(barrier) || barrier < 1 || barrier > 9) return null;
  let wins = 0;
  for (let digit = 0; digit < barrier; digit += 1) wins += stats.counts[digit];
  return wins / stats.samples;
}

/** Stake returned per unit staked on a win, so `1 + rate` is the multiplier. */
export function breakEvenFromPayout(payoutRate: number): number {
  return 1 / (1 + payoutRate);
}

export type OverUnderGateInput = {
  samples: number;
  /** Measured probability of the contract winning, or null when not measurable. */
  probability: number | null;
  /** Net profit rate the venue quoted, or null when nothing has been quoted. */
  payoutRate: number | null;
  minSamples: number;
  minWinProbability: number;
  minClearance: number;
};

export type OverUnderGate = {
  allowed: boolean;
  reason: string;
  probability: number | null;
  breakEven: number | null;
  clearance: number | null;
};

/**
 * The decision, in the same three numbers the Rise/Fall desk reports:
 * modelled probability, the break-even the payout implies, and the gap between
 * them. Every refusal names which of the three failed.
 */
export function evaluateOverUnderGate(input: OverUnderGateInput): OverUnderGate {
  const base = { probability: input.probability, breakEven: null as number | null, clearance: null as number | null };

  if (input.samples < input.minSamples) {
    return { ...base, allowed: false, reason: `need ${input.minSamples} ticks of tape, have ${input.samples}` };
  }
  if (input.probability === null) {
    return { ...base, allowed: false, reason: "the barrier is not one this contract can be built with" };
  }
  if (input.payoutRate === null || !(input.payoutRate > 0)) {
    return {
      ...base,
      allowed: false,
      reason: "no payout quoted yet — measure the contract before the gate can price it",
    };
  }

  const breakEven = breakEvenFromPayout(input.payoutRate);
  const clearance = input.probability - breakEven;

  if (input.probability < input.minWinProbability) {
    return {
      ...base,
      breakEven,
      clearance,
      allowed: false,
      reason: `measured ${(input.probability * 100).toFixed(1)}% is below the ${(input.minWinProbability * 100).toFixed(0)}% floor`,
    };
  }
  if (clearance < input.minClearance) {
    return {
      ...base,
      breakEven,
      clearance,
      allowed: false,
      reason: `clearance ${(clearance * 100).toFixed(1)} pts is under the ${(input.minClearance * 100).toFixed(1)} required`,
    };
  }

  return {
    ...base,
    breakEven,
    clearance,
    allowed: true,
    reason: `clearance ${(clearance * 100).toFixed(1)} pts over break-even`,
  };
}

/**
 * Settle one digit leg from the ticks that covered it.
 *
 * The digit that matters is the last one *inside the contract's window* — the
 * tick at expiry — not the newest tick on the tape, which may have arrived after
 * the contract already settled.
 */
export function settleDigitLeg(input: {
  contractType: string;
  barrier: number;
  ticks: Tick[];
}): "won" | "lost" | null {
  if (input.ticks.length === 0) return null;
  const decimals = symbolDecimals(input.ticks);
  const digit = lastDigit(input.ticks[input.ticks.length - 1].quote, decimals);
  if (input.contractType === "DIGITOVER") return digit > input.barrier ? "won" : "lost";
  if (input.contractType === "DIGITUNDER") return digit < input.barrier ? "won" : "lost";
  return null;
}

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */

export function ladderConfig(config: OverUnderConfig): LadderConfig {
  return { principal: config.principal, entries: config.entries, maxFailedAttempts: config.maxFailedAttempts };
}

export async function ensureOverUnderRows(): Promise<{ config: OverUnderConfig; state: OverUnderRuntime }> {
  // Self-sufficient: this desk must not depend on some other route having hit
  // `/api/health` first. `ensureSchema` caches after the first call, so the
  // cost here is one resolved promise.
  await ensureSchema();
  await db.insert(overUnderConfig).values({ id: 1 }).onConflictDoNothing();
  await db.insert(overUnderRuntime).values({ id: 1 }).onConflictDoNothing();
  const [config] = await db.select().from(overUnderConfig).where(eq(overUnderConfig.id, 1)).limit(1);
  const [state] = await db.select().from(overUnderRuntime).where(eq(overUnderRuntime.id, 1)).limit(1);
  return { config, state };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* Measurement — ticks for the digits, a proposal for the price         */
/* ------------------------------------------------------------------ */

export type OverUnderMeasurement = {
  ok: boolean;
  error?: string;
  samples: number;
  decimals: number;
  counts: number[];
  probability: number | null;
  breakEven: number | null;
  clearance: number | null;
  payoutRate: number | null;
  longcode: string | null;
  /** Closed-form probability for the same barrier, for comparison. */
  uniformProbability: number | null;
};

/**
 * Measure the tape and quote the contract — without buying.
 *
 * Both halves are needed and neither is optional: the tape says how often the
 * digit clears, the proposal says what the venue charges for being right. A
 * probability with no price is a fact about the market, not a trade.
 */
export async function measureOverUnder(input?: {
  symbol?: string;
  barrier?: number;
  contractType?: string;
  duration?: number;
  durationUnit?: string;
  stake?: number;
  ticks?: number;
}): Promise<OverUnderMeasurement> {
  const { config } = await ensureOverUnderRows();
  const symbol = input?.symbol ?? config.symbol;
  const barrier = input?.barrier ?? config.barrier;
  const side = (input?.contractType ?? config.contractType) === "DIGITUNDER" ? "DIGITUNDER" : "DIGITOVER";
  const duration = input?.duration ?? config.duration;
  const durationUnit = input?.durationUnit ?? config.durationUnit;
  const stake = input?.stake ?? config.principal;

  // The tape and the price are independent reads, and `socket.request`
  // correlates its replies by req_id — so they run in parallel over ONE
  // handshake. The previous shape opened a socket for the ticks, closed it,
  // then opened another for the proposal: two full handshakes, back to back,
  // on every single cycle. That is the bulk of a measurement's wall time, and
  // two connections where one will do is also how the per-IP handshake limit
  // gets hit. `fetchDerivTicksOn` exists for exactly this; the Touch cycle has
  // used it for the same reason.
  let ticks: Tick[] = [];
  let quote: ProposalQuote | null = null;
  try {
    [ticks, quote] = await withPublicSocket((socket) =>
      Promise.all([
        fetchDerivTicksOn(socket, symbol, input?.ticks ?? 400),
        fetchProposal({ symbol, contractType: side, stake, duration, durationUnit, barrier, socket }),
      ]),
    );
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Could not read the tape",
      samples: 0,
      decimals: 2,
      counts: new Array<number>(10).fill(0),
      probability: null,
      breakEven: null,
      clearance: null,
      payoutRate: null,
      longcode: null,
      uniformProbability: null,
    };
  }

  const stats = measureDigits(ticks);
  const probability = probabilityOf(stats, barrier, side);
  const uniformProbability =
    side === "DIGITOVER"
      ? barrier >= 0 && barrier <= 8
        ? (9 - barrier) / 10
        : null
      : barrier >= 1 && barrier <= 9
        ? barrier / 10
        : null;

  // A declined quote is an answer, not a failure: Deriv is saying this barrier
  // isn't offered on this symbol, and the gate then refuses for lack of a price.
  let payoutRate: number | null = null;
  let longcode: string | null = null;
  let quoteError: string | null = null;
  if (quote) {
    payoutRate = quote.payout;
    longcode = quote.longcode;
  } else {
    quoteError = "Deriv declined to quote this barrier on this symbol";
  }

  const breakEven = payoutRate !== null ? breakEvenFromPayout(payoutRate) : null;
  const clearance = probability !== null && breakEven !== null ? probability - breakEven : null;

  if (payoutRate !== null) {
    await db
      .update(overUnderRuntime)
      .set({ lastPayoutRate: payoutRate, updatedAt: new Date() })
      .where(eq(overUnderRuntime.id, 1));
  }

  return {
    ok: payoutRate !== null,
    error: quoteError ?? undefined,
    samples: stats.samples,
    decimals: stats.decimals,
    counts: stats.counts,
    probability,
    breakEven,
    clearance,
    payoutRate,
    longcode,
    uniformProbability,
  };
}

/* ------------------------------------------------------------------ */
/* Settlement and the ladder                                           */
/* ------------------------------------------------------------------ */

export async function settleOverUnderLegs(): Promise<void> {
  const open = await db
    .select()
    .from(trades)
    .where(and(eq(trades.strategy, OVER_UNDER_STRATEGY), eq(trades.status, "open")))
    .orderBy(desc(trades.id))
    .limit(10);
  if (open.length === 0) return;

  for (const leg of open) {
    let won: boolean | null = null;
    let exitSpot: number | null = null;
    let profit = 0;

    if (leg.mode === "paper") {
      // durationUnit "t" counts ticks; anything else is a span of seconds.
      const spanSeconds =
        leg.durationUnit === "t" ? leg.duration * 2 : leg.duration * (leg.durationUnit === "m" ? 60 : leg.durationUnit === "h" ? 3600 : leg.durationUnit === "d" ? 86400 : 1);
      const expiresAt = Number(leg.entryEpoch) * 1000 + spanSeconds * 1000;
      if (Date.now() < expiresAt) continue;
      let ticks: Tick[];
      try {
        ticks = await fetchDerivTicks(leg.symbol, 240);
      } catch {
        continue;
      }
      const window = ticks.filter(
        (tick) => tick.epoch > Number(leg.entryEpoch) && tick.epoch <= Math.floor(expiresAt / 1000),
      );
      if (leg.barrier === null) continue;
      const outcome = settleDigitLeg({ contractType: leg.contractType, barrier: leg.barrier, ticks: window });
      if (outcome === null) continue;
      won = outcome === "won";
      exitSpot = window.length > 0 ? window[window.length - 1].quote : null;
      profit = won ? round2((leg.payout ?? leg.stake * 1.92) - leg.stake) : -leg.stake;
    } else {
      if (!leg.accountId || !leg.contractId) continue;
      const [account] = await db.select().from(accounts).where(eq(accounts.id, leg.accountId)).limit(1);
      if (!account) continue;
      const token = decryptToken(account.token);
      if (!token) continue;
      try {
        const contract = await fetchDerivContract(token, account.loginId, leg.contractId, account.appId);
        if (!contract?.isSold) continue;
        const net = Number(contract.profit ?? 0);
        won = net > 0;
        exitSpot = Number.isFinite(Number(contract.exitSpot)) ? Number(contract.exitSpot) : null;
        profit = round2(net);
      } catch {
        continue;
      }
    }

    await db
      .update(trades)
      .set({ status: won ? "won" : "lost", exitSpot, profit, settledAt: new Date() })
      .where(eq(trades.id, leg.id));

    await applyOverUnderOutcome(profit);
    await logEvent(
      won ? "success" : "warning",
      `Over/Under ${leg.contractType} ${leg.symbol} settled ${won ? "won" : "lost"} · ${profit >= 0 ? "+" : ""}$${profit.toFixed(2)}`,
    );
  }
}

/** Move the ladder by one settled entry. The ladder decides; this only stores it. */
export async function applyOverUnderOutcome(profit: number): Promise<void> {
  const { config, state } = await ensureOverUnderRows();
  const outcome = advanceLadder({
    config: ladderConfig(config),
    entry: state.entry,
    earned: state.earned,
    failedAttempts: state.failedAttempts,
    profit,
  });

  const sessionPnl = round2(state.sessionPnl + profit);
  const failedAttempts =
    outcome.kind === "lost" ? Math.min(config.maxFailedAttempts, outcome.failedAttempts) : state.failedAttempts;
  const nextEntry = outcome.nextEntry;
  const nextEarned = outcome.kind === "won" && !("runComplete" in outcome && outcome.runComplete) ? outcome.earned : 0;
  const nextStake = outcome.nextStake;

  let running = state.running;
  let stopReason = state.stopReason;
  let runsCompleted = state.runsCompleted;

  if (outcome.kind === "won" && outcome.runComplete) runsCompleted += 1;
  if (outcome.kind === "lost" && outcome.exhausted) {
    running = false;
    stopReason = `failed attempt budget exhausted (${failedAttempts}/${config.maxFailedAttempts})`;
  }

  // Money stops, measured against the P&L since the operator last acknowledged
  // them — not a lifetime total, or resuming after a stop would instantly re-hit it.
  const baseline = state.pnlBaseline;
  const movement = sessionPnl - baseline;
  if (running && config.stopLoss > 0 && movement <= -config.stopLoss) {
    running = false;
    stopReason = `stop loss hit ($${movement.toFixed(2)} since start)`;
  }
  if (running && config.takeProfit > 0 && movement >= config.takeProfit) {
    running = false;
    stopReason = `take profit hit ($${movement.toFixed(2)} since start)`;
  }

  await db
    .update(overUnderRuntime)
    .set({
      entry: nextEntry,
      earned: nextEarned,
      nextStake,
      failedAttempts,
      runsCompleted,
      sessionPnl,
      running,
      stopReason,
      updatedAt: new Date(),
    })
    .where(eq(overUnderRuntime.id, 1));
}

/* ------------------------------------------------------------------ */
/* The cycle                                                           */
/* ------------------------------------------------------------------ */

export type OverUnderCycle = {
  ran: boolean;
  reason: string;
  gate: OverUnderGate;
  entry: number;
  stake: number;
  placed: { id: number; contractType: string; stake: number } | null;
};

/**
 * The account a given start mode should actually trade.
 *
 * Not "the configured account, if it happens to match". An operator who picks
 * Demo while a real account happens to be active means the demo token — one is
 * linked — so refusing because two settings they never set together disagree is
 * a trap, not a guard. The configured account wins when it matches the mode;
 * otherwise any connected account of the right kind is used instead.
 *
 * Generic so the caller keeps the full row (token, loginId, currency), which
 * only the three fields below are constrained on.
 */
export function accountForMode<T extends { id: number; isVirtual: boolean; status: string }>(
  mode: "paper" | "demo" | "live",
  activeAccountId: number | null,
  rows: ReadonlyArray<T>,
): T | null {
  if (mode === "paper") return null;
  const wantsVirtual = mode === "demo";
  const connected = rows.filter((row) => row.status === "connected");
  const matches = (row: T) => row.isVirtual === wantsVirtual;
  return connected.find((row) => row.id === activeAccountId && matches(row)) ?? connected.find(matches) ?? null;
}

/**
 * How stale the last cycle may get before an incoming request advances it.
 *
 * Short on purpose: the cycle is cheap when it is not trading — it settles
 * legs, reads the clock, and returns during cooldown without touching the
 * network. The real throttle on trading is `cooldownSeconds`, not this. What
 * this buys is protection against two overlapping requests both deciding the
 * last cycle is old enough and running at once.
 */
const STALE_CYCLE_MS = 2_000;

/** In-process re-entrancy guard. Cross-invocation safety comes from `lastCycleAt`. */
let cycleInFlight = false;

/**
 * Advance the engine if it is running and overdue.
 *
 * On a serverless host there is no process between requests: a timer created
 * during one invocation dies with it, so the engine only ticks when something
 * asks it to. The desk's poll is therefore the scheduler — which means the poll
 * must not be able to start two cycles at once. `lastCycleAt` is persisted, so
 * the staleness check works across separate invocations, unlike an in-process
 * flag; the flag covers the same process, where two requests really can overlap.
 *
 * Called by the polling GET only. Measuring costs a socket, so a page load must
 * not buy on every request.
 */
export async function tickOverUnderIfDue(): Promise<{ ran: boolean; reason: string }> {
  if (cycleInFlight) return { ran: false, reason: "a cycle is already running" };

  const { state } = await ensureOverUnderRows();
  if (!state.running) return { ran: false, reason: "engine is stopped" };

  const last = state.lastCycleAt ? new Date(state.lastCycleAt).getTime() : 0;
  const age = Date.now() - last;
  if (age < STALE_CYCLE_MS) return { ran: false, reason: `last cycle was ${Math.round(age / 1000)}s ago` };

  cycleInFlight = true;
  try {
    const result = await runOverUnderCycle("auto");
    return { ran: true, reason: result.reason };
  } finally {
    cycleInFlight = false;
  }
}

export async function runOverUnderCycle(trigger: "auto" | "manual"): Promise<OverUnderCycle> {
  const { config, state } = await ensureOverUnderRows();
  const now = Date.now();

  const stake = stakeForRung(config.principal, state.earned);
  const projection = projectLadder(ladderConfig(config), state.lastPayoutRate ?? 0);
  const empty = (reason: string): OverUnderCycle => ({
    ran: false,
    reason,
    gate: { allowed: false, reason, probability: null, breakEven: null, clearance: null },
    entry: state.entry,
    stake,
    placed: null,
  });

  try {
    await settleOverUnderLegs();
  } catch {
    /* per-leg failures are logged; the cycle continues */
  }

  const fresh = (await ensureOverUnderRows()).state;

  if (!fresh.running) return empty("bot is stopped");
  if (!config.autoTrade) return empty("auto-trade is off");
  if (fresh.failedAttempts >= config.maxFailedAttempts) {
    return empty(`failed attempt budget spent (${fresh.failedAttempts}/${config.maxFailedAttempts})`);
  }

  const openLegs = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.strategy, OVER_UNDER_STRATEGY), eq(trades.status, "open")));
  if (openLegs.length > 0) return empty("a contract is already open");

  if (fresh.lastTradeAt && now - fresh.lastTradeAt.getTime() < config.cooldownSeconds * 1000) {
    return empty(`cooldown (${config.cooldownSeconds}s)`);
  }

  const measurement = await measureOverUnder();
  const gate = evaluateOverUnderGate({
    samples: measurement.samples,
    probability: measurement.probability,
    payoutRate: measurement.payoutRate,
    minSamples: config.minSamples,
    minWinProbability: config.minWinProbability,
    minClearance: config.minClearance,
  });

  await db
    .update(overUnderRuntime)
    .set({
      lastCycleAt: new Date(),
      lastDecision: {
        at: new Date().toISOString(),
        trigger,
        gate: gate.reason,
        gateAllowed: gate.allowed,
        probability: gate.probability,
        breakEven: gate.breakEven,
        clearance: gate.clearance,
        entry: fresh.entry,
        stake,
      },
      updatedAt: new Date(),
    })
    .where(eq(overUnderRuntime.id, 1));

  if (!gate.allowed) {
    return { ran: true, reason: gate.reason, gate, entry: fresh.entry, stake, placed: null };
  }

  // Live mode needs an armed, funded account — the same rule the other desks hold.
  const accountRows = await db.select().from(accounts).orderBy(desc(accounts.id));
  // Resolved for the mode, not merely read off the config: picking Demo while a
  // real account is the configured one still trades the demo token if it is
  // linked. The old shape returned null for demo with no configured account and
  // a mismatched one otherwise, so a perfectly usable VRTC token sat unused.
  // The column is a plain string; narrow it once so both the resolver and the
  // messages below read from one value rather than re-deriving it each time.
  const engineMode: "paper" | "demo" | "live" =
    fresh.engineMode === "live" ? "live" : fresh.engineMode === "demo" ? "demo" : "paper";
  const activeAccount = accountForMode(engineMode, config.activeAccountId, accountRows);

  if (fresh.engineMode === "live" && !config.liveArmed) {
    return { ran: true, reason: "live mode is not armed", gate, entry: fresh.entry, stake, placed: null };
  }
  if (fresh.engineMode !== "paper" && !activeAccount) {
    return {
      ran: true,
      reason:
        fresh.engineMode === "demo"
          ? "no demo (VRTC) account connected"
          : "no real account connected",
      gate,
      entry: fresh.entry,
      stake,
      placed: null,
    };
  }

  const barrier = config.barrier;
  const side = config.contractType === "DIGITUNDER" ? "DIGITUNDER" : "DIGITOVER";

  try {
    if (fresh.engineMode === "paper") {
      const ticks = await fetchDerivTicks(config.symbol, 40);
      const last = ticks[ticks.length - 1];
      if (!last) return { ran: true, reason: "no ticks to enter on", gate, entry: fresh.entry, stake, placed: null };

      const created = await db
        .insert(trades)
        .values({
          mode: "paper",
          strategy: OVER_UNDER_STRATEGY,
          symbol: config.symbol,
          contractType: side,
          stake,
          barrier,
          modelledProbability: gate.probability,
          breakEvenProbability: gate.breakEven,
          modelClearance: gate.clearance,
          entrySpot: last.quote,
          entryEpoch: last.epoch,
          duration: config.duration,
          durationUnit: config.durationUnit,
          payout: stake * (1 + (measurement.payoutRate ?? 0)),
          status: "open",
        })
        .returning();

      await db
        .update(overUnderRuntime)
        .set({ lastTradeAt: new Date(), tradesCount: fresh.tradesCount + 1, updatedAt: new Date() })
        .where(eq(overUnderRuntime.id, 1));
      await logEvent(
        "success",
        `Paper ${side} ${config.symbol} digit ${barrier} opened @ ${last.quote} · stake ${stake}`,
      );
      return {
        ran: true,
        reason: gate.reason,
        gate,
        entry: fresh.entry,
        stake,
        placed: { id: created[0].id, contractType: side, stake },
      };
    }

    const token = decryptToken(activeAccount!.token);
    if (!token) return { ran: true, reason: "account token could not be decrypted", gate, entry: fresh.entry, stake, placed: null };

    const result = await placeDerivTrade({
      token,
      accountId: activeAccount!.loginId,
      appId: activeAccount!.appId,
      symbol: config.symbol,
      side: "RISE",
      contractType: side,
      barrier,
      stake,
      duration: config.duration,
      durationUnit: config.durationUnit,
      currency: activeAccount!.currency ?? "USD",
    });

    const created = await db
      .insert(trades)
      .values({
        accountId: activeAccount!.id,
        mode: fresh.engineMode,
        strategy: OVER_UNDER_STRATEGY,
        contractId: result.contractId ?? null,
        proposalId: result.proposalId ?? null,
        symbol: config.symbol,
        contractType: side,
        stake,
        barrier,
        modelledProbability: gate.probability,
        breakEvenProbability: gate.breakEven,
        modelClearance: gate.clearance,
        entrySpot: result.entrySpot ?? null,
        entryEpoch: result.entryEpoch ?? Math.floor(Date.now() / 1000),
        duration: config.duration,
        durationUnit: config.durationUnit,
        payout: result.payout ?? null,
        status: "open",
      })
      .returning();

    await db
      .update(overUnderRuntime)
      .set({ lastTradeAt: new Date(), tradesCount: fresh.tradesCount + 1, updatedAt: new Date() })
      .where(eq(overUnderRuntime.id, 1));
    await logEvent("success", `${side} ${config.symbol} digit ${barrier} bought · stake ${stake}`);

    return {
      ran: true,
      reason: gate.reason,
      gate,
      entry: fresh.entry,
      stake,
      placed: { id: created[0].id, contractType: side, stake },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not place the contract";
    await db.update(overUnderRuntime).set({ lastError: message, updatedAt: new Date() }).where(eq(overUnderRuntime.id, 1));
    await logEvent("error", `Over/Under order failed: ${message}`);
    return { ran: false, reason: message, gate, entry: fresh.entry, stake, placed: null };
  }
}

/* ------------------------------------------------------------------ */
/* Controls and desk state                                             */
/* ------------------------------------------------------------------ */

export async function updateOverUnderConfig(patch: Partial<OverUnderConfig>): Promise<OverUnderConfig> {
  const { config } = await ensureOverUnderRows();
  const allowed: Partial<OverUnderConfig> = {};

  const numeric = (key: keyof OverUnderConfig, min: number, max: number, integer = false) => {
    const value = patch[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    const clamped = Math.max(min, Math.min(max, integer ? Math.round(value) : value));
    (allowed as Record<string, unknown>)[key] = clamped;
  };

  numeric("barrier", 0, 9, true);
  // `duration` is clamped below, once the unit that gives it meaning is known.
  numeric("principal", 0.35, 200);
  numeric("entries", 1, 40, true);
  numeric("maxFailedAttempts", 1, 50, true);
  numeric("minClearance", 0, 0.5);
  numeric("minWinProbability", 0, 1);
  numeric("minSamples", 20, 5000, true);
  numeric("cooldownSeconds", 0, 3600, true);
  numeric("stopLoss", 0, 10_000);
  numeric("takeProfit", 0, 10_000);

  if (typeof patch.symbol === "string" && patch.symbol.trim()) allowed.symbol = patch.symbol.trim();
  if (typeof patch.durationUnit === "string" && ["d", "m", "s", "h", "t"].includes(patch.durationUnit)) {
    allowed.durationUnit = patch.durationUnit;
  }
  // Duration bounds are per unit: "5" is five ticks on one setting and five days
  // on another. Clamping against a single range is what locked the Rise/Fall
  // form to ticks — it would do exactly the same here, and for the same reason:
  // the number is meaningless without the unit beside it.
  //
  // Clamped on EVERY update, not only when `duration` itself changes. Switching
  // the unit from days to ticks has to re-clamp the number already stored, or
  // "30 days" becomes "30 ticks" and the tick ceiling of 10 is never applied —
  // which is exactly what happened the first time this was tested.
  {
    const unit = allowed.durationUnit ?? config.durationUnit ?? "t";
    const { min, max } = durationLimits(unit);
    const raw =
      typeof patch.duration === "number" && Number.isFinite(patch.duration) ? patch.duration : config.duration;
    allowed.duration = Math.max(min, Math.min(max, Math.round(raw)));
  }
  if (patch.contractType === "DIGITOVER" || patch.contractType === "DIGITUNDER") {
    allowed.contractType = patch.contractType;
  }
  if (typeof patch.autoTrade === "boolean") allowed.autoTrade = patch.autoTrade;
  if (typeof patch.liveArmed === "boolean") allowed.liveArmed = patch.liveArmed;
  if (typeof patch.activeAccountId === "number" || patch.activeAccountId === null) {
    allowed.activeAccountId = patch.activeAccountId;
  }

  // A barrier the contract cannot be built with is clamped to the nearest legal
  // one rather than rejected: DIGITOVER tops out at 8, DIGITUNDER bottoms at 1.
  const nextType = allowed.contractType ?? config.contractType;
  const nextBarrier = allowed.barrier ?? config.barrier;
  allowed.barrier = nextType === "DIGITOVER" ? Math.min(8, Math.max(0, nextBarrier)) : Math.min(9, Math.max(1, nextBarrier));

  await db.update(overUnderConfig).set({ ...allowed, updatedAt: new Date() }).where(eq(overUnderConfig.id, 1));
  const [next] = await db.select().from(overUnderConfig).where(eq(overUnderConfig.id, 1)).limit(1);
  return next;
}

export async function startOverUnderBot(mode: "paper" | "demo" | "live"): Promise<void> {
  const { config, state } = await ensureOverUnderRows();

  // Refuse here rather than a cycle later. The entry gate checks the same
  // things, but by then `running` is already true and the only evidence is a
  // `lastError` the operator has to go looking for — the desk would read
  // "live cycle" while nothing was ever going to be traded.
  if (mode !== "paper") {
    const rows = await db.select().from(accounts).orderBy(desc(accounts.id));
    if (!accountForMode(mode, config.activeAccountId, rows)) {
      throw new Error(
        mode === "demo"
          ? "No demo (VRTC) account connected. Link one first."
          : "No real account connected. Link one first.",
      );
    }
    if (mode === "live" && !config.liveArmed) {
      throw new Error("LIVE start needs the arming switch on the Bot tab first.");
    }
  }

  await db
    .update(overUnderRuntime)
    .set({
      running: true,
      engineMode: mode === "live" ? "live" : mode === "demo" ? "demo" : "paper",
      startedAt: new Date(),
      stopReason: null,
      pnlBaseline: state.sessionPnl,
      updatedAt: new Date(),
    })
    .where(eq(overUnderRuntime.id, 1));
  await logEvent("info", `Over/Under bot started in ${mode} mode`);
}

export async function stopOverUnderBot(reason: string): Promise<void> {
  await ensureOverUnderRows();
  await db
    .update(overUnderRuntime)
    .set({ running: false, stopReason: reason, updatedAt: new Date() })
    .where(eq(overUnderRuntime.id, 1));
  await logEvent("info", `Over/Under bot stopped — ${reason}`);
}

export async function resetOverUnderSession(): Promise<void> {
  await ensureOverUnderRows();
  await db
    .update(overUnderRuntime)
    .set({
      running: false,
      stopReason: null,
      entry: 1,
      earned: 0,
      nextStake: (await ensureOverUnderRows()).config.principal,
      failedAttempts: 0,
      runsCompleted: 0,
      sessionPnl: 0,
      pnlBaseline: 0,
      lastDecision: null,
      updatedAt: new Date(),
    })
    .where(eq(overUnderRuntime.id, 1));
}

export type OverUnderDesk = {
  config: OverUnderConfig;
  state: OverUnderRuntime;
  /** The ladder the config and runtime currently imply, for the desk to render. */
  projection: ReturnType<typeof projectLadder>;
  worstCase: number;
  lossCost: number;
  nextStake: number;
  /**
   * The account rail, surfaced so the desk can offer demo and live as start
   * modes rather than only ever offering paper. Same shape the Touch desk
   * exposes — the selector reads `accountType` to know which funded modes are
   * actually reachable.
   */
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
  recent: Array<{
    id: number;
    contractType: string;
    symbol: string;
    stake: number;
    barrier: number | null;
    status: string;
    profit: number | null;
    openedAt: Date;
  }>;
};

export async function getOverUnderDeskState(): Promise<OverUnderDesk> {
  const { config, state } = await ensureOverUnderRows();
  const [accountRows, recent] = await Promise.all([
    db.select().from(accounts).orderBy(desc(accounts.id)),
    db
      .select({
        id: trades.id,
        contractType: trades.contractType,
        symbol: trades.symbol,
        stake: trades.stake,
        barrier: trades.barrier,
        status: trades.status,
        profit: trades.profit,
        openedAt: trades.openedAt,
      })
      .from(trades)
      .where(eq(trades.strategy, OVER_UNDER_STRATEGY))
      .orderBy(desc(trades.id))
      .limit(12),
  ]);

  // Same resolution the Touch desk uses: honour the configured account, else the
  // newest connected one, so a freshly linked token is immediately usable rather
  // than sitting in the rail while the selector reports "connect".
  const activeAccount =
    accountRows.find((row) => row.id === config.activeAccountId) ??
    accountRows.find((row) => row.status === "connected") ??
    null;

  return {
    config,
    state,
    projection: projectLadder(ladderConfig(config), state.lastPayoutRate ?? 0),
    worstCase: worstCaseLoss(ladderConfig(config)),
    lossCost: lossCostAtRung(config.principal, state.earned),
    nextStake: state.nextStake || stakeForRung(config.principal, state.earned),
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
    recent,
  };
}
