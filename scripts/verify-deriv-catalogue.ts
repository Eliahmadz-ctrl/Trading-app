// Verifies the Deriv instrument catalogue and the exact proposal parameters.
// Run: npx tsx scripts/verify-deriv-catalogue.ts
//
// Two things are being asserted here:
//   1. the desk knows every synthetic instrument it claims to trade, and can be
//      re-pointed at Deriv's own list without losing the cadence it shipped with;
//   2. the `proposal` payload matches Deriv's `proposal_request.schema.json`,
//      which declares additionalProperties: false — one stray key and the whole
//      request is refused by the gateway.

import {
  MARKETS, SYMBOLS, setInstruments, tickSecondsFor, displayNameFor, type MarketMeta,
} from "../src/lib/analysis";
import {
  buildProposal, contractRequirements, isContractType, CONTRACT_TYPES, ProposalError,
  DURATION_UNITS, durationLimits, isDurationUnit,
} from "../src/lib/deriv-proposal";
import { CONTRACTS, CONTRACTS_BY_CODE } from "../src/lib/contracts";
import {
  isSynthetic, shortLabel, discoverSynthetics, discoverContractsFor,
} from "../src/lib/symbols";

let pass = 0, fail = 0;
function check(label: string, got: unknown, want: unknown, tol = 0) {
  const ok = typeof got === "number" && typeof want === "number"
    ? Math.abs(got - want) <= tol
    : JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log("PASS", label, "->", got); }
  else { fail++; console.log("FAIL", label, "got", got, "want", want); }
}
function ok(label: string, condition: boolean, detail = "") {
  if (condition) { pass++; console.log("PASS", label); }
  else { fail++; console.log("FAIL", label, detail); }
}

// ===========================================================================
// 1. Instrument catalogue
// ===========================================================================
console.log("\n--- instruments ---");

// The ten symbols the desk launched with must still be there, unchanged: the
// Rise/Fall horizon depends on their documented cadence.
const LAUNCHED: Array<[string, number]> = [
  ["R_10", 2], ["R_25", 2], ["R_50", 2], ["R_75", 2], ["R_100", 2],
  ["1HZ10V", 1], ["1HZ25V", 1], ["1HZ50V", 1], ["1HZ75V", 1], ["1HZ100V", 1],
];
for (const [symbol, tickSeconds] of LAUNCHED) {
  ok(`launched symbol present: ${symbol}`, Object.hasOwn(MARKETS, symbol));
  check(`cadence preserved: ${symbol}`, tickSecondsFor(symbol), tickSeconds);
}

ok("catalogue covers many synthetics", SYMBOLS.length >= 20, String(SYMBOLS.length));
check("SYMBOLS mirrors MARKETS", JSON.stringify(SYMBOLS), JSON.stringify(Object.keys(MARKETS)));
check("no duplicate symbols", new Set(SYMBOLS).size, SYMBOLS.length);
check("every entry has a name and short label",
  Object.values(MARKETS).every((m) => m.name.length > 0 && m.short.length > 0), true);
check("every entry is tagged bundled at rest",
  Object.values(MARKETS).every((m) => m.source === "bundled"), true);

// Range Break symbols are named in Deriv's own proposal schema, so they are
// part of the defensible set rather than a guess.
check("RDBULL present", Object.hasOwn(MARKETS, "RDBULL"), true);
check("RDBEAR present", Object.hasOwn(MARKETS, "RDBEAR"), true);

// A brand-new symbol must fall back to the measured tape cadence, not a
// silent 2-second assumption — active_symbols does not report tick spacing.
const meta = MARKETS.R_100;
check("tickSecondsFor prefers measured tape for live symbols",
  tickSecondsFor("NEWLY_DISCOVERED", 0.5), 0.5);
check("tickSecondsFor ignores measured tape for bundled symbols",
  tickSecondsFor("R_100", 0.5), 2);
check("tickSecondsFor defaults to 2 when nothing is known",
  tickSecondsFor("NEVER_SEEN"), 2);

