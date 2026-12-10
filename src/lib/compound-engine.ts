/**
 * The compounding ladder engine — the second Touch bot.
 *
 * It is not a copy of the Touch engine with a different stake. The Touch engine
 * asks "is this a good trade now?"; this one asks "where am I in the ladder?".
 * The first is a market question, the second is a position question, and they
 * fail differently — so the ladder owns its own state, its own rails and its own
 * settlement, and never writes into the Touch engine's counters.
 *
 * What it reuses on purpose:
 *
 *   - `runTouchCycle` for the analysis and the order. The barrier ladder, the
 *     break-even maths and the proposal->buy path are the same code the Touch
 *     desk already runs. Duplicating them would create a second, unaudited way to
 *     spend money and a second set of numbers that can disagree.
 *   - The account/mode gate rules, so "demo means demo" holds in both bots.
 *
 * What it does itself:
 *
 *   - The stake for each entry, from `compound-ladder.ts`, which is the one place
 *     the "compound on a win, reset on a loss" rule lives.
 *   - Settlement, so a ladder leg advances the ladder and nothing else.
 *   - The attempt budget, which stops the bot for good rather than resetting.
 *
 * The safety property, restated because every line below serves it: a loss at any
 * rung costs exactly the principal, so `maxFailedAttempts` caps the total loss at
 * (principal × maxFailedAttempts) before a single order is placed.
 */

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { accounts, compoundConfig, compoundRuntime, trades } from "@/db/schema";
import type { Account, CompoundConfig, CompoundRuntime } from "@/db/schema";
import { decryptToken } from "@/lib/crypto";
import { fetchDerivContract, fetchDerivTicks } from "@/lib/deriv-trading";
import { logEvent } from "@/lib/bot";
import {
  advanceLadder,
  lossCostAtRung,
  comparePayoutModes,
  projectLadder,
  resolveRungStake,
  round2,
  stakeForRung,
  worstCaseLoss,
  type LadderConfig,
} from "@/lib/compound-ladder";
import { settleBarrierLeg } from "@/lib/touch-engine";
import type { Tick } from "@/lib/analysis";

/** The ladder's strategy name in `trades`. Kept identical to the Touch engine's constant. */
export const COMPOUND_STRATEGY = "touch-compound";

export async function ensureCompoundRows(): Promise<{ config: CompoundConfig; state: CompoundRuntime }> {
  await db.insert(compoundConfig).values({ id: 1 }).onConflictDoNothing();
  await db.insert(compoundRuntime).values({ id: 1 }).onConflictDoNothing();
  const [config] = await db.select().from(compoundConfig).where(eq(compoundConfig.id, 1)).limit(1);
  const [state] = await db.select().from(compoundRuntime).where(eq(compoundRuntime.id, 1)).limit(1);
  return { config, state };
}

export function ladderConfig(config: CompoundConfig): LadderConfig {
  return {
    principal: config.principal,
    entries: config.entries,
    maxFailedAttempts: config.maxFailedAttempts,
  };
}

/**
 * The payout rate a projection should assume.
 *
 * **A payout DEMAND is never a projection rate**, and feeding one in was a
 * spectacular bug. The sub-$1.00 rule can demand +186% on the first rung, and a
 * 38-entry projection at 2.86x per rung does not stay plausible for long: entry 21
 * came out at $46,870,960. A demand is a hurdle that rung 1 must clear; it is not
 * a promise that every rung pays that.
 *
 * So the projection uses what the ladder has actually been paid:
 *
 *   - the last rate Deriv really quoted, when there is one;
 *   - the +100% floor when that switch is on, because the bot refuses anything
 *     that pays less and so that is the only rate it can fill at;
 *   - the long-run observed rate otherwise. 0.2 is what coarse Touch barriers
 *     quote and what every settled leg in this account has paid, which makes it a
 *     statement about the venue rather than an optimistic default.
 *
 * A rung the ladder cannot afford is a separate and much stronger signal, handled
 * by `unaffordableEntry` — not by inflating a table nobody can act on.
 */
export function projectionRate(config: CompoundConfig, lastRate: number | null): number {
  if (typeof lastRate === "number" && lastRate > 0) return lastRate;
  if (config.hundredPercentPayout) return 1;
  return 0.2;
}

/**
 * The payout rate this ladder insists on at a given rung, and why.
 *
 * One function, because the desk, the cycle and the preflight all have to agree
 * about what the bot is asking for. When they disagree, the desk shows one trade
 * and the engine places another — the same class of bug as the three account
 * resolvers, and it would have the same fingerprint: a panel confidently
 * describing something that is not happening.
 *
 * Two sources, and the stricter wins:
 *
 *   - `hundredPercentPayout` asks for +100%, i.e. $1 -> $2.
 *   - `secondRungFloor` asks for whatever payout leaves the target for entry 2.
 *
 * Both are floors. Neither is a guarantee: if the market cannot quote it, the
 * rung is refused rather than quietly placed at a worse rate.
 */
