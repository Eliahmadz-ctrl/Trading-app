/**
 * Verifies v1 account discovery against scripts/mock-deriv-v1.mjs:
 * list → demo/real split → type-locked pick. Run:
 *   npx tsx scripts/verify-accounts.ts
 */
import { pickAccount, resolveDerivAccounts } from "../src/lib/deriv-accounts";

async function main() {
  const set = await resolveDerivAccounts("mock-token");
  console.log("available:", set.available.map((row) => `${row.accountId}:${row.accountType}`));
  console.log("demo:", set.demo?.accountId, "real:", set.real?.accountId);

  const demo = pickAccount(set, "demo");
  const real = pickAccount(set, "real");
  console.log("picked demo:", demo.accountId, "picked real:", real.accountId);

  if (demo.accountId !== "VRTC900011") throw new Error("demo pick wrong");
  if (real.accountId !== "CR900022") throw new Error("real pick wrong");
  if (demo.accountType !== "demo" || real.accountType !== "real") throw new Error("type mismatch");

  // A token that only exposes a real account must not satisfy demo mode.
  try {
    pickAccount({ demo: null, real: set.real, available: set.available }, "demo");
    throw new Error("expected account_type_mismatch");
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.log("type lock:", code);
    if (code !== "account_type_mismatch") throw error;
  }

  console.log("\nOK — v1 account discovery + mode locking verified");
}

main().catch((error) => {
  console.error("FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
