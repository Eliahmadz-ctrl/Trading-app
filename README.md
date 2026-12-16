# Pulsebot — Deriv Rise/Fall signal engine & auto-trader

A full-stack Next.js + PostgreSQL application that:

1. Streams Deriv synthetic-index ticks (public API, no credentials needed).
2. Prices Rise/Fall from measured volatility and drift, and **abstains** unless the modelled win probability
   clears the break-even the payout implies.
3. Publishes timestamped, shareable signal cards (`/signals`) with an auto-graded track record.
4. Executes the same signals in **paper**, **demo (VRTC)** or **live** mode behind hard risk rails.
5. Connects your Deriv account with **OAuth 2.0 (PKCE)** — you approve on Deriv, no token is ever pasted or stored in
   a browser. Personal access tokens remain available as a manual fallback.

## Risk reality

Rise/Fall pays roughly 1.95× on a win, so break-even accuracy is **~51.3%**. Synthetic indices are random by
design; no indicator, bot or signal can guarantee profit. The gate is a **modelled win probability** compared against
that break-even — the confluence score on the dashboard is a diagnostic, not the gate. Paper first, then demo, then
only risk money you can afford to lose. Nothing here is financial advice.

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

`DATABASE_URL` is read from `.env`. Set `APP_SECRET` (the AES-256-GCM key material that encrypts stored Deriv tokens
and OAuth app secrets) before connecting anything real. `DERIV_CLIENT_ID` / `DERIV_CLIENT_SECRET` pin the OAuth app
identity so every instance has it; `DERIV_REDIRECT_URI` pins the callback, derived from the request origin when unset.
`DERIV_APP_ID` only matters for the PAT fallback.

Without `DATABASE_URL` the app falls back to an embedded in-memory PostgreSQL. Everything runs — live tape, signals,
paper trading — but stored authorisations do not survive an instance recycling, and `/api/health` says
`"durable": false` rather than pretending otherwise.

## Connecting Deriv

**OAuth 2.0 with PKCE is the default way to connect.** Deriv recommends it for web apps: the user approves the
request on Deriv, the app receives a short-lived access token, and no credential is ever typed into a form or held
by the browser.

### Option 1 - Sign in with Deriv (recommended)

1. Register an app at `developers.deriv.com` (OAuth 2.0 type) and set its redirect URI to
   `https://<your-host>/api/deriv/oauth/callback` (or whatever `DERIV_REDIRECT_URI` says).
2. Open `/dashboard` → **Sign in with Deriv**. With nothing registered yet that opens a one-time setup page: paste
   the **App ID**, press Continue. **No client secret is needed** — see below.
3. Approve on Deriv. You land back on the dashboard with the account linked and usable immediately.
4. **Demo accounts are preferred**; a live account is linked but never auto-armed.

**Why there is no secret.** Deriv's documented token exchange is
`grant_type=authorization_code&client_id&code&code_verifier&redirect_uri` — no `client_secret`. That is a *public
client* PKCE flow, and the verifier (which only this server ever holds) is what proves possession of the code. A
secret is therefore optional in this app: supply `DERIV_CLIENT_SECRET` only if you registered a confidential client.
Making it mandatory would break the standard flow.

How the flow is kept safe:

| Concern | How it is handled |
| --- | --- |
| PKCE | 43-character verifier + `S256` challenge, generated per attempt |
| CSRF / replay | random `state`, single-use, 15-minute TTL, consumed before the code is exchanged |
| Cold starts | the handshake also travels as an HMAC-signed `httpOnly` cookie, so a callback that lands on a *different* serverless instance still completes — and a tampered cookie is refused |
| Token custody | exchanged server-side, stored AES-256-GCM encrypted in `oauth_tokens`, never in a URL or the browser |
| Expiry | Deriv issues **no refresh token**. The panel shows the expiry time, and an expired grant yields a plain "sign in again" message - never a silent failure or a pretend connection |
| Revocation | **Disconnect** revokes the grant on our side; revoke the app on Deriv to invalidate the token itself |

