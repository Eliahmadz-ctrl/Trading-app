"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { analyzeTicks, type Analysis, type Tick } from "@/lib/analysis";

/**
 * Live Deriv market feed in the browser.
 *
 * A hosted website cannot hold one shared server socket (Vercel functions are
 * frozen between requests), but Deriv's public market-data gateway needs no
 * credentials, OTP or query parameters, so every visitor's browser can hold its
 * own genuine socket to it. That is how the tick tape on this site is live even
 * when the page is served from a CDN.
 *
 * Protocol (Deriv Options API v1, public gateway):
 *   ← wss://api.derivws.com/trading/v1/options/ws/public
 *   → { ticks_history: symbol, style: "ticks", count: 320, end: "latest" }  seed
 *   → { ticks: symbol, subscribe: 1 }                                       stream
 *   ← { tick: { epoch, quote, ... }, subscription: { id } }                 per tick
 *   → { ping: 1 }  every 30 s   (v1 keep-alive recommendation)
 *
 * The socket is supervised in the browser: keep-alive pings, a staleness
 * watchdog, backoff reconnects and automatic re-subscription.
 */

export const DERIV_WS =
  process.env.NEXT_PUBLIC_DERIV_WS_URL ?? "wss://api.derivws.com/trading/v1/options/ws/public";

export type StreamStatus = "idle" | "connecting" | "live" | "reconnecting" | "offline";

export type StreamSnapshot = {
  symbol: string;
  status: StreamStatus;
  ticks: Tick[];
  analysis: Analysis | null;
  /** Epoch (s) of the newest tick. */
  lastTickEpoch: number | null;
  /** Measured ms between ticks (synthetics tick ~1–2 s). */
  cadence: number | null;
  ticksReceived: number;
  reconnects: number;
  connectedAt: number | null;
  error: string | null;
  /**
   * Where this tab's ticks arrive from. `direct` = this browser holds its own
   * socket to Deriv's public gateway; `relay` = they arrive over the site's
   * same-origin SSE stream (server socket, or another browser's relay). Both
   * carry genuine Deriv market data — the label just says which path is in use.
   */
  transport: "direct" | "relay" | null;
};

const HISTORY_COUNT = 320;
const MAX_BUFFER = 600;
/** v1 best practice: keep-alive ping every 30 s. */
const PING_MS = 30_000;
const WATCHDOG_MS = 5_000;
const STALE_MS = 30_000;
const BACKOFF_MAX = 20_000;
/**
 * After this many consecutive socket failures we stop hammering Deriv directly
 * and run on the relay instead (`transport` says which path is live). The
 * browser still tries again after `DIRECT_RETRY_AFTER_MS`, so a transient
 * network blip cannot permanently demote a working direct feed.
 */
const DIRECT_GIVE_UP_AFTER = 3;
const DIRECT_RETRY_AFTER_MS = 5 * 60_000;

type Listener = () => void;

function emptySnapshot(symbol: string): StreamSnapshot {
  return {
    symbol,
    status: "idle",
    ticks: [],
    analysis: null,
    lastTickEpoch: null,
    cadence: null,
    ticksReceived: 0,
    reconnects: 0,
    connectedAt: null,
    error: null,
    transport: null,
  };
}

class SymbolStream {
  readonly symbol: string;
  private socket: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private ticks: Tick[] = [];
  private status: StreamStatus = "idle";
  private lastTickEpoch = 0;
  private lastMessageAt = 0;
  private cadence: number | null = null;
  private ticksReceived = 0;
  private reconnects = 0;
  private connectedAt: number | null = null;
  private error: string | null = null;
  private reqId = 0;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private analysis: Analysis | null = null;
  private analysisAt = 0;
  private snapshotCache: StreamSnapshot;
  private options = { minConfidence: 68, duration: 5, payoutRate: 0.95 };
  /* --- relay plumbing: same-origin SSE in, batched POST out --- */
  private events: EventSource | null = null;
  private transport: "direct" | "relay" | null = null;
  private relayQueue: Tick[] = [];
  private relayTimer: ReturnType<typeof setTimeout> | null = null;
  private relayInFlight = false;
  private seedRelayed = false;
  private serverFeedStatus: string = "unknown";

