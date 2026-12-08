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
- funded execution is blocked if the market feed is the labelled simulated fallback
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

## Notes on the live runner

A server-side interval drives the engine every 6 seconds while the Node process is alive. It starts on the first
dashboard/API visit and stops on process restart (state is persisted, so you can restart from the terminal). If
Deriv's feed is unreachable from the host, the engine clearly labels a deterministic simulated feed and refuses
funded execution.

## Stack

Next.js App Router · React 19 · Tailwind CSS v4 · Drizzle ORM · PostgreSQL · `ws` Deriv WebSocket client.
