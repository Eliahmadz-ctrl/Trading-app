/**
 * Instrument discovery: Deriv's `active_symbols` filtered to synthetics.
 *
 * `MARKETS` in `./analysis` is the bundled fallback. This module asks Deriv
 * what it actually offers and replaces that list with it, so an instrument
 * added on Deriv's side reaches the desk without a code change.
 *
 * Discovery needs a route to `api.derivws.com`. Where that is blocked (tests,
 * sandboxes, offline dev) the bundled list simply stays in force and the
 * failure is reported rather than thrown — nothing here is on a hot path that
 * a trading decision waits on.
 */
import { withPublicSocket } from "@/lib/deriv-socket";
import { MARKETS, SYMBOLS, setInstruments, type MarketMeta } from "@/lib/analysis";

/** One entry of Deriv's `active_symbols` response (the `brief` shape). */
export type ActiveSymbol = {
  underlying_symbol: string;
  underlying_symbol_name: string;
  market: string;
  submarket: string;
  subgroup: string;
  pip_size: number;
  exchange_is_open: number;
  is_trading_suspended: number;
  trade_count: number;
};

/**
 * Cadence assumed for an instrument Deriv adds that we have never measured.
 *
 * Deriv does not report tick spacing in `active_symbols`, so this is only a
 * placeholder until the tape is long enough to measure — `tickSecondsFor`
 * prefers the measured gap for exactly these symbols.
 */
export const DEFAULT_TICK_SECONDS = 2;

/** Successful discovery is trusted for this long before re-querying. */
const CACHE_OK_MS = 5 * 60_000;
/** Failures are retried sooner: the gateway may just have been briefly down. */
const CACHE_FAIL_MS = 30_000;

/**
 * Is this a synthetic index?
 *
 * The desk trades synthetics only: they tick continuously, so the
 * drift/volatility model never has to account for a market that is shut for
 * the night. Deriv reports them under a synthetic market/submarket — matching
 * either keeps this correct if Deriv ever reorganises its hierarchy.
 */
export function isSynthetic(symbol: Pick<ActiveSymbol, "market" | "submarket">): boolean {
  return /synthetic/i.test(`${symbol.market ?? ""} ${symbol.submarket ?? ""}`);
}

/**
 * A compact label for an instrument Deriv named itself, e.g.
 * "Volatility 100 (1s) Index" → "V100 (1s)", "Crash 300 Index" → "Crash 300".
 * Falls back to the symbol code when there is no usable name.
 */
