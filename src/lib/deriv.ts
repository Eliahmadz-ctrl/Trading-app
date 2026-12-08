import WebSocket from "ws";
import type { Tick } from "@/lib/analysis";

/**
 * Server-only Deriv WebSocket client.
 *
 * Market data uses Deriv's public feed (no credentials). Trading requires a
 * Personal Access Token with the `trade` scope; the token is authorised on the
 * same v3 endpoint and Deriv routes the session to the account that owns it —
 * VRTC accounts are demo, CR/MX accounts are real money. Tokens never leave the
 * server: the client only ever receives the masked login ID.
 */

const APP_ID = process.env.DERIV_APP_ID ?? "1089";
const DEFAULT_ENDPOINTS = [
  `wss://ws.derivws.com/websockets/v3?app_id=${APP_ID}&l=EN&brand=deriv`,
  `wss://ws.binaryws.com/websockets/v3?app_id=${APP_ID}&l=EN&brand=deriv`,
];

/**
 * Endpoints to try, in order. `DERIV_WS_URL` overrides them — used to point the
 * feed at a local Deriv-protocol simulator during testing, or at a regional
 * gateway if the public edge is blocked from a host.
 */
export function derivEndpoints(): string[] {
  const override = process.env.DERIV_WS_URL?.trim();
  return override ? [override] : DEFAULT_ENDPOINTS;
}

const REQUEST_TIMEOUT_MS = 9_000;
const CONNECT_TIMEOUT_MS = 7_000;

