# Pulsebot — Deriv Rise/Fall signal engine & auto-trader

A full-stack Next.js + PostgreSQL application that:

1. Streams Deriv synthetic-index ticks (public API, no credentials needed).
2. Scores Rise/Fall setups with a six-filter confluence engine and **abstains** when the filters disagree.
3. Publishes timestamped, shareable signal cards (`/signals`) with an auto-graded track record.
4. Executes the same signals in **paper**, **demo (VRTC)** or **live** mode behind hard risk rails.
5. Lets you connect both a demo and a live Deriv account with per-account API tokens.

## Risk reality

Rise/Fall pays roughly 1.95× on a win, so break-even accuracy is **~51.3%**. Synthetic indices are random by
design; no indicator, bot or signal can guarantee profit. A confluence score is **not** a win probability. Paper
first, then demo, then only risk money you can afford to lose. Nothing here is financial advice.

## Running

```bash
npm install
npm run dev                 # tables are created automatically on first request
# or
npm run build && npm start
```

Schema bootstrap is automatic (`src/db/bootstrap.ts`, idempotent `CREATE TABLE IF NOT EXISTS`), so no migration
step is needed locally or on a host. `npx drizzle-kit push` remains available for schema experiments.

### Local database without installing Postgres

`npm run dev:db` starts an embedded PostgreSQL server (binaries ship in `embedded-postgres`, data lives in
`.cache/pgdata`, which is git-ignored) and creates `app_db`. Keep it running in one terminal and use another for
`npm run dev`:

```bash
npm run dev:db              # 127.0.0.1:5432 · db app_db · user postgres
npm run dev                 # http://localhost:3000
```

Then write `.env` with `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app_db`. The cluster is
persistent, so signals, trades and session counters survive restarts. Any real PostgreSQL instance works too —
just point `DATABASE_URL` at it and skip `dev:db`.

**Deploying?** See [DEPLOY.md](./DEPLOY.md) for Vercel, Render (blueprint included), Railway, Fly.io and Docker
instructions, environment variables, the serverless cron setup and a post-deploy checklist.

