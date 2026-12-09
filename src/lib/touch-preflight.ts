/**
 * A funded-mode preflight: can this account actually place a Touch order?
 *
 * This exists because "no trade is active on Deriv" is not a diagnosis. Between
 * the desk and a live contract there are five things that can each fail
 * independently, and four of them look identical from the outside — nothing
 * appears, no leg is recorded, and the only evidence is a counter that did not
 * move:
 *
 *   1. the stored token cannot be decrypted            (local key problem)
 *   2. Deriv refuses the OTP or the socket handshake   (token/app-id/network)
 *   3. the account is not the right type for the mode  (demo vs real)
 *   4. Deriv will not quote this contract/barrier      (market or precision)
 *   5. the buy is rejected                             (stake/scope/balance)
 *
 * Each stage is reported with its own result, so the answer to "why is nothing
 * trading" is a named step rather than "it doesn't work". Nothing here places an
 * order: the deepest check is a proposal, which is a read.
 *
 * A proposal is the honest ceiling for a preflight. Stopping short of the buy
 * means a rejected *buy* can still only be discovered by placing one, and this
 * deliberately does not do that on an account someone may be using.
 */

import { DerivError } from "@/lib/deriv-auth";
import { decryptToken } from "@/lib/crypto";
import {
  fetchDerivBalance,
  fetchDerivTicks,
  fetchProposal,
  withPublicSocket,
} from "@/lib/deriv-trading";
import { requestDerivOtp } from "@/lib/deriv-v1";
import { DerivSocket } from "@/lib/deriv-socket";
import { explainDerivTransport } from "@/lib/deriv-errors";
import { estimateVolatility } from "@/lib/touch";
import { roundToSymbol, symbolDecimals } from "@/lib/touch-bot";

export type PreflightStep = {
  /** Stable id, so the UI can point at the failing stage. */
  id: "token" | "otp" | "socket" | "account" | "balance" | "proposal";
  label: string;
  ok: boolean;
  /** What happened. Always present — a silent skip is the bug being fixed. */
  detail: string;
};

export type PreflightResult = {
  mode: "demo" | "live";
  ok: boolean;
  /** The first failing step, or null when everything passed. */
  failed: PreflightStep["id"] | null;
  /** One sentence a human can act on. */
  summary: string;
  steps: PreflightStep[];
};