// setInstruments must keep the array identity callers hold on to.
const symbolsRef = SYMBOLS;
const marketsRef = MARKETS;
const shippedCatalogue: Record<string, MarketMeta> = Object.fromEntries(
  Object.entries(MARKETS).map(([symbol, value]) => [symbol, { ...value }]),
);
const fixture: Record<string, MarketMeta> = {
  R_100: { name: "Volatility 100 Index", short: "V100", tickSeconds: 2, source: "live" },
  FAKE9: { name: "Fixture Index", short: "Fixture", tickSeconds: 1, source: "live" },
};
const beforeCount = SYMBOLS.length;
setInstruments(fixture);
check("setInstruments swaps the set", JSON.stringify([...SYMBOLS].sort()), JSON.stringify(["FAKE9", "R_100"]));
check("setInstruments keeps SYMBOLS identity", SYMBOLS === symbolsRef, true);
check("setInstruments keeps MARKETS identity", MARKETS === marketsRef, true);
check("setInstruments preserves bundled cadence for a known symbol",
  tickSecondsFor("R_100"), 2);
check("setInstruments drops symbols Deriv no longer lists", beforeCount > 2, true);
check("displayNameFor uses the discovered name", displayNameFor("FAKE9"), "Fixture Index");

// Put the shipped catalogue back before the remaining assertions run.
setInstruments(shippedCatalogue);
check("catalogue restored after the fixture", SYMBOLS.length, beforeCount);

// --- isSynthetic / shortLabel -------------------------------------------
check("synthetic market recognised", isSynthetic({ market: "synthetic_indices", submarket: "major_synthetic_indices" }), true);
check("forex rejected", isSynthetic({ market: "forex", submarket: "major_pairs" }), false);
check("crypto rejected", isSynthetic({ market: "crypto", submarket: "crypto_main" }), false);
check("shortLabel drops Index", shortLabel("Crash 300 Index", "CRASH300N"), "Crash 300");
check("shortLabel abbreviates Volatility", shortLabel("Volatility 100 (1s) Index", "1HZ100V"), "V100 (1s)");
check("shortLabel falls back to symbol", shortLabel("", "STEPSPD"), "STEPSPD");

// ===========================================================================
// 2. Proposal parameters
// ===========================================================================
console.log("\n--- proposal parameters ---");

// Exactly the keys Deriv's proposal_request schema declares. additionalProperties
// is false, so anything outside this set is rejected outright.
const SCHEMA_KEYS = new Set([
  "proposal", "amount", "barrier", "barrier2", "basis", "cancellation",
  "contract_type", "currency", "date_expiry", "duration", "duration_unit",
  "growth_rate", "limit_order", "multiplier", "payout_per_point",
  "selected_tick", "subscribe", "underlying_symbol", "passthrough", "req_id",
]);
function assertSchemaKeys(label: string, payload: Record<string, unknown>) {
  const stray = Object.keys(payload).filter((key) => !SCHEMA_KEYS.has(key));
  ok(`${label}: no keys outside the schema`, stray.length === 0, `stray: ${stray.join(", ")}`);
}

// --- plain Rise/Fall, the shape the engine actually sends ------------------
const rise = buildProposal({
  contractType: "CALL", underlyingSymbol: "R_100", amount: 1,
  duration: 5, durationUnit: "t",
});
assertSchemaKeys("Rise/Fall", rise);
check("Rise/Fall exact payload", rise, {
  proposal: 1, contract_type: "CALL", currency: "USD", underlying_symbol: "R_100",
  basis: "stake", amount: 1, duration: 5, duration_unit: "t",
});
check("basis is the only supported value", rise.basis, "stake");

// --- open-ended contracts have no expiry at all ---------------------------
for (const type of ["MULTUP", "MULTDOWN", "ACCU"]) {
  const payload = buildProposal({
    contractType: type, underlyingSymbol: "R_100", amount: 10,
    ...(type === "ACCU" ? { growthRate: 1 } : {}),
    ...(type !== "ACCU" ? { multiplier: 100 } : {}),
    duration: 5, durationUnit: "t",
  });
  assertSchemaKeys(type, payload);
  ok(`${type} sends no duration`, !("duration" in payload) && !("duration_unit" in payload));
  ok(`${type} sends no date_expiry`, !("date_expiry" in payload));
}