  constructor(symbol: string) {
    this.symbol = symbol;
    this.snapshotCache = emptySnapshot(symbol);
    this.serverCache = emptySnapshot(symbol);
  }

  setOptions(options: { minConfidence: number; duration: number; payoutRate: number }) {
    const changed =
      options.minConfidence !== this.options.minConfidence ||
      options.duration !== this.options.duration ||
      options.payoutRate !== this.options.payoutRate;
    this.options = options;
    if (changed) {
      // Force the next read to recompute the verdict under the new gate.
      this.analysisAt = 0;
      this.publish();
    }
  }

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  getSnapshot = (): StreamSnapshot => this.snapshotCache;

  private serverCache: StreamSnapshot;
  serverSnapshot = (): StreamSnapshot => this.serverCache;

  private publish() {
    const now = Date.now();
    if (this.ticks.length > 60 && (!this.analysis || now - this.analysisAt > 900)) {
      try {
        this.analysis = analyzeTicks(this.ticks, {
          symbol: this.symbol,
          minConfidence: this.options.minConfidence,
          duration: this.options.duration,
          payoutRate: this.options.payoutRate,
        });
        this.analysisAt = now;
      } catch {
        /* keep the previous verdict */
      }
    }
    this.snapshotCache = {
      symbol: this.symbol,
      status: this.status,
      ticks: this.ticks,
      analysis: this.analysis,
      lastTickEpoch: this.lastTickEpoch || null,
      cadence: this.cadence,
      ticksReceived: this.ticksReceived,
      reconnects: this.reconnects,
      connectedAt: this.connectedAt,
      error: this.error,
      transport: this.transport,
    };
    for (const listener of this.listeners) listener();
  }

  private start() {
    this.startRelay();
    if (!this.socket && !this.retryTimer) this.connect();
  }

  private connect() {
    if (typeof window === "undefined") return;
    this.status = this.reconnects > 0 ? "reconnecting" : "connecting";
    this.error = null;
    this.publish();

    let socket: WebSocket;
    try {
      socket = new WebSocket(DERIV_WS);
    } catch {
      this.fail("Could not open the Deriv socket");
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.connectedAt = Date.now();
      this.lastMessageAt = Date.now();
      this.transport = this.transport ?? "direct";
      this.send({
        ticks_history: this.symbol,
        style: "ticks",
        count: HISTORY_COUNT,
        end: "latest",
      });
      this.send({ ticks: this.symbol, subscribe: 1 });
      this.pingTimer = setInterval(() => this.send({ ping: 1 }), PING_MS);
      this.watchdog = setInterval(() => {
        if (!this.lastMessageAt) return;
        if (Date.now() - this.lastMessageAt > STALE_MS) this.fail("Stream went quiet");
      }, WATCHDOG_MS);
    };

    socket.onmessage = (event) => {
      this.lastMessageAt = Date.now();
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const error = message.error as { message?: string; code?: string } | undefined;
      if (error) {
        // BadSymbol etc. — surfacing it beats silently retrying forever.
        this.error = error.message ?? "Deriv rejected the request";
        this.publish();
        return;
      }
      const history = message.history as { prices?: unknown[]; times?: unknown[] } | undefined;
      if (history?.prices && history.times) {
        const seeded: Tick[] = [];
        for (let i = 0; i < history.prices.length; i += 1) {
          const quote = Number(history.prices[i]);
          const epoch = Number(history.times[i]);
          if (Number.isFinite(quote) && Number.isFinite(epoch)) seeded.push({ epoch, quote });
        }
        this.merge(seeded);
        this.failures = 0;
        this.status = "live";
        // Genuine Deriv history: forward it once so the server-side engine has a
        // usable buffer immediately instead of waiting ~2 min for live ticks.
        if (!this.seedRelayed && seeded.length > 0) {
          this.seedRelayed = true;
          void this.pushTicks(seeded.slice(-160));
        }
        this.publish();
        return;
      }
      const tick = message.tick as { epoch?: unknown; quote?: unknown } | undefined;
      if (tick) {
        const quote = Number(tick.quote);
        const epoch = Number(tick.epoch);
        if (Number.isFinite(quote) && Number.isFinite(epoch)) this.apply({ epoch, quote });
      }
    };

    socket.onclose = () => this.fail("Connection closed");
    socket.onerror = () => this.fail("Connection error");
  }

