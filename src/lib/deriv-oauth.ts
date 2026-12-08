import crypto from "node:crypto";

/**
 * Deriv OAuth 2.0 — Authorization Code flow with PKCE (RFC 7636).
 *
 * Chosen over Personal Access Tokens because:
 *   • the user never copies a long-lived credential into the app;
 *   • Deriv issues a scoped access token that *expires*, and we read the
 *     lifetime from `expires_in` rather than assuming one;
 *   • the access token identifies the application, so no `Deriv-App-ID`
 *     header is needed on REST calls;
 *   • it is the documented route for web applications.
 *
 * There is no refresh token: when the token expires the user runs the flow
 * again. `expires_at` is stored so the console can say "re-authorise" instead
 * of failing with a bare 401.
 *
 *   authorize  https://auth.deriv.com/oauth2/auth
 *   token      https://auth.deriv.com/oauth2/token
 *
 * This is a *public client* flow: the token request carries
 * grant_type, client_id, code, code_verifier and redirect_uri — and no client
 * secret. The verifier is the proof of possession, which is the whole point of
 * PKCE. A secret is supported only for the unusual case of a confidential
 * client; requiring one by default would break Deriv's documented exchange.
 */

const AUTHORIZE_URL = process.env.DERIV_OAUTH_AUTHORIZE_URL?.trim() || "https://auth.deriv.com/oauth2/auth";
const TOKEN_URL = process.env.DERIV_OAUTH_TOKEN_URL?.trim() || "https://auth.deriv.com/oauth2/token";

/** Scopes this app needs: read accounts + place trades. */
export const DEFAULT_SCOPES = "trade account_manage";

export type PkcePair = { codeVerifier: string; codeChallenge: string; codeChallengeMethod: "S256" };

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 32 random bytes → 43-character verifier; challenge = BASE64URL(SHA256(verifier)). */
export function createPkce(): PkcePair {
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
  return { codeVerifier, codeChallenge, codeChallengeMethod: "S256" };
}

export function createState(): string {
  return base64Url(crypto.randomBytes(24));
}

export type AuthorizeUrlInput = {
  clientId: string;
  redirectUri: string;
  scopes: string;
  state: string;
  codeChallenge: string;
};

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export type TokenResponse = {
  accessToken: string;
  /** Seconds, exactly as Deriv reported them. */
  expiresIn: number | null;
  tokenType: string;
  scope: string | null;
};

/**
 * Exchange an authorization code for an access token. Server-side only — the
 * client secret and the verifier must never reach the browser.
 */
export async function exchangeCodeForToken(input: {
  clientId: string;
  /** Omit for Deriv's public-client PKCE flow, which is the documented path. */
  clientSecret?: string | null;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  // Deriv's docs: grant_type, client_id, code, code_verifier, redirect_uri. No
  // secret. Only send one if an operator explicitly configured a confidential
  // client, and never an empty string.
  if (input.clientSecret?.trim()) body.set("client_secret", input.clientSecret.trim());

  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "token endpoint unreachable";
    throw new Error(`Could not reach Deriv's token endpoint (${message})`);
  }

  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    payload = {};
  }

  if (!response.ok) {
    // OAuth error bodies are { error, error_description }.
    const code = typeof payload.error === "string" ? payload.error : "";
    const description =
      typeof payload.error_description === "string" ? payload.error_description : text.slice(0, 200);
    const hint =
      code === "invalid_grant"
        ? "The authorisation code was already used or expired (codes are single-use). Start the sign-in again."
        : code === "invalid_client"
          ? "The client id or client secret is wrong — check them in your Deriv registered app."
          : code === "invalid_request"
            ? "Deriv rejected the token request — the redirect_uri must match the registered one exactly."
            : "";
    throw new Error(`Deriv refused the token exchange (${response.status}${code ? ` ${code}` : ""}): ${description}. ${hint}`.trim());
  }

  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  if (!accessToken) throw new Error("Deriv returned no access token");

  const expiresRaw = payload.expires_in;
  const expiresIn =
    typeof expiresRaw === "number" ? expiresRaw : typeof expiresRaw === "string" ? Number(expiresRaw) : NaN;

  return {
    accessToken,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null,
    tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
    scope: typeof payload.scope === "string" ? payload.scope : null,
  };
}

