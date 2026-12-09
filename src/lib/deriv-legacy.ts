import WebSocket from "ws";
import type { Tick } from "@/lib/analysis";
import { DerivError } from "@/lib/deriv-auth";

/**
 * Deriv legacy WebSocket API (v3) — the API that accepts the Personal Access
 * Tokens issued at `app.deriv.com/account/api-token`.
 *
 *   wss://ws.derivws.com/websockets/v3?app_id=<app id>
 *   → { authorize: "<token>", req_id: 1 }        (auth is a message, not a header)
 *   → { ticks_history: …, style: "ticks", … } / { ticks: …, subscribe: 1 }
 *   → { proposal: 1, symbol: …, … } → { buy: "<proposal id>" } → { proposal_open_contract: 1 }
 *
 * Field names differ from v1: `symbol` (not `underlying_symbol`) and a token
 * authorises exactly one account. v1 (api.derivws.com) is preferred whenever the
 * deployment has an app id and the account was resolved there; this client is the
 * compatibility path for legacy tokens. See `src/lib/deriv-auth.ts`.
 */

const PROBE_TIMEOUT_MS = 12_000;
const REQUEST_TIMEOUT_MS = 15_000;
const PING_MS = 25_000;

export function legacyEndpoint(): string {
  const override = process.env.DERIV_LEGACY_WS_URL?.trim();
  if (override) return override;
  const appId = process.env.DERIV_APP_ID?.trim() || "1089";
  return `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(appId)}&l=EN`;
}

type AnyMessage = Record<string, unknown>;

function pick(obj: unknown, ...keys: string[]): unknown {
  let current: unknown = obj;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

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

/** One legacy v3 session with keep-alive and req_id correlation. */
export class LegacySession {
  private socket: WebSocket;
  private pending = new Map<number, { resolve: (value: AnyMessage) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private counter = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private authorized = false;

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
          /* the close handler cleans up */
        }
      }
    }, PING_MS);
    this.pingTimer.unref?.();
  }

  static connect(url: string = legacyEndpoint(), timeoutMs = PROBE_TIMEOUT_MS): Promise<LegacySession> {
    return new Promise<LegacySession>((resolve, reject) => {
      const socket = new WebSocket(url, { handshakeTimeout: timeoutMs, perMessageDeflate: false });
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new DerivError("Deriv legacy connection timed out", "connect_timeout", 0));
      }, timeoutMs);
      timer.unref?.();
      socket.once("open", () => {
        clearTimeout(timer);
        resolve(new LegacySession(socket));
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(
          new DerivError(
            error instanceof Error ? error.message : "Deriv legacy connection failed",
            "connect_failed",
            0,
          ),
        );
      });
    });
  }

  /** Authenticate; throws a DerivError carrying Deriv's own code/message. */
  async authorize(token: string): Promise<AnyMessage> {
    const response = await this.request({ authorize: token });
    const auth = response.authorize as AnyMessage | undefined;
    if (!auth || !asString(auth.loginid)) {
      throw new DerivError("Deriv did not confirm the token", "authorize_failed", 401);
    }
    this.authorized = true;
    return auth;
  }

  get isAuthorized(): boolean {
    return this.authorized;
  }

  request(payload: AnyMessage, timeoutMs = REQUEST_TIMEOUT_MS): Promise<AnyMessage> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new DerivError("Deriv socket is not open", "socket_closed", 0));
    }
    this.counter += 1;
    const reqId = this.counter;
    return new Promise<AnyMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new DerivError("Deriv request timed out", "timeout", 0));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ ...payload, req_id: reqId }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new DerivError("Could not send to Deriv", "send_failed", 0));
      }
    });
  }

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.failAll("Deriv socket closed");
    try {
      this.socket.removeAllListeners();
      this.socket.close();
    } catch {
      /* already closed */
    }
  }

  private handle(raw: string) {
    let message: AnyMessage;
    try {
      message = JSON.parse(raw) as AnyMessage;
    } catch {
      return;
    }
    const reqId = typeof message.req_id === "number" ? message.req_id : null;
    if (reqId === null) return; // subscription pushes are consumed elsewhere
    const pending = this.pending.get(reqId);
    if (!pending) return;
    this.pending.delete(reqId);
    clearTimeout(pending.timer);
    const error = message.error as AnyMessage | undefined;
    if (error) {
      const code = asString(error.code, "deriv_error");
      // Legacy code names are stable; keep them so callers can branch on them.
      pending.reject(new DerivError(asString(error.message, code), code, code.toLowerCase().includes("token") ? 401 : 0));
      return;
    }
    pending.resolve(message);
  }

  private failAll(reason: string) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new DerivError(reason, "socket_closed", 0));
    }
    this.pending.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Probe                                                              */
