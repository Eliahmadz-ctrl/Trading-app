/**
 * Local verification of the v1 trading path against scripts/mock-deriv-v1.mjs.
 * Runs the real functions from src/lib/deriv-trading.ts — no test doubles inside
 * the app code. Not part of the app bundle; run with:
 *   npx tsx scripts/verify-trading-path.ts
 */
import { DerivSocket, fetchDerivBalance, fetchDerivContract, fetchDerivTicks, placeDerivTrade } from "../src/lib/deriv-trading";

const MOCK = process.env.MOCK_WS ?? "ws://127.0.0.1:4011";

async function main() {
  const socket = await DerivSocket.connect(MOCK);
  const history = await socket.request({ ticks_history: "R_100", style: "ticks", count: 5, end: "latest" });
  const prices = (history.history as { prices?: number[] } | undefined)?.prices ?? [];
  console.log("history prices:", prices.length, prices.slice(0, 2));
  socket.close();

  const ticks = await fetchDerivTicks("R_100", 20);
  console.log("fetchDerivTicks:", ticks.length, ticks.at(-1));

  const balance = await fetchDerivBalance("mock-token", "VRTC900011");
  console.log("balance:", balance);

  const trade = await placeDerivTrade({
    token: "mock-token",
    accountId: "VRTC900011",
    symbol: "R_100",
    side: "RISE",
    stake: 1,
    duration: 5,
    durationUnit: "t",
    currency: "USD",
  });
  console.log("trade:", trade);

  if (!/^\d+$/.test(trade.contractId)) throw new Error("contract id missing");
  if (!(trade.entrySpot > 1)) throw new Error(`entry spot not a price: ${trade.entrySpot}`);
  if (trade.proposalId.length < 4) throw new Error("proposal id missing");

  const contract = await fetchDerivContract("mock-token", "VRTC900011", trade.contractId);
  console.log("contract:", contract);
  if (contract.status !== "won" && contract.status !== "lost") throw new Error("contract not settled");

  console.log("\nOK — v1 proposal → buy → contract path verified");
}

main().catch((error) => {
  console.error("FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