/** Expiry instant from a token response, or null when Deriv did not say. */
export function expiresAt(expiresIn: number | null): Date | null {
  return expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;
}

/**
 * The redirect URI for this deployment. Derived from the request when possible
 * so preview and production both work, but `DERIV_REDIRECT_URI` wins — Deriv
 * requires an exact match with the value registered on the app.
 */
export function resolveRedirectUri(requestUrl: string): string {
  const configured = process.env.DERIV_REDIRECT_URI?.trim();
  if (configured) return configured;
  const url = new URL(requestUrl);
  // Honour the proxy's forwarded host so the callback matches what the browser saw.
  const proto = url.protocol.replace(":", "");
  return `${proto}://${url.host}/api/deriv/oauth/callback`;
}

/**
 * Client credentials for the registered app.
 *
 * `DERIV_CLIENT_ID` / `DERIV_CLIENT_SECRET` win over whatever was stored from
 * the dashboard. On a serverless host that matters: the stored copy lives in the
 * database, and a cold instance may not see it. Env vars are part of the deploy
 * itself, so every instance always has them.
 */
export function envClientCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.DERIV_CLIENT_ID?.trim() ?? "";
  if (!clientId) return null;
  // The secret is optional: PKCE is what secures this flow for a public client.
  return { clientId, clientSecret: process.env.DERIV_CLIENT_SECRET?.trim() ?? "" };
}

/** Name of the short-lived cookie that carries the in-flight PKCE handshake. */
export const FLOW_COOKIE = "deriv_oauth_flow";

export type FlowCookiePayload = {
  state: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  /** Unix ms after which the handshake is refused. */
  exp: number;
};

function hmac(value: string): string {
  // Same rule as src/lib/crypto.ts: a key must be configured, and there is no
  // hardcoded fallback, because this one is committed to a public repository and
  // would let anyone forge a flow cookie. Throwing is safe here: sealFlow is only
  // called after the OAuth client id is known, which already requires env vars or
  // a durable database.
  const key = process.env.APP_SECRET || process.env.DATABASE_URL;
  if (!key) {
    throw new Error(
      "APP_SECRET is not set, so the Deriv sign-in handshake cannot be signed. " +
        "Set APP_SECRET to a long random string and redeploy.",
    );
  }
  return base64Url(crypto.createHmac("sha256", key).update(value).digest());
}

/**
 * Seal the handshake into an opaque string (`payload.signature`).
 *
 * The PKCE verifier has to survive the round trip to Deriv, and on a serverless
 * host the request that starts the flow and the one that receives the callback
 * can land on different instances. A signed cookie carries it without trusting
 * the browser: the signature is HMAC-SHA256 over the payload, so a tampered
 * verifier or state is rejected before it is ever used.
 */
export function sealFlow(payload: FlowCookiePayload): string {
  const body = base64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  return `${body}.${hmac(body)}`;
}

export function openFlow(sealed: string | undefined | null): FlowCookiePayload | null {
  if (!sealed) return null;
  const [body, signature] = sealed.split(".");
  if (!body || !signature) return null;
  const expected = hmac(body);
  // Constant-time compare; lengths differ only if the input was corrupted.
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let parsed: FlowCookiePayload;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as FlowCookiePayload;
  } catch {
    return null;
  }
  if (!parsed.state || !parsed.codeVerifier || !parsed.clientId) return null;
  if (typeof parsed.exp !== "number" || parsed.exp <= Date.now()) return null;
  return parsed;
}
