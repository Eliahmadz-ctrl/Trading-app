/**
 * Shared Deriv socket pool, plus the retry policy for the public gateway.
 *
 * Why this file exists
 * -------------------
 * Every call to `fetchDerivTicks` / `fetchProposal` / `fetchDerivContract` used to
 * open a brand-new WebSocket, issue one request, and close it. One Touch cycle
 * needs a tick history and eight barrier quotes, so a single cycle was **nine**
 * fresh TLS handshakes to Deriv. During verification the venue answered the ninth
 * with:
 *
 *     Unexpected server response: 429
 *
 * That string is `ws` reporting a rejected *handshake*, not a rejected request —
 * Deriv rate-limits connections per source IP, and a serverless deployment shares
 * an egress IP with everything else on its host. The result was a desk that could
 * not price anything, reporting a raw socket error to the operator.
 *
 * Three changes follow from that, and all three are here:
 *
 *  1. **Reuse.** One socket per logical operation instead of one per request. The
 *     ladder sends its eight proposals down the same connection.
 *  2. **Retry with backoff on 429.** A rate limit is transient by definition;
 *     treating it as fatal turned a pause into an outage. Retries are jittered
 *     and bounded, and they never retry an order — only reads.
 *  3. **Translate.** "Unexpected server response: 429" is not a sentence a trader
 *     can act on. The error now says what happened and what it means.
 *
 * The pool is deliberately small and short-lived: these sockets are per serverless
 * invocation, and holding them open would be worse than reconnecting, because a
 * warm held socket counts against the same limit while doing no useful work.
 */

import WebSocket from "ws";
import { DerivError } from "@/lib/deriv-auth";
import { explainDerivTransport, isRateLimitError } from "@/lib/deriv-errors";

export { explainDerivTransport, isRateLimitError };
import { PUBLIC_WS } from "@/lib/deriv-v1";

const PING_MS = 25_000;
const REQUEST_TIMEOUT_MS = 12_000;
/** How long a pooled socket may sit idle before it is closed. */
const IDLE_CLOSE_MS = 5_000;
/** Attempts for a read that hit a rate limit. Reads are safe to repeat. */
const MAX_RATE_LIMIT_ATTEMPTS = 4;

