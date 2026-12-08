import { listDerivAccounts, type DerivAccountRow } from "@/lib/deriv-v1";
import { probeLegacyToken } from "@/lib/deriv-legacy";
import { DERIV_APP_ID_ERROR, DerivError, derivAppId, explainDerivFailure, type DerivApi } from "@/lib/deriv-auth";

/**
 * Resolving a pasted token to a concrete options account.
 *
 * Deriv accepts tokens from two places and they are not interchangeable:
 *
 *   • app.deriv.com/account/api-token → legacy WebSocket token, one account,
 *     spoken over wss://ws.derivws.com (v3, `{ authorize }`).
 *   • An OAuth2 access token (developers.deriv.com + PKCE) → v1 REST Bearer,
 *     may expose several accounts (demo and real).
 *
 * The operator should not have to know which kind they pasted, so this module
 * probes: the shape of the token picks the likely path, and if that path is
 * rejected the other one is tried. Whichever accepted the token is recorded on
 * the account (`api`) and every later call uses it.
 */

export type ResolvedAccount = {
  accountId: string;
  accountType: "demo" | "real";
  currency: string;
  balance: number;
  status: string;
  api: DerivApi;
  appId: string | null;
  available: DerivAccountRow[];
};

export type ResolvedAccountSet = {
  api: DerivApi;
  /** The app id the token was accepted under (null for the legacy API). */
  appId: string | null;
  demo: DerivAccountRow | null;
  real: DerivAccountRow | null;
  available: DerivAccountRow[];
};

/**
 * Tokens issued by app.deriv.com are opaque; OAuth access tokens are prefixed.
 * Both are valid `Authorization: Bearer` credentials for the v1 API — a PAT just
 * also needs the `Deriv-App-ID` header — so the probe order is v1 first
 * regardless. `looksOauth` only shapes the diagnostic text.
 */
function looksOauth(token: string): boolean {
  return /^(ory_at_|ory_rt_|oauth_)/i.test(token);
}

/**
 * App ids to try for a PAT, in order. A PAT is bound to the application it was
 * created under, so the header must match that app — not merely whatever this
 * deployment is configured with. Most user-created tokens come from Deriv's
 * public token page (`1089`); a self-registered app id is tried first.
 */
function appIdCandidates(): string[] {
  const configured = derivAppId();
  const publicAppId = "1089";
  return configured ? (configured === publicAppId ? [configured] : [configured, publicAppId]) : [publicAppId];
}

function rank(row: DerivAccountRow): number {
  const active = row.status === "active" ? 1_000_000 : 0;
  return active + Math.max(0, row.balance);
}

async function viaV1(token: string, appId: string): Promise<ResolvedAccountSet> {
  const rows = await listDerivAccounts(token, appId);
  if (rows.length === 0) {
    throw new DerivError(
      "Deriv accepted the token but returned no Options Trading account for it. Open Options Trading in your Deriv " +
        "account once, then try again.",
      "no_options_account",
      0,
    );
  }
  const demoRows = rows.filter((row) => row.accountType === "demo").sort((a, b) => rank(b) - rank(a));
  const realRows = rows.filter((row) => row.accountType === "real").sort((a, b) => rank(b) - rank(a));
  return { api: "v1", appId, demo: demoRows[0] ?? null, real: realRows[0] ?? null, available: rows };
}

async function viaLegacy(token: string): Promise<ResolvedAccountSet> {
  const info = await probeLegacyToken(token);
  const row: DerivAccountRow = {
    accountId: info.loginId,
    balance: info.balance,
    currency: info.currency,
    group: "",
    status: "active",
    accountType: info.accountType,
    alias: info.country ? `Deriv · ${info.country}` : undefined,
  };
  return {
    api: "legacy",
    appId: null,
    demo: info.accountType === "demo" ? row : null,
    real: info.accountType === "real" ? row : null,
    available: [row],
  };
}

/**
 * Probe the token against both APIs and return the accounts from whichever
 * accepted it. Rejections from both are reported together — the operator needs
 * to see what Deriv said, not a generic failure.
 */
export async function resolveDerivAccounts(token: string): Promise<ResolvedAccountSet> {
  const failures: string[] = [];

  // ---- v1 REST: the documented path for both OAuth tokens and PATs --------
  for (const appId of appIdCandidates()) {
    try {
      return await viaV1(token, appId);
    } catch (error) {
      const explained = explainDerivFailure(error, { transport: "rest", api: "v1", appId });
      // Only the first failure per app id is interesting; a wrong app id and a
      // bad token both 401, so keep both attempts visible but concise.
      failures.push(
        appIdCandidates().length > 1
          ? `Options API v1 (Deriv-App-ID ${appId}): ${explained}`
          : `Options API v1: ${explained}`,
      );
    }
  }

  // ---- legacy WebSocket: still valid for older tokens --------------------
  try {
    return await viaLegacy(token);
  } catch (error) {
    failures.push(
      `Legacy WebSocket API: ${explainDerivFailure(error, { transport: "ws", api: "legacy", appId: derivAppId() })}`,
    );
  }

  throw new DerivError(`Deriv rejected this token.\n\n${failures.join("\n\n")}`, "token_rejected", 401);
}

/**
 * Pick the account to trade with. `preferredType` comes from the engine mode so
 * a demo engine can never be handed a live account (and vice versa).
 */
export function pickAccount(set: ResolvedAccountSet, preferredType: "demo" | "real"): ResolvedAccount {
  const row = preferredType === "demo" ? set.demo : set.real;
  if (!row) {
    const other = preferredType === "demo" ? set.real : set.demo;
    const legacyNote =
      set.api === "legacy"
        ? " This token is a legacy WebSocket token, which authorises one account only — create a token for the other account and add it separately."
        : "";
    throw new DerivError(
      other
        ? `This token is only authorised for ${preferredType === "demo" ? "a real" : "a demo"} account (${other.accountId}).${legacyNote}`
        : `No ${preferredType} account is available for this token.${legacyNote}`,
      "account_type_mismatch",
      0,
    );
  }
  return {
    accountId: row.accountId,
    accountType: row.accountType,
    currency: row.currency,
    balance: row.balance,
    status: row.status,
    api: set.api,
    appId: set.appId,
    available: set.available,
  };
}
