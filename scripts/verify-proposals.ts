// Verifies that live Deriv proposals are priced against true probabilities.
// Run: npx tsx scripts/verify-proposals.ts
// Uses a local stub gateway so the arithmetic can be checked without a live account.

import wsPkg from "ws";
import { derivEndpoints } from "../src/lib/deriv-trading";
import { fetchProposal } from "../src/lib/deriv-trading";
import { trueProbability, expectedValue, breakEvenFor } from "../src/lib/contracts";

type AnyServer = { on: (e: string, f: (...a: unknown[]) => void) => void; close: () => void };
const { WebSocketServer } = wsPkg as unknown as { WebSocketServer: new (o: unknown) => AnyServer };

async function main() {
  const server = new WebSocketServer({ port: 4098 });
  server.on("connection", (socket) => {
    const s = socket as { on: (e: string, f: (raw: unknown) => void) => void; send: (d: string) => void };
    s.on("message", (raw) => {
      const req = JSON.parse(String(raw));
      if (!req.proposal) return;
      const stake = req.amount;
      const table: Record<string, { p: number; margin: number }> = {
        CALL: { p: 0.5, margin: 0.08 },
        DIGITOVER: { p: req.barrier === "0" ? 0.9 : req.barrier === "2" ? 0.7 : 0.5, margin: 0.08 },
        DIGITMATCH: { p: 0.1, margin: 0.08 },
        TICKHIGH: { p: 0.2, margin: 0.08 },
      };
      const row = table[req.contract_type];
      if (!row) {
        s.send(JSON.stringify({ msg_type: "error", req_id: req.req_id, echo_req: req, error: { code: "ContractBuyValidationError", message: "not offered" } }));
        return;
      }
      const payout = Number((stake / row.p * (1 - row.margin)).toFixed(2));
      s.send(JSON.stringify({ msg_type: "proposal", req_id: req.req_id, echo_req: req, proposal: { id: "x", ask_price: stake, payout, spot: 494.5, longcode: "stub" } }));
    });
  });
  await new Promise((r) => setTimeout(r, 300));

  process.env.DERIV_WS_URL = "ws://127.0.0.1:4098";
  console.log("endpoints:", derivEndpoints());

  let pass = 0, fail = 0;
  const check = (label: string, got: unknown, want: unknown, tol = 1e-6) => {
    const ok = typeof got === "number" && typeof want === "number" ? Math.abs(got - want) <= tol : JSON.stringify(got) === JSON.stringify(want);
    if (ok) { pass++; console.log("PASS", label); } else { fail++; console.log("FAIL", label, "got", got, "want", want); }
  };

  const call = await fetchProposal({ symbol: "R_100", contractType: "CALL", stake: 1, duration: 5, durationUnit: "t" });
  check("proposal returned", call !== null, true);
  if (call) {
    check("ask price", call.askPrice, 1, 0.001);
    check("payout amount", call.payoutAmount, 1.84, 0.01);
    check("profit rate", call.payout, 0.84, 0.01);
    const ev = expectedValue(trueProbability("CALL")!, call.payout);
    check("CALL EV = -margin", ev, -0.08, 0.01);
    check("break-even above 50%", breakEvenFor(call.payout) > 0.5, true);
  }

  const over0 = await fetchProposal({ symbol: "R_100", contractType: "DIGITOVER", stake: 1, duration: 1, durationUnit: "t", barrier: 0 });
  if (over0) {
    check("over 0 payout tiny", over0.payout, 0.0222, 0.005);
    check("over 0 EV = -margin", expectedValue(trueProbability("DIGITOVER", { barrier: 0 })!, over0.payout), -0.08, 0.01);
  }

  const over2 = await fetchProposal({ symbol: "R_100", contractType: "DIGITOVER", stake: 1, duration: 1, durationUnit: "t", barrier: 2 });
  if (over2) {
    check("over 2 payout ~31%", over2.payout, 0.3143, 0.01);
    check("over 2 EV negative", expectedValue(trueProbability("DIGITOVER", { barrier: 2 })!, over2.payout) < 0, true);
  }

  const match = await fetchProposal({ symbol: "R_100", contractType: "DIGITMATCH", stake: 1, duration: 1, durationUnit: "t", barrier: 5 });
  if (match) {
    // p=0.1 -> payout 9.2 total, i.e. +820% profit on the stake
    check("match payout ~820%", match.payout, 8.2, 0.05);
    check("match EV = -margin", expectedValue(trueProbability("DIGITMATCH")!, match.payout), -0.08, 0.01);
  }

  const nope = await fetchProposal({ symbol: "R_100", contractType: "ONETOUCH", stake: 1, duration: 5, durationUnit: "t", barrier: "+1" });
  check("unquoted returns null", nope, null);

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail > 0 ? 1 : 0);
}
main();
