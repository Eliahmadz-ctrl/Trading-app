# Northstar — Deriv Rise/Fall research desk

A signal-first React/Vite workspace for viewing public Deriv tick data and testing a transparent Rise/Fall strategy hypothesis.

## Current scope

- Streams public Deriv ticks and recent tick history for selected synthetic symbols.
- Shows a research-only candidate signal based on EMA 9/21 alignment, a fast-average reclaim/rejection, and an RSI guardrail.
- Produces a copyable signal card for sharing.
- Clearly labels stale data and returns `WAIT` when quotes are stale or setup conditions are not met.
- Does **not** authenticate to a Deriv account or place demo/real trades. Execution is intentionally locked pending secure OAuth, a persistent worker, risk controls, and demo validation.

The strategy is not proven profitable. Deriv notes that technical patterns on most Synthetic Indices (except Range Break) may be coincidental. Treat all signals as experimental, not as financial advice or trade instructions.

## Run locally

```sh
npm install
npm run dev
```

Production build:

```sh
npm run build
npm run preview
```

The site uses Deriv's unauthenticated public WebSocket for market data. No account credentials are used or stored in the browser.

## Deployment notes

The static dashboard can be hosted on Vercel. Automated trading requires a separate always-on service for authenticated WebSocket sessions and the bot's reconnect, stop, and audit logic. Vercel serverless functions are not used for the continuous trading loop. See [`docs/research-and-build-plan.md`](docs/research-and-build-plan.md) before enabling account execution.