`DATABASE_URL` is read from `.env`. Optionally set `DERIV_APP_ID` (defaults to Deriv's public app id `1089`) and
`APP_SECRET` (used to derive the AES-256-GCM key that encrypts stored API tokens — set it before storing real tokens).

## Connecting Deriv

1. Create a token at `https://app.deriv.com/account/api-token` with **Read + Trade** scope for the exact account
   you want the bot to use (demo VRTC and live accounts need separate tokens).
2. Paste it in **Terminal → Deriv accounts → Connect**. The server authorises over the Deriv WebSocket v3 API,
   records demo vs live, and stores the token encrypted. Tokens are never returned to the browser.
3. Pick the engine mode (`paper` / `demo` / `live`) and press start. Funded modes require a matching account
   type; live also requires typing `LIVE` into the interlock.

Engine calls: `authorize`, `balance`, `ticks_history`, `proposal`, `buy` (by proposal id, never twice),
`proposal_open_contract`. If a purchase response is lost the bot checks the contract rather than re-buying.

## Risk rails (all server-side)

- `stake ≤ min(maxStake, 4% of balance)` on funded modes
- max concurrent positions, session trade cap, trade cooldown
- take-profit, stop-loss, consecutive-loss halt (stops the engine)
- optional martingale, capped by steps and max stake, **off by default**
- funded execution is blocked when no live Deriv tape is available (prices are never fabricated)
- account/token type must match the engine mode (a demo token can never place real-money trades)

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/signals?limit=20&symbol=R_100&status=won` | Public signal feed |
| `GET /api/signals/:publicId` | Single signal with indicator breakdown |
| `POST /api/signals` | Fresh scan; 422 when the engine abstains |
| `GET /api/market?symbol=R_100` | Ticks + full analysis payload |
| `POST /api/backtest` | Replay the engine over recent ticks |
| `GET /api/bot` | Full terminal state |
| `POST /api/bot` | `start`, `stop`, `reset`, `config`, `cycle`, `connect`, `disconnect`, `select_account`, `arm_live` |
| `GET /api/health` | DB liveness + schema readiness |
| `GET /api/cron` | Serverless heartbeat — advances one engine cycle (protect with `CRON_SECRET`) |

The signal endpoints require no key. **There is no user authentication on `/api/bot`** — put the deployment behind
your own auth/proxy before connecting a funded account you care about.

> Deep dive: [DERIV-LIVE-FEED.md](./DERIV-LIVE-FEED.md) — endpoints, protocol, keep-alive, reconnect,
> browser-vs-server trade-offs and the trading calls, with the sources behind each rule.

## The live feed (persistent Deriv stream)

Market data comes from one long-lived Deriv WebSocket per market, held open for the life of the process
(`src/lib/feed-hub.ts`). It is not a request/response poll:

- on connect it seeds a rolling 320-tick buffer via `ticks_history`, then subscribes to `ticks` and receives
  every tick as a push;
- `R_100` — the engine's market — is **pinned**, so it streams continuously whether or not a browser is open;
  other markets stream while the terminal is viewing them (reference counted, up to 6 sockets);
- the socket is supervised: a 20 s `ping`/`pong` heartbeat, an 8 s watchdog that forces a reconnect when ticks
  stop arriving, and exponential backoff with jitter (1 s → 30 s) on failure;
- subscribers fire per tick, so the engine can advance a cycle the moment a fresh tick lands instead of waiting
  out its interval;
- the engine resumes automatically after a restart: the first page or API request re-opens the feed, restarts the
  loop and continues from persisted state.

Inspect it any time with `GET /api/feed` (or `?symbol=R_50`) — status, buffered ticks, ticks received, measured
tick cadence, reconnect count, next retry and last error. `GET /api/health` includes `R_100`'s feed block.

**The browser is the primary live feed.** Because Deriv's public market-data feed needs no credentials and allows
cross-origin connections, each visitor's browser holds its own genuine `wss://ws.derivws.com` socket
(`src/lib/deriv-stream.ts`) and runs the confluence engine over those ticks locally. On a serverless host this is
what keeps the tape, chart and verdict live — the server process simply cannot hold a socket. The browser client
seeds with `ticks_history`, subscribes to `ticks`, pings every 20 s (Deriv closes idle sessions after 2 minutes),
reconnects with backoff and re-subscribes automatically.

The server-side hub (`src/lib/feed-hub.ts`) is the same protocol for long-running hosts, where it also drives
auto-execution. **Prices are never fabricated**: with no live tape the engine skips the cycle, logs that it is
waiting for Deriv, and funded execution stays blocked.

**Serverless caveat.** A persistent *server* socket needs a process that stays up, so on Vercel the hub only lives
for the duration of an invocation. The site is still fully live because the browser holds the feed; use a
long-running host (Render, Railway, Fly, Docker, a VPS) when you want the server-side hub driving auto-execution
continuously.

## Database

`DATABASE_URL` is optional:

| `DATABASE_URL` | Storage | Use case |
| --- | --- | --- |
| set | PostgreSQL over a pooled connection | production, shared state across instances |
| unset | PGlite — PostgreSQL compiled to WASM, in-process | zero-config deploys and previews |

Both run the identical schema (`src/db/bootstrap.ts`), so signals, positions, paper trades and the risk rails work
either way. `GET /api/health` reports `dbKind` so you can see which is active. On serverless, PGlite data lives in
the warm instance only — point `DATABASE_URL` at a real Postgres for durable multi-instance history.

### Testing the feed without Deriv access

`scripts/mock-deriv-feed.mjs` speaks the Deriv v3 subset (`ticks_history`, `ticks` + `subscribe`, `ping`) and is
only for local verification — it fabricates prices and cannot authorise accounts:

```bash
node scripts/mock-deriv-feed.mjs     # ws://127.0.0.1:4001/websockets/v3
# then, in .env:  DERIV_WS_URL=ws://127.0.0.1:4001/websockets/v3?app_id=1089
```

`DERIV_WS_URL` also points the app at a regional Deriv gateway if the public edge is blocked from your host.

## Notes on the engine runner

A server-side interval drives the engine every 6 seconds, and the pinned feed triggers an extra cycle as ticks
arrive. It starts on the first page/API request and resumes state on restart.

## Stack

Next.js App Router · React 19 · Tailwind CSS v4 · Drizzle ORM · PostgreSQL · `ws` Deriv WebSocket client.
