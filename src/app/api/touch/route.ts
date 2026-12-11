import { NextResponse } from "next/server";
import {
  estimateDrift,
  estimateVolatility,
  touchProbability,
  touchProbabilityToward,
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
  //
  // Reported for BOTH sides of spot, because they are no longer the same number.
  // The bot trades on the drifted probability, and this endpoint used to publish
  // the driftless one — so the analysis page showed 87.8% for a barrier the desk
  // was pricing at 91.8%, with nothing on screen to explain the gap. The drift
  // figure and its significance are published alongside so the divergence is
  // attributable rather than mysterious.
  const drift = estimateDrift(vol);
  const distances = [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2];
  const modelLadder = distances.map((pctMove) => {
    const ratio = pctMove / 100;
    const above = touchProbabilityToward(ratio, vol.perSecond, horizon, drift.perSecond, 1);
    const below = touchProbabilityToward(ratio, vol.perSecond, horizon, drift.perSecond, -1);
    const driftless = touchProbability(ratio, vol.perSecond, horizon);
    return {
      movePct: pctMove,
      barrierPrice: Number((spot * (1 + ratio)).toFixed(5)),
      // The path the bot trades: a barrier above spot in a rising market, below
      // in a falling one. Kept as the headline figure for compatibility.
      touchProbability: above,
      noTouchProbability: above === null ? null : 1 - above,
      aboveSpot: { touchProbability: above, noTouchProbability: above === null ? null : 1 - above },
      belowSpot: { touchProbability: below, noTouchProbability: below === null ? null : 1 - below },
      driftless,
    };
  });

  // ---- live quotes at a representative barrier --------------------
  // Deriv's one-touch barriers are expressed as an absolute level in the proposal.
  const probeRatio = 0.001; // 0.1% away
  // Deriv rejects barriers quoted finer than the symbol's own tick precision, so
  // derive the precision from the observed prices rather than assuming 5 places.
  // A 2-decimal index with a 5-decimal barrier is a validation error, not a quote.
  const decimals = (() => {
    for (const tick of [...ticks].reverse()) {
      const text = String(tick.quote);
      const dot = text.indexOf(".");
      if (dot >= 0) return Math.min(5, text.length - dot - 1);
    }
    return 2;
  })();
  const roundBarrier = (value: number) => Number(value.toFixed(decimals));
  const probeBarrier = roundBarrier(spot * (1 + probeRatio));

  // Deriv durations for these contracts are minute-based; 5 minutes is the
  // smallest common horizon and matches the ladder's default.
  const probeMinutes = Math.max(1, Math.round(horizon / 60));

  let quotes: Array<{
    mode: "touch" | "notouch";
    contractType: string;
    quoted: boolean;
    payout: number | null;
    breakEven: number | null;
    barrier: number | null;
    distancePct: number | null;
    impliedProbability: number | null;
    modelledProbability: number | null;
    gap: number | null;
    requiredVolMultiple: number | null;
    error: string | null;
  }> = [];

  {
    for (const [mode, contractType] of [["touch", "ONETOUCH"], ["notouch", "NOTOUCH"]] as const) {
      // Placeholder; recomputed below once we know which barrier was quoted.
      let modelled = mode === "touch"
        ? touchProbability(probeRatio, vol.perSecond, horizon)
        : 1 - (touchProbability(probeRatio, vol.perSecond, horizon) ?? 0);

      // Try the computed barrier first, then whatever levels Deriv itself
      // publishes. Deriv constrains touch barriers to a discrete set, so the
      // computed level is frequently not one of them — that is a fact about the
      // venue, not a failure, and the offered level is the one worth pricing.
      const offered = ladder
        .flatMap((row) => row.barriers)
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
        .slice(0, 3);
      const candidates = [...new Set([probeBarrier, ...offered])];

      let quote = null;
      let quoteError: string | null = null;
      let quotedBarrier: number | null = null;
      for (const candidate of candidates) {
        try {
          const attempt = await fetchProposal({
            symbol,
            contractType,
            stake,
            duration: probeMinutes,
            durationUnit: "m",
            barrier: candidate,
          });
          if (attempt) {
            quote = attempt;
            quotedBarrier = candidate;
            break;
          }
        } catch (error) {
          quoteError = error instanceof Error ? error.message : "Quote failed";
        }
      }
      if (!quote) {
        quoteError = quoteError ?? `Deriv quoted none of ${candidates.length} candidate barrier(s)`;
      }

      // Recompute against the barrier that was actually priced: the model figure
      // is meaningless if it describes a different level from the quote.
      if (quotedBarrier !== null) {
        const actualRatio = Math.abs(quotedBarrier - spot) / spot;
        const pTouch = touchProbability(actualRatio, vol.perSecond, horizon);
        modelled = pTouch === null ? null : mode === "touch" ? pTouch : 1 - pTouch;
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
        barrier: quotedBarrier,
        distancePct: quotedBarrier === null ? null : (Math.abs(quotedBarrier - spot) / spot) * 100,
        requiredVolMultiple: breakEven !== null && quotedBarrier !== null
          ? requiredVolatilityMultiple(mode, Math.abs(quotedBarrier - spot) / spot, vol.perSecond, horizon, breakEven)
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
    drift: {
      perSecond: drift.perSecond,
      rawPerSecond: drift.rawPerSecond,
      significance: drift.significance,
      /** Over `horizonSeconds`, as a percentage of spot. */
      overHorizonPct: drift.perSecond * horizon * 100,
      note:
        Math.abs(drift.significance) >= 2
          ? "A trend is being measured and the probability model uses it: barriers the drift is moving toward are priced higher than the mirror barrier."
          : "The measured drift is not distinguishable from noise, so the model is driftless and both sides of spot are priced the same.",
    },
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
      // The method string has to describe the maths actually used. It said
      // "driftless" while the ladder was trading a drifted probability, which is
      // the same class of defect as a refusal naming the wrong filter: a confident
      // statement about a model that is not the one running.
      method:
        "drifted first-passage: P(hit a) = Phi((mu*T - a)/(sigma*sqrt(T))) + " +
        "exp(2*mu*a/sigma^2) * Phi((-a - mu*T)/(sigma*sqrt(T))), which reduces to the " +
        "reflection principle 2*(1 - Phi(a/(sigma*sqrt(T)))) when mu = 0",
      assumption:
        "Continuous monitoring of a random walk with constant volatility and a constant drift. The " +
        "drift is shrunk toward zero by its own significance, so it only enters the model when the " +
        "sample supports it. Real ticks are discrete, so the touch figure stays optimistic for a buyer. " +
        "Probabilities are reported per side: the barrier above spot and the mirror barrier below it are " +
        "only equal when the drift is zero.",
      ladder: modelLadder,
    },
    availableContracts: ladder.slice(0, 20),
    probeBarrier,
    probeDistancePct: probeRatio * 100,
    probeMinutes,
    barrierDecimals: decimals,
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