/* ------------------------------------------------------------------ */

export type LegacyAccountInfo = {
  loginId: string;
  currency: string;
  balance: number;
  isVirtual: boolean;
  accountType: "demo" | "real";
  country?: string;
};

/**
 * Verify a legacy token. Returns the account it authorises, or throws a
 * DerivError with Deriv's own explanation (InvalidToken, expired, scope…).
 */
export async function probeLegacyToken(token: string): Promise<LegacyAccountInfo> {
  const session = await LegacySession.connect();
  try {
    const auth = await session.authorize(token);
    const loginId = asString(auth.loginid);
    const isVirtual = asNumber(auth.is_virtual, loginId.startsWith("VRTC") ? 1 : 0) === 1;
    let balance = asNumber(auth.balance, NaN);
    if (!Number.isFinite(balance)) {
      try {
        const balanceResponse = await session.request({ balance: 1 });
        balance = asNumber(pick(balanceResponse, "balance", "balance"), 0);
      } catch {
        balance = 0;
      }
    }
    return {
      loginId,
      currency: asString(auth.currency, "USD"),
      balance: Number.isFinite(balance) ? balance : 0,
      isVirtual,
      accountType: isVirtual ? "demo" : "real",
      country: asString(auth.country) || undefined,
    };
  } finally {
    session.close();
  }
}

/* ------------------------------------------------------------------ */
/* Market data + trading                                              */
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

export async function legacyTicks(symbol: string, count = 240): Promise<Tick[]> {
  const session = await LegacySession.connect();
  try {
    const response = await session.request({ ticks_history: symbol, style: "ticks", count, end: "latest" });
    return ticksFromHistory(response);
  } finally {
    session.close();
  }
}

export async function legacyTicksSince(symbol: string, startEpoch: number, count = 60): Promise<Tick[]> {
  const session = await LegacySession.connect();
  try {
    const response = await session.request({
      ticks_history: symbol,
      style: "ticks",
      start: Math.max(1, Math.floor(startEpoch) - 2),
      end: "latest",
      count: Math.max(10, count),
    });
    return ticksFromHistory(response);
  } finally {
    session.close();
  }
}

export async function legacyBalance(token: string): Promise<number | null> {
  const session = await LegacySession.connect();
  try {
    await session.authorize(token);
    const response = await session.request({ balance: 1 });
    const value = asNumber(pick(response, "balance", "balance"), NaN);
    return Number.isFinite(value) ? value : null;
  } finally {
    session.close();
  }
}

export type LegacyTradeResult = {
  contractId: string;
  proposalId: string;
  buyPrice: number;
  payout: number;
  entrySpot: number;
  entryEpoch: number;
  balanceAfter: number;
  longcode: string;
};

