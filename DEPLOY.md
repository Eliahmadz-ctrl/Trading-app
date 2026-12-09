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
| `DERIV_CLIENT_ID` | recommended for OAuth | the App ID of your registered OAuth app, so **every instance** has it. Without it the app can register itself from the dashboard, which is fine on a single long-lived server but not on a serverless host that starts cold instances. |
| `DERIV_CLIENT_SECRET` | **usually not needed** | Deriv's PKCE flow is a public-client flow whose token exchange sends no secret. Set it only for a confidential client. |
| `DERIV_REDIRECT_URI` | recommended for OAuth | must match the redirect URI registered for your Deriv app, e.g. `https://<host>/api/deriv/oauth/callback`. If unset it is derived from the incoming request origin. |
| `DERIV_APP_ID` | only for PAT auth | sent as the `Deriv-App-ID` header. A Personal Access Token is bound to the app it was created under — the header must match or Deriv returns `401`. Register your own app at `developers.deriv.com` (or use `1089`). Never fabricated: if unset, the app says so. Each connected account stores the app id that accepted it. **OAuth tokens do not use it.** |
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
   - `DERIV_CLIENT_ID` (the App ID from `developers.deriv.com`)
   - `DERIV_REDIRECT_URI=https://<project>.vercel.app/api/deriv/oauth/callback`
   - `CRON_SECRET` (e.g. `openssl rand -hex 24`)
5. Deploy, then open `https://<project>.vercel.app/api/health` — expect `schema: ready`.
6. Register a Deriv app at `developers.deriv.com` with that exact redirect URI, then open
   `https://<project>.vercel.app/dashboard`, expand **Sign in with Deriv**, and approve. Press **Start paper engine**.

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
railway variables set APP_SECRET=$(openssl rand -hex 32) DERIV_REDIRECT_URI=https://<service>.up.railway.app/api/deriv/oauth/callback
railway up
```
Railway detects Next.js and runs `npm run build && npm run start`. Healthcheck path: `/api/health`.

## Option D — Docker / Fly.io / any VPS

```bash
docker build -t pulsebot .
docker run -d --name pulsebot -p 3000:3000 \
  -e DATABASE_URL="postgresql://user:pass@host:5432/db" \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -e DERIV_REDIRECT_URI=https://<app>.fly.dev/api/deriv/oauth/callback \
  pulsebot