`GET /api/deriv/oauth/start` and `GET /api/deriv/oauth/callback` implement it. The callback stores the token and
redirects to `/dashboard?oauth=connected|error` - never with a token in the query string.

`{"action":"oauth_status"}` (via `POST /api/bot`) reports `configured`, `status` (`ready` / `missing` / `expired`),
`expiresAt` and the registered redirect URI. Every `POST /api/bot` response carries the same block, so the UI never
has to guess.

### Option 2 - Personal Access Token (fallback)

Lives under **Terminal -> Deriv accounts -> or use a token instead**. It stays useful for headless hosts and for
users whose Deriv plan cannot grant OAuth.

A PAT is bound to the app it was created under: `Authorization: Bearer <token>` **plus** `Deriv-App-ID` must match,
or Deriv answers `401 "Deriv-App-ID header is required for PAT tokens"` / `"Token was not created for app ..."`.
The server therefore tries the configured app id and then Deriv's public id (`1089`), records which one accepted the
token on the account, and reuses it. OAuth tokens need no app-id header at all — the header is omitted entirely on
that path, so a deployment-wide `DERIV_APP_ID` can never be attached to a valid OAuth token.

1. Create a token with **Read + Trade** scope at `app.deriv.com/account/api-token`.
2. Paste it in **Terminal -> Deriv accounts** and press **Test** to see exactly what Deriv says before anything is
   stored.
3. Press **Connect**. The account is resolved, a demo one is preferred, and the token is stored encrypted
   (AES-256-GCM). Tokens never reach the browser.

`DERIV_APP_ID` supplies the default app id. It is never fabricated: if it is unset the app says so instead of
sending a placeholder.

`POST /api/deriv/diagnose` with `{ "token": "..." }` probes both APIs and reports each verdict separately - the
fastest way to tell a revoked token from a missing app id from missing scope. The token is used in memory only and
is never echoed back.

Both models use the current API (`api.derivws.com`), with trading on the OTP-issued socket. A legacy WebSocket path
(`ws.derivws.com`, `{ authorize }`) is kept as a fallback for older tokens.

Once an account is linked: pick the engine mode (`paper` / `demo` / `live`) and press start. Funded modes require a
matching account type; live also requires typing `LIVE` into the interlock.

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
| `GET /api/ledger` | Expectancy ledger: per-bucket win rate, Wilson interval, break-even, verdict |
| `GET /api/contracts?symbol=R_100&stake=1` | Every Deriv option contract with its true win probability, a live quoted payout, and measured EV |
| `GET /api/touch?symbol=R_100&horizon=300` | Touch/No Touch analysis: measured volatility, modelled touch probabilities, break-even barrier distance |
| `GET /api/touch/bot?symbol=R_100` | Dry-run Touch/No Touch bot cycle: quote the barrier ladder, decide, report. Never orders |
| `POST /api/touch/bot` | Same cycle with `{ execute: true, accountId }` to place one order |
| `GET /api/health` | DB liveness + schema readiness |
| `GET /api/cron` | Serverless heartbeat — advances one engine cycle (protect with `CRON_SECRET`) |

The signal endpoints require no key. **There is no user authentication on `/api/bot`** — put the deployment behind
your own auth/proxy before connecting a funded account you care about.

> Deep dive: [DERIV-LIVE-FEED.md](./DERIV-LIVE-FEED.md) — endpoints, protocol, keep-alive, reconnect,
> browser-vs-server trade-offs and the trading calls, with the sources behind each rule.

## Strategies

The desk runs more than one strategy, and they are kept on separate pages because
they are decided by different things and need different evidence. A direction
strategy is scored on win rate against a break-even implied by its payout; a
barrier strategy is scored on modelled probability against the price the venue
quotes for a specific barrier. Sharing one screen meant one measure was always
being read as the other.