// --- every expiring type needs a duration ---------------------------------
const expiringTypes = CONTRACT_TYPES.filter((type) => !contractRequirements(type).openEnded);
ok("there are expiring contract types", expiringTypes.length > 25, String(expiringTypes.length));
let missingDurationRejected = 0;
for (const type of expiringTypes) {
  const needs = contractRequirements(type);
  try {
    buildProposal({
      contractType: type, underlyingSymbol: "R_100",
      ...(needs.barrier ? { barrier: "0.001" } : {}),
      ...(needs.barrier2 ? { barrier2: "-0.001" } : {}),
      ...(needs.selectedTick ? { selectedTick: 3 } : {}),
    });
  } catch (error) {
    if (error instanceof ProposalError && /duration|date_expiry/.test(error.message)) {
      missingDurationRejected += 1;
    }
  }
}
check("every expiring type rejects a missing duration",
  missingDurationRejected, expiringTypes.length);

// --- barriers -------------------------------------------------------------
ok("barrier required by HIGHER",
  (() => { try { buildProposal({ contractType: "HIGHER", underlyingSymbol: "R_100", duration: 5, durationUnit: "t" }); return false; } catch { return true; } })());
ok("barrier required by ONETOUCH",
  (() => { try { buildProposal({ contractType: "ONETOUCH", underlyingSymbol: "R_100", duration: 5, durationUnit: "t" }); return false; } catch { return true; } })());
ok("barrier NOT required by CALL",
  (() => { try { buildProposal({ contractType: "CALL", underlyingSymbol: "R_100", duration: 5, durationUnit: "t" }); return true; } catch { return false; } })());
ok("barrier NOT required by DIGITEVEN",
  (() => { try { buildProposal({ contractType: "DIGITEVEN", underlyingSymbol: "R_100", duration: 5, durationUnit: "t" }); return true; } catch { return false; } })());

const higher = buildProposal({
  contractType: "HIGHER", underlyingSymbol: "R_100", barrier: 1601.5, duration: 5, durationUnit: "t",
});
assertSchemaKeys("HIGHER", higher);
check("HIGHER carries a decimal-string barrier", higher.barrier, "1601.5");

const expiryRange = buildProposal({
  contractType: "EXPIRYRANGE", underlyingSymbol: "R_100",
  barrier: 1601, barrier2: 1599, duration: 5, durationUnit: "t",
});
assertSchemaKeys("EXPIRYRANGE", expiryRange);
check("two-barrier contract carries both", [expiryRange.barrier, expiryRange.barrier2], ["1601", "1599"]);
ok("second barrier required by EXPIRYRANGE",
  (() => { try { buildProposal({ contractType: "EXPIRYRANGE", underlyingSymbol: "R_100", barrier: 1601, duration: 5, durationUnit: "t" }); return false; } catch { return true; } })());

// A tiny barrier must not be emitted in scientific notation: String(1e-7) is
// "1e-7", which fails Deriv's ^[+-]?[0-9]+\.?[0-9]*$ pattern.
const tiny = buildProposal({
  contractType: "ONETOUCH", underlyingSymbol: "R_100", barrier: 1e-7, duration: 5, durationUnit: "t",
});
check("tiny barrier is plain decimal", tiny.barrier, "0.0000001");
ok("tiny barrier matches Deriv's pattern",
  /^(?=.{1,20}$)[+-]?[0-9]+\.?[0-9]*$/.test(String(tiny.barrier)));
ok("a non-numeric barrier is refused",
  (() => { try { buildProposal({ contractType: "ONETOUCH", underlyingSymbol: "R_100", barrier: "abc", duration: 5, durationUnit: "t" }); return false; } catch { return true; } })());

