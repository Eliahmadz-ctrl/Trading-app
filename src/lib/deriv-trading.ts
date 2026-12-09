import WebSocket from "ws";
import type { Tick } from "@/lib/analysis";
import { PUBLIC_WS, requestDerivOtp } from "@/lib/deriv-v1";
import { DerivError } from "@/lib/deriv-auth";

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

const PING_MS = 25_000;
const REQUEST_TIMEOUT_MS = 12_000;

type AnyMessage = Record<string, unknown>;
type Pending = {
  resolve: (value: AnyMessage) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Public gateway(s) to try, in order. `DERIV_WS_URL` overrides — used to reach a
 * regional gateway when the public edge is blocked from a host, or to point the
 * feed at a local test double.
 */
export function derivEndpoints(): string[] {
  const override = process.env.DERIV_WS_URL?.trim();
  return override ? [override] : [PUBLIC_WS];
}

export { DerivError };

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

/** One Deriv v1 WebSocket session with keep-alive and request/response matching. */
export class DerivSocket {
  private socket: WebSocket;
  private pending = new Map<number, Pending>();
  private counter = 0;
  private closed = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (raw) => this.handle(raw.toString()));
    socket.on("close", () => this.failAll("Deriv socket closed"));
    socket.on("error", () => this.failAll("Deriv socket error"));
    this.pingTimer = setInterval(() => {
      if (this.socket.readyState === WebSocket.OPEN) {
        try {
          this.socket.send(JSON.stringify({ ping: 1 }));
        } catch {
          /* the close handler will clean up */
        }
      }
    }, PING_MS);
    this.pingTimer.unref?.();
  }

  static async connect(url: string, timeoutMs = 12_000): Promise<DerivSocket> {
    const socket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url, {
        handshakeTimeout: timeoutMs,
        perMessageDeflate: false,
        headers: { Origin: "https://api.derivws.com" },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new DerivError("Deriv connection timed out", "connect_timeout"));
      }, timeoutMs);
      timer.unref?.();
      ws.once("open", () => {
        clearTimeout(timer);
        resolve(ws);
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(
          new DerivError(error instanceof Error ? error.message : "Deriv connection failed", "connect_failed"),
        );
      });
    });
    return new DerivSocket(socket);
  }

  /** Connect to the public market-data gateway (no credentials). */
  static publicGateway(): Promise<DerivSocket> {
    // `DERIV_WS_URL` honours the same override as the feed hub, so a host that
    // must use a regional gateway (or a local double for verification) works
    // here too.
    return DerivSocket.connect(derivEndpoints()[0] ?? PUBLIC_WS);
  }

  private handle(raw: string) {
    let message: AnyMessage;
    try {
      message = JSON.parse(raw) as AnyMessage;
    } catch {
      return;
    }
    const reqId = typeof message.req_id === "number" ? message.req_id : undefined;
    if (reqId === undefined) return;
    const pending = this.pending.get(reqId);
    if (!pending) return;
    this.pending.delete(reqId);
    clearTimeout(pending.timer);
    const error = message.error as { code?: string; message?: string } | undefined;
    if (error) {
      pending.reject(new DerivError(error.message ?? "Deriv request failed", error.code ?? "api_error"));
      return;
    }
    pending.resolve(message);
  }

  private failAll(reason: string) {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new DerivError(reason, "socket_closed"));
    }
    this.pending.clear();
  }

  request<T extends AnyMessage = AnyMessage>(payload: AnyMessage): Promise<T> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new DerivError("Deriv socket is not open", "socket_closed"));
    }
    this.counter += 1;
    const reqId = this.counter;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new DerivError("Deriv request timed out", "timeout"));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(reqId, { resolve: resolve as (value: AnyMessage) => void, reject, timer });
      this.socket.send(JSON.stringify({ ...payload, req_id: reqId }));
    });
  }

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.closed = true;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new DerivError("Deriv session closed", "socket_closed"));
    }
    this.pending.clear();
    try {
      this.socket.close();
    } catch {
      this.socket.terminate();
    }
  }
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
  return DerivSocket.connect(url);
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
  stake: number;
  duration: number;
  durationUnit: string;
  currency?: string;
}): Promise<DerivTradeResult> {
  const socket = await tradingSocket(input.token, input.accountId, input.appId);
  try {
    const proposalPayload: AnyMessage = {
      proposal: 1,
      amount: Number(input.stake.toFixed(2)),
      basis: "stake",
      contract_type: input.contractType ?? toDerivContractType(input.side),
      currency: input.currency ?? "USD",
      duration: input.duration,
      duration_unit: input.durationUnit,
      // v1 renamed `symbol` → `underlying_symbol`.
      underlying_symbol: input.symbol,
    };
    if (input.barrier !== undefined && input.barrier !== null && input.barrier !== "") {
      proposalPayload.barrier = String(input.barrier);
    }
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
}): Promise<ProposalQuote | null> {
  const socket = await DerivSocket.publicGateway();
  try {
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
    const response = await socket.request(payload);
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
  } catch {
    return null;
  } finally {
    socket.close();
  }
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