export function shortLabel(name: string | undefined, symbol: string): string {
  if (!name) return symbol;
  const compact = name
    // Swallow the trailing space with the word: "Volatility 100" → "V100",
    // not "V 100", so the label matches the bundled ones ("V100(1s)").
    .replace(/\bVolatility\s*/gi, "V")
    .replace(/\bIndex\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return compact || symbol;
}

export type DiscoveryResult = {
  /** `live` — Deriv answered and the catalogue was replaced. */
  source: "live" | "bundled";
  /** Instrument count after the call. */
  count: number;
  added: string[];
  removed: string[];
  error?: string;
};

type Cache = { at: number; ttl: number; result: DiscoveryResult };

let cache: Cache | null = null;

/** Test seam: forget any cached discovery result. */
export function resetDiscoveryCache(): void {
  cache = null;
}

/**
 * Ask Deriv for every active instrument and keep the synthetics.
 *
 * Never throws: a blocked or failing gateway leaves the bundled catalogue
 * untouched and comes back as `source: "bundled"` with the reason attached,
 * so callers can show the difference between "24 instruments" and
 * "24 instruments, unverified".
 */
export async function discoverSynthetics(options: { force?: boolean } = {}): Promise<DiscoveryResult> {
  const now = Date.now();
  if (!options.force && cache && now - cache.at < cache.ttl) return cache.result;

  try {
    const response = await withPublicSocket((socket) => socket.request({ active_symbols: "brief" }));
    const list = (response.active_symbols as ActiveSymbol[] | undefined) ?? [];

    const next: Record<string, MarketMeta> = {};
    for (const entry of list) {
      const symbol = entry?.underlying_symbol;
      if (!symbol || !isSynthetic(entry)) continue;
      const previous = MARKETS[symbol];
      const name = entry.underlying_symbol_name || previous?.name || symbol;
      next[symbol] = {
        name,
        // Keep a bundled short label where we have one — they are tuned for the
        // picker ("V100(1s)") and Deriv's full names are far too long there.
        short: previous?.short ?? shortLabel(entry.underlying_symbol_name, symbol),
        tickSeconds: previous?.tickSeconds ?? DEFAULT_TICK_SECONDS,
        base: previous?.base,
        market: entry.market,
        subgroup: entry.subgroup,
        pipSize: Number.isFinite(entry.pip_size) ? entry.pip_size : previous?.pipSize,
        source: "live",
      };
    }

    if (Object.keys(next).length === 0) {
      throw new Error("Deriv returned no synthetic instruments");
    }

    const before = new Set(SYMBOLS);
    setInstruments(next);
    const after = new Set(SYMBOLS);

    const result: DiscoveryResult = {
      source: "live",
      count: after.size,
      added: [...after].filter((symbol) => !before.has(symbol)),
      removed: [...before].filter((symbol) => !after.has(symbol)),
    };
    cache = { at: now, ttl: CACHE_OK_MS, result };
    return result;
  } catch (error) {
    const result: DiscoveryResult = {
      source: "bundled",
      count: SYMBOLS.length,
      added: [],
      removed: [],
      error: error instanceof Error ? error.message : "Instrument discovery unavailable",
    };
    cache = { at: now, ttl: CACHE_FAIL_MS, result };
    return result;
  }
}

/**
 * The instrument set to stream and offer, as plain symbol codes.
 *
 * Re-read on every call rather than captured: discovery replaces the
 * catalogue underneath the caller.
 */
export function instrumentSymbols(): string[] {
  return [...SYMBOLS];
}

/* ------------------------------------------------------------------ */
/* Per-symbol contract availability                                    */
/* ------------------------------------------------------------------ */

/**
 * One entry of `contracts_for.available[]`, exactly as Deriv's response schema
 * declares it: ten required fields plus the optional limits that decide what a
 * proposal is allowed to ask for.
 */
export type ContractAvailability = {
  contractType: string;
  contractCategory: string;
  /** How many barriers the contract takes: 0, 1 or 2. */
  barriers: number;
  expiryType: string;
  minContractDuration: string;
  maxContractDuration: string;
  sentiment: string;
  market: string;
  submarket: string;
  underlyingSymbol: string;
  barrier?: string | null;
  highBarrier?: string | null;
  lowBarrier?: string | null;
  availableBarriers?: unknown[];
  lastDigitRange?: unknown[];
  growthRateRange?: unknown[];
  growthRateBarrierOffsets?: number[];
  multiplierRange?: unknown[];
  payoutChoices?: unknown[];
  cancellationRange?: unknown[];
  minStake?: number | null;
  maxStake?: number | null;
  payoutLimit?: number;
  defaultStake?: number;
};

export type ContractsForResult = {
  source: "live" | "unavailable";
  symbol: string;
  available: ContractAvailability[];
  hitCount: number;
  error?: string;
};

const contractsCache = new Map<string, { at: number; result: ContractsForResult }>();
const CONTRACTS_TTL_MS = 5 * 60_000;

/**
 * Which contract types Deriv currently offers on `symbol`, with the barrier
 * and duration limits for each.
 *
 * This is what makes "every contract type tradeable" safe to claim: the
 * catalogue in `./contracts` says what a contract *is*, while this says what
 * the gateway will actually price right now on this symbol. They can disagree
 * — an account's own permissions narrow the list further when authenticated.
 *
 * Never throws; unreachable gateways come back as `source: "unavailable"`.
 */
export async function discoverContractsFor(
  symbol: string,
  options: { force?: boolean } = {},
): Promise<ContractsForResult> {
  if (!symbol) {
    return { source: "unavailable", symbol: "", available: [], hitCount: 0, error: "symbol is required" };
  }
  const cached = contractsCache.get(symbol);
  if (!options.force && cached && Date.now() - cached.at < CONTRACTS_TTL_MS) return cached.result;

  try {
    const response = await withPublicSocket((socket) => socket.request({ contracts_for: symbol }));
    const block = response.contracts_for as
      | { available?: unknown[]; hit_count?: number }
      | undefined;
    const rows = Array.isArray(block?.available) ? block.available : [];
    if (rows.length === 0) throw new Error(`Deriv offers no contracts on ${symbol}`);

    const available = rows.map((row) => {
      const entry = row as Record<string, unknown>;
      return {
        contractType: String(entry.contract_type ?? ""),
        contractCategory: String(entry.contract_category ?? ""),
        barriers: Number(entry.barriers ?? 0),
        expiryType: String(entry.expiry_type ?? ""),
        minContractDuration: String(entry.min_contract_duration ?? ""),
        maxContractDuration: String(entry.max_contract_duration ?? ""),
        sentiment: String(entry.sentiment ?? ""),
        market: String(entry.market ?? ""),
        submarket: String(entry.submarket ?? ""),
        underlyingSymbol: String(entry.underlying_symbol ?? symbol),
        barrier: (entry.barrier as string | null | undefined) ?? null,
        highBarrier: (entry.high_barrier as string | null | undefined) ?? null,
        lowBarrier: (entry.low_barrier as string | null | undefined) ?? null,
        availableBarriers: entry.available_barriers as unknown[] | undefined,
        lastDigitRange: entry.last_digit_range as unknown[] | undefined,
        growthRateRange: entry.growth_rate_range as unknown[] | undefined,
        growthRateBarrierOffsets: entry.growth_rate_barrier_offsets as number[] | undefined,
        multiplierRange: entry.multiplier_range as unknown[] | undefined,
        payoutChoices: entry.payout_choices as unknown[] | undefined,
        cancellationRange: entry.cancellation_range as unknown[] | undefined,
        minStake: (entry.min_stake as number | null | undefined) ?? null,
        maxStake: (entry.max_stake as number | null | undefined) ?? null,
        payoutLimit: entry.payout_limit as number | undefined,
        defaultStake: entry.default_stake as number | undefined,
      } satisfies ContractAvailability;
    });

    const result: ContractsForResult = {
      source: "live",
      symbol,
      available,
      hitCount: Number(block?.hit_count ?? available.length),
    };
    contractsCache.set(symbol, { at: Date.now(), result });
    return result;
  } catch (error) {
    const result: ContractsForResult = {
      source: "unavailable",
      symbol,
      available: [],
      hitCount: 0,
      error: error instanceof Error ? error.message : "Contract discovery unavailable",
    };
    contractsCache.set(symbol, { at: Date.now(), result });
    return result;
  }
}
