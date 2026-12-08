import { listDerivAccounts, type DerivAccountRow } from "@/lib/deriv-v1";
import { DerivError } from "@/lib/deriv-trading";

/**
 * Resolving a pasted token to a concrete options account.
 *
 * Under the v1 API a token is authorised for an *application*, not a single
 * account: `GET /trading/v1/options/accounts` can return several options
 * accounts (and both demo and real ones). Trading calls are scoped per account
 * through the OTP exchange, so the account id must be resolved up front.
 *
 * Resolution strategy:
 *   1. If both demo and real accounts exist, only funded-trading modes are
 *      ambiguous — we require an explicit choice and say so.
 *   2. Otherwise, pick the only account available.
 *   3. When several share the same type, prefer active + the largest balance so
 *      a paste never silently lands on an empty throwaway account.
 */

export type ResolvedAccount = {
  accountId: string;
  accountType: "demo" | "real";
  currency: string;
  balance: number;
  status: string;
  /** All accounts the token can reach — surfaced so the UI can offer a choice. */
  available: DerivAccountRow[];
};

export type ResolvedAccountSet = {
  demo: DerivAccountRow | null;
  real: DerivAccountRow | null;
  available: DerivAccountRow[];
};

function rank(row: DerivAccountRow): number {
  const active = row.status === "active" ? 1_000_000 : 0;
  return active + Math.max(0, row.balance);
}

export async function resolveDerivAccounts(token: string): Promise<ResolvedAccountSet> {
  let rows: DerivAccountRow[];
  try {
    rows = await listDerivAccounts(token);
  } catch (error) {
    if (error instanceof DerivError) throw error;
    const message = error instanceof Error ? error.message : "Deriv rejected the token";
    throw new DerivError(message, "account_lookup_failed");
  }

  if (rows.length === 0) {
    throw new DerivError(
      "This token has no Options Trading account. Create one in your Deriv account, or use a token with the trade scope.",
      "no_options_account",
    );
  }

  const demoRows = rows.filter((row) => row.accountType === "demo").sort((a, b) => rank(b) - rank(a));
  const realRows = rows.filter((row) => row.accountType === "real").sort((a, b) => rank(b) - rank(a));

  return {
    demo: demoRows[0] ?? null,
    real: realRows[0] ?? null,
    available: rows,
  };
}

/**
 * Pick the account to trade with. `preferredType` comes from the engine mode so
 * a demo engine can never be handed a live account (and vice versa).
 */
export function pickAccount(
  set: ResolvedAccountSet,
  preferredType: "demo" | "real",
): ResolvedAccount {
  const row = preferredType === "demo" ? set.demo : set.real;
  if (!row) {
    const other = preferredType === "demo" ? set.real : set.demo;
    throw new DerivError(
      other
        ? `This token is only authorised for ${preferredType === "demo" ? "a real" : "a demo"} account (${other.accountId}). Add a ${preferredType} token to trade ${preferredType}.`
        : `No ${preferredType} account is available for this token.`,
      "account_type_mismatch",
    );
  }
  return {
    accountId: row.accountId,
    accountType: row.accountType,
    currency: row.currency,
    balance: row.balance,
    status: row.status,
    available: set.available,
  };
}
