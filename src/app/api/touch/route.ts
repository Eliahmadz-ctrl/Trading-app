import { NextResponse } from "next/server";
import {
  estimateVolatility,
  touchProbability,
  requiredVolatilityMultiple,
  barrierDistanceAtBreakEven,
} from "@/lib/touch";
import { fetchDerivTicks, fetchContractsFor, fetchProposal } from "@/lib/deriv-trading";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/touch — Touch / No Touch analysis, priced.
 *
 * This endpoint deliberately does NOT output a direction. Touch/No Touch settles
 * on whether a barrier is reached, which is a volatility question (how far price
 * travels) rather than a directional one (which way it ends up). Reporting a
 * "Rise" or "Fall" bias here would be answering a question the contract does not
 * ask.
 *
 * What it reports instead is the only thing that decides these contracts:
 *
 *   - measured volatility, from real ticks
 *   - the modelled touch probability at a ladder of barrier distances
 *   - the probability Deriv's own quote implies, recovered from the payout
 *   - the gap between the two, and what volatility multiple would be needed
 *     to close it
 *
 * The gap is the analysis. When Deriv's implied probability is above the model's,
 * the market is charging more than the model thinks the bet is worth.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const symbol = (url.searchParams.get("symbol") ?? "R_100").trim();
  const horizon = Math.min(3600, Math.max(10, Number(url.searchParams.get("horizon") ?? 300) || 300));
  const stake = Math.min(100, Math.max(0.35, Number(url.searchParams.get("stake") ?? 1) || 1));

  // ---- real ticks -------------------------------------------------
  let ticks: Array<{ epoch: number; quote: number }> = [];
  let feedError: string | null = null;
  try {
    ticks = await fetchDerivTicks(symbol, 300);
  } catch (error) {
    feedError = error instanceof Error ? error.message : "Tick feed unavailable";
  }

  const vol = estimateVolatility(ticks);
  const spot = ticks.length > 0 ? ticks[ticks.length - 1].quote : null;

  if (!vol || spot === null) {
    return NextResponse.json(
      {
        ok: false,
        symbol,
        feedError: feedError ?? "Not enough ticks to estimate volatility",
        tickCount: ticks.length,
        note:
          "Touch analysis needs at least 31 real ticks to measure volatility. Without that, any " +
          "probability would be invented rather than estimated, so none is reported.",
      },
      { status: 200 },
    );
  }

  // ---- what barriers does Deriv actually offer? -------------------
  let ladder: Array<{ barrier: string | null; barriers: string[]; longcode: string }> = [];
  let ladderError: string | null = null;
  try {
    ladder = await fetchContractsFor({ symbol, contractType: "ONETOUCH" });
  } catch (error) {
    ladderError = error instanceof Error ? error.message : "Could not list contracts";
  }

  // ---- model probability across a distance ladder -----------------
  const distances = [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2];
  const modelLadder = distances.map((pctMove) => {
    const ratio = pctMove / 100;
    const p = touchProbability(ratio, vol.perSecond, horizon);
    return {
      movePct: pctMove,
      barrierPrice: Number((spot * (1 + ratio)).toFixed(5)),
      touchProbability: p,
      noTouchProbability: p === null ? null : 1 - p,
    };
  });

  // ---- live quotes at a representative barrier --------------------
  // Deriv's one-touch barriers are expressed as an absolute level in the proposal.
  const probeRatio = 0.001; // 0.1% away
  const probeBarrier = Number((spot * (1 + probeRatio)).toFixed(5));

  // Deriv durations for these contracts are minute-based; 5 minutes is the
  // smallest common horizon and matches the ladder's default.
  const probeMinutes = Math.max(1, Math.round(horizon / 60));

  let quotes: Array<{
    mode: "touch" | "notouch";
    contractType: string;
    quoted: boolean;
    payout: number | null;
    breakEven: number | null;
    impliedProbability: number | null;
    modelledProbability: number | null;
    gap: number | null;
    requiredVolMultiple: number | null;
    error: string | null;
  }> = [];

  {
    for (const [mode, contractType] of [["touch", "ONETOUCH"], ["notouch", "NOTOUCH"]] as const) {
      const modelled = mode === "touch"
        ? touchProbability(probeRatio, vol.perSecond, horizon)
        : 1 - (touchProbability(probeRatio, vol.perSecond, horizon) ?? 0);

      let quote = null;
      let quoteError: string | null = null;
      try {
        quote = await fetchProposal({
          symbol,
          contractType,
          stake,
          duration: probeMinutes,
          durationUnit: "m",
          barrier: probeBarrier,
        });
        if (!quote) quoteError = "Deriv did not quote this barrier";
      } catch (error) {
        quoteError = error instanceof Error ? error.message : "Quote failed";
      }

      // A binary quote at stake S paying P implies the market's probability:
      //   payout total P = S / q  =>  q = S / P
      // After the house margin this is an over-estimate of q, which is the point:
      // we want to see how much the venue charges above the model.
      const implied = quote ? stake / quote.payoutAmount : null;
      const breakEven = quote ? 1 / (1 + quote.payout) : null;

      quotes.push({
        mode,
        contractType,
        quoted: quote !== null,
        payout: quote?.payout ?? null,
        breakEven,
        impliedProbability: implied,
        modelledProbability: modelled,
        gap: implied !== null && modelled !== null ? implied - modelled : null,
        requiredVolMultiple: breakEven !== null
          ? requiredVolatilityMultiple(mode, probeRatio, vol.perSecond, horizon, breakEven)
          : null,
        error: quoteError,
      });
    }
  }

  // ---- the barrier distance each side needs to break even ---------
  const breakEvenRef = quotes[0]?.breakEven ?? quotes[1]?.breakEven ?? null;
  const breakEvenBarrier = breakEvenRef === null
    ? null
    : {
        breakEven: breakEvenRef,
        toBreakEvenAtDistance: {
          touch: barrierDistanceAtBreakEven("touch", vol.perSecond, horizon, breakEvenRef),
          notouch: barrierDistanceAtBreakEven("notouch", vol.perSecond, horizon, breakEvenRef),
        },
      };

  return NextResponse.json({
    ok: true,
    symbol,
    spot,
    horizonSeconds: horizon,
    tickCount: ticks.length,
    volatility: {
      perTickPct: vol.perTick * 100,
      perSecond: vol.perSecond,
      perSecondPct: vol.perSecond * 100,
      samples: vol.samples,
      tickSeconds: vol.tickSeconds,
      driftPerTick: vol.drift,
      meanAbsPct: vol.meanAbs * 100,
    },
    model: {
      method: "reflection principle: P(touch) = 2 * (1 - Phi(d / (sigma * sqrt(T))))",
      assumption:
        "Continuous monitoring of a driftless random walk with constant volatility. Real ticks are " +
        "discrete and volatility varies, so the touch figure is slightly optimistic for a buyer.",
      ladder: modelLadder,
    },
    availableContracts: ladder.slice(0, 20),
    probeBarrier,
    probeDistancePct: probeRatio * 100,
    probeMinutes,
    ladderError,
    quotes,
    breakEvenBarrier,
    directionNote:
      "No direction is reported because Touch/No Touch does not ask one. The outcome depends on whether " +
      "price travels far enough, which is a volatility question. A directional bias would change where " +
      "price ends up, not how far it wanders on the way.",
    feedError,
    generatedAt: new Date().toISOString(),
  });
}
