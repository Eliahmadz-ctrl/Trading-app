import { NextResponse } from "next/server";
import { CONTRACTS, trueProbability, expectedValue, houseEdge, breakEvenFor } from "@/lib/contracts";
import type { ContractCode, ContractSpec } from "@/lib/contracts";
import { fetchProposal } from "@/lib/deriv-trading";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/contracts — the options catalogue with live quotes and measured EV.
 *
 * For every contract whose true probability is known in closed form, this asks
 * Deriv for a real proposal and compares what it pays against the odds:
 *
 *     EV = p * payout - (1 - p)
 *
 * When EV is negative, the size of the defect is the broker's margin, and it is
 * visible here rather than described in prose.
 *
 * Contracts whose outcome depends on the whole path (touch, range, accumulators,
 * lookbacks, vanilla options) are listed but NOT priced: they need a volatility
 * model, and inventing a probability for them would be the exact error this
 * endpoint exists to expose.
 */
type Row = {
  code: ContractCode;
  name: string;
  family: string;
  kind: string;
  rule: string;
  assessment: string;
  probability: number | null;
  breakEven: number | null;
  payout: number | null;
  expectedValue: number | null;
  houseEdge: number | null;
  quoted: boolean;
  quoteError: string | null;
};

type Plan = { barrier: string | number | null; duration: number; unit: string; label: string };

/** Contract/barrier combinations worth quoting, per contract family. */
function quotePlans(code: ContractCode): Plan[] {
  const ticks = (barrier: string | number | null = null, duration = 5): Plan => ({
    barrier,
    duration,
    unit: "t",
    label: `${duration} ticks`,
  });

  switch (code) {
    case "DIGITOVER":
      // The levels people actually trade, plus the exact coin flip.
      return [0, 2, 4].map((barrier) => ({ barrier, duration: 1, unit: "t", label: `Over ${barrier}` }));
    case "DIGITUNDER":
      return [5, 7, 9].map((barrier) => ({ barrier, duration: 1, unit: "t", label: `Under ${barrier}` }));
    case "DIGITMATCH":
      return [{ barrier: 5, duration: 1, unit: "t", label: "Match 5" }];
    case "DIGITDIFF":
      return [{ barrier: 5, duration: 1, unit: "t", label: "Differs 5" }];
    case "DIGITEVEN":
    case "DIGITODD":
      return [{ barrier: null, duration: 1, unit: "t", label: "1 tick" }];
    case "RUNHIGH":
    case "RUNLOW":
      return [ticks(null, 3)];
    case "CALL":
    case "PUT":
    case "CALLE":
    case "PUTE":
      return [ticks(), ticks(null, 10)];
    case "TICKHIGH":
    case "TICKLOW":
      return [{ barrier: 1, duration: 5, unit: "t", label: "tick 1 of 5" }];
    default:
      return [];
  }
}

function baseRow(spec: ContractSpec, reason: string | null): Row {
  return {
    code: spec.code,
    name: spec.name,
    family: spec.family,
    kind: spec.kind,
    rule: spec.rule,
    assessment: spec.assessment,
    probability: null,
    breakEven: null,
    payout: null,
    expectedValue: null,
    houseEdge: null,
    quoted: false,
    quoteError: reason,
  };
}

/**
 * Price a single contract across its candidate levels, keeping the least-bad
 * level so the catalogue shows the strongest option available rather than an
 * arbitrary one. Never throws: a failed quote yields an unpriced row.
 */
async function priceOne(spec: ContractSpec, symbol: string, stake: number): Promise<Row> {
  const plans = quotePlans(spec.code);
  if (plans.length === 0) {
    // Path-dependent or variable: listed, honestly unpriced.
    return baseRow(spec, null);
  }

  let best: Row | null = null;

  for (const plan of plans) {
    const barrierNumber = plan.barrier === null ? undefined : Number(plan.barrier);
    const p = trueProbability(spec.code, { barrier: barrierNumber, ticks: plan.duration });
    if (p === null) continue;

    let quote = null;
    try {
      quote = await fetchProposal({
        symbol,
        contractType: spec.code,
        stake,
        duration: plan.duration,
        durationUnit: plan.unit,
        barrier: plan.barrier,
      });
    } catch {
      quote = null;
    }

    const row: Row = {
      ...baseRow(spec, quote ? null : `Deriv did not quote ${plan.label}`),
      probability: p,
      breakEven: breakEvenFor(quote?.payout ?? 0),
      quoted: quote !== null,
    };

    if (quote) {
      row.payout = quote.payout;
      row.expectedValue = expectedValue(p, quote.payout);
      row.houseEdge = houseEdge(p, quote.payout);
    }

    if (!best || (row.expectedValue ?? -Infinity) > (best.expectedValue ?? -Infinity)) best = row;
  }

  return best ?? baseRow(spec, "No quotable level for this contract");
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const symbol = (url.searchParams.get("symbol") ?? "R_100").trim();
  const stake = Math.min(100, Math.max(0.35, Number(url.searchParams.get("stake") ?? 1) || 1));

  // Bounded concurrency. One socket per contract at once opened dozens of
  // simultaneous connections; when the network refused them the whole endpoint
  // died. A quote is best-effort and must never fail the catalogue.
  const queue = [...CONTRACTS];
  const rows: Row[] = [];
  const workers = Array.from({ length: 4 }, async () => {
    for (;;) {
      const spec = queue.shift();
      if (!spec) return;
      let row: Row;
      try {
        row = await priceOne(spec, symbol, stake);
      } catch {
        row = baseRow(spec, "Could not quote this contract from here");
      }
      rows.push(row);
    }
  });
  await Promise.all(workers);

  // Sort by measured expectancy, best first; unpriced contracts go last.
  rows.sort((a, b) => {
    if (a.expectedValue === null && b.expectedValue === null) return a.name.localeCompare(b.name);
    if (a.expectedValue === null) return 1;
    if (b.expectedValue === null) return -1;
    return b.expectedValue - a.expectedValue;
  });

  const priced = rows.filter((row) => row.expectedValue !== null);
  const positive = priced.filter((row) => (row.expectedValue as number) > 0);

  return NextResponse.json({
    ok: true,
    symbol,
    stake,
    pricedCount: priced.length,
    unpricedCount: rows.length - priced.length,
    positiveCount: positive.length,
    best: priced[0] ?? null,
    note:
      "EV = p x payout - (1 - p), where p is the contract's true win probability and payout the profit " +
      "rate Deriv actually quoted. 'unpriced' contracts depend on the whole price path and require a " +
      "volatility model; no probability is invented for them.",
    contracts: rows,
    generatedAt: new Date().toISOString(),
  });
}