export function payoutDemand(
  config: CompoundConfig,
  input: { stake: number; earned: number },
): { requiredRate: number; requestedRate: number; reason: string } {
  const requestedRate = config.hundredPercentPayout ? 1 : 0;
  const floorDemand = resolveRungStake({
    wanted: input.stake,
    payoutRate: null,
    earned: input.earned,
    secondRungFloor: config.secondRungFloor,
  });
  const requiredRate = Math.max(requestedRate, floorDemand.requiredRate);

  const reason =
    requestedRate > 0 && floorDemand.requiredRate > requestedRate
      ? `A +100% payout is not enough to leave $${config.secondRungFloor.toFixed(2)} for entry 2 — ` +
        `this rung needs +${(floorDemand.requiredRate * 100).toFixed(0)}%.`
      : requestedRate > 0
        ? `Set to demand a +100% payout: $${input.stake.toFixed(2)} in must return $${(input.stake * 2).toFixed(2)}.`
        : floorDemand.requiredRate > 0
          ? `Entry 1 must leave $${config.secondRungFloor.toFixed(2)} for entry 2, so this rung needs ` +
            `+${(floorDemand.requiredRate * 100).toFixed(0)}% at $${input.stake.toFixed(2)} ` +
            `(a typical +20% would leave $${(input.earned + input.stake * 1.2).toFixed(2)}).`
          : input.earned >= config.secondRungFloor && config.secondRungFloor > 0
            ? `No payout floor applies — $${input.earned.toFixed(2)} is already banked for entry 2.`
            : `No payout floor applies — a +${(0.2 * 100).toFixed(0)}% payout on $${input.stake.toFixed(2)} ` +
              `already returns $${(input.earned + input.stake * 1.2).toFixed(2)}, at or above the ` +
              `$${config.secondRungFloor.toFixed(2)} entry-2 target.`;

  return { requiredRate, requestedRate, reason };
}

export type CompoundGate = {
  allowed: boolean;
  reason: string;
  mode: "paper" | "demo" | "live";
  stake: number;
};

/**
 * The rails, evaluated before any proposal is requested.
 *
 * Order matters: the position checks come first because "the ladder has already
 * spent its budget" outranks "the market looks nice", and the attempt budget is
 * checked before the money rails so a bot that is finished can never be restarted
 * by a take-profit that would have fired.
 */
export function evaluateCompoundGate(
  config: CompoundConfig,
  state: CompoundRuntime,
  opts: { openLegs: number; account: Account | null; now: number; balance?: number | null },
): CompoundGate {
  const mode: CompoundGate["mode"] =
    state.engineMode === "demo" || state.engineMode === "live" ? state.engineMode : "paper";
  const stake = stakeForRung(config.principal, state.earned);
  const deny = (reason: string): CompoundGate => ({ allowed: false, reason, mode, stake });

  if (!state.running) return deny(`Ladder is stopped${state.stopReason ? `: ${state.stopReason}` : ""}`);
  if (!config.autoTrade) return deny("Auto-execution is switched off");

  // The attempt budget is terminal. It is not a cooldown: once the allowed number
  // of runs has failed, the bot does not restart itself, and this is the check
  // that guarantees it even if every other rail would allow a trade.
  if (state.failedAttempts >= config.maxFailedAttempts) {
    return deny(
      `${state.failedAttempts}/${config.maxFailedAttempts} failed attempts used — budget exhausted, reset to continue`,
    );
  }

  if (opts.openLegs > 0) return deny("A ladder leg is still open");
  // The money stops measure movement since the operator last started or resumed,
  // not a lifetime total. Judging the lifetime total is what made resuming
  // useless: the P&L that tripped the stop was still there, so the next cycle
  // refused for the identical reason and the only escape was a full reset.
  //
  // 0 is OFF, not "already hit" — treating a zero stop as an absolute limit would
  // refuse every trade under the default.
  const moved = round2(state.sessionPnl - (state.pnlBaseline ?? 0));
  if (config.stopLoss > 0 && moved <= -config.stopLoss) return deny("Session stop-loss reached");
  if (config.takeProfit > 0 && moved >= config.takeProfit) return deny("Session take-profit reached");
  if (state.lastTradeAt && opts.now - new Date(state.lastTradeAt).getTime() < config.cooldownSeconds * 1000) {
    const left = Math.ceil((config.cooldownSeconds * 1000 - (opts.now - new Date(state.lastTradeAt).getTime())) / 1000);
    return deny(`Cooldown ${left}s`);
  }

  if (mode !== "paper") {
    if (!opts.account) return deny("Connect a Deriv account before trading this mode");
    if (opts.account.status !== "connected") return deny(`Trading account is ${opts.account.status}`);
    if (mode === "demo" && !opts.account.isVirtual) return deny("Ladder is set to DEMO but the account is real");
    if (mode === "live" && opts.account.isVirtual) return deny("Ladder is set to LIVE but the account is a demo account");
    if (mode === "live" && !config.liveArmed) return deny("Live account needs the explicit arming step");
  }

  const balance = opts.balance ?? opts.account?.balance ?? null;
  // A rung's stake grows, so the affordability check must use THIS rung's stake,
  // not the principal. Sizing off the principal would let the ladder reach a rung
  // it cannot fund and discover it at the venue.
  if (mode !== "paper" && balance != null && stake > balance) {
    return deny(`Insufficient balance for rung ${state.entry} ($${stake.toFixed(2)} vs $${balance.toFixed(2)})`);
  }

  return { allowed: true, reason: "All guards passed", mode, stake };
}

/* ------------------------------------------------------------------ */
/* Settlement                                                          */
/* ------------------------------------------------------------------ */

/**
 * Settle this bot's own open legs and advance the ladder.
 *
 * Independent of the Touch engine's settlement, which now excludes this strategy.
 * A paper leg settles against the barrier rule from tick history; a funded leg
 * settles from Deriv's contract record, because the venue is the authority on
 * whether a touch happened.
 */
