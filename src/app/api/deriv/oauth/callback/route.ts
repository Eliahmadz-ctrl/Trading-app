import { NextRequest, NextResponse } from "next/server";
import { and, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { derivApps, oauthFlows, oauthTokens } from "@/db/schema";
import { decryptToken, encryptToken } from "@/lib/crypto";
import {
  DEFAULT_SCOPES,
  envClientCredentials,
  exchangeCodeForToken,
  expiresAt,
  FLOW_COOKIE,
  openFlow,
  resolveRedirectUri,
} from "@/lib/deriv-oauth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

/** "45m" / "2h" / "3d" — never a lie like "0d" for a sub-hour token. */
function humanizeLifetime(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "unknown";
  if (seconds < 3_600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3_600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

/** Flows older than this are abandoned; the verifier is useless by then. */
const FLOW_TTL_MS = 15 * 60_000;

function back(request: Request, params: Record<string, string>): NextResponse {
  const url = new URL("/dashboard", new URL(request.url).origin);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = NextResponse.redirect(url, { status: 303 });
  // The handshake is finished either way — never leave a stale verifier behind.
  response.cookies.set(FLOW_COOKIE, "", { path: "/api/deriv/oauth", maxAge: 0 });
  return response;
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

  // The sealed cookie is authoritative: it was HMAC-signed by this app and is
  // bound to this browser, so it works even when the callback lands on a
  // different instance than the one that started the flow.
  const sealed = openFlow(new NextRequest(request).cookies.get(FLOW_COOKIE)?.value);
  if (sealed && sealed.state !== state) {
    return back(request, {
      oauth: "error",
      reason: "This sign-in response does not belong to the request that started it. Start the authorisation again.",
    });
  }

  // Fallback for a browser that dropped the cookie: the single-use DB row.
  let codeVerifier = "";
  let clientId = "";
  let redirectUri = "";
  let flowRowId: number | null = null;

  if (sealed) {
    codeVerifier = sealed.codeVerifier;
    clientId = sealed.clientId;
    redirectUri = sealed.redirectUri;
  } else {
    const cutoff = new Date(Date.now() - FLOW_TTL_MS);
    const [flow] = await db
      .select()
      .from(oauthFlows)
      .where(and(eq(oauthFlows.state, state), isNull(oauthFlows.usedAt), gt(oauthFlows.createdAt, cutoff)))
      .limit(1);

    if (!flow) {
      return back(request, {
        oauth: "error",
        reason:
          "This sign-in link is unknown, already used or expired (the handshake lasts 15 minutes). " +
          "Start the authorisation again — nothing was stored.",
      });
    }
    flowRowId = flow.id;
    codeVerifier = decryptToken(flow.codeVerifier);
    clientId = flow.clientId;
    redirectUri = flow.redirectUri;
    if (!codeVerifier) {
      return back(request, {
        oauth: "error",
        reason: "The stored PKCE verifier could not be decrypted — APP_SECRET changed since the flow started. Try again.",
      });
    }
  }

  // Mark the DB record used so a replay is refused even if the cookie is resent.
  if (flowRowId !== null) {
    await db.update(oauthFlows).set({ usedAt: new Date() }).where(eq(oauthFlows.id, flowRowId));
  } else {
    await db.update(oauthFlows).set({ usedAt: new Date() }).where(eq(oauthFlows.state, state));
  }

  // Env credentials first (durable across cold instances), then the stored app.
  const fromEnv = envClientCredentials();
  let clientSecret = "";
  if (fromEnv && fromEnv.clientId === clientId) {
    clientSecret = fromEnv.clientSecret;
  } else {
    const [app] = await db.select().from(derivApps).where(eq(derivApps.clientId, clientId)).limit(1);
    clientSecret = app ? decryptToken(app.clientSecret) : "";
  }
  if (!clientSecret) {
    return back(request, {
      oauth: "error",
      reason:
        "No client secret on file for this app. Set DERIV_CLIENT_SECRET in the deployment, or start the flow with " +
        "clientSecret=… to register it.",
    });
  }

  // Deriv requires the exact registered redirect_uri — prefer the stored one.
  redirectUri = redirectUri || resolveRedirectUri(request.url);

  try {
    const token = await exchangeCodeForToken({
      clientId,
      clientSecret,
      code,
      redirectUri,
      codeVerifier,
    });

    await db.insert(oauthTokens).values({
      clientId,
      accessToken: encryptToken(token.accessToken),
      scope: token.scope ?? DEFAULT_SCOPES,
      expiresAt: expiresAt(token.expiresIn),
    });

    return back(request, {
      oauth: "connected",
      expires: humanizeLifetime(token.expiresIn),
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Token exchange failed";
    return back(request, { oauth: "error", reason: message.slice(0, 180) });
  }
}
