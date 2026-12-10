/**
 * The ladder engine against a real database.
 *
 * The pure ladder maths is covered by verify-compound-ladder.ts. This file checks
 * the parts that only exist once state is persisted: that a loss resets the rung
 * AND the stake, that a win compounds them, that the attempt budget is terminal,
 * that a reset clears the budget, and — the one that matters most — that the
 * ladder and the Touch engine never touch each other's legs.
 *
 * Run: npx tsx scripts/verify-compound-engine.ts  (needs DATABASE_URL)
 */
import { db } from "../src/db";
import { ensureSchema } from "../src/db/bootstrap";
import { accounts, compoundConfig, compoundRuntime, trades } from "../src/db/schema";
import { and, eq } from "drizzle-orm";

let pass = 0;
let fail = 0;
const ok = (label: string, cond: boolean) => {
  if (cond) pass += 1;
  else {
    fail += 1;
    console.log(`FAIL ${label}`);
  }
};
const check = (label: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass += 1;
  else {
    fail += 1;
    console.log(`FAIL ${label} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  }
};

async function main() {
  await ensureSchema();
  const {
    applyLadderOutcome,
    ensureCompoundRows,
    evaluateCompoundGate,
    getCompoundDeskState,
    resetCompoundSession,
    updateCompoundConfig,
    runCompoundCycle,
    COMPOUND_STRATEGY,
    ladderConfig,
    payoutDemand,
    projectionRate,
  } = await import("../src/lib/compound-engine");
  const { worstCaseLoss, stakeForRung, projectLadder, assertLadderInvariant, unaffordableEntry } = await import(
    "../src/lib/compound-ladder"
  );

  const wipe = async () => {
    await db.delete(trades).where(eq(trades.strategy, COMPOUND_STRATEGY)).execute?.();
    // Every knob, including the money stops: a leftover `takeProfit` from an
    // earlier section silently stopped later ladders and made the suite pass or
    // fail depending on section order.
    await db.update(compoundConfig).set({ principal: 1, entries: 6, maxFailedAttempts: 3, stopLoss: 0, takeProfit: 0, cooldownSeconds: 0 }).where(eq(compoundConfig.id, 1));
    await db.update(compoundRuntime).set({
      running: true, engineMode: "paper", entry: 1, earned: 0, nextStake: 1,
      failedAttempts: 0, runsCompleted: 0, sessionPnl: 0, pnlBaseline: 0, tradesCount: 0,
      stopReason: null, lastTradeAt: null, lastError: null,
    }).where(eq(compoundRuntime.id, 1));
  };

  await ensureCompoundRows();
  await wipe();

  /* 1. A fresh ladder starts at rung 1 with the principal as its stake. */
  let { config, state } = await ensureCompoundRows();
  check("starts at rung 1", state.entry, 1);
  check("starts with nothing earned", state.earned, 0);
  check("starts at the principal", stakeForRung(config.principal, state.earned), 1);
  check("starts with no failures", state.failedAttempts, 0);

  /* 2. A win compounds: rung advances and the stake grows. */
  await applyLadderOutcome(0.2);
  ({ config, state } = await ensureCompoundRows());
  check("a win advances the rung", state.entry, 2);
  check("a win banks the profit", state.earned, 0.2);
  check("a win compounds the next stake", state.nextStake, 1.2);
  check("a win counts toward the session", state.sessionPnl, 0.2);
  check("a win does not spend the attempt budget", state.failedAttempts, 0);

  /* 3. Two wins compound twice. */
  await applyLadderOutcome(0.24);
  ({ state } = await ensureCompoundRows());
  check("two wins reach rung 3", state.entry, 3);
  check("two wins bank 0.44", state.earned, 0.44);
  check("two wins compound to 1.44", state.nextStake, 1.44);

  /* 4. THE rule: a loss resets rung AND stake to the principal, and costs the principal. */
  await applyLadderOutcome(-1.44);
  ({ state } = await ensureCompoundRows());
  check("a loss resets to rung 1", state.entry, 1);
  check("a loss clears the compounded carry", state.earned, 0);
  check("a loss resets the stake to the principal", state.nextStake, 1);
  check("a loss spends one attempt", state.failedAttempts, 1);
  check("a loss at a grown rung costs the principal, no more", state.sessionPnl, -1);
  check("the loss does not stop the ladder early", state.running, true);

  /* 5. The attempt budget is terminal. Stops are off for this section so the only
        thing that can stop the ladder is the budget itself. */
  await db.update(compoundConfig).set({ stopLoss: 0, takeProfit: 0 }).where(eq(compoundConfig.id, 1));
  await applyLadderOutcome(-1);
  await applyLadderOutcome(-1);
  ({ config, state } = await ensureCompoundRows());
  check("three losses use the budget", state.failedAttempts, 3);
  check("budget exhaustion stops the ladder", state.running, false);
  ok("the stop reason names the budget", /failed attempts/i.test(state.stopReason ?? ""));
  ok("the stop reason states the worst case", /worst case spent/i.test(state.stopReason ?? ""));

  /* 6. A stopped ladder cannot trade, whatever the market does. */
  const gateStopped = evaluateCompoundGate(config, state, { openLegs: 0, account: null, now: Date.now() });
  check("a stopped ladder refuses", gateStopped.allowed, false);
  ok("the refusal explains the exhausted budget", /failed attempts|budget exhausted/i.test(gateStopped.reason));

  /* 7. A reset clears the budget so the bot can be restarted. */
  await resetCompoundSession();
  ({ state } = await ensureCompoundRows());
  check("reset clears failures", state.failedAttempts, 0);
  check("reset returns to rung 1", state.entry, 1);
  check("reset clears the stake to the principal", state.nextStake, 1);
  check("reset clears the session P&L", state.sessionPnl, 0);
  const gateReset = evaluateCompoundGate(config, { ...state, running: true }, { openLegs: 0, account: null, now: Date.now() });
  check("a reset ladder can trade again", gateReset.allowed, true);

  /* 7b. The budget cannot be exceeded, even by a loss that was already in flight.
         Regression: a fourth loss recorded "4/3" and took the session P&L to
         -$4.00 against a stated worst case of $3.00, because the cap was left to
         the gate (which only guards OPENING a trade). */
  await wipe();
  await applyLadderOutcome(-1);
  await applyLadderOutcome(-1);
  await applyLadderOutcome(-1);
  const beforeOverrun = await ensureCompoundRows();
  const pnlBefore = beforeOverrun.state.sessionPnl;
  await applyLadderOutcome(-1);
  const afterOverrun = await ensureCompoundRows();
  ok("failed attempts never exceed the budget", afterOverrun.state.failedAttempts <= config.maxFailedAttempts);
  check("a loss past the budget is not counted as a new attempt", afterOverrun.state.failedAttempts, config.maxFailedAttempts);
  ok("a loss past the budget is not silently swallowed", Math.abs(afterOverrun.state.sessionPnl - pnlBefore) >= 0.01);
  /* The budget caps ATTEMPTS, not the P&L: a leg opened before the last attempt
     was spent still settles, so the session can finish one principal beyond the
     budget figure. That is exactly why the desk reports `remainingRisk` (budget +
     open leg) alongside `worstCase` instead of presenting the budget as the
     maximum possible loss. Assert the bound the code actually promises. */
  const budgetLoss = worstCaseLoss(ladderConfig(config));
  ok("exposure is bounded by the budget plus one open rung", Math.abs(afterOverrun.state.sessionPnl) <= budgetLoss + config.principal + 0.01);

  /* 7c. A scattered-loss session keeps going: the budget is a losing streak, not
         a lifetime total, so a completed run clears it. */
  await wipe();
  await applyLadderOutcome(-1);
  check("one failure is spent", (await ensureCompoundRows()).state.failedAttempts, 1);
  for (let i = 0; i < config.entries; i += 1) {
    const [{ nextStake }] = await db.select({ nextStake: compoundRuntime.nextStake }).from(compoundRuntime);
    await applyLadderOutcome(Number((nextStake * 0.2).toFixed(2)));
  }
  ({ state } = await ensureCompoundRows());
  check("a completed run clears the failure budget", state.failedAttempts, 0);
  check("the ladder is still running after a completed run", state.running, true);

  /* 8. Completing a run clears the failure budget and counts the run. */
  await wipe();
  for (let i = 0; i < config.entries; i += 1) {
    const [{ nextStake }] = await db.select({ nextStake: compoundRuntime.nextStake }).from(compoundRuntime);
    await applyLadderOutcome(Number((nextStake * 0.2).toFixed(2)));
  }
  ({ state } = await ensureCompoundRows());
  check("a completed run counts", state.runsCompleted, 1);
  check("a completed run returns to rung 1", state.entry, 1);
  check("a completed run resets the stake to the principal", state.nextStake, 1);

  /* 9. The affordability check uses the compounded rung, not the principal. */
  const growing = { ...config, principal: 1, maxFailedAttempts: 5 };
  const rich = evaluateCompoundGate(
    growing,
    { ...state, running: true, entry: 5, earned: 1.5, nextStake: 2.5, failedAttempts: 0, lastTradeAt: null, sessionPnl: 0 },
    { openLegs: 0, account: null, now: Date.now(), balance: 0 },
  );
  check("a paper ladder is not balance-gated", rich.allowed, true);

  /* 10. ISOLATION: the two engines never settle or count each other's legs. */
  await db.insert(trades).values({
    strategy: COMPOUND_STRATEGY,
    mode: "paper",
    symbol: "R_100",
    contractType: "ONETOUCH",
    stake: 2.5,
    barrier: 500,
    entryEpoch: Math.floor(Date.now() / 1000),
    duration: 2,
    status: "open",
  });
  const ladderLegs = await db.select().from(trades).where(eq(trades.strategy, COMPOUND_STRATEGY));
  check("the ladder's leg is stored", ladderLegs.length, 1);

  // The Touch engine's own settlement query, reproduced exactly.
  const { ne } = await import("drizzle-orm");
  const touchWouldSettle = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.strategy, "touch"), ne(trades.strategy, COMPOUND_STRATEGY), eq(trades.status, "open")));
  check("the Touch engine cannot see ladder legs", touchWouldSettle.length, 0);

  const touchLedger = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.strategy, "touch"), ne(trades.strategy, COMPOUND_STRATEGY)));
  check("the Touch ledger excludes ladder legs", touchLedger.length, 0);

  /* 11. Worst case is stated before trading, and matches the budget. */
  const desk = await getCompoundDeskState();
  check("the desk reports the worst case", desk.worstCase, worstCaseLoss(ladderConfig(config)));
  ok("the desk reports a loss cost equal to the principal", desk.lossCost === config.principal);
  /* remainingRisk = unspent budget + the open leg, so it can exceed `worstCase`
     by at most one rung. Asserting `<= worstCase` would be asserting a figure
     that understates the exposure — the bug this field was added to fix. */
  ok("remaining risk never exceeds the budget plus one rung", desk.remainingRisk <= desk.worstCase + desk.openRisk + 0.01);
  check("an open leg's stake is reported as open risk", desk.openRisk, desk.openLeg?.status === "open" ? desk.openLeg.stake : 0);

  /* 11b. Changing the principal re-derives the stored next stake.
          Regression: `nextStake` is a persisted cache of principal + earned, so
          raising the principal left the desk and the measurement quoting the old
          rung even though the gate sized the order correctly. */
  await wipe();
  await updateCompoundConfig({ principal: 2.5 });
  let after = await ensureCompoundRows();
  ok("a new principal resizes the next stake", after.state.nextStake === 2.5);
  ok("the config itself changed", after.config.principal === 2.5);
  await applyLadderOutcome(0.5); // 1 win at 20% of 2.50
  after = await ensureCompoundRows();
  ok("compounding continues from the new principal", after.state.nextStake === 3);
  await updateCompoundConfig({ principal: 1 });
  after = await ensureCompoundRows();
  ok("lowering the principal resizes the stake down too", after.state.nextStake === 1 + after.state.earned);

  /* 11c. Resume must actually resume.
          Regression, reported from production: a take-profit stop could NOT be
          cleared by pressing Start. `running` went true, the session P&L was still
          over the limit, and the very next cycle refused for the same reason — so
          the ladder was permanently dead and only a full reset (which throws the
          run away and returns to entry 1) could restart it. */
  await wipe();
  const { startCompoundBot, updateCompoundConfig: setCfg } = await import("../src/lib/compound-engine");
  await setCfg({ principal: 1, entries: 20, maxFailedAttempts: 4, takeProfit: 5, stopLoss: 10, cooldownSeconds: 0 });
  await db.update(compoundRuntime).set({ running: true, entry: 1, earned: 0, nextStake: 1, sessionPnl: 0, pnlBaseline: 0, failedAttempts: 0 }).where(eq(compoundRuntime.id, 1));

  for (let i = 0; i < 13; i += 1) {
    const [{ nextStake }] = await db.select({ nextStake: compoundRuntime.nextStake }).from(compoundRuntime);
    await applyLadderOutcome(Number((nextStake * 0.2).toFixed(2)));
  }
  let stopped = await ensureCompoundRows();
  ok("the take-profit stops the run", stopped.state.running === false);
  ok("the stop reason names it", /take-profit/i.test(stopped.state.stopReason ?? ""));
  let g = evaluateCompoundGate(stopped.config, stopped.state, { openLegs: 0, account: null, now: Date.now() });
  ok("a stopped ladder refuses", !g.allowed);

  await startCompoundBot("paper");
  let resumed = await ensureCompoundRows();
  g = evaluateCompoundGate(resumed.config, resumed.state, { openLegs: 0, account: null, now: Date.now() });
  ok("RESUME clears the take-profit that stopped it", g.allowed);
  ok("resume does not restart at entry 1", resumed.state.entry > 1);
  ok("resume keeps the session P&L", resumed.state.sessionPnl > 0);
  ok("resume keeps the compounded stake", resumed.state.nextStake > 1);

  /* 11d. A zero money stop is OFF, not "already hit". */
  const offCfg = await setCfg({ takeProfit: 0, stopLoss: 0 });
  const offGate = evaluateCompoundGate(offCfg, { ...resumed.state, running: true, failedAttempts: 0 }, { openLegs: 0, account: null, now: Date.now() });
  ok("a zero take-profit does not block trading", offGate.allowed);
  ok("zero stops mean off, not instantly hit", offGate.reason === "All guards passed");

  /* 11e. The take-profit ceiling is reachable by configuration, not by luck:
          a $10 cap on a 20% ladder trips on entry 14, which is the exact entry
          count reported from production. */
  const tenCap = await setCfg({ principal: 1, entries: 50, takeProfit: 10, stopLoss: 10, cooldownSeconds: 0 });
  await db.update(compoundRuntime).set({ running: true, entry: 1, earned: 0, nextStake: 1, sessionPnl: 0, pnlBaseline: 0, failedAttempts: 0, stopReason: null }).where(eq(compoundRuntime.id, 1));
  let entriesRun = 0;
  for (let i = 0; i < 40; i += 1) {
    const [{ running, nextStake }] = await db.select({ running: compoundRuntime.running, nextStake: compoundRuntime.nextStake }).from(compoundRuntime);
    if (!running) break;
    await applyLadderOutcome(Number((nextStake * 0.2).toFixed(2)));
    entriesRun += 1;
  }
  ok(`a $${tenCap.takeProfit} take-profit caps the run at 14 entries (ran ${entriesRun})`, entriesRun === 14);

  await setCfg({ principal: 1, entries: 6, takeProfit: 0, stopLoss: 0, maxFailedAttempts: 3, cooldownSeconds: 0 });

  /* 12. The projection is a full run of the right shape. */
  check("the projection has one rung per entry", desk.projection.length, config.entries);
  ok("the projection compounds upwards", desk.projection.at(-1)!.stake > desk.projection[0].stake);
  check("the projection starts at the principal", desk.projection[0].stake, config.principal);

  /* 13. Arming is writable and survives a round-trip. */
  //
  // The live gate has always demanded `config.liveArmed`, but `updateCompoundConfig`
  // wrote a whitelist of columns that did not include it — so the flag could be set
  // only by editing the database by hand, and the live mode was unreachable through
  // the product. This asserts the switch is now part of the config surface.
  await updateCompoundConfig({ liveArmed: true } as never);
  {
    const { config: armed } = await ensureCompoundRows();
    ok("arming can be switched on through the config writer", armed.liveArmed === true);
  }
  await updateCompoundConfig({ liveArmed: false } as never);
  {
    const { config: disarmed } = await ensureCompoundRows();
    ok("arming can be switched back off", disarmed.liveArmed === false);
  }

  /* 14. The desk and the cycle must resolve the SAME account.
   *
   * There were three copies of "pick the ladder's account" and only the desk's knew
   * about modes. With a real account linked, the desk showed the demo account while
   * every cycle resolved the real one and recorded
   * "Ladder is set to DEMO but the account is real" — a correct refusal of a pairing
   * nobody chose, which looked exactly like the desk ignoring the picker.
   */
  {
    await wipe();
    const { accounts: accTable, compoundConfig: cfgTable, compoundRuntime: rtTable } = await import("@/db/schema");
    await db.delete(accTable);
    await db.insert(accTable).values([
      { loginId: "__probe_demo__", label: "Demo", accountType: "demo", isVirtual: true, currency: "USD", balance: 1000, status: "connected", token: "x" },
      { loginId: "__probe_real__", label: "Real", accountType: "live", isVirtual: false, currency: "USD", balance: 0, status: "connected", token: "y" },
    ]);
    // Newest first is the ordering both bugs tripped over: the real row has the higher id.
    await db
      .update(cfgTable)
      .set({ activeAccountId: null, autoTrade: true, takeProfit: 0, stopLoss: 0, cooldownSeconds: 0 })
      .where(eq(cfgTable.id, 1));
    await db
      .update(rtTable)
      .set({ running: true, engineMode: "demo", entry: 1, earned: 0, nextStake: 1, sessionPnl: 0, pnlBaseline: 0, failedAttempts: 0 })
      .where(eq(rtTable.id, 1));

    const demoDeskState = await getCompoundDeskState();
    const shown = demoDeskState.accounts.find((a) => a.id === demoDeskState.activeAccountId);
    ok("a DEMO ladder resolves the demo account, not the newest one", shown?.isVirtual === true);

    await runCompoundCycle("manual");
    const afterCycle = await getCompoundDeskState();
    const gate = (afterCycle.state.lastDecision as { gate?: string } | null)?.gate ?? "";
    ok(`a DEMO cycle does not refuse its own resolved account (gate: ${gate || "none"})`, !/account is real/i.test(gate));

    await db.delete(accTable);
    await db.update(cfgTable).set({ activeAccountId: null }).where(eq(cfgTable.id, 1));
    await db.update(rtTable).set({ running: false, engineMode: "paper" }).where(eq(rtTable.id, 1));
  }

  /* --- 15. The take-profit, stopped vs rotating ------------------------- */

  /* The two behaviours have to be told apart by what the ENGINE does, not by the
   * wording of a stop reason. A repeating take-profit that forgot to move the
   * baseline would re-fire on the very next settlement and the ladder would sit
   * still while claiming to rotate; one that forgot to clear the rung would call
   * a mid-run state "rotated". Both are checked here against real rows. */
  {
    await db.delete(trades).where(eq(trades.strategy, COMPOUND_STRATEGY)).execute?.();
    await db.update(compoundConfig).set({
      principal: 1,
      entries: 2,
      maxFailedAttempts: 3,
      autoTrade: true,
      stopLoss: 0,
      takeProfit: 0.5,
      takeProfitRepeats: false,
      cooldownSeconds: 0,
      activeAccountId: null,
    }).where(eq(compoundConfig.id, 1));
    await db.update(compoundRuntime).set({
      running: true, engineMode: "paper", entry: 1, earned: 0, nextStake: 1,
      sessionPnl: 0, pnlBaseline: 0, failedAttempts: 0, runsCompleted: 0,
    }).where(eq(compoundRuntime.id, 1));

    // One win of +$0.60 crosses the $0.50 target.
    await applyLadderOutcome(0.6);
    let rt = (await ensureCompoundRows()).state;
    check("take-profit off-repeat stops the ladder", rt.running, false);
    ok("and says so", /take-profit/i.test(String(rt.stopReason)));

    // Now with rotation on: same win, same target.
    await db.update(compoundConfig).set({ takeProfitRepeats: true }).where(eq(compoundConfig.id, 1));
    await db.update(compoundRuntime).set({
      running: true, entry: 1, earned: 0, nextStake: 1,
      sessionPnl: 0, pnlBaseline: 0, failedAttempts: 2, runsCompleted: 0, stopReason: null,
    }).where(eq(compoundRuntime.id, 1));

    await applyLadderOutcome(0.6);
    rt = (await ensureCompoundRows()).state;
    check("a repeating take-profit keeps the ladder running", rt.running, true);
    check("it banks the profit rather than discarding it", rt.sessionPnl, 0.6);
    /* The baseline moving is the whole difference between "rotating" and "stuck
     * at the target refusing every cycle". */
    check("the target is re-measured from the new baseline", rt.pnlBaseline, 0.6);
    check("rotation starts a fresh run at entry 1", rt.entry, 1);
    check("rotation resets the run's banked profit", rt.earned, 0);
    check("rotation returns the stake to the principal", rt.nextStake, 1);
    check("rotation clears the attempt budget", rt.failedAttempts, 0);
    ok("it does not claim to have stopped", rt.stopReason === null);

    /* A second win pushes the session to $1.20, over the target again — and it
     * must rotate again rather than stopping. */
    await applyLadderOutcome(0.6);
    rt = (await ensureCompoundRows()).state;
    check("the second target rotates too", rt.running, true);
    check("the baseline follows each banked target", rt.pnlBaseline, 1.2);
    check("the session total keeps both wins", rt.sessionPnl, 1.2);

    /* Rotation must not resurrect a stopped ladder: the gate, not the rotation,
     * decides whether it trades, and a spent budget still stops it. */
    await db.update(compoundConfig).set({ takeProfitRepeats: false, entries: 1 }).where(eq(compoundConfig.id, 1));
    await db.update(compoundRuntime).set({ running: true, failedAttempts: 3 }).where(eq(compoundRuntime.id, 1));
    const blocked = evaluateCompoundGate(
      (await ensureCompoundRows()).config,
      (await ensureCompoundRows()).state,
      { openLegs: 0, account: null, now: Date.now() },
    );
    check("a spent budget still refuses regardless of rotation", blocked.allowed, false);
  }

  /* --- 16. The payout demand the desk and the cycle share ------------------ */
  {
    await db.update(compoundConfig).set({
      principal: 1, entries: 3, secondRungFloor: 1, hundredPercentPayout: false,
      takeProfit: 0, takeProfitRepeats: false,
    }).where(eq(compoundConfig.id, 1));
    let cfgRow = (await ensureCompoundRows()).config;
    let demand = payoutDemand(cfgRow, { stake: 1, earned: 0 });
    check("a $1 principal at no switch demands nothing", demand.requiredRate, 0);

    await db.update(compoundConfig).set({ hundredPercentPayout: true }).where(eq(compoundConfig.id, 1));
    cfgRow = (await ensureCompoundRows()).config;
    demand = payoutDemand(cfgRow, { stake: 1, earned: 0 });
    check("the 100% switch demands a +100% payout", demand.requiredRate, 1);
    ok("and explains that $1 must return $2", /return \$2\.00/.test(demand.reason));

    await db.update(compoundConfig).set({ hundredPercentPayout: false, principal: 0.35 }).where(eq(compoundConfig.id, 1));
    cfgRow = (await ensureCompoundRows()).config;
    demand = payoutDemand(cfgRow, { stake: 0.35, earned: 0 });
    ok("a $0.35 principal demands a large payout for entry 2", demand.requiredRate > 1.8);
    ok("the shortfall is named in dollars", /\$0\.42/.test(demand.reason));

    /* The stricter of the two wins. */
    await db.update(compoundConfig).set({ hundredPercentPayout: true, principal: 0.35 }).where(eq(compoundConfig.id, 1));
    cfgRow = (await ensureCompoundRows()).config;
    demand = payoutDemand(cfgRow, { stake: 0.35, earned: 0 });
    ok("the second-rung rule outranks the 100% request when stricter", demand.requiredRate > 1.8);

    /* The projection must describe the bot that is actually running. With the
       100% switch on, a +20% ladder on screen was a table about a different bot. */
    await db.update(compoundConfig).set({ hundredPercentPayout: false, principal: 1 }).where(eq(compoundConfig.id, 1));
    cfgRow = (await ensureCompoundRows()).config;
    check("a projection with no switch and no quote assumes +20%", projectionRate(cfgRow, null), 0.2);

    await db.update(compoundConfig).set({ hundredPercentPayout: true }).where(eq(compoundConfig.id, 1));
    cfgRow = (await ensureCompoundRows()).config;
    check("the 100% switch makes the projection assume +100%", projectionRate(cfgRow, null), 1);

    /* A real quote beats the switch... */
    check("a measured quote outranks the switch", projectionRate(cfgRow, 0.18), 0.18);
    /* A payout DEMAND must never become the projection rate.
     *
     * Feeding the sub-$1.00 rule's +186% demand into a 38-entry projection put
     * entry 21 at $46,870,960 on the desk. A demand is a hurdle for one rung, not
     * a promise that every rung pays it, and compounding an outlier for 38 rungs
     * produces a table that is arithmetically true and completely useless. */
    const exploded = projectLadder({ principal: 0.35, entries: 38, maxFailedAttempts: 3 }, 1.86);
    ok(
      `a +186% projection really does explode (entry 21 = $${exploded[20].stake.toLocaleString()})`,
      exploded[20].stake > 1_000_000,
    );
    /* ...while the rate the projection uses stays at the switch's own floor. The
       demand must not reach it: +186% is a hurdle for rung 1, and compounding it
       for 38 rungs produced the $46M table. */
    check("the projection ignores a payout demand", projectionRate(cfgRow, null), 1);
    const atSwitch = projectLadder({ principal: 0.35, entries: 3, maxFailedAttempts: 3 }, projectionRate(cfgRow, null));
    check("+100% doubles each rung from 0.35", atSwitch.map((r) => r.stake), [0.35, 0.7, 1.4]);
    /* And a +100% ladder over 38 entries is itself an absurdity — 0.35 x 2^37.
       That is arithmetic being arithmetic, which is exactly why the desk marks the
       first rung the account cannot fund instead of inviting anyone to read that
       far down. */
    const deepShift = projectLadder({ principal: 0.35, entries: 38, maxFailedAttempts: 3 }, 1);
    ok("a 38-entry +100% ladder is unfundable long before it ends", unaffordableEntry(deepShift, 10000) !== null);
    ok("...and it is unfundable early, not at the end", (unaffordableEntry(deepShift, 10000)?.entry ?? 99) < 20);
    /* The switch, when it IS on, still describes the projection — that part was
       right. A +100% ladder really does double each rung. */
    const doubled = projectLadder({ principal: 1, entries: 3, maxFailedAttempts: 1 }, projectionRate(cfgRow, null));
    check("at +100% rung 2 stakes $2.00", doubled[1].stake, 2);
    check("at +100% rung 3 stakes $4.00", doubled[2].stake, 4);

    /* And at the long-run observed +20% it is the ladder that has always traded. */
    await db.update(compoundConfig).set({ hundredPercentPayout: false }).where(eq(compoundConfig.id, 1));
    cfgRow = (await ensureCompoundRows()).config;
    check("with no switch and no quote it assumes the observed +20%", projectionRate(cfgRow, null), 0.2);
    /* And the invariant still holds under the doubling, which is the property at
       risk every time a payout rate changes. */
    check("the invariant survives a +100% payout", assertLadderInvariant({ principal: 1, entries: 5, maxFailedAttempts: 1 }, 1), null);

    // Leave the row exactly as it was found. A verify run that leaves
    // `hundredPercentPayout` on and the principal at $0.35 turns the next local
    // session into a debugging exercise nobody asked for — the same class of
    // leak as the mode and rung state that made earlier sections interdependent.
    await db.update(compoundConfig).set({
      principal: 1,
      entries: 6,
      secondRungFloor: 1,
      hundredPercentPayout: false,
      takeProfit: 0,
      takeProfitRepeats: false,
      stopLoss: 0,
      cooldownSeconds: 0,
    }).where(eq(compoundConfig.id, 1));
    await db.update(compoundRuntime).set({
      running: false,
      entry: 1,
      earned: 0,
      nextStake: 1,
      sessionPnl: 0,
      pnlBaseline: 0,
      failedAttempts: 0,
      runsCompleted: 0,
      stopReason: null,
      engineMode: "paper",
    }).where(eq(compoundRuntime.id, 1));
  }

  /* --- 17. Every switch is actually persisted ---------------------------- */

  /* A control that answers "saved" and changes nothing is the worst kind of bug
   * in this panel: the operator sees a confirmation, the setting is not in force,
   * and nothing anywhere says so. Live arming was in that state — it is the
   * interlock in front of real money. */
  {
    await db.update(compoundConfig).set({
      takeProfitRepeats: false,
      hundredPercentPayout: false,
      liveArmed: false,
      takeProfit: 0,
    }).where(eq(compoundConfig.id, 1));

    await updateCompoundConfig({ takeProfitRepeats: true });
    check("take-profit-repeats persists", (await ensureCompoundRows()).config.takeProfitRepeats, true);
    await updateCompoundConfig({ takeProfitRepeats: false });
    check("and can be turned back off", (await ensureCompoundRows()).config.takeProfitRepeats, false);

    await updateCompoundConfig({ hundredPercentPayout: true });
    check("the 100% switch persists", (await ensureCompoundRows()).config.hundredPercentPayout, true);
    await updateCompoundConfig({ hundredPercentPayout: false });
    check("and can be turned back off", (await ensureCompoundRows()).config.hundredPercentPayout, false);

    await updateCompoundConfig({ liveArmed: true });
    check("live arming persists — it used to report success and do nothing", (await ensureCompoundRows()).config.liveArmed, true);
    await updateCompoundConfig({ liveArmed: false });
    check("and can be disarmed", (await ensureCompoundRows()).config.liveArmed, false);

    /* Two settings in one request, which is what a packed patch looks like. */
    await updateCompoundConfig({ takeProfit: 5, takeProfitRepeats: true });
    const both = (await ensureCompoundRows()).config;
    check("a multi-field patch applies every field", [both.takeProfit, both.takeProfitRepeats], [5, true]);

    /* And an empty patch must not quietly clear anything. */
    const before = (await ensureCompoundRows()).config;
    await updateCompoundConfig({});
    const after = (await ensureCompoundRows()).config;
    check("an empty patch changes nothing", [after.takeProfit, after.takeProfitRepeats], [before.takeProfit, before.takeProfitRepeats]);

    await db.update(compoundConfig).set({ takeProfit: 0, takeProfitRepeats: false }).where(eq(compoundConfig.id, 1));
  }

  await wipe();
  await db.delete(trades).where(eq(trades.strategy, COMPOUND_STRATEGY)).execute?.();
  await db.delete(accounts).where(eq(accounts.loginId, "__test_never__"));

  console.log(`\nverify-compound-engine: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

void main();