export async function settleCompoundLegs(): Promise<void> {
  const open = await db
    .select()
    .from(trades)
    .where(and(eq(trades.strategy, COMPOUND_STRATEGY), eq(trades.status, "open")))
    .orderBy(desc(trades.id))
    .limit(10);
  if (open.length === 0) return;

  for (const leg of open) {
    let won: boolean | null = null;
    let exitSpot: number | null = null;
    let profit = 0;

    if (leg.mode === "paper") {
      const expiresAt = new Date(Number(leg.entryEpoch) * 1000 + leg.duration * 60_000);
      if (Date.now() < expiresAt.getTime()) continue;
      const ticks: Tick[] = await fetchDerivTicks(leg.symbol, 240);
      const window = ticks.filter(
        (tick) => tick.epoch > Number(leg.entryEpoch) && tick.epoch <= Math.floor(expiresAt.getTime() / 1000),
      );
      if (leg.barrier === null) continue;
      const outcome = settleBarrierLeg({ contractType: leg.contractType, barrier: leg.barrier, ticks: window });
      if (outcome === null) continue;
      won = outcome === "won";
      exitSpot = window.length > 0 ? window[window.length - 1].quote : null;
      profit = won ? round2((leg.payout ?? leg.stake * 1.2) - leg.stake) : -leg.stake;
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
        continue; // the venue has not finished; try again next cycle
      }
    }

    await db
      .update(trades)
      .set({ status: won ? "won" : "lost", exitSpot, profit, settledAt: new Date() })
      .where(eq(trades.id, leg.id));

    await applyLadderOutcome(profit);
  }
}

/**
 * Move the ladder by one settled entry.
 *
 * The single place the state machine is applied, so "compound on a win, reset on
 * a loss, stop after N failures" exists once. Every counter the desk shows is
 * derived here rather than patched from elsewhere.
 */
export async function applyLadderOutcome(profit: number): Promise<void> {
  const { config, state } = await ensureCompoundRows();
  const ladder = ladderConfig(config);
  const outcome = advanceLadder({
    config: ladder,
    entry: state.entry,
    earned: state.earned,
    failedAttempts: state.failedAttempts,
    profit,
  });

  const sessionPnl = round2(state.sessionPnl + profit);
  let running = state.running;
  let stopReason = state.stopReason;
  let runsCompleted = state.runsCompleted;

  // Counters are clamped to their own limits.
  //
  // The gate refuses to OPEN a trade once the budget is spent, so in normal
  // operation this cannot be reached — but a leg already open when the last
  // attempt was spent still settles, and the arithmetic here ran past the cap:
  // a fourth loss produced "4/3" and a session P&L of -$4.00 against a stated
  // worst case of -$3.00. A display that contradicts the number the operator was
  // promised is worse than the extra dollar, so the cap is enforced here too,
  // where every outcome passes, rather than trusting the gate alone.
  const failedAttempts =
    outcome.kind === "lost" ? Math.min(config.maxFailedAttempts, outcome.failedAttempts) : state.failedAttempts;

  let clearedAttempts = failedAttempts;
  // Rotation bookkeeping. A repeated take-profit banks the run and starts a new
  // one, so the rung and the run's earned profit both go back to the start — the
  // profit itself stays in `sessionPnl`, which is what the target is measured
  // against.
  let nextEntry = outcome.nextEntry;
  // `nextEarned` is what the NEXT run starts with, which is not the same as what
  // this settlement earned: a completed run pays its profit out to the session and
  // begins the next one at zero. Staking that profit would inflate rung 1 of the
  // next run — the regression the "a completed run resets the stake" assertion
  // caught here.
  let nextEarned = outcome.kind === "won" && !outcome.runComplete ? outcome.earned : 0;
  // Set when the take-profit fired and the ladder is rotating rather than
  // stopping. The baseline below depends on it, so it is a named flag and not an
  // expression repeated in two places.
  let rotated = false;
  if (outcome.kind === "won" && outcome.runComplete) {
    runsCompleted += 1;
    // A finished run proves the ladder can complete, so the attempt allowance is
    // a losing-streak budget rather than a lifetime total. This is what the log
    // line below has always claimed; the counter was never actually cleared, so
    // a long session stopped after N scattered losses instead of N in a row.
    clearedAttempts = 0;
    // A completed run clears the failure budget: the bot proved it can finish a
    // ladder, so the "failed attempts" allowance is about a losing streak, not a
    // lifetime total. Left unreset, a long session would stop after N unrelated
    // scattered losses, which is not what "maximum failed attempts" means.
    await logEvent(
      "success",
      `Compound run completed — ${config.entries} entries, +$${outcome.earned.toFixed(2)} (session $${sessionPnl.toFixed(2)})`,
      { strategy: COMPOUND_STRATEGY },
    );
  }

  if (running) {
    const movedSinceStart = round2(sessionPnl - (state.pnlBaseline ?? 0));
    if (config.stopLoss > 0 && movedSinceStart <= -config.stopLoss) {
      running = false;
      stopReason = `Stop-loss hit (${sessionPnl.toFixed(2)} this session, ${movedSinceStart.toFixed(2)} since start)`;
    } else if (config.takeProfit > 0 && movedSinceStart >= config.takeProfit) {
      if (config.takeProfitRepeats) {
        // Bank the target and keep rotating.
        //
        // The take-profit is CONFIRMED here — it fired, and the log says so — but
        // it no longer ends the session. Three things happen at once and each is
        // load-bearing:
        //
        //   pnlBaseline moves to the current session P&L, so the target is
        //     measured again from here. Without this the next cycle sees the same
        //     +$N still above the limit and refuses forever, which is exactly the
        //     bug that made "resume" a no-op.
        //   the attempt budget clears, because a run that reached the target
        //     proved the ladder can complete — the budget is about a losing
        //     streak, not a lifetime total.
        //   the rung returns to 1 at the principal, which is what "rotate"
        //     means: the next run starts clean, not halfway up.
        clearedAttempts = 0;
        nextEntry = 1;
        nextEarned = 0;
        rotated = true;
        await logEvent(
          "success",
          `Take-profit hit — +$${movedSinceStart.toFixed(2)} since start, banked. ` +
            `Rotating: entry 1 at $${config.principal.toFixed(2)}, attempt budget cleared.`,
          { strategy: COMPOUND_STRATEGY },
        );
      } else {
        running = false;
        stopReason = `Take-profit hit (${sessionPnl.toFixed(2)} this session, ${movedSinceStart.toFixed(2)} since start)`;
      }
    } else if (outcome.kind === "lost" && outcome.exhausted) {
      // Terminal, and named as such: the operator must not read this as a
      // cooldown that will clear itself.
      running = false;
      stopReason =
        `${clearedAttempts}/${config.maxFailedAttempts} failed attempts — ladder stopped. ` +
        `Worst case spent: $${worstCaseLoss(ladder).toFixed(2)}`;
    }
  }

  await db
    .update(compoundRuntime)
    .set({
      entry: nextEntry,
      earned: nextEarned,
      // Re-derived from the rung we are actually starting, so a rotation resets
      // the stake too instead of leaving the grown one for entry 1.
      nextStake: stakeForRung(config.principal, nextEarned),
      failedAttempts: clearedAttempts,
      runsCompleted,
      sessionPnl,
      running,
      stopReason,
      // The target the session is measured from. Quietly left alone here, a
      // repeating take-profit would re-fire on the very next settlement.
      pnlBaseline: rotated ? sessionPnl : (state.pnlBaseline ?? 0),
      lastError: outcome.kind === "lost" ? `Rung lost — reset to principal ($${config.principal.toFixed(2)})` : null,
      updatedAt: new Date(),
    })
    .where(eq(compoundRuntime.id, 1));

  await logEvent(
    outcome.kind === "won" ? "success" : "warning",
    outcome.kind === "won"
      ? `Ladder rung ${state.entry}/${config.entries} won +$${profit.toFixed(2)} — next stake $${outcome.nextStake.toFixed(2)}`
      : `Ladder rung lost -$${Math.abs(profit).toFixed(2)} — reset to $${config.principal.toFixed(2)} ` +
        `(${clearedAttempts}/${config.maxFailedAttempts} attempts)`,
    { strategy: COMPOUND_STRATEGY },
  );
}