curl -s localhost:3000/api/health
```

Fly.io variant:

```bash
fly launch --no-deploy          # generates fly.toml, choose the Dockerfile it detects
fly postgres create --name pulsebot-db
fly postgres attach pulsebot-db              # injects DATABASE_URL
fly secrets set APP_SECRET=$(openssl rand -hex 32) DERIV_REDIRECT_URI=https://<app>.fly.dev/api/deriv/oauth/callback
fly deploy
```
### Running the standalone build locally

`next build` emits `.next/standalone`, but it does **not** copy the static assets
into it. Stage them after every build:

```
npm run build && npm run stage
HOSTNAME=0.0.0.0 PORT=3000 node .next/standalone/server.js
```

`npm run stage` is deliberately not a bare `cp`: this repo has no `public/`
directory, and `cp public .next/standalone/` fails on a missing source, which
under `&&` aborts the chain and leaves a half-staged build. The script copies what
exists and reports what it skipped.

Two failure modes worth knowing, both seen in practice:

- **Run the server from a stable directory.** Starting it with
  `cd .next/standalone && node server.js` means the process's working directory is
  inside the build output. The next `next build` deletes and recreates that
  directory, so the running server holds a deleted inode. It keeps serving
  (Node resolves most paths through already-open handles) but must be restarted
  before the next build, and anything resolved relative to cwd silently breaks.
  Start it from the repo root with an explicit path instead.
- **A stopped preview leaving a live port.** If a process is still bound to 3000
  after being killed, check for an orphaned `next-server` before starting another:
  `ss -ltnp | grep :3000`.

The image uses Next.js standalone output (`node server.js`), runs as a non-root user, and ships a Docker
`HEALTHCHECK` against `/api/health`.

---

## Post-deploy checklist

1. `GET /api/health` → `ok: true`, `schema: ready`, `tables: 6`.
2. `GET /api/signals` → JSON feed (empty until the engine runs; the first visit seeds a replay tape).
3. `/dashboard` → **Start paper engine** → positions and signals appear within ~10 seconds.
4. **Sign in with Deriv** (OAuth) → `/dashboard` shows the account with status `ready` → engine mode `demo` →
   confirm a contract id appears in Positions with real Deriv settlement.
5. Only then: link the live account, set stake/stop-loss/take-profit caps, and arm live with the typed
   `LIVE` confirmation.
6. **Add authentication before exposing a funded account.** `/api/bot` has no user login by design for this
   build — put it behind Vercel Password Protection, an auth proxy (Cloudflare Access, oauth2-proxy), or add
   your own session layer. Anyone who can reach `/api/bot` can start, stop or reconfigure the engine.
7. Verify your jurisdiction allows Deriv trading, and keep the risk disclosure visible on every share.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `schema: error` / 500 on `/api/health` | Bad `DATABASE_URL`, missing `sslmode=require`, or the DB is paused. |
| OAuth: "redirect_uri_mismatch" / `invalid_request` on the callback | The redirect URI registered on `developers.deriv.com` must match **exactly** — scheme, host, path. Set `DERIV_REDIRECT_URI` to the same string; the dashboard panel displays the value the server uses. |
| `/api/health` says `durable: false` (`dbKind: "pglite"`) | No `DATABASE_URL`. The embedded database lives inside a function instance, so a stored authorisation disappears on a cold start and `/api/health` reports it. Market data, paper trading and the charts still work. Add a real Postgres URL (Neon/Supabase free tier) for anything that must persist. |
| OAuth: the grant stops working after an hour or two | Expected. Deriv issues no refresh token, so the access token expires. `oauth_status` reports `expired` and the panel asks you to sign in again. |
| OAuth: `invalid_client` on the token exchange | The `client_id` was rejected. Check it is the App ID of an **OAuth 2.0** app, not a PAT-era App ID. Use `?reset=1` on the start URL to clear a stored value and re-register. |
| PAT: `Deriv-App-ID header is required for PAT tokens` | `DERIV_APP_ID` is not set on the deployment. Add it and redeploy. |
| `401` with a token that looks correct | Almost always the **app id**: a PAT is only valid under the `Deriv-App-ID` it was created for. `POST /api/deriv/diagnose` with `{ "token": "…" }` tries the deployment's app id and Deriv's public id and reports each verdict. |
| `Deriv said: "Invalid token" (InvalidToken)` | The token is revoked, mistyped or expired — create a new one. The diagnose endpoint shows which API and app id rejected it. |
| `no_options_account` | The token is valid but the account has no Options Trading enabled — open Options Trading once in Deriv, then reconnect. |
| Engine runs but no trades | Working as designed: the confluence gate abstains. Lower `Min confluence %` or check the Activity tab. |
| `Funded execution blocked` + `/api/feed` shows `dataPath: "offline"` | Neither path has ticks: the host cannot reach `wss://api.derivws.com` **and** no browser is relaying. Open the site in a browser (it relays ticks to `/api/feed/ingest`), or allow outbound WSS to `api.derivws.com` from the host. |
| `/api/feed` shows `derivSocket: false, live: true` | Normal on hosts with blocked egress: ticks are arriving through a visitor's browser relay. Same Deriv data, different pipe. |
| `/api/feed` shows `derivSocket: true` | This server holds its own socket to Deriv's public gateway — no browser required. |
| Signals settle but P&L stays flat | Paper settlements need fresh ticks; check `lastTickAt` in `/api/feed` is within the last minute. |
| 401 from `/api/cron` | Scheduler is not sending `Authorization: Bearer $CRON_SECRET`. |
| Preview URL 403 "missing traffic access token" | That is the sandbox proxy, not the app — use the platform preview link or a real deployment. |
