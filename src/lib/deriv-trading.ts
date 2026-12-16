import type { Tick } from "@/lib/analysis";
import { requestDerivOtp } from "@/lib/deriv-v1";
import { DerivError } from "@/lib/deriv-auth";
export { DerivError };
import { DerivSocket, derivEndpoints, withPublicSocket } from "@/lib/deriv-socket";
import { buildProposal } from "@/lib/deriv-proposal";
import { anchorBarrier, symbolDecimals } from "@/lib/touch";

export { DerivSocket, derivEndpoints, withPublicSocket };

/**
 * Deriv Options API v1 — WebSocket surface.
 *
 * Public market data connects straight to
 * `wss://api.derivws.com/trading/v1/options/ws/public` with no auth. Trading
 * connects to an OTP-issued URL scoped to one account:
 *
 *   POST /trading/v1/options/accounts/{accountId}/otp  →  { data: { url } }
 *   connect(url)                                        →  send messages directly
 *
 * The symbol field in v1 is `underlying_symbol` on trading calls (`ticks` and
 * `ticks_history` still take the short symbol name). Keep-alive pings are
 * required: Deriv closes idle sessions, and the docs recommend every 30 s.
 */

type AnyMessage = Record<string, unknown>;

function asNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown, fallback = ""): string {
  // Deriv returns identifiers as numbers (`contract_id: 23227564179`), not strings.
  // Accepting only strings meant a confirmed purchase was read as "no contract id":
  // the trade was declared failed while the contract was live on Deriv, never
  // recorded, and the engine immediately bought again because nothing was open.
  // Identifiers are compared as text anyway, so narrowing a number loses nothing.
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

function pick(obj: unknown, ...keys: string[]): unknown {
  let current: unknown = obj;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/* ------------------------------------------------------------------ */
/* Public market data                                                 */
/* ------------------------------------------------------------------ */

function ticksFromHistory(response: AnyMessage): Tick[] {
  const prices = (pick(response, "history", "prices") as unknown[]) ?? [];
  const times = (pick(response, "history", "times") as unknown[]) ?? [];
  const ticks: Tick[] = [];
  for (let i = 0; i < prices.length; i += 1) {
    const quote = asNumber(prices[i], NaN);
    const epoch = asNumber(times[i], 0);
    if (Number.isFinite(quote) && epoch > 0) ticks.push({ epoch, quote });
  }
  return ticks.sort((a, b) => a.epoch - b.epoch);
}

export async function fetchDerivTicks(symbol: string, count = 240): Promise<Tick[]> {
  const socket = await DerivSocket.publicGateway();
  try {
    const response = await socket.request({ ticks_history: symbol, style: "ticks", count, end: "latest" });
    return ticksFromHistory(response);
  } finally {
    socket.close();
  }
}

/**
 * The same history read, on a socket the caller already holds.
 *
 * Used by the Touch cycle so the measurement and the quote ladder share one
 * handshake. Two connections where one will do is how a per-IP limit gets hit.
 */
export async function fetchDerivTicksOn(socket: DerivSocket, symbol: string, count = 240): Promise<Tick[]> {
  const response = await socket.request({ ticks_history: symbol, style: "ticks", count, end: "latest" });
  return ticksFromHistory(response);
}

export async function fetchDerivTicksSince(symbol: string, startEpoch: number, count = 60): Promise<Tick[]> {
  const socket = await DerivSocket.publicGateway();
  try {
    const response = await socket.request({
      ticks_history: symbol,
      style: "ticks",
      start: Math.max(1, Math.floor(startEpoch) - 2),
      end: "latest",
      count: Math.max(10, count),
    });
    return ticksFromHistory(response);
  } finally {
    socket.close();
  }
}

/* ------------------------------------------------------------------ */
/* Accounts + trading (OTP authenticated)                             */
/* ------------------------------------------------------------------ */

export type DerivContractState = {
  status: "open" | "won" | "lost" | "unknown";
  profit: number;
  exitSpot: number | null;
  entrySpot: number | null;
  payout: number | null;
  currentSpot: number | null;
  isSold: boolean;
  longcode: string;
};

/** Any trade-capable call needs an OTP URL scoped to the account. */
async function tradingSocket(token: string, accountId: string, appId?: string | null): Promise<DerivSocket> {
  // Keep Deriv's own message and status: callers explain the failure from it,
  // and a rewritten "rejected the token" hides whether it was the token, the
  // app id or the OTP endpoint that refused.
  const url = await requestDerivOtp(token, accountId, appId);
  // Retry the handshake on the authenticated socket too.
  //
  // Two reasons. The gateway rate-limits handshakes per source IP regardless of
  // who is asking, so a 429 here is the same transient pause it is on the public
  // socket. And this socket has a side effect the public one does not: an OTP URL
  // is single-use and the engine calls this once per funded leg placed *and* once
  // per open leg on every settlement pass — so a single refused handshake used to
  // leave a leg unsettleable until the next cycle happened to succeed.
  return DerivSocket.connectWithRetry(url, { attempts: 3 });
}

export function toDerivContractType(side: "RISE" | "FALL"): "CALL" | "PUT" {
  return side === "RISE" ? "CALL" : "PUT";
}

export type DerivTradeResult = {
  contractId: string;
  proposalId: string;
  buyPrice: number;
  payout: number;
  entrySpot: number;
  entryEpoch: number;
  balanceAfter: number;
  longcode: string;
  /**
   * The level actually sent, after re-anchoring. Null when no anchor was asked
   * for. Recorded rather than inferred: a leg whose barrier was rebuilt is a
   * different contract from the one the analysis quoted, and settlement has to
   * measure the one that exists.
   */
  barrierUsed: number | null;
  /** Live spot the barrier was rebuilt around, when it was rebuilt. */
  anchorSpot: number | null;
};

/**
 * Re-price the barrier against where price actually is, immediately before buying.
 *
 * This exists because of the one failure mode the ladder hit over and over:
 *
 *   "Barrier must be at least [_1, %d pip, %d pips] away from the spot."
 *
 * The proposal succeeded when it was made and the buy was rejected milliseconds
 * later, at the same barrier. Nothing was malformed. What had happened is that the
 * barrier was chosen from the LAST TICK of the tick history, and then a trade
 * socket was opened — with up to three handshake attempts — before the order was
 * sent. On R_75 at 0.007%/second, the barrier was only 0.02% away, so three
 * seconds of ordinary drift closed the whole gap and Deriv correctly refused a
 * barrier that was now at the spot. The bot had asked for a barrier that no longer
 * meant what it measured.
 *
 * The fix is not a retry: retrying the same stale barrier fails the same way and
 * spends another handshake getting there. The barrier is a DISTANCE, so the
 * distance is preserved and the level is recomputed from the price at the moment
 * of asking. A 0.02% barrier stays 0.02% away no matter how long the round trip
 * took, which is what the analysis described in the first place.
 *
 * Everything downstream reads the level that was actually used, so settlement
 * measures the contract that exists rather than the one that was planned.
 */
export type BarrierAnchor = {
  mode: "spot-relative";
  /** Distance from spot as a fraction of spot, unsigned: 0.0002. */
  distanceRatio: number;
  /**
   * Which side of spot to rebuild the barrier on. +1 above, −1 below.
   *
   * Separate from the distance because the two are separate facts: the analysis
   * decides how FAR, and the chosen barrier decides which WAY. Carrying only the
   * distance silently rebuilt every barrier above spot.
   */
  side?: -1 | 0 | 1;
};

export async function placeDerivTrade(input: {
  token: string;
  accountId: string;
  /** The app id this token was issued under (a PAT is bound to one app). */
  appId?: string | null;
  symbol: string;
  side: "RISE" | "FALL";
  /**
   * Deriv contract type, when the caller needs a contract that is not a plain
   * Rise/Fall — Touch and No Touch in particular. Defaults from `side`.
   */
  contractType?: string;
  /** Barrier level for touch/barrier contracts. Must match the symbol's own
   *  tick precision or Deriv rejects the proposal. */
  barrier?: number | string | null;
  /**
   * When supplied, the barrier is recomputed from live spot just before the
   * proposal instead of being taken from `barrier`. See `BarrierAnchor`.
   */
  barrierAnchor?: BarrierAnchor | null;
  stake: number;
  /**
   * Contract length. Never sent for open-ended contracts (multipliers and
   * accumulators): Deriv's schema has no `duration` for them at all.
   */
  duration?: number;
  /** How `duration` is read. Defaults to `t` (ticks), as the model assumes. */
  durationUnit?: string;
  currency?: string;
  /** Second barrier, for the In/Out contracts that bracket spot. */
  barrier2?: number | string | null;
  /** Leverage multiplier — multipliers, vanilla options, turbos, accumulators. */
  multiplier?: number;
  /** Accumulator growth rate, as a percentage per tick. */
  growthRate?: number;
  /** Which tick a `TICKHIGH` / `TICKLOW` bet names. */
  selectedTick?: number;
  /** Early-close option for multipliers, e.g. `15m`. */
  cancellation?: string;
  /** Automatic close levels; multipliers and accumulators only. */
  limitOrder?: { stopLoss?: number; takeProfit?: number };
  /** Price per point, for turbos and vanilla options. */
  payoutPerPoint?: number;
}): Promise<DerivTradeResult> {
  const socket = await tradingSocket(input.token, input.accountId, input.appId);
  try {
    // Anchor the barrier to live spot when asked, so a slow handshake cannot turn
    // a measured distance into a level sitting on the price.
    let resolvedBarrier: number | null = null;
    if (input.barrierAnchor) {
      const last = await fetchDerivTicksOn(socket, input.symbol, 2);
      const liveSpot = last.length > 0 ? last[last.length - 1].quote : null;
      if (liveSpot && liveSpot > 0) {
        resolvedBarrier = anchorBarrier(
          liveSpot,
          input.barrierAnchor.distanceRatio,
          symbolDecimals(last),
          input.barrierAnchor.side ?? 1,
        );
      }
    }
    const barrierToSend = resolvedBarrier ?? input.barrier;

    // Assembled by the schema-mirroring builder rather than by hand. Deriv's
    // proposal request declares `additionalProperties: false` and demands
    // different fields per contract type, so the shape has to come from one
    // place — and a barrier that is missing should fail here, before a socket
    // is opened, instead of coming back as a gateway rejection afterwards.
    const proposalPayload = buildProposal({
      contractType: input.contractType ?? toDerivContractType(input.side),
      underlyingSymbol: input.symbol,
      currency: input.currency ?? "USD",
      amount: input.stake,
      barrier: barrierToSend,
      barrier2: input.barrier2 ?? null,
      duration: input.duration,
      durationUnit: input.durationUnit,
      multiplier: input.multiplier,
      growthRate: input.growthRate,
      selectedTick: input.selectedTick,
      cancellation: input.cancellation,
      limitOrder: input.limitOrder,
      payoutPerPoint: input.payoutPerPoint,
    });
    const proposalResponse = await socket.request(proposalPayload);
    const proposal = (proposalResponse.proposal as AnyMessage) ?? {};
    const proposalId = asString(proposal.id);
    const askPrice = asNumber(proposal.ask_price, NaN);
    if (!proposalId || !Number.isFinite(askPrice) || askPrice <= 0) {
      throw new DerivError("Deriv did not return a valid proposal", "bad_proposal");
    }

    // Buy at exactly the quoted ask — a different price is a different trade.
    const buyResponse = await socket.request({ buy: proposalId, price: askPrice });
    const buy = (buyResponse.buy as AnyMessage) ?? {};
    const contractId = asString(buy.contract_id);
    if (!contractId) {
      // Deriv answered, but not with a contract. Keeping its payload is the only
      // way to tell an account/scope refusal apart from a malformed buy request;
      // discarding it made this failure undiagnosable, and the generic message
      // was then mislabelled as a network error downstream.
      const detail = JSON.stringify(buyResponse).slice(0, 400);
      throw new DerivError(
        `Deriv accepted the buy request but returned no contract id. Deriv replied: ${detail}`,
        "buy_failed",
      );
    }

    // The entry spot is the contract's, not `start_time` — read it from the
    // contract and fall back to the proposal's quote.
    let entrySpot = asNumber(proposal.spot, NaN);
    let payout = asNumber(buy.payout, asNumber(proposal.payout, 0));
    let balanceAfter = asNumber(buy.balance_after, 0);
    try {
      const contract = await socket.request({
        proposal_open_contract: 1,
        contract_id: Number(contractId),
      });
      const poc = (contract.proposal_open_contract as AnyMessage) ?? {};
      entrySpot = asNumber(poc.entry_spot ?? poc.entry_tick, entrySpot);
      payout = asNumber(poc.payout, payout);
      balanceAfter = asNumber(poc.balance_after, balanceAfter);
    } catch {
      /* the next cycle reconciles from the contract stream */
    }

    return {
      contractId,
      proposalId,
      buyPrice: asNumber(buy.buy_price, askPrice),
      payout,
      entrySpot: Number.isFinite(entrySpot) ? entrySpot : 0,
      entryEpoch: asNumber(buy.purchase_time, Math.floor(Date.now() / 1000)),
      balanceAfter,
      longcode: asString(proposal.longcode),
      barrierUsed: resolvedBarrier,
      anchorSpot: resolvedBarrier === null ? null : asNumber(proposal.spot, NaN) || null,
    };
  } finally {
    socket.close();
  }
}

/**
 * What barriers does Deriv actually accept for a given contract?
 *
 * Touch/No Touch barriers are not free-form: Deriv constrains them to a set of
 * discrete levels relative to spot, and the set differs by symbol and duration.
 * Guessing them wastes requests and produces misleading "not offered" answers, so
 * ask the venue instead of assuming.
 *
 * `contracts_for` is the authoritative answer and it is free.
 */
export async function fetchContractsFor(input: {
  symbol: string;
  contractType?: string;
  currency?: string;
}): Promise<{ barrier: string | null; barriers: string[]; longcode: string; durationMax: string | null }[]> {
  const socket = await DerivSocket.publicGateway();
  try {
    // Deriv's `contracts_for` rejects the whole request when `contract_type` is
    // supplied, and again when `currency` and `product_type` are ("Input
    // validation failed: currency, product_type"). The symbol alone is what it
    // accepts; filtering happens locally.
    const response = await socket.request({ contracts_for: input.symbol });
    const available = (pick(response, "contracts_for", "available") as unknown[]) ?? [];
    const out: { barrier: string | null; barriers: string[]; longcode: string; durationMax: string | null }[] = [];
    for (const entry of available) {
      const row = entry as AnyMessage;
      if (input.contractType && asString(row.contract_type, "") !== input.contractType) continue;
      const barriers = Array.isArray(row.barriers)
        ? (row.barriers as unknown[]).map((b) => asString(b, "")).filter((b) => b.length > 0)
        : [];
      out.push({
        barrier: asString(row.barrier, "") || null,
        barriers,
        longcode: asString(row.longcode, ""),
        durationMax: asString(row.max_contract_duration, "") || null,
      });
    }
    return out;
  } finally {
    socket.close();
  }
}

/* ------------------------------------------------------------------ */
/* Proposals — what Deriv actually quotes                              */
/* ------------------------------------------------------------------ */

export type ProposalQuote = {
  contractType: string;
  /** Net profit rate a win pays, as a fraction of stake (0.92 for "+92%"). */
  payout: number;
  /** Ask price as a fraction of stake, for reference. */
  askPrice: number;
  payoutAmount: number;
  spot: number | null;
  /** Deriv's own longcode, so the quote can be read back to a human. */
  longcode: string;
};

/**
 * Quote a contract without buying it.
 *
 * Used by the contract-analytics endpoint to compare what Deriv actually pays
 * against the true probability of the outcome. A proposal is free and requires no
 * account, so this is safe to run on demand from a public page.
 *
 * Returns null rather than throwing when Deriv refuses a combination: not every
 * contract type exists on every symbol, and "unavailable here" is a legitimate
 * answer that should not break a whole comparison table.
 */
export async function fetchProposal(input: {
  symbol: string;
  contractType: string;
  stake: number;
  duration: number;
  durationUnit: string;
  currency?: string;
  barrier?: string | number | null;
  /**
   * An already-open socket to send this on.
   *
   * A ladder of barriers is one conversation about one market, and opening a
   * connection per rung is what earned a 429 from Deriv's gateway. When a socket
   * is supplied it is used and left open — the caller owns its lifetime.
   */
  socket?: DerivSocket;
}): Promise<ProposalQuote | null> {
  if (input.socket) return sendProposal(input.socket, input);
  const socket = await DerivSocket.publicGateway();
  try {
    return await sendProposal(socket, input);
  } finally {
    socket.close();
  }
}

/**
 * Split a Deriv refusal from a broken connection.
 *
 * `fetchProposal` returns `null` when Deriv declines to quote a contract — "not
 * offered" is an answer about the market, and the caller's job is to try another
 * barrier. A transport failure is not an answer, and swallowing it would report
 * a rate-limited gateway as "nothing was quoted", which reads as an unprofitable
 * market instead of a connection that needs retrying. So application errors
 * become `null`; transport errors propagate.
 */
function isTransportFailure(error: unknown): boolean {
  if (!(error instanceof DerivError)) return false;
  return /socket|timed out|connect|send_failed/i.test(error.code);
}

/** The proposal payload + response parsing, shared by both call paths. */
async function sendProposal(
  socket: DerivSocket,
  input: {
    symbol: string;
    contractType: string;
    stake: number;
    duration: number;
    durationUnit: string;
    currency?: string;
    barrier?: string | number | null;
  },
): Promise<ProposalQuote | null> {
  const payload: AnyMessage = {
    proposal: 1,
    amount: Number(input.stake.toFixed(2)),
    basis: "stake",
    contract_type: input.contractType,
    currency: input.currency ?? "USD",
    duration: input.duration,
    duration_unit: input.durationUnit,
    underlying_symbol: input.symbol,
  };
  // Digit contracts need the predicted digit; barrier contracts need a level.
  if (input.barrier !== undefined && input.barrier !== null && input.barrier !== "") {
    payload.barrier = String(input.barrier);
  }
  let response: AnyMessage;
  try {
    response = await socket.request(payload);
  } catch (error) {
    if (isTransportFailure(error)) throw error;
    return null;
  }
  const proposal = (response.proposal as AnyMessage) ?? {};
  const askPrice = asNumber(proposal.ask_price, NaN);
  const payout = asNumber(proposal.payout, NaN);
  if (!Number.isFinite(askPrice) || askPrice <= 0 || !Number.isFinite(payout) || payout <= 0) return null;
  return {
    contractType: input.contractType,
    // Profit rate relative to the money actually paid, not the nominal stake:
    // Deriv's ask can differ from the stake, and using the stake would overstate
    // the payout for any contract whose price does not equal the amount.
    payout: (payout - askPrice) / askPrice,
    askPrice,
    payoutAmount: payout,
    spot: Number.isFinite(asNumber(proposal.spot, NaN)) ? asNumber(proposal.spot, 0) : null,
    longcode: typeof proposal.longcode === "string" ? proposal.longcode : "",
  };
}

export async function fetchDerivContract(
  token: string,
  accountId: string,
  contractId: string,
  appId?: string | null,
): Promise<DerivContractState> {
  const socket = await tradingSocket(token, accountId, appId);
  try {
    const response = await socket.request({
      proposal_open_contract: 1,
      contract_id: Number(contractId),
    });
    const poc = (response.proposal_open_contract as AnyMessage) ?? {};
    const isSold = asNumber(poc.is_sold, 0) === 1;
    const profit = asNumber(poc.profit, 0);
    const statusText = asString(poc.status, "open").toLowerCase();
    let status: DerivContractState["status"] = "open";
    if (isSold || statusText === "sold" || asNumber(poc.is_expired, 0) === 1) {
      status = profit > 0 ? "won" : profit < 0 ? "lost" : "unknown";
    }
    const exitSpotValue = asNumber(poc.exit_spot, NaN);
    const entrySpotValue = asNumber(poc.entry_spot, NaN);
    const currentSpotValue = asNumber(poc.current_spot, NaN);
    return {
      status,
      profit,
      exitSpot: Number.isFinite(exitSpotValue) ? exitSpotValue : null,
      entrySpot: Number.isFinite(entrySpotValue) ? entrySpotValue : null,
      payout: Number.isFinite(asNumber(poc.payout, NaN)) ? asNumber(poc.payout) : null,
      currentSpot: Number.isFinite(currentSpotValue) ? currentSpotValue : null,
      isSold,
      longcode: asString(poc.longcode),
    };
  } finally {
    socket.close();
  }
}

/**
 * Account balance. `balance` is a public-gateway call in v1's docs, but a token
 * scoped socket is the reliable way to read the *specific* account's money, so
 * this uses the OTP session for the account the token belongs to.
 */
export async function fetchDerivBalance(
  token: string,
  accountId: string,
  appId?: string | null,
): Promise<number | null> {
  try {
    const socket = await tradingSocket(token, accountId, appId);
    try {
      const response = await socket.request({ balance: 1 });
      const balance = response.balance as AnyMessage | number | undefined;
      const value = asNumber(
        typeof balance === "object" && balance !== null ? balance.balance : balance,
        NaN,
      );
      return Number.isFinite(value) ? value : null;
    } finally {
      socket.close();
    }
  } catch {
    return null;
  }
}