/* ------------------------------------------------------------------ */
/* Cycle                                                               */
/* ------------------------------------------------------------------ */

export type CompoundCycle = {
  ran: boolean;
  reason: string;
  gate: CompoundGate | null;
  entry: number;
  stake: number;
  placed: { tradeId: number; contractId: string | null } | null;
  projection: ReturnType<typeof projectLadder>;
  worstCase: number;
  lossCost: number;
};

/**
 * One ladder step: settle, re-evaluate the rails, and buy the next rung.
 *
 * `dryRun` is on unless the gate allows a funded order AND the mode is not paper,
 * mirroring the Touch engine. In paper the leg is recorded locally from the
 * decision so the ladder still advances and can be inspected end to end.
 */
export async function runCompoundCycle(trigger: "auto" | "manual"): Promise<CompoundCycle | null> {
  const { config, state } = await ensureCompoundRows();
  const now = Date.now();

  const empty = (reason: string): CompoundCycle => ({
    ran: false,
    reason,
    gate: null,
    entry: state.entry,
    stake: stakeForRung(config.principal, state.earned),
    placed: null,
    projection: projectLadder(ladderConfig(config), projectionRate(config, null)),
    worstCase: worstCaseLoss(ladderConfig(config)),
    lossCost: config.principal,
  });

  try {
    await settleCompoundLegs();
  } catch {
    /* per-leg failures are logged; the cycle continues */
  }

  const [fresh] = await db.select().from(compoundRuntime).where(eq(compoundRuntime.id, 1)).limit(1);
  const accountRows = await db.select().from(accounts).orderBy(desc(accounts.id));
  const activeAccount = resolveLadderAccount(config, state.engineMode, accountRows);

  const openLegs = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.strategy, COMPOUND_STRATEGY), eq(trades.status, "open")));

  const gate = evaluateCompoundGate(config, fresh, {
    openLegs: openLegs.length,
    account: activeAccount,
    now,
    balance: activeAccount?.balance ?? null,
  });

  await db
    .update(compoundRuntime)
    .set({ lastCycleAt: new Date(), updatedAt: new Date() })
    .where(eq(compoundRuntime.id, 1));

  if (!gate.allowed) {
    await db
      .update(compoundRuntime)
      .set({
        lastDecision: {
          at: new Date().toISOString(),
          trigger,
          gate: gate.reason,
          gateAllowed: false,
          mode: gate.mode,
          entry: fresh.entry,
          stake: gate.stake,
          reason: gate.reason,
        },
        updatedAt: new Date(),
      })
      .where(eq(compoundRuntime.id, 1));
    return {
      ran: true,
      reason: gate.reason,
      gate,
      entry: fresh.entry,
      stake: gate.stake,
      placed: null,
      projection: projectLadder(ladderConfig(config), projectionRate(config, null)),
      worstCase: worstCaseLoss(ladderConfig(config)),
      lossCost: lossCostAtRung(config.principal, fresh.earned),
    };
  }

  const { runTouchCycle } = await import("@/lib/touch-bot");
  // What this rung must pay, decided once for the desk, the cycle and the
  // preflight. Zero when neither switch applies, which is the old behaviour.
  const demand = payoutDemand(config, { stake: gate.stake, earned: fresh.earned });
  const result = await runTouchCycle({
    symbol: config.symbol,
    // The whole point of the second bot: this stake is the compounded rung, not
    // a fixed amount. `runTouchCycle` treats it as the amount to spend.
    stake: gate.stake,
    durationMinutes: config.durationMinutes,
    dryRun: gate.mode === "paper",
    config: {
      minClearance: config.minClearance,
      minWinProbability: config.minWinProbability,
      barrierPolicy: config.barrierPolicy as "nearest" | "best-ev",
      // The ladder's payout switch and its sub-$1 rule both land here. A quote
      // below this is not a candidate, so the rung is refused rather than filled
      // at a rate the ladder was not planning on.
      minPayoutRate: demand.requiredRate,
    },
    account:
      gate.mode !== "paper" && activeAccount
        ? {
            token: decryptToken(activeAccount.token) ?? "",
            loginId: activeAccount.loginId,
            appId: activeAccount.appId,
            currency: activeAccount.currency,
          }
        : null,
  });

  // A cycle that never reached pricing leaves the placeholder reason "cycle did
  // not run". Reporting that verbatim is the same defect the Touch engine was
  // fixed for: it names an internal sentinel instead of the cause. The cause is
  // the carried error, which is almost always the feed.
  const decision =
    result.error && result.decision.action === "skip" && result.decision.reason === "cycle did not run"
      ? {
          action: "skip" as const,
          reason: `No measurement this cycle — ${result.error}. The ladder does not invent a probability to fill the gap.`,
        }
      : result.decision;

  // What the +100% switch costs, measured against the trade the ladder would
  // otherwise take at this instant.
  //
  // `result.bestQuote` is the highest-clearance quote among everything Deriv
  // priced, chosen without reference to the payout demand — which is precisely
  // the "coarse barrier, +20% payout" trade the compounding mode runs. The
  // decision's plan is what the demand produced. Comparing those two is a real
  // comparison of two contracts at one market state, not two settings.
  const best = result.bestQuote;
  const payoutComparison =
    best && decision.action === "trade" && decision.plan
      ? comparePayoutModes({
          principal: config.principal,
          entries: config.entries,
          compoundingProbability: Math.min(1, Math.max(0, best.clearance + best.breakEven)),
          compoundingPayoutRate: best.payoutRate,
          hundredPercentProbability: decision.plan.modelledProbability,
          hundredPercentPayoutRate: decision.plan.payoutRate,
        })
      : null;

  if (decision.action !== "trade" || !decision.plan) {
    await db
      .update(compoundRuntime)
      .set({
        lastDecision: {
          at: new Date().toISOString(),
          trigger,
          gate: "All guards passed",
          gateAllowed: true,
          mode: gate.mode,
          entry: fresh.entry,
          stake: gate.stake,
          action: decision.action,
          reason: decision.reason,
          spot: result.spot,
          ladder: result.ladder,
          payoutComparison,
        },
        updatedAt: new Date(),
      })
      .where(eq(compoundRuntime.id, 1));
    return {
      ran: true,
      reason: decision.reason,
      gate,
      entry: fresh.entry,
      stake: gate.stake,
      placed: null,
      projection: projectLadder(ladderConfig(config), projectionRate(config, null)),
      worstCase: worstCaseLoss(ladderConfig(config)),
      lossCost: lossCostAtRung(config.principal, fresh.earned),
    };
  }

  const plan = decision.plan;
  const expiresAt = new Date(now);
  expiresAt.setMinutes(expiresAt.getMinutes() + config.durationMinutes);

  // A funded order already placed inside runTouchCycle; a paper one is recorded
  // here so the ladder has a leg to settle and advance from.
  const executed = result.executed;
  const [leg] = await db
    .insert(trades)
    .values({
      strategy: COMPOUND_STRATEGY,
      accountId: gate.mode !== "paper" && activeAccount ? activeAccount.id : null,
      mode: gate.mode,
      contractId: executed?.contractId ?? null,
      proposalId: null,
      symbol: config.symbol,
      contractType: plan.contractType,
      stake: executed?.stake ?? gate.stake,
      // The barrier the venue actually filled. Re-anchoring moves the level to
      // preserve the measured distance, so recording the planned one would point
      // settlement at a barrier that was never traded.
      barrier: executed?.barrierUsed ?? plan.barrier,
      barrierDistancePct: plan.distancePct,
      modelledProbability: plan.modelledProbability,
      breakEvenProbability: plan.breakEven,
      modelClearance: plan.clearance,
      entrySpot: result.spot,
      entryEpoch: Math.floor(now / 1000),
      duration: config.durationMinutes,
      durationUnit: "m",
      payout: executed?.payout ?? plan.payoutAmount ?? round2(gate.stake * (1 + plan.payoutRate)),
      status: executed || gate.mode === "paper" ? "open" : "failed",
      error: executed || gate.mode === "paper" ? null : (result.error ?? "Order returned no contract id"),
      confidence: Math.round(plan.modelledProbability * 100),
    })
    .returning();

  await db
    .update(compoundRuntime)
    .set({
      tradesCount: fresh.tradesCount + 1,
      lastTradeAt: new Date(),
      lastDecision: {
        at: new Date().toISOString(),
        trigger,
        gate: "All guards passed",
        gateAllowed: true,
        mode: gate.mode,
        entry: fresh.entry,
        stake: gate.stake,
        action: "trade",
        reason: result.decision.reason,
        spot: result.spot,
        barrier: executed?.barrierUsed ?? plan.barrier,
        anchorSpot: executed?.anchorSpot ?? null,
        contractType: plan.contractType,
        contractId: executed?.contractId ?? null,
        expiresAt: expiresAt.toISOString(),
        payoutRate: plan.payoutRate,
        requiredPayoutRate: demand.requiredRate,
        payoutComparison,
      },
      updatedAt: new Date(),
    })
    .where(eq(compoundRuntime.id, 1));

  await logEvent(
    "info",
    `Ladder entry ${fresh.entry}/${config.entries}: ${plan.contractType} ${config.symbol} @ ${plan.barrier} · ` +
      `stake $${gate.stake.toFixed(2)} (${gate.mode})`,
    { strategy: COMPOUND_STRATEGY },
  );

  return {
    ran: true,
    reason: `Entry ${fresh.entry}/${config.entries} placed at $${gate.stake.toFixed(2)}`,
    gate,
    entry: fresh.entry,
    stake: gate.stake,
    placed: leg ? { tradeId: leg.id, contractId: leg.contractId } : null,
    projection: projectLadder(ladderConfig(config), plan.payoutRate),
    worstCase: worstCaseLoss(ladderConfig(config)),
    lossCost: lossCostAtRung(config.principal, fresh.earned),
  };
}

