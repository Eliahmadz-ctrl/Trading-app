# Deriv Compound Trader

Automated Deriv **Accumulator (ACCU)** compounding trading website. Connects directly from the browser to Deriv's official WebSocket API, streams live ticks, evaluates a configurable previous-tick trigger, and compounds stakes on **realised** results only — `A = P(1+r)^n`.

## Features

- **Live Deriv integration** — ticks, 200-tick history, `active_symbols`, `contracts_for` (Accumulator growth rates loaded live, never hardcoded when the API responds), `proposal` / `buy` / `sell`, `proposal_open_contract` stream, `balance`, `statement`.
- **Parameter 1 — Previous-tick trigger**: N most-recent consecutive ticks must all satisfy a condition (below/above threshold, strictly rising/falling, even/odd last digit).
- **Parameter 2 — Growth-rate menu** populated from Deriv `contracts_for` for the selected symbol (source is always labelled: live API / demo / fallback).
- **Parameter 3 — Starting principal** (first stake).
- **Parameter 4 — Profit-target %**: target $ = principal × (1 + %/100), auto-calculated and enforced by the engine (plus per-trade take-profit monitoring).
- **Parameter 5 — Successful entries**: expected progression preview + full compounding table before trading starts.
- **Compound engine**: only wins advance the entry counter; losses reduce the compounding balance; rejected purchases change nothing; next stake = settled balance clamped to min/max; safety pause on consecutive losses; stop on profit target / completion / min-stake breach.
- **Dashboard**: account overview, live tick chart + feed + movement analysis, live condition evaluator, compounding progress, full controls (connect / activate / pause / resume / stop / emergency stop), trading history, event log.
- **Standalone calculator**: principal / growth % / entries → per-entry profit, balances, cumulative profit, final amount, overall return.
- **Demo simulator**: full engine test with simulated ticks/contracts — no token, no real money. Clearly labelled everywhere.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
```

## Deploy (Vercel)

Push to GitHub and import the repo in Vercel (framework: Vite, build `npm run build`, output `dist`). `vercel.json` is included. No environment variables or backend are required — the browser talks straight to Deriv's WebSocket.

## Connect to Deriv (live)

1. Create an app at [api.deriv.com](https://api.deriv.com) and note your **App ID**.
2. Create an API token (read + trade scopes) — start with a **demo account** token.
3. In the app: **Connect Deriv** → enter App ID + token → **Connect live**.
4. Pick symbol + growth rate (loaded from Deriv), configure the tick trigger and compounding plan, then **Activate automatic trading**.

Your token is stored only in your browser's `localStorage` and sent only to `wss://ws.derivws.com`. It is never sent to any other server.

## How the engine trades

1. Streams ticks for the selected symbol.
2. On every tick, checks whether the last N ticks all satisfy the configured condition.
3. On trigger: requests an ACCU proposal at the current compounding stake, then buys it.
4. Monitors the open contract (live `proposal_open_contract` stream). Sells on per-trade take-profit, max-hold, profit target, stop, or emergency stop.
5. Records the **realised** P/L, updates the compounding balance, computes the next stake, and repeats until the entry count, profit target, or a safety limit is reached.

## Risk warning

Automated trading can lose money. Accumulator contracts can lose the full stake. Always validate in demo mode first and never trade money you cannot afford to lose.
