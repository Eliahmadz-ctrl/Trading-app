import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { oauthTokens } from "@/db/schema";
import { decryptToken } from "@/lib/crypto";
import { listDerivAccounts, type DerivAccountRow } from "@/lib/deriv-v1";
import { DerivError } from "@/lib/deriv-auth";

/**
 * Turning a stored OAuth access token into tradeable accounts.
 *
 * With OAuth there is no app-id header: the access token already identifies the
 * application. So the only failure modes left are "token expired" (there is no
 * refresh token — the user signs in again) and "no Options account".
 */

export type OAuthTokenState =
  | { status: "ready"; tokenId: number; accessToken: string; clientId: string; expiresAt: Date | null }
  | { status: "missing"; message: string }
  | { status: "expired"; tokenId: number; expiredAt: Date | null; message: string };

function friendlyExpiry(date: Date | null): string {
  if (!date) return "already expired";
  return `expired on ${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The newest usable access token, or a state explaining why there is none. */
export async function currentOAuthToken(): Promise<OAuthTokenState> {
  const [row] = await db
    .select()
    .from(oauthTokens)
    .where(and(isNull(oauthTokens.revokedAt)))
    .orderBy(desc(oauthTokens.id))
    .limit(1);

  if (!row) {
    return {
      status: "missing",
      message: "No Deriv sign-in on file yet. Use “Sign in with Deriv” to authorise this app.",
    };
  }

  const accessToken = decryptToken(row.accessToken);
  if (!accessToken) {
    return {
      status: "missing",
      message: "The stored access token could not be decrypted (APP_SECRET may have changed). Sign in with Deriv again.",
    };
  }

  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    return {
      status: "expired",
      tokenId: row.id,
      expiredAt: row.expiresAt,
      message:
        `The Deriv authorisation ${friendlyExpiry(row.expiresAt)}. Deriv issues no refresh token, so ` +
        "sign in with Deriv again — it takes one click and no credential is stored in the meantime.",
    };
  }

  return {
    status: "ready",
    tokenId: row.id,
    accessToken,
    clientId: row.clientId,
    expiresAt: row.expiresAt,
  };
}

export type OAuthResolved = {
  tokenId: number;
  accessToken: string;
  demo: DerivAccountRow | null;
  real: DerivAccountRow | null;
  available: DerivAccountRow[];
};

/**
 * List the accounts this OAuth grant can reach. Throws a DerivError whose
 * message is safe to show — an expired grant says "sign in again", not 401.
 */
export async function resolveOAuthAccounts(): Promise<OAuthResolved> {
  const state = await currentOAuthToken();
  if (state.status !== "ready") {
    throw new DerivError(
      state.message,
      state.status === "expired" ? "oauth_expired" : "oauth_missing",
      state.status === "expired" ? 401 : 0,
    );
  }

  let rows: DerivAccountRow[];
  try {
    rows = await listDerivAccounts(state.accessToken, null);
  } catch (error) {
    const status = error instanceof DerivError ? error.status : 0;
    if (status === 401 || status === 403) {
      // A revoked or rotated grant looks like this: the fix is a new sign-in.
      throw new DerivError(
        "Deriv rejected the stored authorisation. It may have been revoked or expired — use “Sign in with Deriv” to authorise again.",
        "oauth_rejected",
        401,
      );
    }
    throw error;
  }

  if (rows.length === 0) {
    throw new DerivError(
      "Deriv accepted the authorisation but returned no Options Trading account. Open Options Trading once in your " +
        "Deriv account, then sign in again.",
      "no_options_account",
      0,
    );
  }

  const rank = (row: DerivAccountRow) => (row.status === "active" ? 1_000_000 : 0) + Math.max(0, row.balance);
  const demoRows = rows.filter((row) => row.accountType === "demo").sort((a, b) => rank(b) - rank(a));
  const realRows = rows.filter((row) => row.accountType === "real").sort((a, b) => rank(b) - rank(a));

  return {
    tokenId: state.tokenId,
    accessToken: state.accessToken,
    demo: demoRows[0] ?? null,
    real: realRows[0] ?? null,
    available: rows,
  };
}

/** Revoke the newest grant (local only — Deriv has no revoke call for us). */
export async function revokeOAuthGrant(): Promise<void> {
  await db
    .update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(and(isNull(oauthTokens.revokedAt)));
}
