"use client";

import { useSyncExternalStore } from "react";

/**
 * A shared one-second clock for countdowns.
 *
 * Uses `useSyncExternalStore` instead of `setState` inside an effect so the
 * server render and the first client render agree (`0` = "not started yet"),
 * and every subscribed card re-renders on the same tick instead of each
 * mounting its own interval.
 */
let snapshot = 0;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function emit() {
  snapshot = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    snapshot = Date.now();
    timer = setInterval(emit, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function clientSnapshot() {
  return snapshot;
}

function serverSnapshot() {
  return 0;
}

/** Milliseconds since epoch, or `0` until the client clock has ticked. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot);
}
