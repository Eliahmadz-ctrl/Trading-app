/**
 * The exact `proposal` payload Deriv accepts, for every contract type.
 *
 * Built from Deriv's own `proposal_request.schema.json`, which declares
 * `additionalProperties: false` — send one field that is not on that schema and
 * the whole request is refused. So this module is the single place that decides
 * what goes on the wire, and it separates three questions that are easy to
 * conflate:
 *
 *   1. what every proposal needs   — `proposal`, `contract_type`, `currency`,
 *                                    `underlying_symbol`, `basis`
 *   2. what a contract type needs  — a barrier, a growth rate, a tick index
 *   3. what a contract type allows — a stop-loss only exists on multipliers and
 *                                    accumulators; a duration does not exist on
 *                                    them at all
 *
 * Pure and network-free so the mapping can be asserted directly rather than
 * inferred from a trade that happened to succeed.
 */

/** Every `contract_type` Deriv's proposal schema accepts. */
export const CONTRACT_TYPES = [
  "HIGHER", "LOWER", "MULTUP", "MULTDOWN", "UPORDOWN", "EXPIRYRANGE", "ONETOUCH",
  "CALLE", "ASIAND", "EXPIRYRANGEE", "DIGITDIFF", "DIGITMATCH", "DIGITOVER",
  "PUTE", "DIGITUNDER", "NOTOUCH", "CALL", "RANGE", "DIGITODD", "PUT", "ASIANU",
  "EXPIRYMISSE", "EXPIRYMISS", "DIGITEVEN", "TICKHIGH", "TICKLOW", "RESETCALL",
  "RESETPUT", "RUNHIGH", "RUNLOW", "ACCU", "VANILLALONGCALL", "VANILLALONGPUT",
  "TURBOSLONG", "TURBOSSHORT",
] as const;

export type ContractType = (typeof CONTRACT_TYPES)[number];

const CONTRACT_TYPE_SET: ReadonlySet<string> = new Set(CONTRACT_TYPES);

export function isContractType(value: string): value is ContractType {
  return CONTRACT_TYPE_SET.has(value);
}

/**
 * Contracts that are opened and closed by the trader rather than settling at a
 * fixed time. Deriv gives them no `duration` field at all, so sending one is
 * both pointless and (with `additionalProperties: false` semantics in spirit)
 * a sign the request was built for the wrong family.
 */
const OPEN_ENDED: ReadonlySet<string> = new Set(["MULTUP", "MULTDOWN", "ACCU"]);

/** Contract types that cannot be priced without a barrier (or a digit pick). */
const REQUIRES_BARRIER: ReadonlySet<string> = new Set([
  "HIGHER", "LOWER",
  "ONETOUCH", "NOTOUCH",
  "EXPIRYRANGE", "EXPIRYMISS", "EXPIRYRANGEE", "EXPIRYMISSE",
  "RANGE", "UPORDOWN",
  "DIGITMATCH", "DIGITDIFF", "DIGITOVER", "DIGITUNDER",
  "RESETCALL", "RESETPUT",
  "VANILLALONGCALL", "VANILLALONGPUT",
  "TURBOSLONG", "TURBOSSHORT",
]);

/** Contracts bracketed by two levels rather than compared against one. */
const REQUIRES_BARRIER2: ReadonlySet<string> = new Set([
  "EXPIRYRANGE", "EXPIRYMISS", "EXPIRYRANGEE", "EXPIRYMISSE", "RANGE", "UPORDOWN",
]);

/**
 * Digit contracts take an integer prediction in `barrier` (0–9), not a price.
 * Still a barrier as far as the schema is concerned — only the meaning differs.
 */
const DIGIT_PREDICTION: ReadonlySet<string> = new Set([
  "DIGITMATCH", "DIGITDIFF", "DIGITOVER", "DIGITUNDER",
]);

/** Types where a take-profit / stop-loss order can be attached. */
const ACCEPTS_LIMIT_ORDER: ReadonlySet<string> = new Set(["MULTUP", "MULTDOWN", "ACCU"]);