/* ------------------------------------------------------------------ */
/* Controls                                                            */
/* ------------------------------------------------------------------ */

/**
 * Start — or RESUME — the ladder.
 *
 * Resuming used to do nothing. `running` flipped to true but the session P&L that
 * had tripped the take-profit stayed exactly where it was, so the next cycle
 * refused for the same reason and stopped again. Pressing Start appeared to work
 * and no trade ever followed; only Reset, which throws the run away and returns
 * to entry 1, could get the ladder moving.
 *
 * So a start acknowledges the stop that halted it, by marking the session to the
 * current P&L. That is not double counting: the stop watches movement *since it
 * was acknowledged*, and every settled leg still adds to `sessionPnl` for the
 * lifetime figures. The same applies to an exhausted attempt budget being
 * re-armed, and to the run counters when the ladder is starting fresh.
 */
export async function startCompoundBot(mode: "paper" | "demo" | "live" = "paper"): Promise<CompoundRuntime> {
  const { config, state } = await ensureCompoundRows();

  // Whatever tripped the stop, acknowledge it. Without this the identical
  // condition is still true on the next cycle and the ladder is dead on arrival.
  const stopLossTripped = config.stopLoss > 0 && state.sessionPnl <= -config.stopLoss;
  const takeProfitTripped = config.takeProfit > 0 && state.sessionPnl >= config.takeProfit;
  const budgetSpent = state.failedAttempts >= config.maxFailedAttempts;

  const [row] = await db
    .update(compoundRuntime)
    .set({
      running: true,
      engineMode: mode,
      startedAt: new Date(),
      stopReason: null,
      lastError: null,
      // Re-arm the allowance the operator is implicitly asking for.
      failedAttempts: budgetSpent ? 0 : state.failedAttempts,
      // Acknowledge the money stop by moving the baseline to here. The run
      // continues from the rung it reached; nothing is thrown away.
      pnlBaseline: stopLossTripped || takeProfitTripped ? state.sessionPnl : state.pnlBaseline,
      updatedAt: new Date(),
    })
    .where(eq(compoundRuntime.id, 1))
    .returning();
  await logEvent("info", `Compound ladder started in ${mode.toUpperCase()} mode`, { strategy: COMPOUND_STRATEGY });
  return row;
}

