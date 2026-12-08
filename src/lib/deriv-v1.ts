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
 *   WS     wss://api.derivws.com/trading/v1/options/ws/public   no auth, market data
 *          wss://api.derivws.com/trading/v1/options/ws/{demo|real}?otp=…  trading
 *
 * This module owns the REST half: listing accounts and exchanging the Bearer
 * token for a one-time-password WebSocket URL. Tokens never leave the server.
 */

const API_BASE = process.env.DERIV_API_BASE?.trim() || "https://api.derivws.com";

export const DERIV_APP_ID = process.env.DERIV_APP_ID?.trim() || "1089";

/** Public market-data gateway — no auth, no OTP, no query parameters. */
export const PUBLIC_WS =
  process.env.DERIV_PUBLIC_WS?.trim() || "wss://api.derivws.com/trading/v1/options/ws/public";

export class DerivRestError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code = "deriv_rest_error") {
    super(message);
    this.name = "DerivRestError";
    this.status = status;
    this.code = code;
  }
}

type Json = Record<string, unknown>;

async function call<T = Json>(
  path: string,
  init: { method?: "GET" | "POST"; token: string; body?: unknown } = { token: "" },
): Promise<T> {
  if (!init.token) throw new DerivRestError("A Deriv API token is required", 401, "missing_token");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${init.token}`,
    Accept: "application/json",
  };
  // PATs must identify the application; OAuth access tokens already do.
  headers["Deriv-App-ID"] = DERIV_APP_ID;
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
    const errorField = payload.error as Json | string | undefined;
    const message =
      typeof errorField === "string"
        ? errorField
        : ((errorField?.message as string | undefined) ??
          (payload.message as string | undefined) ??
          `Deriv responded ${response.status}`);
    throw new DerivRestError(message, response.status, (errorField as Json)?.code as string | undefined);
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
export async function listDerivAccounts(token: string): Promise<DerivAccountRow[]> {
  const payload = await call<{ data?: unknown }>("/trading/v1/options/accounts", { token });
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
export async function requestDerivOtp(token: string, accountId: string): Promise<string> {
  const payload = await call<{ data?: { url?: string } }>(
    `/trading/v1/options/accounts/${encodeURIComponent(accountId)}/otp`,
    { method: "POST", token },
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
