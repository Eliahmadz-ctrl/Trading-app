import { NextResponse } from "next/server";
import { and, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { derivApps, oauthFlows, oauthTokens } from "@/db/schema";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { exchangeCodeForToken, expiresAt, resolveRedirectUri } from "@/lib/deriv-oauth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

/** Flows older than this are abandoned; the verifier is useless by then. */
const FLOW_TTL_MS = 15 * 60_000;

function back(request: Request, params: Record<string, string>): NextResponse {
  const url = new URL("/dashboard", new URL(request.url).origin);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return NextResponse.redirect(url, { status: 303 });
}

/**
 * GET /api/deriv/oauth/callback — Deriv redirects here with `?code&state`.
 *
 * Validates `state` against the stored flow (single use, short lived), then
 * exchanges the code server-side with the PKCE verifier. On success the access
 * token is stored encrypted and the browser is sent back to the terminal with
 * a result flag. The token never appears in a URL.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  await ensureSchema();

  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description") ?? error;
    return back(request, { oauth: "error", reason: description.slice(0, 180) });
  }

  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  if (!code || !state) {
    return back(request, { oauth: "error", reason: "Deriv returned no authorisation code" });
  }

  // Single-use state, and only if it is still fresh.
  const cutoff = new Date(Date.now() - FLOW_TTL_MS);
  const [flow] = await db
    .select()
    .from(oauthFlows)
    .where(and(eq(oauthFlows.state, state), isNull(oauthFlows.usedAt), gt(oauthFlows.createdAt, cutoff)))
    .limit(1);

  if (!flow) {
    return back(request, {
      oauth: "error",
      reason: "This sign-in link is unknown, already used or expired. Start the authorisation again.",
    });
  }
  await db.update(oauthFlows).set({ usedAt: new Date() }).where(eq(oauthFlows.id, flow.id));

  const codeVerifier = decryptToken(flow.codeVerifier);
  if (!codeVerifier) {
    return back(request, {
      oauth: "error",
      reason: "The stored PKCE verifier could not be decrypted — APP_SECRET changed since the flow started. Try again.",
    });
  }

  const [app] = await db.select().from(derivApps).where(eq(derivApps.clientId, flow.clientId)).limit(1);
  const clientSecret = app ? decryptToken(app.clientSecret) : "";
  if (!clientSecret) {
    return back(request, {
      oauth: "error",
      reason: "No client secret on file for this app. Re-register it by starting the flow with clientSecret=….",
    });
  }

  // Deriv requires the exact registered redirect_uri — prefer the stored one.
  const redirectUri = flow.redirectUri || resolveRedirectUri(request.url);

  try {
    const token = await exchangeCodeForToken({
      clientId: flow.clientId,
      clientSecret,
      code,
      redirectUri,
      codeVerifier,
    });

    await db.insert(oauthTokens).values({
      clientId: flow.clientId,
      accessToken: encryptToken(token.accessToken),
      scope: token.scope ?? flow.scopes,
      expiresAt: expiresAt(token.expiresIn),
    });

    return back(request, {
      oauth: "connected",
      expires: token.expiresIn ? `${Math.round(token.expiresIn / 86_400)}d` : "unknown",
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Token exchange failed";
    return back(request, { oauth: "error", reason: message.slice(0, 180) });
  }
}