type AnyMessage = Record<string, unknown>;
type Pending = {
  resolve: (value: AnyMessage) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class DerivError extends Error {
  code: string;
  constructor(message: string, code = "deriv_error") {
    super(message);
    this.name = "DerivError";
    this.code = code;
  }
}

export class DerivSession {
  private socket: WebSocket;
  private pending = new Map<number, Pending>();
  private counter = 0;
  private closed = false;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (raw) => this.handleMessage(raw.toString()));
    socket.on("close", () => this.failAll("Deriv socket closed"));
    socket.on("error", () => this.failAll("Deriv socket error"));
  }

  static async open(): Promise<DerivSession> {
    let lastError: Error | null = null;
    for (const endpoint of derivEndpoints()) {
      try {
        const socket = await new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(endpoint, { handshakeTimeout: CONNECT_TIMEOUT_MS });
          const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error("Deriv connection timed out"));
          }, CONNECT_TIMEOUT_MS);
          ws.once("open", () => {
            clearTimeout(timer);
            resolve(ws);
          });
          ws.once("error", (err) => {
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error("Deriv connection failed"));
          });
        });
        return new DerivSession(socket);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error("Deriv connection failed");
      }
    }
    throw new DerivError(lastError?.message ?? "Deriv feed unavailable", "feed_unavailable");
  }

  private handleMessage(raw: string) {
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
      this.pending.set(reqId, { resolve: resolve as (value: AnyMessage) => void, reject, timer });
      this.socket.send(JSON.stringify({ ...payload, req_id: reqId }));
    });
  }

  close() {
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

function asNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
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
/* Public market data                                                  */
/* ------------------------------------------------------------------ */

export async function fetchDerivTicks(symbol: string, count = 240): Promise<Tick[]> {
  const session = await DerivSession.open();
  try {
    const response = await session.request({
      ticks_history: symbol,
      style: "ticks",
      count,
      end: "latest",
    });
    const prices = (pick(response, "history", "prices") as unknown[]) ?? [];
    const times = (pick(response, "history", "times") as unknown[]) ?? [];
    const ticks: Tick[] = [];
    for (let i = 0; i < prices.length; i += 1) {
      const quote = asNumber(prices[i], NaN);
      const epoch = asNumber(times[i], 0);
      if (Number.isFinite(quote) && epoch > 0) ticks.push({ epoch, quote });
    }
    return ticks.sort((a, b) => a.epoch - b.epoch);
  } finally {
    session.close();
  }
}

export async function fetchDerivTicksSince(symbol: string, startEpoch: number, count = 60): Promise<Tick[]> {
  const session = await DerivSession.open();
  try {
    const response = await session.request({
      ticks_history: symbol,
      style: "ticks",
      start: Math.max(1, Math.floor(startEpoch) - 2),
      end: "latest",
      count: Math.max(10, count),
    });
    const prices = (pick(response, "history", "prices") as unknown[]) ?? [];
    const times = (pick(response, "history", "times") as unknown[]) ?? [];
    const ticks: Tick[] = [];
    for (let i = 0; i < prices.length; i += 1) {
      const quote = asNumber(prices[i], NaN);
      const epoch = asNumber(times[i], 0);
      if (Number.isFinite(quote) && epoch > 0) ticks.push({ epoch, quote });
    }
    return ticks.sort((a, b) => a.epoch - b.epoch);
  } finally {
    session.close();
  }
}

/* ------------------------------------------------------------------ */
/* Account                                                            */
/* ------------------------------------------------------------------ */

export type DerivAccountInfo = {
  loginId: string;
  currency: string;
  isVirtual: boolean;
  balance: number;
  email: string;
  country: string;
};

export async function authorizeDerivToken(token: string): Promise<DerivAccountInfo> {
  const session = await DerivSession.open();
  try {
    const response = await session.request({ authorize: token.trim() });
    const auth = (response.authorize as AnyMessage) ?? {};
    let balance = asNumber(pick(auth, "balance"), 0);
    try {
      const balResponse = await session.request({ balance: 1 });
      balance = asNumber(pick(balResponse, "balance", "balance"), balance);
    } catch {
      /* keep the authorize balance */
    }
    return {
      loginId: asString(auth.loginid),
      currency: asString(auth.currency, "USD"),
      isVirtual: asNumber(auth.is_virtual, 1) === 1,
      balance,
      email: asString(auth.email),
      country: asString(auth.country),
    };
  } finally {
    session.close();
  }
}

export async function fetchDerivBalance(token: string): Promise<number | null> {
  const session = await DerivSession.open();
  try {
    await session.request({ authorize: token });
    const response = await session.request({ balance: 1 });
    return asNumber(pick(response, "balance", "balance"), NaN);
  } catch {
    return null;
  } finally {
    session.close();
  }
}

/* ------------------------------------------------------------------ */
/* Trading                                                            */
/* ------------------------------------------------------------------ */

export function toDerivContractType(side: "RISE" | "FALL"): "CALL" | "PUT" {
  return side === "RISE" ? "CALL" : "PUT";
}

export type DerivProposal = {
  id: string;
  askPrice: number;
  payout: number;
  spot: number;
  longcode: string;
};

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
  symbol: string;
  side: "RISE" | "FALL";
  stake: number;
  duration: number;
  durationUnit: string;
  currency?: string;
}): Promise<DerivTradeResult> {
  const session = await DerivSession.open();
  try {
    const auth = await session.request({ authorize: input.token });
    const currency = input.currency ?? asString(pick(auth, "authorize", "currency"), "USD");

    const proposalResponse = await session.request({
      proposal: 1,
      amount: Number(input.stake.toFixed(2)),
      basis: "stake",
      contract_type: toDerivContractType(input.side),
      currency,
      duration: input.duration,
      duration_unit: input.durationUnit,
      symbol: input.symbol,
    });
    const proposal = (proposalResponse.proposal as AnyMessage) ?? {};
    const proposalId = asString(proposal.id);
    const askPrice = asNumber(proposal.ask_price, NaN);
    if (!proposalId || !Number.isFinite(askPrice) || askPrice <= 0) {
      throw new DerivError("Deriv did not return a valid proposal", "bad_proposal");
    }

    const buyResponse = await session.request({
      buy: proposalId,
      price: Math.min(askPrice, Number((askPrice * 1.02).toFixed(2))),
    });
    const buy = (buyResponse.buy as AnyMessage) ?? {};
    const contractId = asString(buy.contract_id);
    if (!contractId) throw new DerivError("Purchase was not confirmed by Deriv", "buy_failed");

    let entrySpot = asNumber(buy.entry_tick, asNumber(buy.start_time, NaN));
    let payout = asNumber(buy.payout, asNumber(proposal.payout, 0));
    let balanceAfter = asNumber(buy.balance_after, 0);
    try {
      const pocResponse = await session.request({ proposal_open_contract: 1, contract_id: Number(contractId) });
      const poc = (pocResponse.proposal_open_contract as AnyMessage) ?? {};
      entrySpot = asNumber(poc.entry_spot, entrySpot);
      payout = asNumber(poc.payout, payout);
      balanceAfter = asNumber(poc.balance_after, balanceAfter);
    } catch {
      /* portfolio stream will fill the gaps on the next cycle */
    }

    return {
      contractId,
      proposalId,
      buyPrice: asNumber(buy.buy_price, askPrice),
      payout,
      entrySpot,
      entryEpoch: Math.floor(Date.now() / 1000),
      balanceAfter,
      longcode: asString(proposal.longcode),
    };
  } finally {
    session.close();
  }
}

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

export async function fetchDerivContract(token: string, contractId: string): Promise<DerivContractState> {
  const session = await DerivSession.open();
  try {
    await session.request({ authorize: token });
    const response = await session.request({ proposal_open_contract: 1, contract_id: Number(contractId) });
    const poc = (response.proposal_open_contract as AnyMessage) ?? {};
    const isSold = asNumber(poc.is_sold, 0) === 1;
    const statusText = asString(poc.status, "open").toLowerCase();
    const profit = asNumber(poc.profit, 0);
    let status: DerivContractState["status"] = "open";
    if (isSold || statusText === "sold") {
      status = profit > 0 ? "won" : profit < 0 ? "lost" : "unknown";
    }
    return {
      status,
      profit,
      exitSpot: asNumber(poc.exit_tick, NaN) ? asNumber(poc.exit_tick) : null,
      entrySpot: asNumber(poc.entry_tick, NaN) ? asNumber(poc.entry_tick) : null,
      payout: asNumber(poc.payout, NaN) ? asNumber(poc.payout) : null,
      currentSpot: asNumber(poc.current_spot, NaN) ? asNumber(poc.current_spot) : null,
      isSold,
      longcode: asString(poc.longcode),
    };
  } finally {
    session.close();
  }
}