// --- per-type requirements ------------------------------------------------
const accu = buildProposal({
  contractType: "ACCU", underlyingSymbol: "R_100", amount: 10, growthRate: 1, barrier: -0.3,
});
assertSchemaKeys("ACCU", accu);
check("ACCU carries growth_rate", accu.growth_rate, 1);
ok("ACCU rejects a missing growth_rate",
  (() => { try { buildProposal({ contractType: "ACCU", underlyingSymbol: "R_100", amount: 10 }); return false; } catch { return true; } })());

const tickHigh = buildProposal({
  contractType: "TICKHIGH", underlyingSymbol: "R_100", selectedTick: 3, duration: 5, durationUnit: "t",
});
check("TICKHIGH carries selected_tick", tickHigh.selected_tick, 3);
ok("TICKHIGH rejects a missing selected_tick",
  (() => { try { buildProposal({ contractType: "TICKHIGH", underlyingSymbol: "R_100", duration: 5, durationUnit: "t" }); return false; } catch { return true; } })());

const withOrder = buildProposal({
  contractType: "MULTUP", underlyingSymbol: "R_100", amount: 10, multiplier: 200,
  limitOrder: { stopLoss: 5, takeProfit: 20 },
});
assertSchemaKeys("MULTUP + limit order", withOrder);
check("limit_order nested keys stay inside the schema", withOrder.limit_order, { stop_loss: 5, take_profit: 20 });

ok("limit_order refused on Rise/Fall",
  (() => { try { buildProposal({ contractType: "CALL", underlyingSymbol: "R_100", duration: 5, durationUnit: "t", limitOrder: { stopLoss: 5 } }); return false; } catch { return true; } })());
ok("cancellation refused on Rise/Fall",
  (() => { try { buildProposal({ contractType: "CALL", underlyingSymbol: "R_100", duration: 5, durationUnit: "t", cancellation: "15m" }); return false; } catch { return true; } })());
ok("cancellation accepted on MULTUP",
  (() => { try { buildProposal({ contractType: "MULTUP", underlyingSymbol: "R_100", amount: 10, multiplier: 100, cancellation: "15m" }); return true; } catch { return false; } })());

// --- duration units and validation ---------------------------------------
check("duration_unit default is ticks", buildProposal({
  contractType: "CALL", underlyingSymbol: "R_100", duration: 5,
}).duration_unit, "t");
ok("an unknown duration_unit is refused",
  (() => { try { buildProposal({ contractType: "CALL", underlyingSymbol: "R_100", duration: 5, durationUnit: "x" }); return false; } catch { return true; } })());

// Deriv's schema names exactly five units; an unlisted one is a malformed
// request, not a value to round into range.
check("Deriv's five duration units are the ones on offer",
  [...DURATION_UNITS], ["d", "m", "s", "h", "t"]);
check("every unit Deriv accepts is recognised", DURATION_UNITS.every(isDurationUnit), true);
check("anything else is not", isDurationUnit("x") || isDurationUnit("ticks"), false);

// A single shared clamp is what locked the form to ticks: "10" is ten ticks on
// one unit and ten days on another, so each unit carries its own bounds.
check("tick duration keeps its 1–10 range", durationLimits("t"), { min: 1, max: 10 });
check("an unknown unit falls back to the tick range", durationLimits("x"), { min: 1, max: 10 });
check("no time unit is capped at the old tick ceiling",
  ["s", "m", "h", "d"].every((unit) => durationLimits(unit).max > 10), true);
const secondsPer: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
check("every time unit reaches the same 30-day ceiling",
  ["s", "m", "h", "d"].every((unit) => durationLimits(unit).max * secondsPer[unit] === 30 * 86400), true);
ok("an unknown contract type is refused",
  (() => { try { buildProposal({ contractType: "NOT_A_CONTRACT", underlyingSymbol: "R_100", duration: 5 }); return false; } catch { return true; } })());
ok("a non-positive stake is refused",
  (() => { try { buildProposal({ contractType: "CALL", underlyingSymbol: "R_100", amount: 0, duration: 5, durationUnit: "t" }); return false; } catch { return true; } })());