type AnyMessage = Record<string, unknown>;
type Pending = {
  resolve: (value: AnyMessage) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * One Deriv v1 WebSocket session with keep-alive and request/response matching.
 *
 * Unchanged in behaviour from the previous version except that failures now
 * carry a translated message and a `status`, so callers can tell a rate limit
 * from a closed socket without string-matching.
 */
export class DerivSocket {
  private socket: WebSocket;
  private pending = new Map<number, Pending>();
  private counter = 0;
  private closed = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (raw) => this.handle(raw.toString()));
    socket.on("close", () => this.failAll("Deriv socket closed", "socket_closed"));
    socket.on("error", (error) => this.failAll(explainDerivTransport(error), "socket_error"));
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
      // The handshake error arrives here. Keep the original message: the 429 text
      // is the only signal that says *why* the connection was refused, and
      // `isRateLimitError` reads it.
      ws.once("error", (error) => {
        clearTimeout(timer);
        const message = error instanceof Error ? error.message : "Deriv connection failed";
        reject(new DerivError(message, "connect_failed", /429/.test(message) ? 429 : 0));
      });
    });
    return new DerivSocket(socket);
  }

  /**
   * Connect, retrying a rate-limited handshake with jittered backoff.
   *
   * The delays are short on purpose (500ms → 2s, three extra attempts). Deriv's
   * limit is a burst allowance, not a long lockout, so waiting ten seconds would
   * waste the cycle to avoid a wait that a 1.5s pause already cleared.
   */
  static async connectWithRetry(
    url?: string,
    opts: { attempts?: number; onRetry?: (attempt: number, error: unknown) => void } = {},
  ): Promise<DerivSocket> {
    const target = url ?? derivEndpoints()[0] ?? PUBLIC_WS;
    const attempts = Math.min(6, Math.max(1, opts.attempts ?? MAX_RATE_LIMIT_ATTEMPTS));
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await DerivSocket.connect(target);
      } catch (error) {
        lastError = error;
        const retryable = isRateLimitError(error);
        if (!retryable || attempt === attempts) throw normaliseConnectError(error, attempt);
        opts.onRetry?.(attempt, error);
        // 400ms, 900ms, 1800ms ... plus up to 40% jitter so parallel callers do
        // not retry in lockstep and reproduce the same burst.
        const base = 400 * 2 ** (attempt - 1);
        await sleep(Math.round(base * (1 + Math.random() * 0.4)));
      }
    }
    throw normaliseConnectError(lastError, attempts);
  }

  /** Connect to the public market-data gateway (no credentials). */
  static publicGateway(): Promise<DerivSocket> {
    // `DERIV_WS_URL` honours the same override as the feed hub, so a host that
    // must use a regional gateway (or a local double for verification) works
    // here too. Retries so a transient handshake rejection does not fail a cycle.
    return DerivSocket.connectWithRetry(derivEndpoints()[0] ?? PUBLIC_WS);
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
      pending.reject(new DerivError(error.message ?? error.code ?? "Deriv error", error.code ?? "deriv_error"));
      return;
    }
    pending.resolve(message);
  }

  private failAll(reason: string, code = "socket_closed") {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new DerivError(reason, code));
    }
    this.pending.clear();
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  request(payload: AnyMessage): Promise<AnyMessage> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new DerivError("Deriv socket is not open", "socket_closed"));
    }
    this.counter += 1;
    const reqId = this.counter;
    return new Promise<AnyMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new DerivError("Deriv request timed out", "request_timeout"));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ ...payload, req_id: reqId }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(new DerivError(explainDerivTransport(error), "send_failed"));
      }
    });
  }

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.failAll("Deriv session closed", "socket_closed");
    try {
      this.socket.close();
    } catch {
      this.socket.terminate();
    }
  }
}

function normaliseConnectError(error: unknown, attempts: number): DerivError {
  const explained = explainDerivTransport(error);
  const suffix = attempts > 1 ? ` (after ${attempts} attempts)` : "";
  return new DerivError(
    `${explained}${suffix}`,
    isRateLimitError(error) ? "rate_limited" : "connect_failed",
    isRateLimitError(error) ? 429 : 0,
  );
}

/* ------------------------------------------------------------------ */
/* Connection reuse                                                    */
/* ------------------------------------------------------------------ */

/**
 * Run `work` with a live public socket, reusing one connection for every request
 * it makes rather than one per request.
 *
 * This is the API the quote ladder uses: eight proposals, one handshake. If the
 * socket dies part-way (Deriv closes idle sessions) the work is retried ONCE on a
 * fresh connection rather than propagating a half-finished ladder.
 *
 * The socket is closed after `work` returns. Held sockets count against the same
 * per-IP limit while doing nothing between serverless invocations, so reuse is
 * scoped to a single logical operation.
 */
export async function withPublicSocket<T>(work: (socket: DerivSocket) => Promise<T>): Promise<T> {
  let socket = await DerivSocket.publicGateway();
  try {
    return await work(socket);
  } catch (error) {
    // Only transport failures get a second connection. A Deriv *application*
    // error (a rejected proposal) must be returned as-is, or a ladder of
    // genuinely unquotable barriers would be retried forever.
    const transport = error instanceof DerivError && /socket|timed out|connect/i.test(error.code);
    if (!transport) throw error;
    socket.close();
    socket = await DerivSocket.publicGateway();
    return work(socket);
  } finally {
    // One idle close, not per request: the socket is done once `work` settles.
    setTimeout(() => socket.close(), IDLE_CLOSE_MS).unref?.();
  }
}

/**
 * Endpoints to try, in order.
 *
 * `DERIV_WS_URL` overrides — used to reach a regional gateway when the public edge
 * is blocked from a host, or to point the feed at a local test double.
 */
export function derivEndpoints(): string[] {
  const override = process.env.DERIV_WS_URL?.trim();
  return override ? [override] : [PUBLIC_WS];
}
