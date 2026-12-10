import { NextResponse } from "next/server";
import {
  armLive,
  connectAccount,
  connectOAuthAccount,
  disconnectOAuth,
  ensureRuntime,
  getFeedHealth,
  getState,
  oauthStatus,
  removeAccount,
  resetSession,
  runCycle,
  selectAccount,
  startEngine,
  stopEngine,
  updateConfig,
} from "@/lib/bot";
import type { BotConfig } from "@/db/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET() {
  try {
    ensureRuntime();
    const state = await getState();
    // The console polls this, so the sign-in pill has to be correct on load —
    // not only after someone presses a button.
    const oauth = await oauthStatus().catch(() => null);
    return NextResponse.json({ ok: true, state, feed: getFeedHealth(), oauth });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read bot state";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

type ActionBody = {
  action?: string;
  token?: string;
  label?: string;
  kind?: "all" | "demo" | "real";
  accountId?: number;
  mode?: "paper" | "demo" | "live";
  armed?: boolean;
  config?: Partial<BotConfig>;
};

export async function POST(request: Request) {
  let body: ActionBody;
  try {
    body = (await request.json()) as ActionBody;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    ensureRuntime();
    const action = body.action ?? "";
    let message = "";
    switch (action) {
      case "start": {
        const result = await startEngine(body.mode);
        message = `Engine running in ${result.mode.toUpperCase()} mode`;
        break;
      }
      case "stop": {
        await stopEngine();
        message = "Engine stopped";
        break;
      }
      case "reset": {
        await resetSession();
        message = "Session reset";
        break;
      }
      case "config": {
        if (!body.config) throw new Error("Missing config payload");
        await updateConfig(body.config);
        message = "Configuration saved";
        break;
      }
      case "connect": {
        if (!body.token) throw new Error("Paste a Deriv API token first");
        const account = await connectAccount(body.token, body.label);
        message = `${account.isVirtual ? "Demo" : "Real"} account ${account.loginId} connected`;
        break;
      }
      case "connect_oauth": {
        // Primary path: no credential is pasted, the grant is already stored.
        // `kind` defaults to every account the grant reaches, because one Deriv
        // login owns a demo and a real account together and linking only the
        // demo left no route to the funded one.
        const kind = body.kind === "demo" || body.kind === "real" ? body.kind : "all";
        const linked = await connectOAuthAccount(body.label, kind);
        message =
          linked.length === 1
            ? `${linked[0].isVirtual ? "Demo" : "Real"} account ${linked[0].loginId} connected via OAuth`
            : `${linked.length} accounts connected via OAuth: ${linked
                .map((a) => `${a.loginId} (${a.isVirtual ? "demo" : "real"})`)
                .join(", ")}`;
        break;
      }
      case "oauth_status": {
        const status = await oauthStatus();
        message = status.status === "ready" ? "Deriv authorisation is active" : (status.message ?? "Not authorised");
        return NextResponse.json({ ok: true, message, oauth: status, state: await getState() });
      }
      case "disconnect_oauth": {
        const removed = await disconnectOAuth();
        message = `Deriv authorisation removed${removed ? ` · ${removed} account(s) disconnected` : ""}`;
        break;
      }
      case "disconnect": {
        if (!body.accountId) throw new Error("Missing account id");
        await removeAccount(body.accountId);
        message = "Account disconnected";
        break;
      }
      case "select_account": {
        if (!body.accountId) throw new Error("Missing account id");
        const row = await selectAccount(body.accountId);
        message = `Active account: ${row.loginId}`;
        break;
      }
      case "arm_live": {
        await armLive(Boolean(body.armed));
        message = body.armed ? "Live trading armed" : "Live trading disarmed";
        break;
      }
      case "cycle": {
        const result = await runCycle("manual");
        message = result.signalId ? `Cycled — signal ${result.signalId}` : "Cycled — no qualified entry";
        break;
      }
      default:
        throw new Error(`Unknown action: ${action}`);
    }
    const state = await getState();
    const oauth = await oauthStatus().catch(() => null);
    return NextResponse.json({ ok: true, message, state, oauth });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Action failed";
    try {
      const state = await getState();
      return NextResponse.json({ ok: false, error: message, state }, { status: 400 });
    } catch {
      return NextResponse.json({ ok: false, error: message }, { status: 400 });
    }
  }
}
