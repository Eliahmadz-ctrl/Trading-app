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
 * With an app registered (env vars, or a previous setup) this redirects to
 * Deriv's consent screen with a fresh PKCE challenge.
 *
 * Without one it renders a setup page rather than an error: this URL is what
 * the dashboard's "Sign in with Deriv" button points at, so a dead end here
 * would be the first thing a new user ever saw.
 *
 * `?format=json` returns the same diagnosis as JSON for scripts.
 * `?reset=1` forgets the stored app, so it can be re-registered.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  await ensureSchema();

  const wantsJson = url.searchParams.get("format") === "json";
  const suppliedId = url.searchParams.get("clientId")?.trim() ?? "";
  const suppliedSecret = url.searchParams.get("clientSecret")?.trim() ?? "";
  const suppliedRedirect = url.searchParams.get("redirectUri")?.trim() ?? "";
  const suppliedScopes = url.searchParams.get("scopes")?.trim() ?? "";

  if (url.searchParams.get("reset") === "1") {
    await db.delete(derivApps).catch(() => undefined);
  }

  const [stored] = await db.select().from(derivApps).orderBy(derivApps.id).limit(1);
  const fromEnv = envClientCredentials();
  const clientId = suppliedId || fromEnv?.clientId || stored?.clientId || "";
  // The secret is optional — Deriv's PKCE flow is a public-client flow.
  const clientSecret = suppliedSecret || fromEnv?.clientSecret || (stored ? decryptToken(stored.clientSecret) : "");
  const redirectUri = suppliedRedirect || stored?.redirectUri || resolveRedirectUri(request.url);
  const scopes = suppliedScopes || stored?.scopes || DEFAULT_SCOPES;

  if (!clientId) {
    const setup = {
      error: "No OAuth application registered yet.",
      redirectUri,
      scopes,
    };
    if (wantsJson) return NextResponse.json({ ok: false, ...setup }, { status: 400 });
    return new NextResponse(setupPage({ redirectUri, scopes }), {
      status: 400,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  // Persist the application so later sign-ins need nothing in the URL. Only a
  // dashboard registration is written; env credentials are already durable.
  if (suppliedId) {
    const secretToStore = suppliedSecret ? encryptToken(suppliedSecret) : (stored?.clientSecret ?? "");
    if (stored) {
      await db
        .update(derivApps)
        .set({
          clientId,
          clientSecret: secretToStore,
          redirectUri,
          scopes,
          updatedAt: new Date(),
        })
        .where(eq(derivApps.id, stored.id));
    } else {
      await db.insert(derivApps).values({
        clientId,
        clientSecret: secretToStore,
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

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Self-contained setup page. Deliberately styled like the terminal so it does
 * not look like a browser error page, and it shows the exact redirect URI to
 * paste into Deriv — by far the most common thing to get wrong.
 */
function setupPage(input: { redirectUri: string; scopes: string; clientId?: string | null; configured?: boolean }): string {
  const redirect = escapeHtml(input.redirectUri);
  const scopes = escapeHtml(input.scopes);
  const clientId = escapeHtml(input.clientId ?? "");
  // If an App ID is already registered but leftover ?params forced this page,
  // say so — otherwise it looks like setup was never saved.
  const notice = clientId
    ? `<div class="card ok"><p>An App ID is already registered: <span class="mono">${clientId}</span>.
        This page appeared because the link carried setup parameters. Start the sign-in below, or just open
        <a href="/api/deriv/oauth/start">/api/deriv/oauth/start</a> with no parameters.</p></div>`
    : "";
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Deriv · one setup step</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; background:#070a09; color:#e2e8e5; font:15px/1.6 ui-sans-serif,system-ui,-apple-system,sans-serif; }
  main { max-width:640px; margin:0 auto; padding:48px 20px 72px; }
  h1 { font-size:24px; margin:0 0 6px; letter-spacing:-0.02em; }
  .sub { color:#8b9a94; margin:0 0 28px; font-size:13.5px; }
  .card { border:1px solid rgba(255,255,255,.09); background:#0d1211; border-radius:14px; padding:20px; margin-bottom:16px; }
  h2 { font-size:13px; text-transform:uppercase; letter-spacing:.09em; color:#9ff07a; margin:0 0 12px; font-weight:600; }
  ol { margin:0; padding-left:20px; } li { margin-bottom:10px; font-size:14px; color:#c7d2cd; }
  code, .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12.5px; }
  .field { display:flex; gap:8px; align-items:center; background:#050808; border:1px solid rgba(255,255,255,.08);
           border-radius:8px; padding:9px 11px; margin:6px 0 2px; overflow-x:auto; }
  .field code { color:#9ff07a; white-space:nowrap; }
  a { color:#9ff07a; }
  label { display:block; font-size:12px; color:#8b9a94; margin:14px 0 5px; }
  input { width:100%; box-sizing:border-box; background:#050808; border:1px solid rgba(255,255,255,.12);
          border-radius:8px; color:#e2e8e5; padding:10px 11px; font-size:14px; font-family:inherit; }
  input:focus { outline:none; border-color:rgba(159,240,122,.5); }
  button { margin-top:18px; width:100%; background:#9ff07a; color:#08120a; border:0; border-radius:9px;
           padding:12px; font-size:14px; font-weight:650; cursor:pointer; font-family:inherit; }
  button:hover { background:#b4f796; }
  .note { font-size:12px; color:#7d8b85; margin-top:12px; }
  .warn { border-color:rgba(251,191,36,.28); background:rgba(251,191,36,.06); }
  .warn p { margin:0; font-size:13px; color:#fcd34d; }
  .ok { border-color:rgba(159,240,122,.28); background:rgba(159,240,122,.06); }
  .ok p { margin:0; font-size:13px; color:#b7f79c; }
</style></head>
<body><main>
  <h1>One setup step before Deriv sign-in</h1>
  <p class="sub">This app has no registered Deriv OAuth client yet. It takes about two minutes, once.</p>
  ${notice}

  <div class="card">
    <h2>1 · Register the app</h2>
    <ol>
      <li>Open <a href="https://developers.deriv.com/dashboard" target="_blank" rel="noreferrer">developers.deriv.com</a>
          and register a new application, choosing <strong>OAuth 2.0</strong>.</li>
      <li>Set its redirect URI to exactly the value below. Deriv matches it character for character, so
          copy it rather than retyping it.</li>
      <li>Tick the scopes <span class="mono">${scopes}</span>.</li>
      <li>Copy the <strong>App ID</strong> it gives you.</li>
    </ol>
    <div class="field"><code id="redirect">${redirect}</code></div>
  </div>

  <div class="card">
    <h2>2 · Start the sign-in</h2>
    <form method="get" action="/api/deriv/oauth/start">
      <label for="clientId">App ID</label>
      <input id="clientId" name="clientId" placeholder="e.g. 33E1sj7WNaMsjg5MAxPyS" autocomplete="off" required>
      <label for="clientSecret">Client secret <span style="color:#5f6b66">— optional</span></label>
      <input id="clientSecret" name="clientSecret" type="password" autocomplete="off"
             placeholder="Leave blank: Deriv's PKCE flow doesn't need one">
      <button type="submit">Continue to Deriv →</button>
    </form>
    <p class="note">The App ID is stored so later sign-ins need nothing. A secret is encrypted if you give one,
      but PKCE is what secures this flow — Deriv's documented token exchange sends no secret at all.</p>
  </div>

  <div class="card warn">
    <p><strong>On a serverless host, prefer environment variables.</strong> Set
      <span class="mono">DERIV_CLIENT_ID</span> (and optionally <span class="mono">DERIV_CLIENT_SECRET</span>) plus
      <span class="mono">DERIV_REDIRECT_URI</span> on the deployment and redeploy. Without a durable database the copy
      saved here lives only inside one instance, so a cold start loses it.</p>
  </div>
</main>
<script>
  document.getElementById('redirect').addEventListener('click', function () {
    var text = this.textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {});
  });
</script>
</body></html>`;
}
