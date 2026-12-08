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

**Deriv issues two kinds of token, and they are not interchangeable.** The server probes both APIs with whatever
you paste, records which one accepted it (`accounts.api`), and routes every later call through it:

| Token | Created at | Authorises | API used |
| --- | --- | --- | --- |
| Legacy Personal Access Token | `app.deriv.com/account/api-token` | exactly **one** account | `wss://ws.derivws.com` (v3, `{ authorize }`, `symbol`) |
| OAuth2 access token | `developers.deriv.com` (PKCE flow) | every account the app can see | `api.derivws.com` (v1, Bearer + OTP socket, `underlying_symbol`) |

1. Create a token with **Read + Trade** scope — the legacy page is fine and simplest.
2. Paste it in **Terminal → Deriv accounts** and press **Test** to see exactly what Deriv says about it before
   anything is stored (see the diagnostic endpoint below).
3. Press **Connect**. The server resolves the account, picks a demo one when available, and stores the token
   encrypted (AES-256-GCM). Tokens never reach the browser.

`DERIV_APP_ID` is required for the v1 REST path (Deriv rejects a Bearer PAT without the `Deriv-App-ID` header). If
it is unset, the console says so instead of sending a bogus id, and legacy tokens keep working over the socket API.

`POST /api/deriv/diagnose` with `{ "token": "…" }` probes both APIs and reports each verdict separately — the
fastest way to tell a revoked token from a missing app id from missing scope. The token is used in memory only and
is never echoed back.
3. Pick the engine mode (`paper` / `demo` / `live`) and press start. Funded modes require a matching account
   type; live also requires typing `LIVE` into the interlock.

Trading calls (all v1, on an OTP-issued socket): `ticks`, `ticks_history`, `proposal`, `buy` (by proposal id,
never twice), `proposal_open_contract`, `balance`. The socket URL comes from
`POST /trading/v1/options/accounts/{accountId}/otp` — no auth message is sent after connect, and the symbol field
on trading calls is `underlying_symbol`. If a purchase response is lost the bot checks the contract rather than
re-buying.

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
| `GET /api/feed` | Live feed health per symbol, incl. which data path is live |
| `GET /api/feed/stream?symbol=R_100` | Server-Sent Events carry of the live tick buffer |
| `POST /api/feed/ingest` | Browser relay: forwards provided Deriv ticks into the hub |
| `POST /api/deriv/diagnose` | `{ token }` → per-API verdict: rejected, missing scope, missing app id |
| `POST /api/backtest` | Replay the engine over recent ticks |
| `GET /api/bot` | Full terminal state |
| `POST /api/bot` | `start`, `stop`, `reset`, `config`, `cycle`, `connect`, `disconnect`, `select_account`, `arm_live` |
| `GET /api/health` | DB liveness + schema readiness |
| `GET /api/cron` | Serverless heartbeat — advances one engine cycle (protect with `CRON_SECRET`) |

The signal endpoints require no key. **There is no user authentication on `/api/bot`** — put the deployment behind
your own auth/proxy before connecting a funded account you care about.

> Deep dive: [DERIV-LIVE-FEED.md](./DERIV-LIVE-FEED.md) — endpoints, protocol, keep-alive, reconnect,
> browser-vs-server trade-offs and the trading calls, with the sources behind each rule.

## The live feed (Deriv Options API v1)

Market data comes from Deriv's **Options API v1** public gateway — not the legacy v3 socket, and not a
request/response poll:

```
wss://api.derivws.com/trading/v1/options/ws/public      # market data, no auth, no OTP, no params
POST https://api.derivws.com/trading/v1/options/accounts/{accountId}/otp   # authenticated trading socket
    Authorization: Bearer <PAT or OAuth token>
    Deriv-App-ID: <app id>            (required when the Bearer token is a PAT)
```

Ticks are pushed. On connect the hub seeds a rolling 320-tick buffer with `ticks_history`, subscribes to `ticks`,
and receives every new tick as a message (`{ tick: { epoch, quote, … }, subscription: { id } }`). `R_100` — the
engine's market — is pinned, so it streams continuously; other markets stream while a view is open.

