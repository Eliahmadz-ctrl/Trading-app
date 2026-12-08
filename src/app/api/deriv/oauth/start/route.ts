import { NextResponse } from "next/server";
import { eq, lt } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { derivApps, oauthFlows } from "@/db/schema";
import { decryptToken, encryptToken } from "@/lib/crypto";
import {
  buildAuthorizeUrl,
  createPkce,
  createState,
  DEFAULT_SCOPES,
  envClientCredentials,
  FLOW_COOKIE,
  resolveRedirectUri,
  sealFlow,
} from "@/lib/deriv-oauth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** A handshake older than this is refused — the verifier is useless by then. */
const FLOW_TTL_MS = 15 * 60_000;

/**
 * GET /api/deriv/oauth/start — begin the OAuth 2.0 sign-in.
 *
 * Redirects the browser to Deriv's consent screen with a fresh PKCE challenge.
 * The verifier and state are stored server-side (the verifier encrypted) and
 * consumed once by the callback.
 *
 * Optional query params (set once, at setup):
 *   clientId, clientSecret, redirectUri, scopes
 *
 * They are only needed when no app is registered yet; afterwards the stored
 * application is reused. Accepting the secret here keeps it out of env vars,
 * chat messages and source control — it is encrypted before it is stored.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  await ensureSchema();

  const suppliedId = url.searchParams.get("clientId")?.trim() ?? "";
  const suppliedSecret = url.searchParams.get("clientSecret")?.trim() ?? "";
  const suppliedRedirect = url.searchParams.get("redirectUri")?.trim() ?? "";
  const suppliedScopes = url.searchParams.get("scopes")?.trim() ?? "";

  const [stored] = await db.select().from(derivApps).orderBy(derivApps.id).limit(1);
  const fromEnv = envClientCredentials();
  const clientId = suppliedId || fromEnv?.clientId || stored?.clientId || "";
  const clientSecret = suppliedSecret || fromEnv?.clientSecret || (stored ? decryptToken(stored.clientSecret) : "");
  const redirectUri = suppliedRedirect || stored?.redirectUri || resolveRedirectUri(request.url);
  const scopes = suppliedScopes || stored?.scopes || DEFAULT_SCOPES;

  if (!clientId) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "No OAuth application registered. Register an app at developers.deriv.com (scopes: trade, account_manage; " +
          "redirect URI must match this deployment) and start the flow with its credentials.",
        startUrlExample:
          "/api/deriv/oauth/start?clientId=YOUR_APP_ID&clientSecret=YOUR_SECRET&redirectUri=" +
          encodeURIComponent(redirectUri),
        redirectUri,
      },
      { status: 400 },
    );
  }
  if (!clientSecret) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "The client secret for this app is missing or could not be decrypted (APP_SECRET may have changed). " +
          "Start the flow again with clientSecret=… to re-register it.",
      },
      { status: 400 },
    );
  }

  // Persist the application so later sign-ins need nothing in the URL. Credentials
  // from env are already durable, so only a dashboard registration is written.
  if (suppliedId && suppliedSecret) {
    if (stored) {
      await db
        .update(derivApps)
        .set({
          clientId,
          clientSecret: encryptToken(clientSecret),
          redirectUri,
          scopes,
          updatedAt: new Date(),
        })
        .where(eq(derivApps.id, stored.id));
    } else {
      await db.insert(derivApps).values({
        clientId,
        clientSecret: encryptToken(clientSecret),
        redirectUri,
        scopes,
      });
    }
  }

  const { codeVerifier, codeChallenge, codeChallengeMethod } = createPkce();
  const state = createState();

  await db.insert(oauthFlows).values({
    state,
    codeVerifier: encryptToken(codeVerifier),
    clientId,
    redirectUri,
    scopes,
  });

  // Housekeeping: abandoned flows must not accumulate indefinitely.
  await db.delete(oauthFlows).where(lt(oauthFlows.createdAt, new Date(Date.now() - FLOW_TTL_MS))).catch(() => undefined);

  const authorizeUrl = buildAuthorizeUrl({
    clientId,
    redirectUri,
    scopes,
    state,
    codeChallenge,
  });

  void codeChallengeMethod;

  // The callback may land on a different instance (serverless), so the sealed
  // handshake travels with the browser as well. The DB row stays as a
  // single-use audit record; the cookie is what makes the flow instance-safe.
  const response = NextResponse.redirect(authorizeUrl, { status: 302 });
  response.cookies.set(FLOW_COOKIE, sealFlow({
    state,
    codeVerifier,
    clientId,
    redirectUri,
    exp: Date.now() + FLOW_TTL_MS,
  }), {
    httpOnly: true,
    sameSite: "lax",
    secure: new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https",
    path: "/api/deriv/oauth",
    maxAge: Math.floor(FLOW_TTL_MS / 1000),
  });
  return response;
}