/**
 * Persist the ladder's mode selection without starting it.
 *
 * Mode used to be persisted only by `startCompoundBot`, so choosing "Demo" in the
 * desk was local component state: the next poll, refresh or remount re-seeded it
 * from the stored `engineMode`, which was whatever the last start used. Selecting
 * Demo therefore appeared to snap back to Live forever, and the only way to change
 * mode was to start the ladder in the wrong one first.
 */
export async function setCompoundMode(mode: "paper" | "demo" | "live"): Promise<CompoundRuntime> {
  const { state } = await ensureCompoundRows();
  if (state.running) {
    // A running ladder's mode is a fact about legs already placed, not a preference.
    throw new Error("Stop the ladder before changing its mode.");
  }
  const [row] = await db
    .update(compoundRuntime)
    .set({ engineMode: mode, updatedAt: new Date() })
    .where(eq(compoundRuntime.id, 1))
    .returning();
  return row;
}

export async function stopCompoundBot(reason = "Stopped from the desk"): Promise<void> {
  await ensureCompoundRows();
  await db
    .update(compoundRuntime)
    .set({ running: false, stopReason: reason, updatedAt: new Date() })
    .where(eq(compoundRuntime.id, 1));
  await logEvent("info", `Compound ladder stopped: ${reason}`, { strategy: COMPOUND_STRATEGY });
}

/**
 * Reset the ladder: back to rung 1 at the principal, with a fresh attempt budget.
 *
 * Every counter is cleared together. A reset that left `failedAttempts` behind
 * would produce a bot that restarts and immediately stops, which reads as a
 * broken start button rather than an exhausted budget.
 */
export async function resetCompoundSession(): Promise<void> {
  const { config } = await ensureCompoundRows();
  await db
    .update(compoundRuntime)
    .set({
      entry: 1,
      earned: 0,
      nextStake: config.principal,
      failedAttempts: 0,
      runsCompleted: 0,
      sessionPnl: 0,
      pnlBaseline: 0,
      tradesCount: 0,
      stopReason: null,
      lastError: null,
      lastDecision: null,
      dayKey: new Date().toISOString().slice(0, 10),
      updatedAt: new Date(),
    })
    .where(eq(compoundRuntime.id, 1));
  await logEvent("info", "Compound ladder reset to the principal", { strategy: COMPOUND_STRATEGY });
}

