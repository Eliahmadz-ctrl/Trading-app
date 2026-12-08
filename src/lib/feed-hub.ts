import WebSocket from "ws";
import type { Tick } from "@/lib/analysis";
import { DerivError, derivEndpoints } from "@/lib/deriv-trading";

/**
 * Persistent Deriv tick feed.
 *
 * One long-lived WebSocket per symbol, opened once and kept open for the life
 * of the process:
 *
 *   ticks_history  → seed the rolling buffer
 *   ticks subscribe → stream every new tick (push, not poll)
 *
 * The socket is supervised: heartbeats detect dead peers, a watchdog forces a
 * reconnect when the stream goes quiet, and exponential backoff with jitter
 * prevents reconnect storms. Subscribers are notified on every applied tick so
 * the engine can react immediately instead of waiting for its poll interval.
 *
 * Subscriptions are reference counted: the hub streams `R_100` (the engine's
 * working market) permanently, plus whatever the terminal is currently viewing.
 */

export type FeedStatus = "idle" | "connecting" | "live" | "reconnecting" | "blocked";

export type FeedHealth = {
  status: FeedStatus;
  /** Ticks currently buffered for this symbol. */
  buffered: number;
  /** How many ticks the socket has pushed this session. */
  ticksReceived: number;
  /** Epoch (seconds) of the newest tick. */
  lastTickAt: number | null;
  /** ms between the last two pushed ticks — Deriv synthetics tick ~1–2 s. */
  tickIntervalMs: number | null;
  connectedAt: string | null;
  lastMessageAt: string | null;
  reconnects: number;
  consecutiveFailures: number;
  nextRetryInMs: number | null;
  error: string | null;
  /** Where the last applied tick came from. Both are real Deriv market data. */
  source: "server" | "browser-relay";
  /**
   * market   — our own socket to Deriv's public gateway is up and ticking
   * relayed  — ticks arrive through a browser relay (real Deriv data, but this
   *            host cannot reach Deriv itself)
   * starting — nothing applied yet, first connection attempt in flight
   * offline  — nothing applied and attempts are failing
   */
  dataPath: "market" | "relayed" | "starting" | "offline";
};

const HISTORY_COUNT = 320;
const MAX_BUFFER = 600;
const HEARTBEAT_MS = 20_000;
const WATCHDOG_MS = 8_000;
/** A synthetic index ticks every ~1–2 s; silence this long means a dead peer. */
const STALE_AFTER_MS = 20_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** While a browser relay supplies live ticks, probe the direct socket this often. */
const RELAY_RETRY_MS = 60_000;
/** Keep at most this many idle symbols streaming besides pinned ones. */
const MAX_ACTIVE_SYMBOLS = 6;

type Listener = (symbol: string, tick: Tick) => void;