// 3.006, not 3.005: the literal 3.005 is really 3.00499… in binary, so it
// rounds down and would assert the wrong thing about a correct implementation.
check("stake rounds to currency precision", buildProposal({
  contractType: "CALL", underlyingSymbol: "R_100", amount: 3.006, duration: 5, durationUnit: "t",
}).amount, 3.01);
check("subscribe flag is an integer 1", buildProposal({
  contractType: "CALL", underlyingSymbol: "R_100", duration: 5, durationUnit: "t", subscribe: true,
}).subscribe, 1);

// ===========================================================================
// 3. Contract catalogue completeness
// ===========================================================================
console.log("\n--- contract catalogue ---");

check("Deriv exposes 35 contract types", CONTRACT_TYPES.length, 35);
const notCatalogued = CONTRACT_TYPES.filter((type) => !CONTRACTS_BY_CODE.has(type));
check("every Deriv contract type is catalogued", notCatalogued, []);
check("every contract type is recognised by the proposal builder",
  CONTRACT_TYPES.every((type) => isContractType(type)), true);
check("catalogue has no duplicate codes",
  new Set(CONTRACTS.map((c) => c.code)).size, CONTRACTS.length);
check("every spec has a rule and an assessment",
  CONTRACTS.every((c) => c.rule.length > 10 && c.assessment.length > 20), true);

// ===========================================================================
// 4. Discovery (async — must never throw, even with no route to Deriv)
// ===========================================================================
async function main() {
  console.log("\n--- discovery ---");
  const discovery = await discoverSynthetics({ force: true });
  ok("discovery reports a source",
    discovery.source === "live" || discovery.source === "bundled", `got ${discovery.source}`);
  ok("discovery reports a count",
    typeof discovery.count === "number" && discovery.count > 0, String(discovery.count));

  if (discovery.source === "bundled") {
    // Expected in a sandbox with no route to api.derivws.com.
    ok("a failed discovery explains itself", Boolean(discovery.error), "no error message");
    ok("a failed discovery leaves the catalogue standing", SYMBOLS.length > 0);
    ok("a failed discovery reports no changes",
      discovery.added.length === 0 && discovery.removed.length === 0);
  } else {
    ok("a live discovery found synthetics", discovery.count >= 10, String(discovery.count));
    ok("a live discovery keeps the launched symbols",
      LAUNCHED.every(([symbol]) => Object.hasOwn(MARKETS, symbol)));
    ok("a live discovery tags its entries live",
      Object.values(MARKETS).every((m) => m.source === "live"));
  }

  // --- per-symbol contract availability ---------------------------------
  const contracts = await discoverContractsFor("R_100", { force: true });
  ok("contract discovery reports a source",
    contracts.source === "live" || contracts.source === "unavailable", `got ${contracts.source}`);
  if (contracts.source === "unavailable") {
    // Expected in a sandbox with no route to api.derivws.com.
    ok("an unavailable contract list explains itself", Boolean(contracts.error), "no error message");
    ok("an unavailable contract list is empty", contracts.available.length === 0);
  } else {
    ok("contract discovery found types", contracts.available.length > 0, String(contracts.available.length));
    ok("every entry names a contract type",
      contracts.available.every((c) => c.contractType.length > 0));
    ok("every entry carries its barrier count",
      contracts.available.every((c) => Number.isFinite(c.barriers)));
    ok("every entry carries its duration limits",
      contracts.available.every((c) => c.minContractDuration.length > 0 && c.maxContractDuration.length > 0));
    const knownTypes: ReadonlySet<string> = new Set(CONTRACT_TYPES);
    const unknownTypes = contracts.available
      .map((c) => c.contractType)
      .filter((type) => !knownTypes.has(type));
    check("discovered types are ones we can build a proposal for", unknownTypes, []);
  }

  // An empty symbol must not open a socket at all.
  const noSymbol = await discoverContractsFor("");
  check("an empty symbol is refused up front", noSymbol.source, "unavailable");

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

void main();