| Page | Strategy | Decided by | Contracts |
| --- | --- | --- | --- |
| `/dashboard` | Rise / Fall | modelled win probability vs break-even | `CALL`, `PUT` |
| `/strategies/touch` | Touch / No Touch | volatility | `ONETOUCH`, `NOTOUCH` |
| `/strategies/contracts` | Contract catalogue (reference) | pricing | all 36 |

`/strategies` is the hub and lists every registered strategy with its premise and
an honest statement of what the evidence supports.

### Adding a strategy

`src/lib/strategies.ts` is the registry. It is the single source of truth for the
header navigation, the strategy hub, and the tab switcher on each strategy page.
Adding an entry there and a page under `src/app/strategies/<id>/` is the whole
change — there is no second list to keep in sync.

Each entry carries a `status` of `live` or `research`. The distinction is
load-bearing: it stops "we support N strategies" from quietly meaning "N ideas,
none of which has a proven edge". A research entry is listed as a study, not
offered as an option.

`npx tsx scripts/verify-strategies.ts` asserts that every entry has a premise, an
evidence line, unique ids and hrefs, and that the page file it points at actually
exists on disk. It also checks the UI reads the registry rather than hardcoding
names, and that the terminal no longer embeds the barrier panels.

`npx tsx scripts/verify-rise-fall.ts` (62 assertions) pins the Rise/Fall gate. The
one that matters most: a tape whose confluence score clears the old 68% threshold
must still be **refused**, because the gate is now the modelled win probability
minus the break-even the payout implies — measured volatility, measured drift,
`Φ(drift·√T / vol)`, then a clearance margin. The confluence score, its six
filters and the gauge are all still rendered, and none of them can open a trade.

## Which contracts can carry an edge

`src/lib/contracts.ts` classifies every `contract_type` Deriv offers and, where the
outcome is countable, states its **true win probability**. `GET /api/contracts`
pairs that probability with a live proposal and returns the only number that
decides a bet:

```
EV per trade = p x payout - (1 - p)
```

where `payout` is the profit rate on a win (0.92 for "+92%") taken from Deriv's own
proposal, not from configuration. Three families fall out of it:

| Family | Contracts | Why |
| --- | --- | --- |
| **Fixed 50/50** | `CALL`, `PUT`, `DIGITEVEN`, `DIGITODD`, `EXPIRYRANGE`, `EXPIRYMISS` | A single comparison on a driftless walk, so this row quotes the **driftless baseline** of 50%. Payout sits below even money, so against that baseline EV is negative by a fixed, knowable amount. The Rise/Fall engine estimates drift separately and will not trade unless its own probability beats the break-even — see `src/lib/analysis.ts` — but this catalogue does not take a model output as its input. |
| **Countable** | `DIGITMATCH`, `DIGITDIFF`, `DIGITOVER`, `DIGITUNDER`, `TICKHIGH`, `TICKLOW`, `RUNHIGH`, `RUNLOW` | Probability is closed-form: `(9-barrier)/10` for Digit Over, `barrier/10` for Digit Under, `0.2` for High/Low Tick, `0.5^n` for Only Ups/Downs. Deriv prices from the same count, so a higher win rate buys a proportionally smaller payout. |
| **Model-dependent** | `ONETOUCH`, `NOTOUCH`, `RANGE`, `UPORDOWN`, `ACCU`, `LBHIGH`/`LBLOW`/`LBHIGHLOW`, `MULTUP`/`MULTDOWN`, `VANILLALONGCALL`/`PUT`, `CALLSPREAD`/`PUTSPREAD`, `RESETCALL`/`PUT`, `ASIANU`/`ASIAND` | Settles on the whole price path, so no closed-form probability exists. These are the **only** contracts where a model of your own can disagree with the venue. |

The third family is where research belongs, and the code says so by returning
`null` for its probability rather than substituting 50%. On synthetic indices
Deriv's own documentation states that historical patterns are coincidental, so the
honest starting position is that no contract on this venue has a demonstrated
edge — only one family where testing for one is meaningful.

