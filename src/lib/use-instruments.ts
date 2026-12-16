"use client";

import { useEffect, useState } from "react";
import { MARKETS } from "@/lib/analysis";

/** One row of an instrument picker, shaped the way `/api/symbols` reports it. */
export type InstrumentOption = {
  symbol: string;
  name: string;
  short: string;
  tickSeconds: number;
};

type InstrumentsPayload = {
  ok?: boolean;
  source?: string;
  count?: number;
  instruments?: Array<{ symbol?: string; name?: string; short?: string; tickSeconds?: number }>;
};

function bundledInstruments(): InstrumentOption[] {
  return Object.entries(MARKETS).map(([symbol, meta]) => ({
    symbol,
    name: meta.name,
    short: meta.short,
    tickSeconds: meta.tickSeconds,
  }));
}

/**
 * The instruments the pickers should offer, plus where the list came from.
 *
 * `MARKETS` inside the browser is the copy that shipped. `setInstruments()` runs
 * on the *server*, when discovery queries Deriv's `active_symbols`, and that
 * mutation never reaches the client bundle — so a picker rendering
 * `Object.entries(MARKETS)` is frozen at whatever was bundled, however many
 * instruments Deriv has since added. That is why the newer Crash/Boom indices
 * were missing from the list while the server side of the app already knew
 * about them.
 *
 * `/api/symbols` runs that same discovery and returns its result, so the
 * browser sees what Deriv actually has. The bundled list is the fallback: it is
 * never empty, and it is what the desk shows if the route is unreachable.
 */
export function useInstruments(): { instruments: InstrumentOption[]; source: string } {
  const [instruments, setInstruments] = useState<InstrumentOption[]>(bundledInstruments);
  const [source, setSource] = useState("bundled");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/symbols", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json()) as InstrumentsPayload;
        const list = payload?.instruments;
        if (cancelled || payload?.ok !== true || !Array.isArray(list) || list.length === 0) return;
        const next = list.flatMap((entry) => {
          const symbol = typeof entry.symbol === "string" ? entry.symbol : "";
          if (!symbol) return [];
          return [
            {
              symbol,
              name: entry.name || symbol,
              short: entry.short || symbol,
              tickSeconds: Number.isFinite(entry.tickSeconds) ? (entry.tickSeconds as number) : 2,
            },
          ];
        });
        if (next.length === 0) return;
        setInstruments(next);
        setSource(payload.source ?? "live");
      } catch {
        // Offline, or the route failed: the bundled list is still a usable list.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return { instruments, source };
}
