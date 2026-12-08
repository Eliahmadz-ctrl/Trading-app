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
  available: DerivAccountRow[];
};

export type ResolvedAccountSet = {
  api: DerivApi;
  demo: DerivAccountRow | null;
  real: DerivAccountRow | null;
  available: DerivAccountRow[];
};

/** Tokens issued by app.deriv.com are opaque; OAuth access tokens are prefixed. */
function looksOauth(token: string): boolean {
  return /^(ory_at_|ory_rt_|oauth_)/i.test(token);
}

function rank(row: DerivAccountRow): number {
  const active = row.status === "active" ? 1_000_000 : 0;
  return active + Math.max(0, row.balance);
}

async function viaV1(token: string): Promise<ResolvedAccountSet> {
  const rows = await listDerivAccounts(token);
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
  return { api: "v1", demo: demoRows[0] ?? null, real: realRows[0] ?? null, available: rows };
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
  const appId = derivAppId();
  const order: DerivApi[] = looksOauth(token) ? ["v1", "legacy"] : ["legacy", "v1"];
  const failures: string[] = [];

  for (const api of order) {
    // A v1 Bearer call needs an app id; without one the request cannot be
    // attributed, so skip it and say so rather than sending a bogus header.
    if (api === "v1" && !appId) {
      failures.push(`Options API v1: ${DERIV_APP_ID_ERROR}`);
      continue;
    }
    try {
      return api === "v1" ? await viaV1(token) : await viaLegacy(token);
    } catch (error) {
      failures.push(
        `${api === "v1" ? "Options API v1" : "Legacy WebSocket API"}: ${explainDerivFailure(error, {
          transport: api === "v1" ? "rest" : "ws",
          api,
          appId,
        })}`,
      );
    }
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
    available: set.available,
  };
}
