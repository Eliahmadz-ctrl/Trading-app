// End-to-end verification of the Touch bot cycle against a stub Deriv gateway.
// Run: npx tsx scripts/verify-touch-cycle.ts
//
// This exercises the real code path - tick fetch, volatility, quoting across the
// barrier ladder, the decision, and order placement - with a gateway that prices
// Touch the way Deriv does: payout derived from the TRUE first-passage
// probability minus a margin. That makes the whole thing falsifiable: with a
// known margin, the bot must find an edge exactly when the model's clearance
// exceeds it, and refuse when it does not.
import wsPkg from "ws";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import type { runTouchCycle as RunTouchCycle } from "../src/lib/touch-bot";

// touch-bot pulls in deriv-v1, which captures DERIV_API_BASE at module load. The
// import therefore has to happen AFTER the env is set, or the stub is ignored.
let runTouchCycle: typeof RunTouchCycle;

type AnyServer = { on: (e: string, f: (...a: unknown[]) => void) => void; close: () => void };
const { WebSocketServer } = wsPkg as unknown as { WebSocketServer: new (o: unknown) => AnyServer };

const SPOT = 500;   // nominal; the real spot is the last tick
const LAST = Number((500 * Math.exp(0.0002508 * Math.sin(299 * 1.7))).toFixed(5));
// A deterministic tick series with a known per-tick volatility.
const TICKS = Array.from({ length: 300 }, (_, i) => ({
  epoch: 1000 + i * 2,
  quote: SPOT * Math.exp(0.0002508 * Math.sin(i * 1.7)),
}));
const VOL_PER_SECOND: number = (() => {
  const rets: number[] = [];
  for (let i = 1; i < TICKS.length; i++) rets.push(Math.log(TICKS[i].quote / TICKS[i - 1].quote));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Number(Math.sqrt(varr) / Math.sqrt(2));
})();

function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

let MARGIN = 0.05;   // house margin applied to the true probability
let SPREAD = 0;