### Two genuine paths, never a fabricated one

A hosted site has a problem a local script does not: the *host* may not be allowed to open outbound WSS to Deriv
(corporate egress proxies, some serverless networks), and a serverless function cannot hold a socket between
requests at all. So the feed is designed as two real paths that feed one pipeline:

| Path | Who reaches Deriv | How ticks reach the UI and the engine |
| --- | --- | --- |
| **`market`** | this server | `src/lib/feed-hub.ts` holds the socket; ticks go straight into the buffer + engine |
| **`relayed`** | the visitor's browser | `src/lib/deriv-stream.ts` holds its own socket to the public gateway; the browser POSTs what it received to `POST /api/feed/ingest`, which injects it into the *same* hub buffer and engine callbacks |

Both carry Deriv market data. Nothing is interpolated, modelled or simulated — a relayed tick is a tick Deriv sent.
`GET /api/feed` reports which path is in use per symbol:

```json
{ "derivSocket": false, "live": true,
  "feed": { "R_100": { "dataPath": "relayed", "ticksReceived": 412, "tickIntervalMs": 2000, … } } }
```

- `derivSocket: true` — this server itself holds a live socket to Deriv.
- `live: true` — genuine Deriv ticks are flowing right now, by either path.
- `dataPath: "offline"` / `error` — neither path has produced a tick. The engine then **skips the cycle** rather
  than trading on prices that do not exist, and funded execution stays blocked.

The site's own `GET /api/feed/stream?symbol=R_100` (Server-Sent Events) carries the hub buffer to the page, so the
chart shows the same tape the engine sees — including the seed history — no matter which path is live. The browser
client opens that stream *and* its own direct socket, merges whichever delivers first, and labels the result
(`transport: "direct" | "relay"`) instead of pretending one is the other.

Supervision on both sides: a 30 s `ping` (v1 recommendation), a staleness watchdog that forces a reconnect when
ticks stop, exponential backoff with jitter, and automatic re-subscription. A browser that fails to reach Deriv
directly stops hammering it after 3 attempts and runs on the relay, retrying the direct path every 5 minutes.

Inspect the feed any time with `GET /api/feed` (or `?symbol=R_50`); `GET /api/health` includes the pinned market's
block. The engine resumes automatically after a restart: the first request re-opens the feed and continues from
persisted state.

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

`scripts/mock-deriv-feed.mjs` speaks the small subset the hub needs (`ticks_history`, `ticks` + `subscribe`,
`ping`) and is **only** for local verification — it fabricates prices and cannot authorise accounts. The UI and
`/api/feed` label a feed pointed at it as a mock endpoint, never as Deriv:

```bash
node scripts/mock-deriv-feed.mjs     # ws://127.0.0.1:4001/websockets/v3
# then, in .env:  DERIV_WS_URL=ws://127.0.0.1:4001/websockets/v3?app_id=1089
```

`DERIV_WS_URL` also points the app at a regional Deriv gateway if the public edge is blocked from your host.

`scripts/mock-deriv-v1.mjs` is the fuller double: it also serves the REST half (accounts, OTP, `/v1/health`) so the
**trading** path can be verified without touching a real account. Two scripts exercise the app's real functions
against it:

```bash
node scripts/mock-deriv-v1.mjs &                     # ws://127.0.0.1:4011 + http://127.0.0.1:4012

DERIV_API_BASE=http://127.0.0.1:4012 DERIV_WS_URL=ws://127.0.0.1:4011 \
  npx tsx scripts/verify-trading-path.ts             # ticks → balance → proposal → buy → contract
DERIV_API_BASE=http://127.0.0.1:4012 \
  npx tsx scripts/verify-accounts.ts                 # discovery, demo/real split, mode locking
```

Both print `OK — …` on success. The double fabricates prices, so it is for verification only.

## Notes on the engine runner

A server-side interval drives the engine every 6 seconds, and the pinned feed triggers an extra cycle as ticks
arrive. It starts on the first page/API request and resumes state on restart.

## Stack

Next.js App Router · React 19 · Tailwind CSS v4 · Drizzle ORM · PostgreSQL · `ws` Deriv WebSocket client.