/** Types where Deriv offers a cancellation (early close) price. */
const ACCEPTS_CANCELLATION: ReadonlySet<string> = new Set(["MULTUP", "MULTDOWN"]);

/** Non-binary contracts, where the payoff scales rather than settling 0/100. */
const NON_BINARY: ReadonlySet<string> = new Set([
  "MULTUP", "MULTDOWN", "ACCU",
  "VANILLALONGCALL", "VANILLALONGPUT",
  "TURBOSLONG", "TURBOSSHORT",
]);

/** Types that price off a payout per point instead of a raw barrier. */
const ACCEPTS_PAYOUT_PER_POINT: ReadonlySet<string> = new Set([
  "TURBOSLONG", "TURBOSSHORT", "VANILLALONGCALL", "VANILLALONGPUT",
]);

/** `TICKHIGH` / `TICKLOW` name which tick they bet on. */
const REQUIRES_SELECTED_TICK: ReadonlySet<string> = new Set(["TICKHIGH", "TICKLOW"]);

/** `duration_unit` values Deriv's schema accepts. */
export const DURATION_UNITS = ["d", "m", "s", "h", "t"] as const;
export type DurationUnit = (typeof DURATION_UNITS)[number];

/**
 * How far each unit may go, expressed in that unit's own quantity.
 *
 * Deriv's schema bounds `duration` at 0…99999999 for *every* unit and leaves
 * the real limits to `contracts_for`, where `min_contract_duration` and
 * `max_contract_duration` differ by symbol and contract. These are the desk's
 * own rails instead: wide enough to reach anything the Rise/Fall form offers,
 * tight enough that a fat-fingered `30000` cannot be written to config. When
 * the exact gateway limit matters, `contracts_for` is the authority.
 *
 * A single shared range is what locked the form to ticks — "10" means ten
 * ticks but ten days, so the clamp has to know the unit it is clamping for.
 */
export const DURATION_LIMITS: Record<string, { min: number; max: number }> = {
  t: { min: 1, max: 10 },
  s: { min: 1, max: 2_592_000 }, // 30 days
  m: { min: 1, max: 43_200 }, // 30 days
  h: { min: 1, max: 720 }, // 30 days
  d: { min: 1, max: 30 },
};

/** Bounds for `duration` in `unit`, falling back to the tick range. */
export function durationLimits(unit: string | null | undefined): { min: number; max: number } {
  return DURATION_LIMITS[unit ?? "t"] ?? DURATION_LIMITS.t;
}

/** True when `value` is one of the five units Deriv's schema will accept. */
export function isDurationUnit(value: string): value is DurationUnit {
  return (DURATION_UNITS as readonly string[]).includes(value);
}

export type LimitOrder = {
  stopLoss?: number;
  takeProfit?: number;
};

export type ProposalRequest = {
  contractType: string;
  underlyingSymbol: string;
  /** Defaults to the account currency convention: USD. */
  currency?: string;
  amount?: number;
  barrier?: string | number | null;
  barrier2?: string | number | null;
  duration?: number;
  /** Defaults to `t` — the unit the probability model assumes. */
  durationUnit?: DurationUnit | string;
  dateExpiry?: number;
  multiplier?: number;
  growthRate?: number;
  selectedTick?: number;
  cancellation?: string;
  limitOrder?: LimitOrder;
  payoutPerPoint?: number;
  subscribe?: boolean;
};

/** The wire shape. Keys are exactly Deriv's; nothing else may appear. */
export type ProposalPayload = {
  proposal: 1;
  contract_type: string;
  currency: string;
  underlying_symbol: string;
  basis: "stake";
  amount?: number;
  barrier?: string;
  barrier2?: string;
  duration?: number;
  duration_unit?: DurationUnit;
  date_expiry?: number;
  multiplier?: number;
  growth_rate?: number;
  selected_tick?: number;
  cancellation?: string;
  limit_order?: { stop_loss?: number; take_profit?: number };
  payout_per_point?: number;
  subscribe?: 1;
};

