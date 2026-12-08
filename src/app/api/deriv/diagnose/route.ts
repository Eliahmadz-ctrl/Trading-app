import { NextResponse } from "next/server";
import { DERIV_APP_ID_ERROR, DerivError, derivAppId, explainDerivFailure } from "@/lib/deriv-auth";
import { probeLegacyToken } from "@/lib/deriv-legacy";
import { listDerivAccounts } from "@/lib/deriv-v1";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * POST /api/deriv/diagnose — why is my token rejected?
 *
 * Probes both Deriv APIs with the pasted token and reports each result
 * separately, so a 401 becomes a specific cause: missing app id, wrong token
 * type, missing scope, revoked token, or blocked egress.
 *
 * The token is used in-memory for the probe only. It is never stored, never
 * logged, and never echoed back — the response contains only Deriv's verdict.
 */
function fingerprint(token: string): string {
  if (token.length <= 8) return `${token.length} chars`;
  return `${token.slice(0, 3)}…${token.slice(-3)} (${token.length} chars)`;
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Body must be JSON" }, { status: 400 });
  }

  const payload = body as { token?: unknown; appId?: unknown };
  const token = typeof payload.token === "string" ? payload.token.trim() : "";
  // Optional: try an app id the operator supplies, without a redeploy.
  const requestedAppId = typeof payload.appId === "string" ? payload.appId.trim() : "";
  if (token.length < 10) {
    return NextResponse.json({ ok: false, error: "Paste the full API token first." }, { status: 400 });
  }

  const appId = derivAppId();
  const checks: Array<{
    api: "v1" | "legacy";
    label: string;
    ok: boolean;
    detail: string;
    accounts?: string[];
  }> = [];

  // ---- Current API: Bearer over REST -------------------------------------
  if (!appId) {
    checks.push({
      api: "v1",
      label: "Options API v1 (api.derivws.com)",
      ok: false,
      detail: DERIV_APP_ID_ERROR,
    });
  } else {
    // Try the deployment's app id, then Deriv's public one: a PAT is bound to
    // the app it was created under, so the header has to match that app.
    const candidates = Array.from(
      new Set([requestedAppId, appId, "1089"].filter((value): value is string => Boolean(value))),
    );
    for (const candidate of candidates) {
      try {
        const rows = await listDerivAccounts(token, candidate);
        checks.push({
          api: "v1",
          label: `Options API v1 · Deriv-App-ID ${candidate}${
            candidate === requestedAppId ? " (yours)" : candidate === appId ? " (deployment)" : " (public)"
          }`,
          ok: true,
          detail: `Accepted. ${rows.length} options account${rows.length === 1 ? "" : "s"} reachable.`,
          accounts: rows.map((row) => `${row.accountId} (${row.accountType}, ${row.currency} ${row.balance})`),
        });
        break;
      } catch (error) {
        checks.push({
          api: "v1",
          label: `Options API v1 · Deriv-App-ID ${candidate}${
            candidate === requestedAppId ? " (yours)" : candidate === appId ? " (deployment)" : " (public)"
          }`,
          ok: false,
          detail: explainDerivFailure(error, { transport: "rest", api: "v1", appId: candidate }),
        });
      }
    }
  }

  // ---- Legacy API: `{ authorize }` over the socket -----------------------
  try {
    const info = await probeLegacyToken(token);
    checks.push({
      api: "legacy",
      label: "Legacy WebSocket API (ws.derivws.com)",
      ok: true,
      detail: `Accepted. Authorises ${info.loginId} (${info.accountType}, ${info.currency} ${info.balance}).`,
      accounts: [`${info.loginId} (${info.accountType}, ${info.currency} ${info.balance})`],
    });
  } catch (error) {
    checks.push({
      api: "legacy",
      label: "Legacy WebSocket API (ws.derivws.com)",
      ok: false,
      detail: explainDerivFailure(error, { transport: "ws", api: "legacy", appId }),
    });
  }

  const working = checks.find((check) => check.ok);
  const verdict = working
    ? `This token works with the ${working.api === "v1" ? "Options API v1" : "legacy WebSocket API"}. Connect it and the server will use that API.`
    : "Neither Deriv API accepted this token. Read each detail below — a missing app id and a revoked token look identical to a bare 401 otherwise.";

  // Surface Deriv's raw code too; the UI shows detail only.
  const codes = checks
    .filter((check) => !check.ok)
    .map((check) => {
      const match = check.detail.match(/\b([A-Z][A-Za-z]+(?:Error|Token|Scope|Limit|Required))\b/);
      return match ? match[1] : null;
    })
    .filter((code): code is string => Boolean(code));

  return NextResponse.json({
    ok: true,
    token: fingerprint(token),
    appId: appId ?? null,
    appIdConfigured: Boolean(appId),
    checks,
    verdict,
    errorCodes: [...new Set(codes)],
    hint:
      "A PAT is a Bearer credential (with Deriv-App-ID) or a legacy WebSocket token — both are supported here. A PAT is bound to the app " +
      "it was created under, so a token made for one app id is rejected under another: that 401 usually means the app id, not the token.",
  });
}

export async function GET() {
  // Never accept a token in a query string — it would land in logs.
  return NextResponse.json(
    {
      ok: false,
      error: "POST { \"token\": \"…\" } to diagnose a token. GET is not supported so tokens never appear in URLs.",
      appIdConfigured: Boolean(derivAppId()),
    },
    { status: 405 },
  );
}

/** Keep the unused-import guard honest while sharing the error type. */
export type DiagnoseError = DerivError;
