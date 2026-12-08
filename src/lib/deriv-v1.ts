/**
 * Deriv Options API v1 — REST surface.
 *
 * According to Deriv's current documentation (developers.deriv.com/llms.txt) the
 * options API has two transports and one auth model:
 *
 *   REST   https://api.derivws.com
 *          Authorization: Bearer <token>            (OAuth 2.0 access token or PAT)
 *          Deriv-App-ID: <app id>                   (required for PAT auth only)
 *
 * Note on tokens: the REST API expects an OAuth2 access token (`ory_at_…`) or a
 * PAT registered for this API. Tokens minted at app.deriv.com/account/api-token
 * are legacy WebSocket tokens — `src/lib/deriv-legacy.ts` serves those, and
 * `src/lib/deriv-auth.ts` explains the failure when one is used here.
 *
 *   WS     wss://api.derivws.com/trading/v1/options/ws/public   no auth, market data
 *          wss://api.derivws.com/trading/v1/options/ws/{demo|real}?otp=…  trading
 *
 * This module owns the REST half: listing accounts and exchanging the Bearer
 * token for a one-time-password WebSocket URL. Tokens never leave the server.
 */

import { DERIV_APP_ID_ERROR, DerivError, DerivRestError, derivAppId } from "@/lib/deriv-auth";

export { DerivRestError };

const API_BASE = process.env.DERIV_API_BASE?.trim() || "https://api.derivws.com";

/** Public market-data gateway — no auth, no OTP, no query parameters. */
export const PUBLIC_WS =
  process.env.DERIV_PUBLIC_WS?.trim() || "wss://api.derivws.com/trading/v1/options/ws/public";

type Json = Record<string, unknown>;

/**
 * Deriv's REST envelope is `{ errors: [{ status, code, message }], meta }`,
 * while the WebSocket style is `{ error: { code, message } }`. Both appear in
 * the wild (and a proxy may return neither), so read every shape and fall back
 * to the raw body rather than reporting a bare status code.
 */
function readErrorMessage(payload: Json, status: number): { message: string; code: string } {
  const errors = payload.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0] as Json;
    return {
      message: String(first.message ?? first.code ?? `Deriv responded ${status}`),
      code: String(first.code ?? "deriv_rest_error"),
    };
  }

  const errorField = payload.error as Json | string | undefined;
  if (typeof errorField === "string") return { message: errorField, code: "deriv_rest_error" };
  if (errorField && typeof errorField === "object") {
    return {
      message: String(errorField.message ?? errorField.code ?? `Deriv responded ${status}`),
      code: String(errorField.code ?? "deriv_rest_error"),
    };
  }

  const direct = payload.message ?? payload.detail ?? payload.raw;
  if (typeof direct === "string" && direct.trim()) {
    return { message: `${direct} (HTTP ${status})`, code: "deriv_rest_error" };
  }

  return { message: `Deriv responded ${status} with no error message`, code: "deriv_rest_error" };
}

async function call<T = Json>(
  path: string,
  init: { method?: "GET" | "POST"; token: string; body?: unknown; appId?: string | null } = { token: "" },
): Promise<T> {
  if (!init.token) throw new DerivRestError("A Deriv API token is required", 401, "missing_token");

  // Three cases, and they are genuinely different:
  //   appId === null        → OAuth. The token already identifies the app, so
  //                           the header must be ABSENT. Sending a default here
  //                           would attach an unrelated app id to a valid token.
  //   appId === undefined   → caller has no opinion; use the deployment default.
  //   appId === "..."       → a PAT, bound to that app id.
  const explicit = init.appId === null;
  const appId: string = explicit ? "" : (init.appId?.trim() || derivAppId() || "");
  if (!explicit && !appId) throw new DerivError(DERIV_APP_ID_ERROR, "app_id_missing", 0);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${init.token}`,
    Accept: "application/json",
  };
  // PATs must identify the application; OAuth access tokens already do.
  if (!explicit) headers["Deriv-App-ID"] = appId;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Deriv REST unreachable";
    throw new DerivRestError(`Could not reach Deriv (${message})`, 0, "network_error");
  }

  const text = await response.text();
  let payload: Json = {};
  if (text) {
    try {
      payload = JSON.parse(text) as Json;
    } catch {
      payload = { raw: text.slice(0, 200) };
    }
  }

  if (!response.ok) {
    const { message, code } = readErrorMessage(payload, response.status);
    throw new DerivRestError(message, response.status, code);
  }

  return payload as T;
}

export type DerivAccountRow = {
  accountId: string;
  balance: number;
  currency: string;
  group: string;
  status: string;
  accountType: "demo" | "real";
  /** Optional marketing label — present for some accounts only. */
  alias?: string;
};

/**
 * GET /trading/v1/options/accounts — every options account the token can reach.
 * One token may expose several accounts; the id is needed for OTP issuance.
 */
export async function listDerivAccounts(token: string, appId?: string | null): Promise<DerivAccountRow[]> {
  const payload = await call<{ data?: unknown }>("/trading/v1/options/accounts", { token, appId });
  const rows = Array.isArray(payload.data) ? payload.data : [];
  return rows
    .map((row) => {
      const record = row as Json;
      const accountType = String(record.account_type ?? "").toLowerCase();
      return {
        accountId: String(record.account_id ?? ""),
        balance: Number(record.balance ?? 0),
        currency: String(record.currency ?? "USD"),
        group: String(record.group ?? ""),
        status: String(record.status ?? "active"),
        accountType: accountType === "real" ? ("real" as const) : ("demo" as const),
        alias: (record.display_name as string | undefined) ?? undefined,
      };
    })
    .filter((row) => row.accountId.length > 0);
}

/**
 * POST /trading/v1/options/accounts/{accountId}/otp
 * Returns the authenticated WebSocket URL (demo or real is encoded in the URL).
 */
export async function requestDerivOtp(token: string, accountId: string, appId?: string | null): Promise<string> {
  const payload = await call<{ data?: { url?: string } }>(
    `/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`,
    { method: "POST", token, appId },
  );
  const url = payload.data?.url;
  // Production must be TLS. Loopback is allowed so a local test double can
  // exercise the same code path; nothing routable over plain ws:// is accepted.
  const loopback = /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?([/?]|$)/.test(url ?? "");
  if (!url || (!url.startsWith("wss://") && !loopback)) {
    throw new DerivRestError("Deriv did not return a WebSocket URL", 502, "bad_otp_response");
  }
  return url;
}
