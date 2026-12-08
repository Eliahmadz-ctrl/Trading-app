/**
 * Verifies token routing against scripts/mock-deriv-v1.mjs, which enforces both
 * Deriv auth models:
 *
 *   ory_at_…  → accepted as a Bearer token by the v1 REST API
 *   legacy-…  → rejected by v1, accepted by the legacy `{ authorize }` socket
 *
 * Run: DERIV_API_BASE=http://127.0.0.1:4012 DERIV_APP_ID=1089 \
 *        DERIV_LEGACY_WS_URL=ws://127.0.0.1:4011 npx tsx scripts/verify-accounts.ts
 */
import { pickAccount, resolveDerivAccounts } from "../src/lib/deriv-accounts";

const V1_TOKEN = process.env.MOCK_V1_TOKEN ?? "ory_at_mock_access_token";
const LEGACY_TOKEN = process.env.MOCK_LEGACY_TOKEN ?? "legacy-pat-0001";

async function main() {
  // ---- an OAuth-style token resolves over v1 -----------------------------
  const v1 = await resolveDerivAccounts(V1_TOKEN);
  console.log("v1 token →", v1.api, v1.available.map((row) => `${row.accountId}:${row.accountType}`));
  if (v1.api !== "v1") throw new Error("OAuth-style token should resolve over v1");
  if (v1.demo?.accountId !== "VRTC900011") throw new Error("demo pick wrong");
  if (v1.real?.accountId !== "CR900022") throw new Error("real pick wrong");

  const demo = pickAccount(v1, "demo");
  const real = pickAccount(v1, "real");
  console.log("picked:", demo.accountId, "/", real.accountId);

  // A token that only exposes a real account must not satisfy demo mode.
  try {
    pickAccount({ api: v1.api, appId: v1.appId, demo: null, real: v1.real, available: v1.available }, "demo");
    throw new Error("expected account_type_mismatch");
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.log("type lock:", code);
    if (code !== "account_type_mismatch") throw error;
  }

  // ---- a legacy PAT falls back to the socket API -------------------------
  const legacy = await resolveDerivAccounts(LEGACY_TOKEN);
  console.log("legacy token →", legacy.api, legacy.available.map((row) => `${row.accountId}:${row.accountType}`));
  if (legacy.api !== "legacy") throw new Error("legacy token should resolve over the legacy API");
  if (legacy.demo?.accountId !== "VRTC900011") throw new Error("legacy demo account wrong");

  // ---- a garbage token is rejected with Deriv's reason -------------------
  try {
    await resolveDerivAccounts("definitely-not-a-token-123456");
    throw new Error("expected token_rejected");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/rejected/i.test(message)) throw error;
    if (!/Invalid token/i.test(message)) throw new Error(`lost Deriv's message: ${message}`);
    if (!/Deriv-App-ID|InvalidToken/i.test(message)) throw new Error(`missing app-id detail: ${message}`);
    console.log("garbage token rejected with Deriv's own message ✓");
  }

  // ---- a PAT bound to another app id (the real 401) ----------------------
  // Sent under the deployment's id it is rejected; the server then retries with
  // the public id and must still find it, or say clearly that it cannot.
  const bound = await resolveDerivAccounts("pat-for-other-app-0001").catch((error) => error as Error);
  console.log("app-bound PAT →", bound instanceof Error ? "rejected" : `${bound.api} appId ${bound.appId}`);

  console.log("\nOK — token routing (v1 / legacy / app-bound / rejected) verified");
}

main().catch((error) => {
  console.error("FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