export async function updateCompoundConfig(patch: Partial<CompoundConfig>): Promise<CompoundConfig> {
  await ensureCompoundRows();
  const clean: Record<string, unknown> = {};
  const numeric: Array<[keyof CompoundConfig, number, number]> = [
    ["principal", 0.35, 1000],
    ["entries", 1, 50],
    ["maxFailedAttempts", 1, 50],
    ["durationMinutes", 1, 60],
    ["minClearance", 0, 0.5],
    ["minWinProbability", 0.3, 0.99],
    ["cooldownSeconds", 0, 3600],
    // The money stops are settable and 0 now means OFF rather than "instantly
    // hit". They were already accepted here but had no control anywhere in the
    // desk, so the $10 default was both invisible and unchangeable — the reason a
    // run died at entry 14 with nothing on screen explaining it.
    ["stopLoss", 0, 100000],
    ["takeProfit", 0, 100000],
    // 0 switches the rule off; the ceiling is generous because a principal under
    // $1.00 legitimately needs a large percentage to reach a $1.00 second rung.
    ["secondRungFloor", 0, 100],
  ];
  for (const [key, min, max] of numeric) {
    const value = patch[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      clean[key] = Math.min(max, Math.max(min, value));
    }
  }
  if (typeof patch.autoTrade === "boolean") clean.autoTrade = patch.autoTrade;
  // Arming is writable from here, like every other knob. It was not, so the
  // ladder's `mode === "live"` guard could never be satisfied: the gate demanded
  // `liveArmed` and nothing in the product could set it. The guard still stands —
  // this only gives the operator the switch. The API route refuses to arm unless
  // a real (non-virtual) account is connected.
  if (typeof patch.liveArmed === "boolean") clean.liveArmed = patch.liveArmed;
  // The two payout switches. Accepted from the same panel as everything else, and
  // deliberately not gated on `running`: a switch that cannot be changed while the
  // ladder runs is a switch that has to be set correctly in advance, which is the
  // problem this whole panel was supposed to stop having.
  if (typeof patch.takeProfitRepeats === "boolean") clean.takeProfitRepeats = patch.takeProfitRepeats;
  if (typeof patch.hundredPercentPayout === "boolean") clean.hundredPercentPayout = patch.hundredPercentPayout;
  if (typeof patch.symbol === "string" && /^[A-Z0-9_]{2,20}$/.test(patch.symbol)) clean.symbol = patch.symbol;
  if (patch.barrierPolicy === "nearest" || patch.barrierPolicy === "best-ev") clean.barrierPolicy = patch.barrierPolicy;
  if (patch.activeAccountId === null || typeof patch.activeAccountId === "number") clean.activeAccountId = patch.activeAccountId;
  if (Object.keys(clean).length === 0) {
    const { config } = await ensureCompoundRows();
    return config;
  }
  clean.updatedAt = new Date();
  const [config] = await db.update(compoundConfig).set(clean).where(eq(compoundConfig.id, 1)).returning();

  // Re-derive the stored next stake from the NEW principal.
  //
  // `nextStake` is persisted so a restart resumes mid-run, which means it is a
  // cached copy of `principal + earned` — and a cached copy goes stale the moment
  // the principal changes. It did: setting the principal to $2.50 left the next
  // stake reading $1.00. The gate recomputes from the config, so trading was
  // still correct, but the desk's headline figure and the measurement (which
  // quotes at the rung's stake) both used the stale number. Recompute here so the
  // cache is never older than the config it derives from.
  const [runtime] = await db.select().from(compoundRuntime).where(eq(compoundRuntime.id, 1)).limit(1);
  if (runtime) {
    const nextStake = stakeForRung(config.principal, runtime.earned);
    if (Math.abs(nextStake - runtime.nextStake) > 0.001) {
      await db
        .update(compoundRuntime)
        .set({ nextStake, updatedAt: new Date() })
        .where(eq(compoundRuntime.id, 1));
    }
  }
  return config;
}

/** The open ladder leg, for the desk's "in flight" card. */
export async function openCompoundLeg() {
  const [leg] = await db
    .select()
    .from(trades)
    .where(and(eq(trades.strategy, COMPOUND_STRATEGY), eq(trades.status, "open")))
    .orderBy(desc(trades.id))
    .limit(1);
  return leg ?? null;
}

/** Recent ladder legs, newest first. */
export async function recentCompoundLegs(limit = 12) {
  return db
    .select()
    .from(trades)
    .where(eq(trades.strategy, COMPOUND_STRATEGY))
    .orderBy(desc(trades.id))
    .limit(limit);
}

/* ------------------------------------------------------------------ */
/* Desk state                                                          */
/* ------------------------------------------------------------------ */

export type CompoundDesk = {
  config: CompoundConfig;
  state: CompoundRuntime;
  accounts: Array<{
    id: number;
    loginId: string;
    label: string;
    accountType: string;
    isVirtual: boolean;
    currency: string;
    balance: number | null;
    status: string;
  }>;
  activeAccountId: number | null;
  legs: Awaited<ReturnType<typeof recentCompoundLegs>>;
  openLeg: Awaited<ReturnType<typeof openCompoundLeg>>;
  /** The rungs of the run in progress, at the last quoted profit rate. */
  projection: ReturnType<typeof projectLadder>;
  /** Exactly what a loss costs right now — the principal, at any rung. */
  lossCost: number;
  /**
   * What is still at risk right now: the unspent attempt budget, plus the stake
   * on any leg already open.
   *
   * The open leg matters because it can lose even after the last attempt is
   * spent — the budget stops the bot OPENING trades, not a trade already placed.
   * A figure that counted only the budget understated the real exposure by one
   * rung, and the session P&L went past the "max loss" the desk was displaying.
   */
  remainingRisk: number;
  /** The budget bound: principal x maxFailedAttempts. */
  worstCase: number;
  /** The stake on the leg currently open, if any. Zero otherwise. */
  openRisk: number;
  /**
   * What the next rung insists Deriv must pay, and why.
   *
   * On the payload rather than recomputed in the component, because the desk, the
   * cycle and the preflight must not be able to disagree about the trade the
   * ladder is asking for.
   */
  payoutDemand: { requiredRate: number; requestedRate: number; reason: string };
  /**
   * The two payout policies measured at the last quote, so the desk can show what
   * the +100% switch actually costs in win probability. Null until a cycle has
   * priced something.
   */
  payoutComparison: ReturnType<typeof comparePayoutModes> | null;
  serverTime: string;
};

