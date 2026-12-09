/**
 * Deriv API — credentials and error classification.
 *
 * Deriv currently runs two APIs side by side:
 *
 *   Legacy (v3)  wss://ws.derivws.com/websockets/v3  — `{ authorize: "<token>" }`
 *   Current (v1) api.derivws.com                     — Bearer over REST + OTP socket
 *
 * The token type decides which one accepts it: `app.deriv.com/account/api-token`
 * issues legacy Personal Access Tokens, which speak the legacy WebSocket and are
 * not accepted as `Authorization: Bearer` on the v1 REST hosts. Rather than make
 * the operator guess, the server probes both and routes the account to the API
 * that accepted it.
 *
 * This module owns the shared vocabulary: the error type every layer throws, how
 * a Deriv failure is turned into actionable text, and the app-id handling.
 */

/** Which Deriv API an account/token is served by. */
export type DerivApi = "v1" | "legacy";

export class DerivError extends Error {
  code: string;
  /** HTTP status when the failure came from REST; 0 for transport failures. */
  status: number;

  constructor(message: string, code = "deriv_error", status = 0) {
    super(message);
    this.name = "DerivError";
    this.code = code;
    this.status = status;
  }
}

/** A DerivError that knows the HTTP status it came from (REST only). */
export class DerivRestError extends DerivError {
  constructor(message: string, status: number, code = "deriv_rest_error") {
    super(message, code, status);
    this.name = "DerivRestError";
  }
}

export const DERIV_APP_ID_ERROR =
  "DERIV_APP_ID is not set in this deployment. Deriv requires the Deriv-App-ID header for Personal Access Tokens — " +
  "add DERIV_APP_ID (your app id from developers.deriv.com; the public test id is 1089) to the project's environment " +
  "variables and redeploy.";

/**
 * The configured app id, or null when it is missing or still a placeholder.
 *
 * Deliberately no silent fallback: sending `1089` while claiming to be a
 * registered app is what produces an unattributable 401, and a wrong app id is
 * worse than a clear "not configured" message.
 */
export function derivAppId(): string | null {
  const raw = process.env.DERIV_APP_ID?.trim();
  if (!raw) return null;
  if (/^(your[-_ ]?app[-_ ]?id|changeme|todo|xxx+|<.*>)$/i.test(raw)) return null;
  return raw;
}

/**
 * Error codes that genuinely mean "the request never got an answer".
 *
 * Explicit and small on purpose: anything absent from this list keeps Deriv's own
 * words. Guessing here is worse than saying less, because a fabricated transport
 * error sends someone debugging the wrong system.
 */
const NETWORK_CODES = /^(connect_failed|connect_timeout|socket_closed|econnrefused|econnreset|enotfound|etimedout|network_error|fetch_failed)$/;

export type DerivFailureContext = {
  /** Which transport produced the failure. */
  transport: "rest" | "ws";
  /** Legacy API can explain a 401 better than v1 can. */
  api?: DerivApi;
  appId: string | null;
};

/**
 * Turn a machine failure into something the operator can act on. Order matters:
 * the specific causes we can actually detect come before the generic ones.
 */
export function explainDerivFailure(error: unknown, context: DerivFailureContext): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof DerivError ? error.code : "";
  const status = error instanceof DerivError ? error.status : 0;
  const haystack = `${code} ${message}`.toLowerCase();

  // A token minted for one app is rejected under another. Deriv phrases this a
  // few ways; the fix is always the same and is not obvious from a 401.
  if (/not created for app|created for (a )?different app|app(lication)? id.*(mismatch|invalid)|invalid.*app/.test(haystack)) {
    return (
      `This token was issued for a different app id, so Deriv refuses it under "${context.appId ?? "unset"}" — ${message}. ` +
      "Find the app the token belongs to (the one registered at developers.deriv.com) and set DERIV_APP_ID to that id, " +
      "or create a new token under this app."
    );
  }

  // Deriv names the exact missing header — never bury it behind "unauthorized".
  if (haystack.includes("deriv-app-id")) {
    return context.appId
      ? `Deriv rejected the app id "${context.appId}". Check it matches the app the token was created for.`
      : DERIV_APP_ID_ERROR;
  }

  if (status === 401 || status === 403 || /unauthor|invalidtoken|invalid_token|tokenexpired/.test(haystack)) {
    // Lead with Deriv's own words. Generic advice that replaces the upstream
    // message is what made the original 401 undiagnosable.
    const upstream =
      message && message.toLowerCase() !== code.toLowerCase()
        ? `Deriv said: "${message}"${code ? ` (${code})` : ""}`
        : `Deriv rejected the credentials${code ? ` (${code})` : status ? ` (HTTP ${status})` : ""}`;

    const guidance =
      status === 403
        ? "The token is valid but lacks the scope this call needs — create it with Read + Trade."
        : context.api === "legacy"
          ? "Check the token was copied whole and is not revoked or expired. Legacy tokens are created at app.deriv.com/account/api-token."
          : "Check the token was copied whole, is not revoked or expired, and carries Read + Trade.";

    // The app-id header is a v1 REST requirement; legacy sockets do not use it,
    // so mentioning it in a legacy failure would send the operator the wrong way.
    const note = context.appId || context.api === "legacy" ? "" : ` ${DERIV_APP_ID_ERROR}`;

    return `${upstream}. ${guidance}${note}`;
  }

  if (/rate.?limit|too many/.test(haystack)) {
    return "Deriv is rate-limiting this deployment (80 REST requests per minute per account). Wait a moment, then retry.";
  }

  // `status === 0` alone must NOT mean "network". DerivError defaults to status 0,
  // so every protocol-level failure (buy_failed, bad_proposal, socket_closed, …)
  // landed here and was rewritten as "Could not reach Deriv from this host" —
  // sending the operator to hunt an egress problem that did not exist. A buy that
  // returned no contract_id is a Deriv rejection, not a connectivity fault.
  if (status === 0 && NETWORK_CODES.test(code)) {
    return `Could not reach Deriv from this host: ${message}. Check outbound HTTPS/WSS egress to api.derivws.com (v1) and ws.derivws.com (legacy).`;
  }

  if (/network|econnrefused|econnreset|enotfound|etimedout|socket hang up|tls|handshake/.test(haystack)) {
    return `Could not reach Deriv from this host: ${message}. Check outbound HTTPS/WSS egress to api.derivws.com (v1) and ws.derivws.com (legacy).`;
  }

  // Never lose the upstream text — that is what we were missing before.
  return message;
}
