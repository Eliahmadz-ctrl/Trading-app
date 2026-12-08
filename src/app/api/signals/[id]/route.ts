import { NextResponse } from "next/server";
import { getSignalByPublicId } from "@/lib/bot";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  try {
    const signal = await getSignalByPublicId(id.toUpperCase());
    if (!signal) return NextResponse.json({ ok: false, error: "Signal not found" }, { status: 404 });
    return NextResponse.json({ ok: true, signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load the signal";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
