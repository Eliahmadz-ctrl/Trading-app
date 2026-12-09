import { NextResponse } from "next/server";
import { runTouchCycle } from "@/lib/touch-bot";
import { db } from "@/db";
import { accounts } from "@/db/schema";
import { eq } from "drizzle-orm";
import { decryptToken } from "@/lib/crypto";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * GET  /api/touch/bot  — quote, decide, and report. Never places an order.
 * POST /api/touch/bot  — the same cycle, with `execute: true` to place one.
 *
 * Execution defaults to off in both directions. At dtrader's quoted Touch payout
 * ($1 -> $1.20) break-even is 83.3%, so a bot here is only ever buying a very
 * specific kind of bet. Making that reachable by a GET would be careless.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const symbol = (url.searchParams.get("symbol") ?? "R_100").trim();
  const stake = Math.min(100, Math.max(0.35, Number(url.searchParams.get("stake") ?? 1) || 1));
  const minutes = Math.min(60, Math.max(1, Number(url.searchParams.get("minutes") ?? 2) || 2));
  const minClearance = Number(url.searchParams.get("minClearance") ?? 0.03);

  const result = await runTouchCycle({
    symbol,
    stake,
    durationMinutes: minutes,
    dryRun: true,
    config: Number.isFinite(minClearance) ? { minClearance } : undefined,
  });

  return NextResponse.json({ ...result, mode: "dry-run", generatedAt: new Date().toISOString() });
}

export async function POST(request: Request) {
  let body: {
    symbol?: string;
    stake?: number;
    minutes?: number;
    execute?: boolean;
    accountId?: number;
    minClearance?: number;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: "Expected a JSON body" }, { status: 400 });
  }

  const symbol = (body.symbol ?? "R_100").trim();
  const stake = Math.min(100, Math.max(0.35, Number(body.stake ?? 1) || 1));
  const minutes = Math.min(60, Math.max(1, Number(body.minutes ?? 2) || 2));
  const execute = body.execute === true;

  // A funded cycle needs an account. Resolve it explicitly rather than guessing:
  // placing a real order against whichever account happened to be active is the
  // kind of convenience that ends up costing someone money.
  let account: { token: string; loginId: string; appId?: string | null; currency: string } | null = null;
  if (execute) {
    if (typeof body.accountId !== "number") {
      return NextResponse.json(
        { ok: false, error: "execute:true requires an explicit accountId. Refusing to choose an account for you." },
        { status: 400 },
      );
    }
    const [row] = await db.select().from(accounts).where(eq(accounts.id, body.accountId)).limit(1);
    if (!row) return NextResponse.json({ ok: false, error: "No such account" }, { status: 404 });
    if (row.status !== "connected") {
      return NextResponse.json(
        { ok: false, error: `Account is ${row.status}, not connected — refusing to place an order` },
        { status: 409 },
      );
    }
    account = {
      token: decryptToken(row.token),
      loginId: row.loginId,
      appId: row.appId,
      currency: row.currency,
    };
  }

  const result = await runTouchCycle({
    symbol,
    stake,
    durationMinutes: minutes,
    dryRun: !execute,
    config: Number.isFinite(body.minClearance) ? { minClearance: body.minClearance } : undefined,
    account,
  });

  return NextResponse.json({
    ...result,
    mode: execute ? "execute" : "dry-run",
    generatedAt: new Date().toISOString(),
  });
}