/**
 * Resolve the one account a ladder should use.
 *
 * There were three copies of this pick and only one of them understood modes:
 * `getCompoundDeskState` preferred an account matching the ladder's mode, while
 * `runCompoundCycle` and `preflightCompound` took "first connected" from a list
 * ordered newest-first. With a real account linked, that meant the desk displayed
 * and preflighted the demo account while every cycle resolved the real one and was
 * blocked with "Ladder is set to DEMO but the account is real" — a correct refusal
 * of a pairing the operator never chose.
 *
 * One resolver, used by all three, so they cannot disagree again.
 */
function resolveLadderAccount<T extends { id: number; status: string; isVirtual: boolean }>(
  config: { activeAccountId: number | null },
  engineMode: string,
  rows: T[],
): T | null {
  const explicitly = rows.find((row) => row.id === config.activeAccountId);
  if (explicitly) return explicitly;

  const wantVirtual = engineMode === "demo" ? true : engineMode === "live" ? false : null;
  return (
    rows.find((row) => row.status === "connected" && (wantVirtual === null || row.isVirtual === wantVirtual)) ??
    rows.find((row) => row.status === "connected") ??
    null
  );
}

export async function getCompoundDeskState(): Promise<CompoundDesk> {
  const { config, state } = await ensureCompoundRows();
  const accountRows = await db.select().from(accounts).orderBy(desc(accounts.id));
  const activeAccountId = resolveLadderAccount(config, state.engineMode, accountRows)?.id ?? null;

  const lastRate =
    (state.lastDecision as { payoutRate?: number } | null)?.payoutRate ?? null;
  const lastComparison =
    (state.lastDecision as { payoutComparison?: ReturnType<typeof comparePayoutModes> } | null)?.payoutComparison ?? null;
  const ladder = ladderConfig(config);
  const demandForDesk = payoutDemand(config, {
    stake: stakeForRung(config.principal, state.earned),
    earned: state.earned,
  });
  const openLeg = await openCompoundLeg();
  const openStake = openLeg && openLeg.status === "open" ? openLeg.stake : 0;

  return {
    config,
    state,
    accounts: accountRows.map((row) => ({
      id: row.id,
      loginId: row.loginId,
      label: row.label ?? row.loginId,
      accountType: row.accountType,
      isVirtual: row.isVirtual,
      currency: row.currency,
      balance: row.balance,
      status: row.status,
    })),
    activeAccountId,
    legs: await recentCompoundLegs(),
    openLeg,
    projection: projectLadder(ladder, projectionRate(config, lastRate)),
    lossCost: config.principal,
    remainingRisk: round2(
      config.principal * Math.max(0, config.maxFailedAttempts - state.failedAttempts) + openStake,
    ),
    worstCase: worstCaseLoss(ladder),
    openRisk: round2(openStake),
    payoutDemand: demandForDesk,
    payoutComparison: lastComparison,
    serverTime: new Date().toISOString(),
  };
}

/** How stale a ladder cycle may be before a read is allowed to drive one. */
const STALE_CYCLE_MS = 25_000;

/**
 * Drive one cycle if the running ladder is due for one.
 *
 * The same reasoning as `tickTouchIfDue`: Vercel keeps no process alive, so a
 * `setInterval` created during a request dies with it. Liveness has to be judged
 * from `lastCycleAt` in the database, and a poll that arrives after the gap is
 * what keeps the ladder advancing. The guard is what stops a 1-second poll from
 * becoming a cycle storm and spending the attempt budget in seconds.
 */
export async function tickCompoundIfDue(): Promise<{ ran: boolean; reason: string }> {
  const { state } = await ensureCompoundRows();
  if (!state.running) return { ran: false, reason: "Ladder is stopped" };
  const last = state.lastCycleAt ? new Date(state.lastCycleAt).getTime() : 0;
  const idle = Date.now() - last;
  if (idle < STALE_CYCLE_MS) return { ran: false, reason: `Last cycle was ${Math.round(idle / 1000)}s ago` };
  const cycle = await runCompoundCycle("auto");
  return { ran: true, reason: cycle?.reason ?? "Cycle ran" };
}

/**
 * A live measurement at the rung's own stake.
 *
 * The ladder's analysis has to be quoted at the stake it is about to spend, not
 * at the principal: a $2.50 rung gets a different payout from Deriv than a $1.00
 * one, and therefore a different break-even. Showing the ladder a projection
 * priced at the wrong stake would be showing it the wrong economics.
 */
export async function measureCompound(input: { symbol: string; minutes: number; stake: number }) {
  const { measureTouch } = await import("@/lib/touch-engine");
  return measureTouch(input);
}

/**
 * The same funded-account check the Touch desk offers.
 *
 * Reused rather than reimplemented: it walks token -> OTP -> socket -> balance ->
 * a real ONETOUCH quote, and a second copy of that walk would be a second set of
 * conclusions that can disagree about whether the account works.
 */
export async function preflightCompound(mode: "demo" | "live") {
  const { preflightAccount } = await import("@/lib/touch-preflight");
  const { config } = await ensureCompoundRows();
  const accountRows = await db.select().from(accounts).orderBy(desc(accounts.id));
  const { state: runtime } = await ensureCompoundRows();
  const picked = resolveLadderAccount(config, runtime.engineMode, accountRows);
  if (!picked) {
    return {
      ok: false as const,
      error: "No Deriv account is connected. Connect a token on the terminal, then run the check again.",
    };
  }
  const result = await preflightAccount({
    account: {
      loginId: picked.loginId,
      token: picked.token,
      appId: picked.appId,
      accountType: picked.accountType,
      currency: picked.currency,
      status: picked.status,
    },
    mode,
    symbol: config.symbol,
    minutes: config.durationMinutes,
    // Quoted at the rung the ladder would actually place next.
    stake: stakeForRung(config.principal, (await ensureCompoundRows()).state.earned),
  });
  return { ok: true as const, preflight: result };
}