Two verification scripts pin the arithmetic:

```
npx tsx scripts/verify-contracts.ts   # 39 assertions on the probabilities and EV maths
npx tsx scripts/verify-proposals.ts   # 13 assertions on quoting against a stub gateway
```

`scripts/verify-proposals.ts` uses a local stub that echoes `req_id` (as Deriv
does) and prices payouts as `stake / p x (1 - margin)`. That makes the claim
falsifiable: at a constant 8% margin, *every* contract — the 90% winner and the 10%
winner alike — must come out at exactly −8% EV. If a future change makes a "high
win rate" contract look attractive, that test fails.

## Touch / No Touch

Touch and No Touch settle on whether price **reaches** a level, not where it ends
up. That makes them a first-passage problem in volatility, not a direction call:
a directional model changes where price finishes, but not how far it wanders on
the way.

`src/lib/touch.ts` measures per-tick volatility from real ticks and inverts the
reflection principle for a driftless walk:

```
P(touch) = 2 * (1 - Phi(d / (sigma * sqrt(T))))
```

`GET /api/touch` reports measured volatility, the touch/no-touch probability
ladder, and — the part that decides a trade — the barrier distance at which each
side breaks even. Measured on real R_100 ticks at $501 and a 92% payout:

| Barrier distance | Touch wins | No Touch wins |
| --- | --- | --- |
| 0.02% ($0.10) | 94.7% | 5.3% |
| 0.10% ($0.50) | 73.9% | 26.1% |
| 0.20% ($1.00) | 50.6% | 49.4% |
| 0.50% ($2.51) | 9.6% | 90.4% |

At a 95% payout the break-even win rate is 51.28%, which the model reaches at a
barrier **0.197%** away for Touch and **0.209%** for No Touch. Inside that
distance Touch has positive expectancy *against the model*; outside it, No Touch
does. Note what that is not: it is not a forecast. Deriv prices these contracts
from its own volatility estimate, so a persistent gap against the model means the
model is wrong, and a transient one means the quote moved.

The model assumes continuous monitoring and constant volatility. Real ticks are
discrete, which makes the touch figure slightly optimistic for a buyer — the
conservative direction, and stated rather than buried.

`npx tsx scripts/verify-touch.ts` runs 26 assertions against a captured run of 129
real R_100 ticks, including that the probability ladder is monotone, that
touch + no-touch is exactly 1, and that the computed break-even distance
round-trips back to break-even.

### The Touch / No Touch desk

`/strategies/touch` is a running desk, not a calculator. `src/lib/touch-engine.ts`
cycles every 20 seconds while the process is alive, settles open legs, enforces
the rails, and only then asks `touch-bot.ts` what to buy. The split exists because
those are different questions: one is "what is the best barrier right now", the
other is "is this engine allowed to trade at all".

**The rails** are the same rules the Rise/Fall gate enforces, restated rather than
imported — sharing that function would let one strategy's config change the
other's limits:

```
engine running · auto-trade on · no leg already open · under the trade cap
under the stop-loss · under the take-profit · not inside the cooldown
funded modes: connected account, right account type, live armed
```

`evaluateTouchGate` is a pure function and is tested directly (`44` assertions).
Two of those tests caught real bugs while being written:

- the `$0.35` minimum stake was applied *before* the 4%-of-balance cap, so a
  $0.20 balance produced a $0.50 order that only fails at the venue;
- a caller passing an account but not a balance silently lost the 4% cap
  entirely, because the guard was optional. It now defaults to the account's own
  balance.

**Settlement** happens before the gate runs, never after. A stop-loss that is
only noticed on the next tick can take one more trade on the way down; settling
first means the counters the gate reads are always current.

- Paper legs settle locally against the barrier rule: did any tick in the window
  reach the level, on the side asked for.