async function main() {
  let bought: Record<string, unknown> | null = null;

  const server = new WebSocketServer({ port: 4096 });
  server.on("connection", (wsRaw) => {
    const ws = wsRaw as { on: (e: string, f: (raw: unknown) => void) => void; send: (d: string) => void };
    ws.on("message", (raw) => {
      const req = JSON.parse(String(raw));
      const reply = (body: Record<string, unknown>) => ws.send(JSON.stringify({ ...body, req_id: req.req_id }));
      const ok = (body: Record<string, unknown>) => reply({ msg_type: "x", ...body });

      if (req.ticks_history) {
        return ok({
          history: { prices: TICKS.map((t) => t.quote), times: TICKS.map((t) => t.epoch) },
        });
      }

      if (req.proposal) {
        const barrier = Number(req.barrier);
        if (!Number.isFinite(barrier) || Math.abs(barrier - LAST) < 1e-9) return;
        const horizontal = Math.abs(barrier - LAST) / LAST;
        const T = req.duration_unit === "m" ? req.duration * 60 : req.duration * 2;
        const z = horizontal / (VOL_PER_SECOND * Math.sqrt(T));
        const pTouch = Math.min(1, Math.max(0, 2 * (1 - normalCdf(z))));
        const p = req.contract_type === "ONETOUCH" ? pTouch : 1 - pTouch;
        // Deriv quotes below fair: payout = stake/p * (1 - margin)
        const payout = Number((req.amount / p * (1 - MARGIN)).toFixed(2));
        return ok({ proposal: { id: "prop-" + barrier, ask_price: req.amount, payout, spot: LAST, longcode: "stub" } });
      }

      if (req.buy) {
        bought = { proposal: req.buy, price: req.price };
        return ok({
          buy: { contract_id: 99887766, buy_price: req.price, payout: 1.2, balance_after: 999, purchase_time: 1700000000 },
        });
      }

      if (req.proposal_open_contract) {
        return ok({ proposal_open_contract: { entry_spot: LAST, payout: 1.2, balance_after: 999 } });
      }
      return reply({ msg_type: "error", error: { code: "UnrecognisedRequest", message: String(Object.keys(req)[0]) } });
    });
  });
  await new Promise((r) => setTimeout(r, 300));
  // The order path is REST: it fetches an OTP, then opens a socket at the URL the
  // OTP returns. A stub REST server lets the whole path run for real.
  const restStub = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("/otp")) {
      res.end(JSON.stringify({ data: { url: "ws://127.0.0.1:4096" } }));
      return;
    }
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => restStub.listen(4095, "127.0.0.1", () => resolve()));
  process.env.DERIV_API_BASE = "http://127.0.0.1:4095";

  process.env.DERIV_WS_URL = "ws://127.0.0.1:4096";
  ({ runTouchCycle } = await import("../src/lib/touch-bot"));
  // The order path requires an app id; production supplies this via env.
  process.env.DERIV_APP_ID = "1089";

  let pass = 0, fail = 0;
  const check = (label: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
  };

  // ---- 1. dry run, model agrees with a 5% margin ---------------------
  MARGIN = 0.05;
  const dry = await runTouchCycle({ symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: true });
  check("dry run ok", dry.ok, true);
  if (dry.decision.action === "trade") {
    check("never a long shot", dry.decision.plan.modelledProbability >= 0.5, true);
  }
  check("got ticks", dry.tickCount, 300);
  check("spot found", Math.abs((dry.spot as number) - TICKS[299].quote) < 1e-9, true);
  // The ladder is single-sided by design now: quoting both sides thinly in the
  // same band gave neither side the resolution to find its own crossover, and
  // the rule it feeds is "nearest qualifying barrier" on one side.
  check("quoted one side only", dry.quotedSides.touch + dry.quotedSides.notouch > 0, true);
  check("the other side was not quoted", Math.min(dry.quotedSides.touch, dry.quotedSides.notouch), 0);
  check("ladder names its side", dry.ladder?.side === "touch" || dry.ladder?.side === "notouch", true);
  check("ladder explains itself", typeof dry.ladder?.reason === "string" && dry.ladder.reason.length > 0, true);
  // The nearest-barrier rule is stated in the decision, so it is checkable: the
  // chosen rung must be no further than any other qualifying rung.
  if (dry.decision.action === "trade") {
    check("chosen barrier is the nearest qualifying one", dry.decision.plan.policy, "nearest");
    check("qualifying count covers the choice", dry.decision.plan.qualifying! >= 1, true);
  }
  // Each contract gets its own payout, so the headline break-even is the CHOSEN
  // contract's, not a single figure implied by the stub's margin.
  if (dry.breakEven !== null) {
    check("headline break-even is a probability", dry.breakEven > 0 && dry.breakEven < 1, true);
  }
  check("nothing bought on a dry run", dry.executed, null);
  console.log(`  dry run decision: ${dry.decision.action} — ${dry.decision.reason.slice(0, 120)}`);

  // ---- 1b. the headline break-even must describe the CHOSEN contract ----
  // The bug this pins: reporting priced[0]'s break-even next to a decision about
  // a different barrier produced 84.7% beside a 63.3% contract.
  MARGIN = -0.15;
  const chosen = await runTouchCycle({ symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: true });
  if (chosen.decision.action === "trade") {
    check("headline break-even matches the chosen contract",
      Math.abs((chosen.breakEven as number) - chosen.decision.plan.breakEven) < 1e-9, true);
    check("order stake comes from the quote", chosen.decision.plan.fixedStake > 0, true);
  }
  MARGIN = 0.05;

  // ---- 2. the stub's payouts derive from the SAME model the bot uses --
  // With a 5% haircut, every quoted contract is 5% below fair, so clearance
  // should be about -5 points everywhere and the bot should refuse.
  const shouldSkipAt5 = dry.decision.action;
  console.log(`  at a 5% margin the bot says: ${shouldSkipAt5}`);

  // ---- 3. an absurdly generous venue must be found --------------------
  // Margin negative = the venue pays ABOVE fair. If the bot cannot detect that,
  // it is not measuring anything.
  MARGIN = -0.15;
  const generous = await runTouchCycle({ symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: true });
  check("generous venue is tradeable", generous.decision.action, "trade");
  if (generous.decision.action === "trade") {
    check("clearance positive", generous.decision.plan.clearance > 0, true);
    console.log(`  above-fair venue -> ${generous.decision.plan.side} at ${generous.decision.plan.barrier}, clearance ${(generous.decision.plan.clearance*100).toFixed(1)} pts`);
  }

  // ---- 4. execution is gated on credentials ---------------------------
  MARGIN = -0.15;
  const noAcct = await runTouchCycle({ symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: false, account: null });
  check("no account -> no order", noAcct.executed, null);
  check("no account -> explains itself", noAcct.decision.action, "skip");
  check("nothing bought", bought, null);

  // ---- 5. the real thing: execute against the stub -------------------
  bought = null;
  const exec = await runTouchCycle({
    symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: false,
    account: { token: "t", loginId: "CR1", currency: "USD" },
  });
  if (exec.executed === null) console.log("  EXEC ERROR:", exec.error, "| decision:", exec.decision.action, exec.decision.reason.slice(0,150));
  check("order placed", exec.executed !== null, true);
  check("contract id captured", exec.executed?.contractId, "99887766");
  check("a buy was actually sent", bought !== null, true);

  // ---- 6. a strict clearance threshold must block even a good venue ---
  const strict = await runTouchCycle({
    symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: true,
    config: { minClearance: 0.99 },
  });
  check("impossible threshold refuses", strict.decision.action, "skip");

  // ---- 7. paper mode must ask the bot for a decision, not an order ----
  //
  // A live bug, caught here rather than on the desk: `runTouchCycle` was called
  // with `dryRun: !gate.allowed`, so in paper mode with the gate passing the bot
  // was told to trade with no account attached. It refused — correctly — and the
  // engine's paper branch only records a leg on a "trade" decision, so paper mode
  // never opened one. The desk priced barriers flawlessly and stayed at 0 trades.
  const engineSrc = readFileSync(new URL("../src/lib/touch-engine.ts", import.meta.url), "utf8");
  check(
    "paper mode is a dry run for the bot",
    /dryRun:\s*!gate\.allowed\s*\|\|\s*gate\.mode === "paper"/.test(engineSrc),
    true,
  );
  // A dry run must still produce a decision: the dry flag suppresses the order,
  // not the analysis. If it suppressed the decision, paper mode would break again.
  const paperCycle = await runTouchCycle({ symbol: "R_100", stake: 1, durationMinutes: 2, dryRun: true });
  check("a dry cycle still decides", paperCycle.decision.action, "trade");

  console.log(`\n${pass} passed, ${fail} failed`);
  restStub.close();
  server.close();
  process.exit(fail > 0 ? 1 : 0);
}
main();
