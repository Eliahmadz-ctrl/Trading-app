/**
 * Verifies the legacy (v3) trading path against scripts/mock-deriv-v1.mjs:
 * authorize → proposal (symbol) → buy → proposal_open_contract.
 * Run: DERIV_LEGACY_WS_URL=ws://127.0.0.1:4011 npx tsx scripts/verify-legacy-trade.ts
 */
import { legacyBalance, legacyContract, legacyPlaceTrade, probeLegacyToken } from "../src/lib/deriv-legacy";

const TOKEN = process.env.MOCK_LEGACY_TOKEN ?? "legacy-pat-0001";

async function main() {
  const info = await probeLegacyToken(TOKEN);
  console.log("authorized:", info.loginId, info.accountType, info.currency, info.balance);
  if (!info.isVirtual) throw new Error("expected a demo account");

  const balance = await legacyBalance(TOKEN);
  console.log("balance:", balance);

  const trade = await legacyPlaceTrade({
    token: TOKEN,
    symbol: "R_100",
    side: "FALL",
    stake: 1,
    duration: 5,
    durationUnit: "t",
    currency: "USD",
  });
  console.log("trade:", trade.proposalId, "contract", trade.contractId, "entry", trade.entrySpot);
  if (!(trade.entrySpot > 1)) throw new Error(`entry spot is not a price: ${trade.entrySpot}`);

  const contract = await legacyContract(TOKEN, trade.contractId);
  console.log("contract:", contract.status, "profit", contract.profit, "sold", contract.isSold);

  // A bad token must surface Deriv's code, not a generic failure.
  try {
    await probeLegacyToken("nope-0000000000");
    throw new Error("expected InvalidToken");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/Invalid token/i.test(message)) throw new Error(`lost the upstream message: ${message}`);
    console.log("bad token rejected:", message);
  }

  console.log("\nOK — legacy authorize → proposal → buy → contract verified");
}

main().catch((error) => {
  console.error("FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