type Subscriber = {
  symbol: string;
  resolve: (tick: Tick) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

type Channel = {
  symbol: string;
  buffer: Tick[];
  refs: number;
  pinned: boolean;
  socket: WebSocket | null;
  status: FeedStatus;
  /** Subscription id Deriv returned for the `ticks` stream. */
  subscriptionId: string | null;
  ticksReceived: number;
  tickIntervalMs: number | null;
  lastTickEpoch: number;
  connectedAt: number | null;
  lastMessageAt: number | null;
  reconnects: number;
  consecutiveFailures: number;
  nextRetryAt: number | null;
  error: string | null;
  /** Who produced the ticks last: our own server socket, or a browser relay. */
  source: "server" | "browser-relay";
  retryTimer: ReturnType<typeof setTimeout> | null;
  watchdog: ReturnType<typeof setInterval> | null;
  heartbeat: ReturnType<typeof setInterval> | null;
  /** Guards against a slow socket resolving after it was replaced. */
  generation: number;
  waiters: Set<Subscriber>;
  onTick: Set<Listener>;
};

type HubGlobals = typeof globalThis & {
  __pulsebotFeedHub?: FeedHub;
};

function backoffMs(failures: number): number {
  const exponent = Math.min(failures, 5);
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

export class FeedHub {
  private channels = new Map<string, Channel>();
  private sockets = new Set<WebSocket>();

  /* ---------------------------------------------------------------- */
  /* Public API                                                        */
  /* ---------------------------------------------------------------- */

  /** Start (or keep) streaming a symbol. Returns the channel buffer. */
  ensure(
    symbol: string,
    options: { pinned?: boolean; awaitFirst?: boolean; connect?: boolean } = {},
  ): Tick[] {
    const channel = this.channel(symbol);
    if (options.pinned) channel.pinned = true;
    // `connect: false` is for paths that will supply ticks themselves — a
    // browser that can reach Deriv when this host's egress is blocked. Without
    // it, every request would start a doomed socket and endless backoff.
    if (options.connect !== false && !channel.socket) this.connect(channel);
    this.evictIdle();
    return channel.buffer;
  }

  /** Buffered ticks for a symbol without forcing a new connection. */
  peek(symbol: string): Tick[] {
    return this.channels.get(symbol)?.buffer ?? [];
  }

  has(symbol: string): boolean {
    return (this.channels.get(symbol)?.buffer.length ?? 0) > 0;
  }

  /** Called by views: keeps the symbol streaming until the returned fn runs. */
  retain(symbol: string): () => void {
    const channel = this.channel(symbol);
    channel.refs += 1;
    if (!channel.socket) this.connect(channel);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      channel.refs = Math.max(0, channel.refs - 1);
      this.evictIdle();
    };
  }

  /** Subscribe to every applied tick for a symbol. */
  onTick(symbol: string, listener: Listener): () => void {
    const channel = this.channel(symbol);
    channel.onTick.add(listener);
    if (!channel.socket) this.connect(channel);
    return () => {
      channel.onTick.delete(listener);
    };
  }

  /** Resolves with the next pushed tick, or rejects on timeout. */
  nextTick(symbol: string, timeoutMs = 8_000): Promise<Tick> {
    const channel = this.channel(symbol);
    if (!channel.socket) this.connect(channel);
    return new Promise<Tick>((resolve, reject) => {
      const waiter: Subscriber = { symbol, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        channel.waiters.delete(waiter);
        reject(new DerivError("Timed out waiting for a live tick", "tick_timeout"));
      }, timeoutMs);
      channel.waiters.add(waiter);
    });
  }

  health(symbol?: string): FeedHealth | Record<string, FeedHealth> {
    if (symbol) return this.channelHealth(this.channel(symbol));
    const out: Record<string, FeedHealth> = {};
    for (const [key, channel] of this.channels) out[key] = this.channelHealth(channel);
    return out;
  }

  /** Close every socket — used by tests and graceful shutdown. */
  shutdown(): void {
    for (const channel of this.channels.values()) this.dispose(channel);
    for (const socket of this.sockets) {
      try {
        socket.terminate();
      } catch {
        /* already gone */
      }
    }
    this.sockets.clear();
    this.channels.clear();
  }

  /* ---------------------------------------------------------------- */
  /* Channel lifecycle                                                 */
  /* ---------------------------------------------------------------- */

  private channel(symbol: string): Channel {
    const existing = this.channels.get(symbol);
    if (existing) return existing;
    const created: Channel = {
      symbol,
      buffer: [],
      refs: 0,
      pinned: false,
      socket: null,
      status: "idle",
      subscriptionId: null,
      ticksReceived: 0,
      tickIntervalMs: null,
      lastTickEpoch: 0,
      connectedAt: null,
      lastMessageAt: null,
      reconnects: 0,
      consecutiveFailures: 0,
      nextRetryAt: null,
      error: null,
      source: "server",
      retryTimer: null,
      watchdog: null,
      heartbeat: null,
      generation: 0,
      waiters: new Set(),
      onTick: new Set(),
    };
    this.channels.set(symbol, created);
    return created;
  }

  /** Drop idle, unsubscribed channels so the hub never leaks sockets. */
  private evictIdle() {
    const active = [...this.channels.values()].filter((channel) => channel.socket || channel.refs > 0);
    if (active.length <= MAX_ACTIVE_SYMBOLS) return;
    const idle = active
      .filter((channel) => !channel.pinned && channel.refs === 0)
      .sort((a, b) => (a.lastMessageAt ?? 0) - (b.lastMessageAt ?? 0));
    for (const channel of idle.slice(0, active.length - MAX_ACTIVE_SYMBOLS)) {
      this.dispose(channel);
      this.channels.delete(channel.symbol);
    }
  }

  private async connect(channel: Channel) {
    if (channel.socket) return;
    channel.generation += 1;
    const generation = channel.generation;
    channel.status = channel.reconnects > 0 ? "reconnecting" : "connecting";
    channel.nextRetryAt = null;

    let socket: WebSocket;
    try {
      socket = await openSocket();
    } catch (error) {
      if (generation !== channel.generation) return;
      this.failed(channel, error instanceof Error ? error.message : "Deriv feed unreachable");
      return;
    }

    if (generation !== channel.generation) {
      socket.terminate();
      return;
    }

    channel.socket = socket;
    channel.error = null;
    this.sockets.add(socket);

    socket.on("message", (raw) => {
      if (channel.socket !== socket) return;
      void this.onMessage(channel, raw.toString());
    });
    socket.on("close", () => {
      if (channel.socket !== socket) return;
      this.teardown(channel, channel.error ?? "Deriv closed the feed connection");
    });
    socket.on("error", (err) => {
      if (channel.socket !== socket) return;
      channel.error = err instanceof Error ? err.message : "Deriv socket error";
    });

    // Seed the rolling buffer, then subscribe to the live stream.
    this.request(channel, {
      ticks_history: channel.symbol,
      style: "ticks",
      count: HISTORY_COUNT,
      end: "latest",
      subscribe: 1,
    }).catch((error: unknown) => {
      if (channel.socket !== socket) return;
      this.failed(channel, error instanceof Error ? error.message : "Deriv history request failed");
    });

    this.startHeartbeat(channel);
  }

  private startHeartbeat(channel: Channel) {
    this.stopTimers(channel);
    channel.heartbeat = setInterval(() => {
      const socket = channel.socket;
      if (!socket) return;
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify({ ping: 1 }));
      } catch {
        this.teardown(channel, "Heartbeat failed");
      }
    }, HEARTBEAT_MS);
    channel.watchdog = setInterval(() => {
      const last = channel.lastMessageAt;
      if (last === null) return;
      if (Date.now() - last > STALE_AFTER_MS) {
        this.teardown(channel, `No ticks for ${Math.round((Date.now() - last) / 1000)}s`);
      }
    }, WATCHDOG_MS);
    channel.heartbeat.unref?.();
    channel.watchdog.unref?.();
  }

  private stopTimers(channel: Channel) {
    if (channel.heartbeat) clearInterval(channel.heartbeat);
    if (channel.watchdog) clearInterval(channel.watchdog);
    channel.heartbeat = null;
    channel.watchdog = null;
  }

  /* ---------------------------------------------------------------- */
  /* Wire protocol                                                     */
  /* ---------------------------------------------------------------- */

  private reqCounter = 0;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  private request(channel: Channel, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const socket = channel.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new DerivError("Feed socket is not open", "socket_closed"));
    }
    this.reqCounter += 1;
    const reqId = this.reqCounter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new DerivError("Deriv request timed out", "timeout"));
      }, 10_000);
      timer.unref?.();
      this.pending.set(reqId, { resolve, reject, timer });
      socket.send(JSON.stringify({ ...payload, req_id: reqId }));
    });
  }

  private async onMessage(channel: Channel, raw: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    channel.lastMessageAt = Date.now();

    const reqId = typeof message.req_id === "number" ? message.req_id : undefined;
    if (reqId !== undefined) {
      const pending = this.pending.get(reqId);
      if (pending) {
        this.pending.delete(reqId);
        clearTimeout(pending.timer);
        const error = message.error as { message?: string; code?: string } | undefined;
        if (error) {
          pending.reject(new DerivError(error.message ?? "Deriv request failed", error.code ?? "api_error"));
        } else {
          pending.resolve(message);
        }
      }
    }

    // Heartbeat reply.
    if (message.pong === 1 || message.ping === 1) {
      if (message.ping === 1) {
        try {
          channel.socket?.send(JSON.stringify({ pong: 1 }));
        } catch {
          /* ignore */
        }
      }
      return;
    }

    const error = message.error as { message?: string; code?: string } | undefined;
    if (error) {
      channel.error = error.message ?? "Deriv error";
      this.failed(channel, channel.error);
      return;
    }

    const tickMessage = message.tick as Record<string, unknown> | undefined;
    if (tickMessage) {
      const quote = Number(tickMessage.quote);
      const epoch = Number(tickMessage.epoch);
      if (Number.isFinite(quote) && Number.isFinite(epoch)) {
        this.applyTick(channel, { epoch, quote });
      }
      const subscription = message.subscription as { id?: string } | undefined;
      if (subscription?.id) this.subscribed(channel, subscription.id);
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
      this.seed(channel, seeded);
      const subscription = message.subscription as { id?: string } | undefined;
      if (subscription?.id) this.subscribed(channel, subscription.id);
      return;
    }

    if (message.msg_type === "ping" || message.echo_req) {
      // Echo of history/ping with no payload — nothing to apply.
      return;
    }
  }

  private subscribed(channel: Channel, id: string) {
    if (channel.subscriptionId === id) return;
    channel.subscriptionId = id;
    channel.status = "live";
    channel.connectedAt = Date.now();
    channel.consecutiveFailures = 0;
    channel.nextRetryAt = null;
  }

  private seed(channel: Channel, ticks: Tick[]) {
    const merged = new Map<number, number>();
    for (const tick of channel.buffer) merged.set(tick.epoch, tick.quote);
    for (const tick of ticks) merged.set(tick.epoch, tick.quote);
    channel.buffer = [...merged.entries()]
      .map(([epoch, quote]) => ({ epoch, quote }))
      .sort((a, b) => a.epoch - b.epoch)
      .slice(-MAX_BUFFER);
    channel.status = "live";
    channel.connectedAt = channel.connectedAt ?? Date.now();
    channel.consecutiveFailures = 0;
    if (channel.lastTickEpoch === 0 && channel.buffer.length > 0) {
      channel.lastTickEpoch = channel.buffer[channel.buffer.length - 1].epoch;
      channel.lastMessageAt = Date.now();
    }
  }

  private applyTick(channel: Channel, tick: Tick) {
    if (tick.epoch <= channel.lastTickEpoch) {
      // Duplicate or out-of-order replay — buffer it but don't count it twice.
      if (!channel.buffer.some((candidate) => candidate.epoch === tick.epoch)) {
        channel.buffer = [...channel.buffer, tick].sort((a, b) => a.epoch - b.epoch).slice(-MAX_BUFFER);
      }
      return;
    }
    if (channel.lastTickEpoch > 0) {
      const delta = (tick.epoch - channel.lastTickEpoch) * 1000;
      channel.tickIntervalMs =
        channel.tickIntervalMs === null ? delta : Math.round(channel.tickIntervalMs * 0.7 + delta * 0.3);
    }
    channel.lastTickEpoch = tick.epoch;
    channel.ticksReceived += 1;
    channel.buffer = [...channel.buffer, tick].slice(-MAX_BUFFER);
    channel.status = "live";
    channel.consecutiveFailures = 0;
    channel.error = null;

    for (const waiter of channel.waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(tick);
    }
    channel.waiters.clear();

    for (const listener of channel.onTick) {
      try {
        listener(channel.symbol, tick);
      } catch {
        /* a listener must never break the stream */
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* External ingest                                                   */
  /* ---------------------------------------------------------------- */

  /**
   * Accept a tick observed by a *browser* (Deriv's public gateway, reached from
   * a visitor's own network) instead of by this server.
   *
   * Why this exists: a deployment host may not be able to open outbound WSS to
   * Deriv (corporate egress proxies, some serverless networks). The visitor's
   * browser almost always can. A browser client therefore POSTs the ticks it
   * receives to `POST /api/feed/ingest`, which lands here and feeds the exact
   * same buffer, waiters and engine callbacks as a server-side socket. The data
   * is still genuine Deriv market data — it is relayed, not generated.
   */
  ingest(symbol: string, ticks: Tick[]): number {
    const channel = this.channel(symbol);
    let applied = 0;
    const ordered = [...ticks].sort((a, b) => a.epoch - b.epoch);
    for (const tick of ordered) {
      if (!Number.isFinite(tick.epoch) || !Number.isFinite(tick.quote)) continue;
      if (tick.epoch <= channel.lastTickEpoch) {
        // keep history straight without double-counting
        if (!channel.buffer.some((candidate) => candidate.epoch === tick.epoch)) {
          channel.buffer = [...channel.buffer, tick].sort((a, b) => a.epoch - b.epoch).slice(-MAX_BUFFER);
        }
        continue;
      }
      this.applyTick(channel, tick);
      applied += 1;
    }
    if (applied > 0) {
      channel.source = "browser-relay";
      channel.lastMessageAt = Date.now();
      // A relayed tick proves this host cannot be blamed for a dead feed: clear
      // the failure state and stop the doomed reconnect loop.
      channel.consecutiveFailures = 0;
      channel.error = null;
      if (channel.retryTimer) clearTimeout(channel.retryTimer);
      channel.retryTimer = null;
      channel.nextRetryAt = null;
    }
    return applied;
  }

  /* ---------------------------------------------------------------- */
  /* Failure handling                                                  */
  /* ---------------------------------------------------------------- */

  private failed(channel: Channel, reason: string) {
    channel.error = reason;
    this.teardown(channel, reason);
  }

  private teardown(channel: Channel, reason: string) {
    const socket = channel.socket;
    channel.socket = null;
    channel.subscriptionId = null;
    channel.connectedAt = null;
    this.stopTimers(channel);
    if (socket) {
      this.sockets.delete(socket);
      try {
        socket.removeAllListeners();
        socket.terminate();
      } catch {
        /* already closed */
      }
    }

    for (const waiter of channel.waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new DerivError(reason, "feed_unavailable"));
    }
    channel.waiters.clear();

    if (channel.refs === 0 && !channel.pinned) {
      channel.status = "idle";
      return;
    }

    channel.consecutiveFailures += 1;
    channel.reconnects += 1;

    // If genuine ticks are arriving by relay, the market is live even though
    // this host cannot open its own socket. Do not flap to "reconnecting" or
    // retry aggressively — just probe the direct path again occasionally.
    const relayedFresh =
      channel.source === "browser-relay" &&
      channel.lastMessageAt !== null &&
      Date.now() - channel.lastMessageAt < STALE_AFTER_MS;

    channel.status = relayedFresh ? "live" : "reconnecting";
    const delay = relayedFresh ? RELAY_RETRY_MS : backoffMs(channel.consecutiveFailures);
    channel.nextRetryAt = Date.now() + delay;
    if (channel.retryTimer) clearTimeout(channel.retryTimer);
    channel.retryTimer = setTimeout(() => {
      channel.retryTimer = null;
      // With a relay supplying live ticks there is no socket to replace, so the
      // probe is silence-aware: retrying blindly just burns this host's egress.
      if (channel.socket) return;
      const stillRelayed =
        channel.source === "browser-relay" &&
        channel.lastMessageAt !== null &&
        Date.now() - channel.lastMessageAt < STALE_AFTER_MS;
      if (stillRelayed) {
        channel.nextRetryAt = Date.now() + RELAY_RETRY_MS;
        if (channel.retryTimer) clearTimeout(channel.retryTimer);
        channel.retryTimer = setTimeout(() => void this.connect(channel), RELAY_RETRY_MS);
        channel.retryTimer.unref?.();
        return;
      }
      if (channel.refs > 0 || channel.pinned) void this.connect(channel);
    }, delay);
    channel.retryTimer.unref?.();
  }

  private dispose(channel: Channel) {
    channel.generation += 1;
    if (channel.retryTimer) clearTimeout(channel.retryTimer);
    channel.retryTimer = null;
    this.stopTimers(channel);
    const socket = channel.socket;
    channel.socket = null;
    if (socket) {
      this.sockets.delete(socket);
      try {
        socket.removeAllListeners();
        socket.terminate();
      } catch {
        /* already closed */
      }
    }
  }

  private channelHealth(channel: Channel): FeedHealth {
    return {
      status: channel.status,
      buffered: channel.buffer.length,
      ticksReceived: channel.ticksReceived,
      lastTickAt: channel.lastTickEpoch || null,
      tickIntervalMs: channel.tickIntervalMs,
      connectedAt: channel.connectedAt ? new Date(channel.connectedAt).toISOString() : null,
      lastMessageAt: channel.lastMessageAt ? new Date(channel.lastMessageAt).toISOString() : null,
      reconnects: channel.reconnects,
      consecutiveFailures: channel.consecutiveFailures,
      nextRetryInMs: channel.nextRetryAt ? Math.max(0, channel.nextRetryAt - Date.now()) : null,
      error: channel.error,
      source: channel.source,
      dataPath:
        channel.source === "browser-relay"
          ? "relayed"
          : channel.status === "live"
            ? "market"
            : channel.status === "idle" && channel.ticksReceived === 0
              ? "starting"
              : channel.consecutiveFailures > 0
                ? "offline"
                : "starting",
    };
  }
}

function openSocket(): Promise<WebSocket> {
  const endpoints = derivEndpoints();
  return new Promise<WebSocket>((resolve, reject) => {
    let index = 0;
    let lastError: Error | null = null;
    const attempt = () => {
      const endpoint = endpoints[index];
      if (!endpoint) {
        reject(lastError ?? new DerivError("Deriv feed unavailable", "feed_unavailable"));
        return;
      }
      index += 1;
      const ws = new WebSocket(endpoint, { handshakeTimeout: 9_000, perMessageDeflate: false });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.terminate();
        lastError = new Error("Deriv feed connection timed out");
        attempt();
      }, 10_000);
      timer.unref?.();

      ws.once("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.removeAllListeners("error");
        resolve(ws);
      });
      ws.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        lastError = err instanceof Error ? err : new Error("Deriv feed connection failed");
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        attempt();
      });
    };
    attempt();
  });
}

/** Process-wide hub singleton (survives Next.js hot reloads in dev). */
export function feedHub(): FeedHub {
  const globals = globalThis as HubGlobals;
  if (!globals.__pulsebotFeedHub) {
    globals.__pulsebotFeedHub = new FeedHub();
  }
  return globals.__pulsebotFeedHub;
}
