import { NextResponse } from "next/server";
import { getState } from "@/lib/bot";
import { MIN_EVIDENCE_SAMPLE } from "@/lib/expectancy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/ledger — measured expectancy per (symbol, contract, duration).
 *
 * Public on purpose. A strategy's evidence should be checkable by anyone,
 * including the person deciding whether to fund it. Every bucket carries the
 * observed win rate, the realised payout, the break-even rate implied by that
 * payout, and a 95% Wilson interval, so a reader can see how much of the result
 * is signal and how much is sample size.
 */
export async function GET() {
  try {
    const state = await getState();
    const proven = state.ledger.filter((bucket) => bucket.verdict === "edge");
    return NextResponse.json({
      ok: true,
      minimumSample: MIN_EVIDENCE_SAMPLE,
      // Headline: is there any bucket whose worst plausible case still wins?
      hasProvenEdge: proven.length > 0,
      buckets: state.ledger,
      explanation:
        "Break-even win rate = 1 / (1 + payout). A bucket shows edge only when the " +
        "lower bound of its 95% Wilson interval exceeds that threshold with at least " +
        `${MIN_EVIDENCE_SAMPLE} settled trades. Anything else is noise, not edge.`,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not build the ledger";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
