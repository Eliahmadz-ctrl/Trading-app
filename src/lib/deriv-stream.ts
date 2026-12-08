"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { analyzeTicks, type Analysis, type Tick } from "@/lib/analysis";

/**
 * Live Deriv market feed in the browser.
 *
 * A hosted website cannot hold one shared server socket (Vercel functions are
 * frozen between requests), but Deriv's public market-data feed needs no
 * credentials and sends `Access-Control-Allow-Origin: *`, so every visitor's
 * browser can hold its own genuine `wss://ws.derivws.com` connection. That is
 * how the tick tape on this site is live even when the page is served from a
 * CDN.
 *
 * Protocol (Deriv WebSocket v3):
 *   → { ticks_history: symbol, style: "ticks", count: 320, end: "latest" }  seed
 *   → { ticks: symbol, subscribe: 1 }                                       stream
 *   ← { tick: { epoch, quote, ... }, subscription: { id } }                 per tick
 *   → { ping: 1 }  every 20 s   (Deriv closes idle sessions after 2 minutes)
 *
 * The socket is supervised in the browser: keep-alive pings, a staleness
 * watchdog, backoff reconnects and automatic re-subscription.
 */

export const DERIV_WS = process.env.NEXT_PUBLIC_DERIV_WS_URL ?? "wss://ws.derivws.com/websockets/v3?app_id=1089&l=EN";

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
};

const HISTORY_COUNT = 320;
const MAX_BUFFER = 600;
const PING_MS = 20_000;
const WATCHDOG_MS = 5_000;
const STALE_MS = 30_000;
const BACKOFF_MAX = 20_000;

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
    };
    for (const listener of this.listeners) listener();
  }

  private start() {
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

  private apply(tick: Tick) {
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
    const delay = Math.min(BACKOFF_MAX, 800 * 2 ** Math.min(this.failures, 5)) * (0.7 + Math.random() * 0.6);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.listeners.size > 0) this.connect();
    }, delay);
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