/** Raised when a request cannot be turned into a valid proposal. */
export class ProposalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalError";
  }
}

/**
 * Barrier as Deriv's schema wants it: a plain decimal string matching
 * `^[+-]?[0-9]+\.?[0-9]*$`. Scientific notation does not match, and JavaScript
 * reaches for it as soon as a barrier gets small (`String(1e-7)` is `"1e-7"`),
 * which is exactly the size a synthetic-index barrier lives at.
 */
function barrierString(value: string | number | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "number" ? numberToPlainString(value) : String(value).trim();
  if (text === "") return null;
  if (!/^(?=.{1,20}$)[+-]?[0-9]+\.?[0-9]*$/.test(text)) {
    throw new ProposalError(`Barrier "${text}" is not a plain decimal number`);
  }
  return text;
}

function numberToPlainString(value: number): string {
  if (!Number.isFinite(value)) throw new ProposalError(`Barrier ${value} is not finite`);
  const plain = String(value);
  if (!/e/i.test(plain)) return plain;
  // Fixed notation, then drop trailing zeros: 1e-7 → 0.0000001
  return value.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

/** Stake to the currency precision the platform sends: 3 → 3, 3.005 → 3.01. */
function stakeAmount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ProposalError(`Stake must be a positive number, got ${value}`);
  }
  return Number(value.toFixed(2));
}

function requireInteger(name: string, value: number | undefined): number {
  if (value === undefined) throw new ProposalError(`${name} is required for this contract`);
  if (!Number.isInteger(value)) throw new ProposalError(`${name} must be a whole number, got ${value}`);
  return value;
}

/**
 * Describe what a contract type needs, without building anything.
 * Used by the trade form and by the assertions in `verify-proposal-params`.
 */
export function contractRequirements(contractType: string): {
  openEnded: boolean;
  barrier: boolean;
  barrier2: boolean;
  digitPrediction: boolean;
  selectedTick: boolean;
  growthRate: boolean;
  multiplier: boolean;
  limitOrder: boolean;
  cancellation: boolean;
  payoutPerPoint: boolean;
} {
  const type = contractType.toUpperCase();
  return {
    openEnded: OPEN_ENDED.has(type),
    barrier: REQUIRES_BARRIER.has(type),
    barrier2: REQUIRES_BARRIER2.has(type),
    digitPrediction: DIGIT_PREDICTION.has(type),
    selectedTick: REQUIRES_SELECTED_TICK.has(type),
    growthRate: type === "ACCU",
    multiplier: NON_BINARY.has(type),
    limitOrder: ACCEPTS_LIMIT_ORDER.has(type),
    cancellation: ACCEPTS_CANCELLATION.has(type),
    payoutPerPoint: ACCEPTS_PAYOUT_PER_POINT.has(type),
  };
}

/**
 * Build the `proposal` message Deriv will accept for `request`.
 *
 * Throws `ProposalError` with a message naming the contract type when a
 * required field is missing — a request that would have been refused by the
 * gateway is more useful refused here, before a socket is opened.
 */