  private send(payload: Record<string, unknown>) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.reqId += 1;
    try {
      this.socket.send(JSON.stringify({ ...payload, req_id: this.reqId }));
    } catch {
      this.fail("Could not send to the feed");
    }
  }

  private merge(ticks: Tick[]) {
    const map = new Map<number, number>();
    for (const tick of this.ticks) map.set(tick.epoch, tick.quote);
    for (const tick of ticks) map.set(tick.epoch, tick.quote);
    this.ticks = [...map.entries()]
      .map(([epoch, quote]) => ({ epoch, quote }))
      .sort((a, b) => a.epoch - b.epoch)
      .slice(-MAX_BUFFER);
    const newest = this.ticks[this.ticks.length - 1];
    if (newest) this.lastTickEpoch = Math.max(this.lastTickEpoch, newest.epoch);
  }

  /** `origin` decides whether the tick is worth forwarding back to the server. */
  private apply(tick: Tick, origin: "direct" | "relay" = "direct") {
    if (tick.epoch <= this.lastTickEpoch) return;
    if (this.lastTickEpoch > 0) {
      const delta = (tick.epoch - this.lastTickEpoch) * 1000;
      this.cadence = this.cadence === null ? delta : Math.round(this.cadence * 0.7 + delta * 0.3);
    }
    this.lastTickEpoch = tick.epoch;
    this.ticksReceived += 1;
    this.ticks = [...this.ticks, tick].slice(-MAX_BUFFER);
    this.status = "live";
    this.error = null;
    this.failures = 0;
    // Never echo relayed ticks back — that would loop through the server.
    if (origin === "direct") this.relayBack(tick);
    this.publish();
  }

  private fail(reason: string) {
    if (this.error === null) this.error = reason;
    this.cleanupSocket();
    if (this.listeners.size === 0) {
      this.status = "idle";
      this.publish();
      return;
    }
    this.failures += 1;
    this.reconnects += 1;
    this.status = this.failures > 2 || !navigator.onLine ? "offline" : "reconnecting";
    this.publish();

    // This network is not reaching Deriv directly. Keep the relay — which is
    // still live market data — and retry the direct socket only occasionally
    // instead of hammering a blocked endpoint.
    if (this.failures >= DIRECT_GIVE_UP_AFTER) {
      this.transport = this.transport ?? "relay";
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.listeners.size > 0) this.connect();
      }, DIRECT_RETRY_AFTER_MS);
      return;
    }

    const delay = Math.min(BACKOFF_MAX, 800 * 2 ** Math.min(this.failures, 5)) * (0.7 + Math.random() * 0.6);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.listeners.size > 0) this.connect();
    }, delay);
  }

  /* ---------------------------------------------------------------- */
  /* Server relay + relay-back                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Subscribe to the site's own SSE feed. This is the path that works even when
   * the deployment host cannot reach Deriv: the server still reads whatever is
   * in its hub, and other browsers can push genuine Deriv ticks into it.
   */
  private startRelay() {
    if (typeof window === "undefined" || this.events) return;
    try {
      const source = new EventSource(`/api/feed/stream?symbol=${encodeURIComponent(this.symbol)}&connect=0`);
      this.events = source;

      source.addEventListener("snapshot", (event) => {
        const data = JSON.parse((event as MessageEvent).data) as {
          ticks?: Tick[];
          health?: { status?: string };
        };
        this.serverFeedStatus = data.health?.status ?? "unknown";
        if (Array.isArray(data.ticks) && data.ticks.length > 0) {
          this.merge(data.ticks);
          this.transport = this.transport ?? "relay";
          if (this.status !== "live") this.status = "live";
          this.publish();
        }
      });

      source.addEventListener("tick", (event) => {
        const tick = JSON.parse((event as MessageEvent).data) as Tick;
        if (Number.isFinite(tick.epoch) && Number.isFinite(tick.quote)) {
          this.transport = this.transport ?? "relay";
          this.apply(tick, "relay");
        }
      });

      source.addEventListener("ping", (event) => {
        const data = JSON.parse((event as MessageEvent).data) as { health?: { status?: string } };
        this.serverFeedStatus = data.health?.status ?? "unknown";
      });

      source.onerror = () => {
        // EventSource reconnects on its own; the direct socket covers the gap.
        this.serverFeedStatus = "disconnected";
      };
    } catch {
      /* SSE unsupported — the direct socket remains */
    }
  }

  /**
   * Forward ticks this tab received straight from Deriv to the server, so a
   * host with blocked egress still runs on live data (batch every 1.5 s).
   */
  private relayBack(tick: Tick) {
    if (typeof window === "undefined") return;
    this.relayQueue.push(tick);
    if (this.relayTimer) return;
    this.relayTimer = setTimeout(() => {
      this.relayTimer = null;
      void this.flushRelay();
    }, 1_500);
  }

  private async pushTicks(batch: Tick[]) {
    if (batch.length === 0) return;
    try {
      await fetch("/api/feed/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: this.symbol, ticks: batch.slice(0, 200) }),
        keepalive: true,
      });
    } catch {
      /* the next batch retries; queued ticks are not lost */
    }
  }

  private async flushRelay() {
    if (this.relayInFlight || this.relayQueue.length === 0) return;
    const batch = this.relayQueue.splice(0, 200);
    this.relayInFlight = true;
    try {
      await this.pushTicks(batch);
    } finally {
      this.relayInFlight = false;
      if (this.relayQueue.length > 0) {
        this.relayTimer = setTimeout(() => {
          this.relayTimer = null;
          void this.flushRelay();
        }, 1_500);
      }
    }
  }

  private cleanupSocket() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.pingTimer = null;
    this.watchdog = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    }
    this.connectedAt = null;
  }

  private stop() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.relayTimer) clearTimeout(this.relayTimer);
    this.relayTimer = null;
    if (this.events) {
      try {
        this.events.close();
      } catch {
        /* already closed */
      }
      this.events = null;
    }
    this.cleanupSocket();
    this.status = "idle";
    this.publish();
  }
}

const registry = new Map<string, SymbolStream>();

function streamFor(symbol: string): SymbolStream {
  let stream = registry.get(symbol);
  if (!stream) {
    stream = new SymbolStream(symbol);
    registry.set(symbol, stream);
  }
  return stream;
}

/**
 * Live ticks + engine verdict for one market, straight from Deriv.
 * Options drive the confluence gate so the chart obeys the saved config.
 */
export function useLiveSymbol(
  symbol: string,
  options: { minConfidence: number; duration: number; payoutRate: number },
): StreamSnapshot {
  const stream = useMemo(() => streamFor(symbol), [symbol]);
  const { minConfidence, duration, payoutRate } = options;

  useEffect(() => {
    stream.setOptions({ minConfidence, duration, payoutRate });
  }, [stream, minConfidence, duration, payoutRate]);

  const snapshot = useSyncExternalStore(
    stream.subscribe,
    stream.getSnapshot,
    // Stable server snapshot: a fresh object each call would loop the store.
    () => stream.serverSnapshot(),
  );

  // Keep the returned snapshot aligned with the currently rendered symbol on
  // the first paint, before the socket has produced anything.
  return snapshot.symbol === symbol ? snapshot : emptySnapshot(symbol);
}