- Funded legs ask Deriv. Guessing from ticks would be cheaper and wrong, because
  Deriv samples its own ticks and only its own record of the contract is
  authoritative.

**The desk** shows the same surfaces as the terminal — engine state, session
P&L, live verdict, the rails as meters, the open leg with a countdown, the tape
of legs, and an expectancy ledger — plus two things the terminal has no use for:

| Surface | Why it exists here |
| --- | --- |
| Barrier chart | A Touch position is a distance, not a direction. The chart plots ticks with the barrier drawn on them and shades the break-even distance. |
| Model-error column | Averages the probability the engine claimed before each leg and subtracts what actually happened. A persistent positive value is the documented Touch bias showing up in data rather than in a comment. |

The ledger buckets by `(symbol, contract type)` and refuses to call anything an
edge until the pessimistic end of its 95% interval beats break-even — same
standard as the Rise/Fall ledger, `30` settled legs minimum.

**One thing the desk deliberately cannot do:** it holds the funded interlock in
its own `touch_config.liveArmed` flag, but a real-money account also needs the
terminal's arming. Two independent switches for one irreversible action is not an
oversight.

**The 429 that stopped the desk.** The first live version of this page reported

```
Unexpected server response: 429
```

to the operator, in place of both the engine status and the reason no barrier had
qualified. That string is `ws` naming its own failure to complete a WebSocket
handshake — it is not Deriv's message and it is not ours. Three things were
wrong underneath it:

1. **One socket per request.** Pricing a Touch ladder asked Deriv for the tick
   history, then for eight barrier quotes, and each of those opened, used, and
   closed its own connection. Nine handshakes per cycle, on a page that polls
   every 8 seconds over an engine that already cycles every 20. Deriv's public
   gateway limits handshakes per source IP, and a serverless deployment shares
   its egress IP with everything else on the host.
2. **A rate limit treated as fatal.** A 429 is transient by definition, but it
   was thrown as an ordinary error and failed the cycle before a single barrier
   was priced.
3. **The raw string rendered.** The desk printed `lastError` verbatim, so the
   panel explained the library instead of the problem — and in the qualified-
   barrier panel it *replaced* the strategy's own reason, losing the useful part
   of the message.

`src/lib/deriv-socket.ts` now owns the connection: a measure-and-quote cycle
costs one handshake, a rate-limited handshake is retried with jittered backoff
(400ms → 1.8s, four attempts), and a measurement is cached for 10 seconds so an
8-second poll collapses onto the engine's own reading. `src/lib/deriv-errors.ts`
holds the translation, deliberately dependency-free so the browser and the server
describe a failure the same way; `fetchProposal` still returns `null` for "Deriv
will not quote this contract" and only throws when the *connection* failed,
because those two need opposite responses.

Two suites cover it: `verify-deriv-transport` (30 assertions, pure) and
`verify-deriv-socket` (11, against a stub gateway that refuses handshakes with a
real 429). The second proves the two claims that matter — eight requests cost one
handshake, and exhaustion produces readable copy rather than `ws` text.

### The Touch / No Touch bot

`src/lib/touch-bot.ts` runs one cycle: measure volatility from real ticks, place a
barrier ladder on one side, decide, and optionally place a single order.

The decision rule is not "which side wins more often". It is **expectancy over
the quoted break-even**:

```
clearance = modelled probability - 1 / (1 + quoted payout rate)
trade only if clearance >= minClearance and probability >= 50%
```

Ranking by clearance in probability *points* was the first implementation and it
was wrong: a No Touch contract with a 7.7% win rate showed "+5.7 points" and ranked
above a 92% contract, because a 20% error on 7.7% is two points. Points are not
comparable across win rates, so long shots dominated. A 50% win-probability floor
excludes them outright.

Among the barriers that clear that hurdle, the bot buys the **nearest** one
(`barrierPolicy: "nearest"`, the default). The qualifying set is ordered by
distance and the first entry wins, which is the same thing as minimising distance
over that set — stated that way because the barrier's distance is the number being
chosen on.

