# Deploying Pulsebot

The application is deploy-ready. There is **no migration step**: `src/db/bootstrap.ts` creates every table,
index and default row with `CREATE TABLE IF NOT EXISTS` on the first request, so a fresh database becomes a
working deployment by itself. `GET /api/health` returns `{ ok: true, db: "up", schema: "ready" }` only when that
succeeds — point your platform's healthcheck at it.

Two runtime variables matter:

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `APP_SECRET` | strongly recommended | AES-256-GCM key material for stored Deriv tokens |
| `DERIV_APP_ID` | required for the v1 REST API | sent as the `Deriv-App-ID` header. Deriv rejects a Bearer PAT without it (`401 "Deriv-App-ID header is required for PAT tokens"`) — register your own app at `developers.deriv.com`, or use `1089` for testing. Never hardcoded: if it is unset the app says so rather than inventing one. Legacy `app.deriv.com` tokens do not need it. |
| `CRON_SECRET` | optional | protects `/api/cron` so only your scheduler advances the engine |

> **Host egress matters.** Tick data comes from `wss://api.derivws.com/trading/v1/options/ws/public`. If the host
> cannot open outbound WSS there, the site is still live: each visitor's browser opens its own socket and relays
> genuine ticks back through `POST /api/feed/ingest`. `GET /api/feed` tells you which path is in use
> (`derivSocket` vs `live`).

---

## Option A — Vercel + Neon/Supabase (fastest, free tier)

1. Push the project to a GitHub repo.
2. Create a Postgres database (Neon or Supabase) and copy its connection string. Append `?sslmode=require` if the
   provider asks for it.
3. In Vercel: **Add New → Project → import the repo**. Framework auto-detects as Next.js; keep the defaults
   (`npm run build`).
4. Add environment variables for Production (and Preview):
   - `DATABASE_URL`
   - `APP_SECRET` (e.g. `openssl rand -hex 32`)
   - `DERIV_APP_ID=1089`
   - `CRON_SECRET` (e.g. `openssl rand -hex 24`)
5. Deploy, then open `https://<project>.vercel.app/api/health` — expect `schema: ready`.
6. Open `https://<project>.vercel.app/dashboard`, connect your Deriv token, press **Start paper engine**.

**Serverless note.** Vercel has no long-lived process, so the six-second in-process loop does not run there.
`vercel.json` already registers a cron hitting `/api/cron` every minute; it advances exactly the same engine
cycle (settle → grade → analyse → gate → execute). Vercel's Hobby plan only permits daily crons — use Pro for
minute-level cadence, or deploy to Render/Railway/Docker where the loop runs natively.

---

## Option B — Render (blueprint included)

1. Push the repo to GitHub, then **Render → New → Blueprint**, select the repo. `render.yaml` provisions the
   web service **and** a PostgreSQL instance, wires `DATABASE_URL`, and generates `APP_SECRET` + `CRON_SECRET`.
2. After the first deploy, open `https://<service>.onrender.com/api/health`.
3. The engine loop runs continuously here (unlike serverless) — start it from the terminal and it keeps
   cycling while the service is awake.

## Option C — Railway

```bash
# from the repo root, with the Railway CLI installed and logged in
railway init
railway add --plugin postgresql       # provisions Postgres, exposes DATABASE_URL
railway variables set APP_SECRET=$(openssl rand -hex 32) DERIV_APP_ID=1089
railway up
```
Railway detects Next.js and runs `npm run build && npm run start`. Healthcheck path: `/api/health`.

## Option D — Docker / Fly.io / any VPS

```bash
docker build -t pulsebot .
docker run -d --name pulsebot -p 3000:3000 \
  -e DATABASE_URL="postgresql://user:pass@host:5432/db" \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -e DERIV_APP_ID=1089 \
  pulsebot
curl -s localhost:3000/api/health
```

Fly.io variant:

```bash
fly launch --no-deploy          # generates fly.toml, choose the Dockerfile it detects
fly postgres create --name pulsebot-db
fly postgres attach pulsebot-db              # injects DATABASE_URL
fly secrets set APP_SECRET=$(openssl rand -hex 32) DERIV_APP_ID=1089
fly deploy
```
The image uses Next.js standalone output (`node server.js`), runs as a non-root user, and ships a Docker
`HEALTHCHECK` against `/api/health`.

---

## Post-deploy checklist

1. `GET /api/health` → `ok: true`, `schema: ready`, `tables: 6`.
2. `GET /api/signals` → JSON feed (empty until the engine runs; the first visit seeds a replay tape).
3. `/dashboard` → **Start paper engine** → positions and signals appear within ~10 seconds.
4. Deriv **demo** token (Read + Trade) connected → engine mode `demo` → confirm a contract id appears in
   Positions with real Deriv settlement.
5. Only then: connect the real token, set stake/stop-loss/take-profit caps, and arm live with the typed
   `LIVE` confirmation.
6. **Add authentication before exposing a funded account.** `/api/bot` has no user login by design for this
   build — put it behind Vercel Password Protection, an auth proxy (Cloudflare Access, oauth2-proxy), or add
   your own session layer. Anyone who can reach `/api/bot` can start, stop or reconfigure the engine.
7. Verify your jurisdiction allows Deriv trading, and keep the risk disclosure visible on every share.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `schema: error` / 500 on `/api/health` | Bad `DATABASE_URL`, missing `sslmode=require`, or the DB is paused. |
| `Deriv-App-ID header is required for PAT tokens` | `DERIV_APP_ID` is not set on the deployment. Add it and redeploy. |
| `Deriv said: "Invalid token" (InvalidToken)` | The token is revoked, mistyped or expired — create a new one. `POST /api/deriv/diagnose` with `{ "token": "…" }` shows which API rejected it and why. |
| Token works as legacy but v1 rejects it | Expected: tokens from `app.deriv.com/account/api-token` are legacy tokens. The app routes them to the legacy WebSocket API automatically; only OAuth2 access tokens work on `api.derivws.com`. |
| `no_options_account` | The token is valid but the account has no Options Trading enabled — open Options Trading once in Deriv, then reconnect. |
| Engine runs but no trades | Working as designed: the confluence gate abstains. Lower `Min confluence %` or check the Activity tab. |
| `Funded execution blocked` + `/api/feed` shows `dataPath: "offline"` | Neither path has ticks: the host cannot reach `wss://api.derivws.com` **and** no browser is relaying. Open the site in a browser (it relays ticks to `/api/feed/ingest`), or allow outbound WSS to `api.derivws.com` from the host. |
| `/api/feed` shows `derivSocket: false, live: true` | Normal on hosts with blocked egress: ticks are arriving through a visitor's browser relay. Same Deriv data, different pipe. |
| `/api/feed` shows `derivSocket: true` | This server holds its own socket to Deriv's public gateway — no browser required. |
| Signals settle but P&L stays flat | Paper settlements need fresh ticks; check `lastTickAt` in `/api/feed` is within the last minute. |
| 401 from `/api/cron` | Scheduler is not sending `Authorization: Bearer $CRON_SECRET`. |
| Preview URL 403 "missing traffic access token" | That is the sandbox proxy, not the app — use the platform preview link or a real deployment. |