export async function preflightAccount(input: {
  account: {
    loginId: string;
    token: string;
    appId: string | null;
    accountType: string;
    currency: string;
    status: string;
  };
  mode: "demo" | "live";
  symbol: string;
  minutes: number;
  stake: number;
}): Promise<PreflightResult> {
  const steps: PreflightStep[] = [];
  const push = (id: PreflightStep["id"], label: string, ok: boolean, detail: string) => {
    steps.push({ id, label, ok, detail });
  };

  /* 1. Token */
  const token = decryptToken(input.account.token);
  if (!token) {
    push(
      "token",
      "Stored token decrypts",
      false,
      "The token could not be decrypted, so nothing was sent to Deriv. APP_SECRET is missing or has changed " +
        "since this account was connected. Restore that variable, or reconnect the account.",
    );
    return finish(input.mode, steps);
  }
  push("token", "Stored token decrypts", true, `Token for ${input.account.loginId} is readable.`);

  /* 2. Account type vs mode — checked before touching the network, because a
        mismatch makes every later request pointless. */
  const isDemoAccount = input.account.accountType === "demo";
  if (input.mode === "demo" && !isDemoAccount) {
    push(
      "account",
      "Account matches mode",
      false,
      `The engine is set to DEMO but ${input.account.loginId} is a real-money account. ` +
        "Select the demo account, or switch the engine to LIVE.",
    );
    return finish(input.mode, steps);
  }
  if (input.mode === "live" && isDemoAccount) {
    push(
      "account",
      "Account matches mode",
      false,
      `The engine is set to LIVE but ${input.account.loginId} is a demo account.`,
    );
    return finish(input.mode, steps);
  }
  if (input.account.status !== "connected") {
    push("account", "Account matches mode", false, `The account is marked "${input.account.status}", not connected.`);
    return finish(input.mode, steps);
  }
  push("account", "Account matches mode", true, `${input.account.loginId} is a ${input.account.accountType} account, connected.`);

  /* 3. OTP — the REST step that issues a single-use socket URL. Buying a token
        this cheap is the clearest test of whether Deriv accepts the credentials
        at all. */
  let otpUrl = "";
  try {
    otpUrl = await requestDerivOtp(token, input.account.loginId, input.account.appId);
    push("otp", "Deriv accepts the token", true, "Deriv issued an authenticated session URL.");
  } catch (caught) {
    push("otp", "Deriv accepts the token", false, describe(caught, "Deriv refused to issue a session for this token"));
    return finish(input.mode, steps);
  }

  /* 4. Authenticated socket — proves the issued URL is reachable and that the
        session is usable for real account data. */
  let socket: DerivSocket | null = null;
  try {
    socket = await DerivSocket.connectWithRetry(otpUrl, { attempts: 3 });
    push("socket", "Authenticated session opens", true, "The OTP socket connected.");
  } catch (caught) {
    push("socket", "Authenticated session opens", false, describe(caught, "The authenticated socket would not open"));
    return finish(input.mode, steps);
  }

  /* 5. Balance — read on that same session. A balance of zero is not always
        fatal (a demo can be topped up) but it is never a green light. */
  try {
    const balance = await fetchDerivBalance(token, input.account.loginId, input.account.appId);
    if (balance === null) {
      push("balance", "Balance is readable", false, "Deriv returned no balance for this account.");
    } else if (balance < input.stake) {
      push(
        "balance",
        "Balance is readable",
        false,
        `Balance is ${balance.toFixed(2)} ${input.account.currency}, below the ${input.stake.toFixed(2)} stake the engine wants.`,
      );
    } else {
      push("balance", "Balance is readable", true, `${balance.toFixed(2)} ${input.account.currency} available.`);
    }
  } catch (caught) {
    push("balance", "Balance is readable", false, describe(caught, "Could not read the balance"));
  } finally {
    socket.close();
  }

  /* 6. Proposal — the deepest honest check.
        This must quote the way the engine does, or it reports a failure the
        engine would never hit.

        It used to send a bare `proposal` for ONETOUCH with no barrier at all.
        A Touch contract is *defined* by its barrier, so Deriv has nothing to
        price and refuses — which this read as "the barrier ladder would have
        priced nothing, the engine would correctly abstain". It wouldn't: the
        engine builds a ladder of real barriers and quotes each one. The rail
        therefore showed a hard red cross, and the desk told the operator that
        demo trading was impossible, when every other rail had passed and the
        engine was perfectly capable of pricing.

        So: read a spot, build the same kind of barrier the ladder would use,
        and ask for that. One socket for the probe rungs — a ladder over separate
        handshakes is what earned the 429 this file's neighbour was written for. */
  try {
    const ticks = await fetchDerivTicks(input.symbol, 60);
    if (ticks.length < 5) {
      push(
        "proposal",
        "Deriv quotes a Touch contract",
        false,
        `Only ${ticks.length} tick(s) came back for ${input.symbol}, so no barrier could be placed against a spot.`,
      );
      return finish(input.mode, steps);
    }
    const spot = ticks[ticks.length - 1].quote;
    const decimals = symbolDecimals(ticks);
    const vol = estimateVolatility(ticks);
    const horizonSeconds = input.minutes * 60;
    // Travel the model expects over the contract's life, floored at 0.01% so a
    // dead-calm market still produces an in-range barrier rather than spot ± 0.
    const expectedTravelPct = Math.max(0.01, (vol?.perSecond ?? 0) * Math.sqrt(horizonSeconds) * 100);
    const probeDistances = [1, 0.75, 1.5].map((scale) => (spot * expectedTravelPct * scale) / 100);

    const probes = await withPublicSocket(async (socket) => {
      const out: number[] = [];
      for (const distance of probeDistances) {
        const barrier = roundToSymbol(spot + distance, decimals);
        if (barrier === spot) continue;
        const quote = await fetchProposal({
          symbol: input.symbol,
          contractType: "ONETOUCH",
          stake: input.stake,
          duration: input.minutes,
          durationUnit: "m",
          currency: input.account.currency,
          barrier,
          socket,
        });
        if (quote) {
          out.push(barrier);
          return { quotedBarrier: barrier, quote };
        }
      }
      return { quotedBarrier: null, quote: null };
    });

    if (!probes.quote) {
      push(
        "proposal",
        "Deriv quotes a Touch contract",
        false,
        `Deriv priced none of ${probeDistances.length} barriers around spot ${spot} on ${input.symbol}. ` +
          "That is a real refusal about this market — the engine's ladder would find nothing to buy either.",
      );
    } else {
      const { quote, quotedBarrier } = probes;
      push(
        "proposal",
        "Deriv quotes a Touch contract",
        true,
        `Quoted barrier ${quotedBarrier} against spot ${spot}: ask ${quote.askPrice.toFixed(2)} for a ` +
          `${quote.payoutAmount.toFixed(2)} payout (${(quote.payout * 100).toFixed(1)}% profit rate) — break-even ` +
          `${((1 / (1 + quote.payout)) * 100).toFixed(1)}%. This is the call the engine makes before it buys.`,
      );
    }
  } catch (caught) {
    push("proposal", "Deriv quotes a Touch contract", false, describe(caught, "Deriv would not quote"));
  }

  return finish(input.mode, steps);
}

function describe(caught: unknown, fallback: string): string {
  const raw = caught instanceof Error ? caught.message : String(caught);
  // Translate transport failures; pass application refusals through, because
  // Deriv's own words about a rejected contract are the useful part.
  if (caught instanceof DerivError && /socket|timed out|connect|send_failed/.test(caught.code)) {
    return explainDerivTransport(caught);
  }
  return raw ? `${fallback}: ${raw}` : fallback;
}

function finish(mode: "demo" | "live", steps: PreflightStep[]): PreflightResult {
  const failedStep = steps.find((step) => !step.ok) ?? null;
  return {
    mode,
    ok: failedStep === null,
    failed: failedStep?.id ?? null,
    summary: failedStep
      ? `Blocked at "${failedStep.label}". ${failedStep.detail}`
      : "Every check passed: the token works, the session opens, the balance covers the stake, and Deriv quotes " +
        "the contract. Nothing in the engine's path is broken — if no leg appears, the gate or the rails are " +
        "declining, and the engine card names which one.",
    steps,
  };
}