export async function legacyPlaceTrade(input: {
  token: string;
  symbol: string;
  side: "RISE" | "FALL";
  stake: number;
  duration: number;
  durationUnit: string;
  currency?: string;
}): Promise<LegacyTradeResult> {
  const session = await LegacySession.connect();
  try {
    await session.authorize(input.token);
    const proposalResponse = await session.request({
      proposal: 1,
      amount: Number(input.stake.toFixed(2)),
      basis: "stake",
      contract_type: input.side === "RISE" ? "CALL" : "PUT",
      currency: input.currency ?? "USD",
      duration: input.duration,
      duration_unit: input.durationUnit,
      // Legacy field name — v1 renamed this to `underlying_symbol`.
      symbol: input.symbol,
    });
    const proposal = (proposalResponse.proposal as AnyMessage) ?? {};
    const proposalId = asString(proposal.id);
    const askPrice = asNumber(proposal.ask_price, NaN);
    if (!proposalId || !Number.isFinite(askPrice) || askPrice <= 0) {
      throw new DerivError("Deriv did not return a valid proposal", "bad_proposal", 0);
    }

    const buyResponse = await session.request({ buy: proposalId, price: askPrice });
    const buy = (buyResponse.buy as AnyMessage) ?? {};
    const contractId = asString(buy.contract_id);
    if (!contractId) {
      const detail = JSON.stringify(buyResponse).slice(0, 400);
      throw new DerivError(
        `Deriv accepted the buy request but returned no contract id. Deriv replied: ${detail}`,
        "buy_failed",
        0,
      );
    }

    let entrySpot = asNumber(proposal.spot, NaN);
    let payout = asNumber(buy.payout, asNumber(proposal.payout, 0));
    let balanceAfter = asNumber(buy.balance_after, 0);
    try {
      const contract = await session.request({ proposal_open_contract: 1, contract_id: Number(contractId) });
      const poc = (contract.proposal_open_contract as AnyMessage) ?? {};
      entrySpot = asNumber(poc.entry_spot ?? poc.entry_tick, entrySpot);
      payout = asNumber(poc.payout, payout);
      balanceAfter = asNumber(poc.balance_after, balanceAfter);
    } catch {
      /* the next cycle reconciles from the contract */
    }

    return {
      contractId,
      proposalId,
      buyPrice: asNumber(buy.buy_price, askPrice),
      payout,
      entrySpot: Number.isFinite(entrySpot) ? entrySpot : 0,
      entryEpoch: asNumber(buy.purchase_time, Math.floor(Date.now() / 1000)),
      balanceAfter,
      longcode: asString(buy.longcode) || asString(proposal.longcode),
    };
  } finally {
    session.close();
  }
}

export type LegacyContractState = {
  status: "open" | "won" | "lost" | "unknown";
  profit: number;
  exitSpot: number | null;
  entrySpot: number | null;
  payout: number | null;
  currentSpot: number | null;
  isSold: boolean;
  longcode: string;
};

export async function legacyContract(token: string, contractId: string): Promise<LegacyContractState> {
  const session = await LegacySession.connect();
  try {
    await session.authorize(token);
    const response = await session.request({ proposal_open_contract: 1, contract_id: Number(contractId) });
    const poc = (response.proposal_open_contract as AnyMessage) ?? {};
    const isSold = asNumber(poc.is_sold, 0) === 1;
    const profit = asNumber(poc.profit, 0);
    const statusText = asString(poc.status, "open").toLowerCase();
    let status: LegacyContractState["status"] = "open";
    if (isSold || statusText === "sold" || asNumber(poc.is_expired, 0) === 1) {
      status = profit > 0 ? "won" : profit < 0 ? "lost" : "unknown";
    }
    const exitSpot = asNumber(poc.exit_spot, NaN);
    const entrySpot = asNumber(poc.entry_spot ?? poc.entry_tick, NaN);
    const currentSpot = asNumber(poc.current_spot, NaN);
    const payout = asNumber(poc.payout, NaN);
    return {
      status,
      profit,
      exitSpot: Number.isFinite(exitSpot) ? exitSpot : null,
      entrySpot: Number.isFinite(entrySpot) ? entrySpot : null,
      payout: Number.isFinite(payout) ? payout : null,
      currentSpot: Number.isFinite(currentSpot) ? currentSpot : null,
      isSold,
      longcode: asString(poc.longcode),
    };
  } finally {
    session.close();
  }
}