Two things this rule is not:

- It is not a higher hurdle. A nearer rung still has to clear break-even by
  `minClearance` on its *own* quote, and Deriv pays less for it. Often the
  qualifying set is a single rung and the policy changes nothing.
- It is not maximum expectancy. On a live R_75 cycle the nearest qualifying rung
  modelled +3.2 points at 0.020% while the 0.040% rung carried +7.2 points and a
  much larger EV. The bot takes the 0.020% one. That is a deliberate trade of EV
  for win probability, and it is the right trade when the model is known to be
  optimistic: a high-probability bet loses rarely, so a model error is a smaller
  fraction of its outcomes. `barrierPolicy: "best-ev"` restores the old behaviour
  and is pinned by a test, so the choice is visible rather than assumed.

The ladder is single-sided and starts at 0.01%. Quoting both sides thinly across
the same band gave neither side the resolution to find its own crossover — Touch
crosses near spot and No Touch far out — so `chooseQuoteLadder` places ~8 rungs on
whichever side the measured volatility says is reachable, and quotes nothing at
all when neither crossover lands inside the quotable band.

At dtrader's quoted Touch payout ($1.00 → $1.20 at 2 minutes, so break-even is
**83.3%**) the model has to be very sure to clear the bar, which means a barrier
within about 0.04% of spot — a couple of ticks. Clearance collapses fast:

| Barrier distance | Touch wins | Clearance over 83.3% |
| --- | --- | --- |
| 0.01% | 96.1% | +12.8 pts |
| 0.02% | 92.3% | +9.0 pts |
| 0.03% | 88.5% | +5.1 pts |
| 0.04% | 84.6% | +1.3 pts (refused) |
| 0.05% | 80.9% | −2.5 pts |

The 0.04% row is the important one: it models *above* break-even and is still
refused, because +1.3 points is inside the model's own error. A bot that traded
that would be trading a rounding difference.

Execution is a separate act. `GET` never orders; `POST` needs `execute: true`
**and** an explicit `accountId` — it will not pick an account for you — and the
account must be `connected`. No `DERIV_APP_ID`, no order: the error says so
rather than failing silently.

```
npx tsx scripts/verify-touch-bot.ts     # 108 assertions on the decision logic
npx tsx scripts/verify-touch-cycle.ts   # 22 assertions, full cycle against a stub venue
```

The cycle test stands up a stub gateway that prices Touch from the *true*
first-passage probability minus a configurable margin, then asserts the bot finds
no edge at a 5% margin, finds one when the venue pays above fair, refuses without
credentials, and actually places an order through the REST → OTP → socket path
when everything lines up.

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

`scripts/mock-deriv-oauth.mjs` doubles Deriv's OAuth server (authorize + token + accounts) so the **whole PKCE flow**
runs end to end without a real client. It checks the `S256` challenge and refuses a reused code:

```bash
node scripts/mock-deriv-oauth.mjs                    # http://127.0.0.1:4013
# app env: DERIV_OAUTH_AUTHORIZE_URL / DERIV_OAUTH_TOKEN_URL / DERIV_API_BASE -> :4013
#          DERIV_REDIRECT_URI=http://127.0.0.1:3000/api/deriv/oauth/callback
open http://127.0.0.1:3000/api/deriv/oauth/start?clientId=test-app\&clientSecret=test-secret
```

Approve at the mock consent screen, you return to `/dashboard?oauth=connected`, and `{"action":"connect_oauth"}`
links the demo account. Like the other doubles it is only for verification.

## Notes on the engine runner

A server-side interval drives the engine every 6 seconds, and the pinned feed triggers an extra cycle as ticks
arrive. It starts on the first page/API request and resumes state on restart.

## Stack

Next.js App Router · React 19 · Tailwind CSS v4 · Drizzle ORM · PostgreSQL · `ws` Deriv WebSocket client.