export function buildProposal(request: ProposalRequest): ProposalPayload {
  const contractType = String(request.contractType ?? "").trim().toUpperCase();
  if (!isContractType(contractType)) {
    throw new ProposalError(`Unknown contract type "${contractType}"`);
  }
  if (!request.underlyingSymbol) {
    throw new ProposalError("underlying_symbol is required");
  }

  const needs = contractRequirements(contractType);

  const payload: ProposalPayload = {
    proposal: 1,
    contract_type: contractType,
    currency: request.currency ?? "USD",
    underlying_symbol: request.underlyingSymbol,
    // The only value Deriv supports; sent explicitly rather than left to a
    // default so the request reads the same as the platform's own form.
    basis: "stake",
  };

  if (request.amount !== undefined) payload.amount = stakeAmount(request.amount);

  // Expiry: open-ended contracts have none, everything else needs one of the
  // two ways of naming it. The schema requires exactly this choice.
  if (request.dateExpiry !== undefined) {
    payload.date_expiry = requireInteger("date_expiry", request.dateExpiry);
  } else if (!needs.openEnded) {
    if (request.duration === undefined) {
      throw new ProposalError(`${contractType} needs a duration or a date_expiry`);
    }
    if (!Number.isInteger(request.duration) || request.duration < 0) {
      throw new ProposalError(`duration must be a whole number of ticks/seconds, got ${request.duration}`);
    }
    payload.duration = request.duration;
    const unit = String(request.durationUnit ?? "t");
    if (!(DURATION_UNITS as readonly string[]).includes(unit)) {
      throw new ProposalError(`duration_unit "${unit}" is not one of ${DURATION_UNITS.join(", ")}`);
    }
    payload.duration_unit = unit as DurationUnit;
  }

  // Barriers. Sent only for the types that have one — Rise/Fall has no barrier
  // field on Deriv's own form, and neither does a digit's Even/Odd bet.
  const barrier = barrierString(request.barrier);
  if (needs.barrier) {
    if (barrier === null) {
      throw new ProposalError(`${contractType} needs a barrier`);
    }
    payload.barrier = barrier;
  }
  const barrier2 = barrierString(request.barrier2);
  if (needs.barrier2) {
    if (barrier2 === null) {
      throw new ProposalError(`${contractType} needs a second barrier`);
    }
    payload.barrier2 = barrier2;
  }

  if (needs.selectedTick) {
    payload.selected_tick = requireInteger("selected_tick", request.selectedTick);
  }

  if (needs.growthRate) {
    if (request.growthRate === undefined) {
      throw new ProposalError("ACCU needs a growth_rate");
    }
    if (!Number.isFinite(request.growthRate) || request.growthRate <= 0) {
      throw new ProposalError(`growth_rate must be positive, got ${request.growthRate}`);
    }
    payload.growth_rate = request.growthRate;
  }

  if (request.multiplier !== undefined && needs.multiplier) {
    if (!Number.isFinite(request.multiplier) || request.multiplier <= 0) {
      throw new ProposalError(`multiplier must be positive, got ${request.multiplier}`);
    }
    payload.multiplier = request.multiplier;
  }

  if (request.payoutPerPoint !== undefined && needs.payoutPerPoint) {
    if (!Number.isFinite(request.payoutPerPoint) || request.payoutPerPoint <= 0) {
      throw new ProposalError(`payout_per_point must be positive, got ${request.payoutPerPoint}`);
    }
    payload.payout_per_point = request.payoutPerPoint;
  }

  if (request.cancellation !== undefined && request.cancellation !== "") {
    if (!needs.cancellation) {
      throw new ProposalError(`cancellation only applies to ${[...ACCEPTS_CANCELLATION].join(" / ")}`);
    }
    if (!/^\w+$/.test(request.cancellation)) {
      throw new ProposalError(`cancellation "${request.cancellation}" must be a plain word`);
    }
    payload.cancellation = request.cancellation;
  }

  if (request.limitOrder) {
    if (!needs.limitOrder) {
      throw new ProposalError(`limit orders only apply to ${[...ACCEPTS_LIMIT_ORDER].join(" / ")}`);
    }
    const { stopLoss, takeProfit } = request.limitOrder;
    const order: { stop_loss?: number; take_profit?: number } = {};
    if (stopLoss !== undefined) {
      if (!Number.isFinite(stopLoss)) throw new ProposalError(`stop_loss must be a number, got ${stopLoss}`);
      order.stop_loss = stopLoss;
    }
    if (takeProfit !== undefined) {
      if (!Number.isFinite(takeProfit)) throw new ProposalError(`take_profit must be a number, got ${takeProfit}`);
      order.take_profit = takeProfit;
    }
    if (Object.keys(order).length > 0) payload.limit_order = order;
  }

  if (request.subscribe) payload.subscribe = 1;

  return payload;
}
