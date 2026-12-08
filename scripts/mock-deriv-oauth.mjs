#!/usr/bin/env node
/**
 * Local Deriv OAuth 2.0 + account double — FOR VERIFICATION ONLY.
 *
 * Serves the two OAuth endpoints and the v1 accounts API so the PKCE flow in
 * `src/lib/deriv-oauth.ts` can be exercised end to end:
 *
 *   GET  /oauth2/auth    → immediately "consents" and redirects with ?code&state
 *   POST /oauth2/token   → verifies PKCE (S256) and returns an access token
 *   GET  /trading/v1/options/accounts → accounts for a valid Bearer token
 *
 * It fabricates accounts, never prices.   node scripts/mock-deriv-oauth.mjs
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_OAUTH_PORT ?? 4013);
const CLIENT_ID = process.env.MOCK_CLIENT_ID ?? "test-app";
const CLIENT_SECRET = process.env.MOCK_CLIENT_SECRET ?? "test-secret";
const SCOPES = "trade account_manage";
const ACCESS_TOKEN = "ory_at_mock_oauth_access_token";

/** code → { challenge, redirectUri, clientId } */
const codes = new Map();
/** state values the mock has issued through /auth */
const authorized = new Set();
const tokens = new Set();

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sha256 = (value) => b64url(createHash("sha256").update(value).digest());

const ACCOUNTS = [
  { account_id: "VRTC900123", balance: 10000, currency: "USD", group: "row", status: "active", account_type: "demo", display_name: "Demo USD" },
  { account_id: "CR900456", balance: 12.34, currency: "USD", group: "row", status: "active", account_type: "real", display_name: "Real USD" },
];

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const json = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const html = (status, body) => {
    res.writeHead(status, { "Content-Type": "text/html" });
    res.end(body);
  };

  // ---- authorisation endpoint: auto-consent, like a logged-in user ----------
  if (url.pathname === "/oauth2/auth") {
    const clientId = url.searchParams.get("client_id");
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    const challenge = url.searchParams.get("code_challenge");
    const method = url.searchParams.get("code_challenge_method");
    if (clientId !== CLIENT_ID) return html(400, "invalid_client: wrong client_id");
    if (!redirectUri || !state || !challenge) return html(400, "missing state or PKCE challenge");
    if (method !== "S256") return html(400, "code_challenge_method must be S256");

    const code = b64url(randomBytes(18));
    codes.set(code, { challenge, redirectUri, clientId });
    authorized.add(state);
    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    target.searchParams.set("state", state);
    res.writeHead(302, { Location: target.toString() });
    return res.end();
  }

  // ---- token endpoint ----------------------------------------------------
  if (url.pathname === "/oauth2/token" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const form = new URLSearchParams(raw);
      const grant = form.get("grant_type");
      const code = form.get("code");
      const verifier = form.get("code_verifier");
      const clientId = form.get("client_id");
      const clientSecret = form.get("client_secret");
      const redirectUri = form.get("redirect_uri");

      if (grant !== "authorization_code") return json(400, { error: "unsupported_grant_type" });
      if (clientId !== CLIENT_ID) {
        return json(401, { error: "invalid_client", error_description: "unknown client_id" });
      }
      // Deriv's documented PKCE exchange sends no secret. Only demand one when the
      // operator configured the mock as a confidential client (MOCK_REQUIRE_SECRET=1),
      // so the normal path is exercised exactly as Deriv describes it.
      const secretRequired = process.env.MOCK_REQUIRE_SECRET === "1";
      if (secretRequired && clientSecret !== CLIENT_SECRET) {
        return json(401, { error: "invalid_client", error_description: "client authentication failed" });
      }
      if (!secretRequired && clientSecret && clientSecret !== CLIENT_SECRET) {
        return json(401, { error: "invalid_client", error_description: "unexpected client_secret" });
      }
      const record = code ? codes.get(code) : undefined;
      if (!record) return json(400, { error: "invalid_grant", error_description: "code not found or already used" });
      codes.delete(code); // single use
      if (record.redirectUri !== redirectUri) {
        return json(400, { error: "invalid_request", error_description: "redirect_uri mismatch" });
      }
      if (!verifier || sha256(verifier) !== record.challenge) {
        return json(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
      }
      tokens.add(ACCESS_TOKEN);
      return json(200, {
        access_token: ACCESS_TOKEN,
        token_type: "Bearer",
        expires_in: Number(process.env.MOCK_EXPIRES_IN ?? 3600),
        scope: SCOPES,
      });
    });
    return undefined;
  }

  // ---- v1 accounts API ---------------------------------------------------
  if (url.pathname === "/trading/v1/options/accounts") {
    // Deriv's OAuth contracts need no app-id header, and a bogus one is a real
    // failure mode: send it and Deriv can reject a perfectly valid token. So the
    // mock refuses the header outright, exactly like the version of Deriv we
    // never want to hit by accident.
    const appIdHeader = req.headers["deriv-app-id"];
    if (appIdHeader) {
      return json(400, {
        errors: [
          {
            status: 400,
            code: "ValidationError",
            message: "Deriv-App-ID must not be sent with an OAuth access token",
          },
        ],
      });
    }
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!tokens.has(bearer)) {
      return json(401, { errors: [{ status: 401, code: "InvalidToken", message: "Access token is invalid or expired" }] });
    }
    return json(200, { data: ACCOUNTS });
  }

  if (url.pathname === "/v1/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("OK");
  }

  return json(404, { error: "not found" });
}).listen(PORT, "127.0.0.1", () => {
  console.log(
    `mock Deriv OAuth on http://127.0.0.1:${PORT} (client_id ${CLIENT_ID}, ` +
      `${process.env.MOCK_REQUIRE_SECRET === "1" ? "confidential client" : "public client — no secret required"})`,
  );
});
