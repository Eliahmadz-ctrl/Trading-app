# Pulsebot / Northstar Deriv Desk — Replication Spec

Everything needed to rebuild this app from scratch in another chat. The code in
`pulsebot-source.zip` is the ground truth for *what* it does; this document is the
ground truth for *why* it does it that way, which is the part a fresh model cannot
recover by reading the files.

Read this before writing code. Most of the hard-won detail here is the record of
defects that looked correct and were not.

---

## 1. What this is

A Next.js 16 (App Router) trading desk for Deriv's synthetic indices — every one
Deriv offers, from Volatility and Range Break to Crash/Boom, Step and Jump. The
instrument list is discovered at runtime from `active_symbols` and falls back to
a bundled set when the gateway is unreachable. It is **not** a signal generator with
a UI bolted on. It is a set of engines that hold real positions on Deriv's API, and
the UI exists so a human can watch one run and stop it.

Three strategies share one page (`/strategies/touch`):

| Bot | Contract | What it does |
|---|---|---|
| **Rise/Fall** (`bot.ts`) | CALL / PUT | Directional. Trend + momentum on measured ticks, one open position at a time. |
| **Touch** (`touch-engine.ts` → `touch-bot.ts`) | ONETOUCH / NOTOUCH | Barrier. Measures volatility, quotes a ladder of barriers, buys the nearest one that clears the quoted break-even. **No directional view** — see §3.1. |
| **Compounding ladder** (`compound-engine.ts` → `compound-ladder.ts`) | ONETOUCH | Barrier, but the stake compounds per win. Rung 1 stakes the principal; each win raises the next rung; a loss resets to principal and spends one attempt. |

Stack: Next.js 16.4.6 (App Router, Turbopack build), React 19, TypeScript 5.9,
Tailwind 4, Drizzle ORM 0.45 + `pg` against PostgreSQL, `ws` for Deriv sockets,
`embedded-postgres` for a zero-install local database.

---

## 2. Hard constraints — the ones that are not negotiable

These came from the operator and were each the subject of a correction. Rebuild
them accurately or the app is a different product.

1. **PDF/HTML parity is not the goal; parity between the two desks is.** The Touch
   desk must expose the same information density as the Rise/Fall desk. A strategy
   you cannot watch run is a calculator, not a bot.
2. **No hidden defaults.** No parameter may be bounded by an invisible schema
   default. If the engine has a limit, it is a field on the panel and the refusal
   says which limit fired.
3. **Every setting is editable while the bot is running.** A switch that must be set
   correctly *in advance* is the problem the settings panel exists to solve.
4. **A control that reports success and writes nothing is a defect, not cosmetics.**
   Every switch persists to the database and the next read reflects it.
5. **Live arming is a separate interlock from mode.** Choosing "live" does not arm;
   a distinct control enables funded orders, server-side, and a demo account can
   never satisfy it.
6. **The compounding bot is not a martingale.** "Restart on loss" means **reset the
   stake to the principal**. It never increases the stake after a loss.
7. **Minimum stake is $0.35** because that is Deriv's own floor. A principal below
   it must be bootstrapped up, not silently clamped.
8. **Configured entry count is the only cap.** The bot trades to entry N; it does
   not stop at 13 and refuse the 14th for an unrelated reason.
9. **Never ask the operator for a Deriv credential, token, password, or login.**
   OAuth only. Tokens are encrypted at rest and never leave the server.
10. **A refusal must name the filter that actually rejected the quotes.** See §3.5 —
    this was a real defect that sent debugging in the wrong direction for a session.

---

## 3. The six defects worth understanding before you write this

Each of these produced a *confident, plausible, wrong* answer. They are the reason
this document exists.

### 3.1 Touch/No Touch has no direction

The reflection-principle model answers "how far will price travel", not "which way
will it end". Reporting a Rise/Fall bias on this desk answers a question the
contract does not ask. The UI must never show a directional verdict for it.

### 3.2 The driftless model is side-blind — and that broke falling markets

Original model: `P(touch) = 2·(1 − Φ(d / (σ√T)))`. A driftless walk is symmetric, so
a barrier **above** spot priced identically to the mirror barrier **below** it.

Real series lean. Measured live on R_100: drift −3.6e-6/s against σ = 1.785e-4/s.
Over a 2-minute contract the drift carries price −0.043% while σ√T is 0.138%. At a
0.03% barrier that is **84.6% for the barrier above spot vs 90.6% for the one
below** — the same distance cleared on one side and failed on the other at an 78.6%
break-even. The model could not tell them apart, so it was free to pick the side the
trend was moving away from. That is the report "failing every time the market is
going downwards".

Fix: drifted first-passage probability, per side.

```
barrier above: P = Φ((μT − a)/σ√T) + exp(2μa/σ²)·Φ((−a − μT)/σ√T)
barrier below: P = Φ((−μT − a)/σ√T) + exp(−2μa/σ²)·Φ((−a + μT)/σ√T)
```

**Both reduce exactly to `2·(1 − Φ(a/σ√T))` at μ = 0.** That equivalence is a test,
not a comment. Two implementation traps, both hit during development:

- Collapsing the two cases into one signed expression **inverts the exponential
  term** for a below-spot barrier and saturates the probability at 1.0. Write the
  two cases out.
- Feeding `+μ` for a downtrend gives the mirror-wrong answer and looks plausible.

Drift is estimated from the same tick sample, then **shrunk by its own
t-statistic** (`credence = t²/(t²+1)`) so a short noisy lean barely moves the
ranking while a sustained move dominates. At t = 0.31 (a real reading), 91% of the
raw estimate is removed and the probability moves under a tenth of a point. Publish
the drift and its t-statistic in the API payload.

### 3.3 Ties were always resolved above spot

The barrier probe set adds `spot + offset` **before** `spot − offset`, and the
distance sort was stable. So whenever up and down rungs rounded to the same
distance — the common case at tick resolution — the above-spot one won, every time.
A structural bias toward the side a falling market moves away from.

Fix: break exact distance ties on modelled probability. On a true driftless tie this
is a no-op; with drift it picks the correct side.

### 3.4 The order path rebuilt every barrier above spot

`anchorBarrier(spot, distanceRatio, decimals)` computed `spot × (1 + distanceRatio)`
from an **unsigned** ratio. A barrier the analysis chose *below* spot was re-anchored
*above* it immediately before the buy. The bot bought the mirror contract while its
own recorded analysis showed the rung qualifying — the decision and the order
described different trades.

**A distance is unsigned; a barrier is not.** The plan records `barrierSide` (+1 / 0 /
−1), `BarrierAnchor` carries it, and `anchorBarrier` takes it as a fourth argument
defaulting to above so callers that genuinely mean "above" are unchanged.

### 3.5 A payout *demand* is not a payout *rate*

The ladder's projection compounded the +186% **demand** that the sub-$1.00 rule
places on entry 1. A demand is a hurdle for one rung; a rate is what every rung
pays. Compounding 2.86× per rung for 38 rungs produced a table whose entry 21 shown
**$46,870,960** — a bot nobody could ever fund, displayed as if it were a plan.

Fixed twice over:
- `projectionRate(config, lastRate)` uses last quoted rate → the +100% floor →
  observed +20%. **A demand never reaches it.**
- `unaffordableEntry(rungs, balance)` marks the first rung the active account cannot
  fund, colours it, stops drawing past it, and the desk states the limit in dollars.
  A table of unplaceable stakes is a defect; a stated limit beats a long
  multiplication.

### 3.6 The ladder quoted a band the demanded payout could never be paid at

The rungs were filtered for distance, sorted nearest-first, and the first eight
taken — for whichever side the crossover picked. Sorting by distance and taking a
prefix **always** lands on the same band (0.010–0.030% on R_100), whatever payout is
demanded. But payout and distance are inversely related: the near band is where
Deriv pays the least. Demand +100%, the crossover moves to 0.133%, the ladder stays
at the tick, every rung prices at ~+20%, and the desk refuses with
"the best payout offered was +20%". True, and useless: it had never quoted a barrier
capable of paying what it asked for.

Fix: the quote window is proportional to the crossover and brackets it in both
directions (Deriv's margin puts the paying barrier beyond the model crossover).
Touch keeps the nearest quotable rung so the nearest-barrier rule survives; rungs
inside the margin still face the clearance hurdle. Measured: +20% quotes
0.010–0.062%, +100% quotes 0.010–0.188%, +186% quotes 0.010–0.287%.

Also: the barrier probe set stopped at 0.25% while the distance filter allowed 2%.
On R_100 at 2 minutes No Touch breaks even at 0.273% — so No Touch could **never**
be quoted a barrier it was allowed to buy. The probe set is geometric across the
whole filter; density is free because only 4–10 rungs are ever quoted.

---

## 4. Architecture that matters

```
src/
  app/
    api/            route handlers (all force-dynamic, nodejs runtime)
    strategies/touch/page.tsx     ← the one page that matters
    dashboard, signals, strategy, strategies/contracts
  components/       15 TSX components, "use client" desks
  db/
    schema.ts       drizzle table definitions
    bootstrap.ts    idempotent CREATE TABLE IF NOT EXISTS (14 statements)
  lib/
    touch.ts        precision helpers, vol/drift estimation, first-passage math
    touch-bot.ts    quote ladder + choose the trade + place the order
    touch-engine.ts the Touch bot's run loop, gates, preflight
    compound-engine.ts / compound-ladder.ts   the compounding bot
    deriv-*.ts      six modules: socket, v1 REST, legacy v3, trading, auth, oauth
    bot.ts          Rise/Fall engine
```

### 4.1 Import direction is load-bearing

`touch.ts` owns `symbolDecimals`, `roundToSymbol`, `anchorBarrier`. **Import these
from `touch.ts`, never from `touch-bot.ts`** — `touch-bot` imports the order path,
and reaching back creates a cycle.

### 4.2 The desk is the scheduler

On Vercel's Hobby plan a cron runs once a day, which is useless for a 2-minute
contract. So **every read of the desk API may advance the engine**, and an 8-second
client poll while the page is open is what drives it. A server-side staleness check
(`tickTouchIfDue` — run only when the last cycle is more than 25s old) is what makes
that safe: polling faster cannot storm. `?tick=0` opts a read out, used by the desk's
own poll so one page visit does not trigger two cycles.

**Reading never buys.** Only `start` plus a due cycle, or an explicit `cycle` while
running, can place an order. Keep that contract.

### 4.3 One socket per cycle

The engine used to open a socket per ladder rung — nine handshakes per cycle against
an 8-second poll. Deriv rate-limits handshakes per source IP and answered with
`429 Unexpected server response`. Measure ticks and quote the whole ladder **down one
connection**, passing the socket into `quoteTouchLadder({ socket })`.

### 4.4 Re-anchor the barrier, then buy

A proposal succeeds and the buy is rejected milliseconds later at the same barrier
with `"Barrier must be at least [_1, %d pip, %d pips] away from the spot."` Nothing
was malformed: the barrier was chosen from the **last tick of the history**, then a
trade socket opened — with up to three handshake attempts — before the order was
sent. On R_75 at 0.007%/second a 0.02% barrier is three seconds of drift.

The fix is not a retry. A barrier is a **distance**; preserve the distance and
recompute the level from live spot immediately before the proposal, on the side the
analysis chose (§3.4). Everything downstream must read the level actually used
(`barrierUsed`, `anchorSpot`), or settlement measures a contract that never existed.

### 4.5 Symbol precision

Deriv rejects a proposal whose barrier does not match the symbol's own tick
precision. `symbolDecimals(ticks)` infers it from the tick strings; `roundToSymbol`
applies it. R_100 quotes 2dp, R_75 3dp. Getting this wrong reads as "not offered".

---

## 5. Data model

13 tables, all created idempotently on boot (`src/db/bootstrap.ts`) — a hosted deploy
must not depend on a manual `drizzle-kit push`.

`accounts` · `bot_config` · `signals` · `trades` · `events` · `runtime` ·
`touch_config` · `touch_runtime` · `compound_config` · `compound_runtime` ·
`deriv_apps` · `oauth_flows` · `oauth_tokens`

Singletons (`*_config`, `*_runtime`) are always `id = 1`. A `trades` row is a leg:
`strategy`, `symbol`, `contractType`, `stake`, `barrier`, `barrierDistancePct`,
`modelledProbability`, `breakEvenProbability`, `modelClearance`, `entrySpot`,
`entryEpoch`, `duration`, `payout`, `profit`, `status` (`open`/`won`/`lost`/`failed`),
`error`, `contractId`.

---

## 6. API surface

```
GET   /api/touch                analysis: ticks, vol, drift, per-side model ladder, live quotes
GET   /api/touch/engine         desk state; ?measure=1 adds a fresh measurement; ?tick=0 opt out
POST  /api/touch/engine         start | stop | config | cycle | preflight | reset
GET   /api/touch/compound       ladder state + projection + payoutDemand + accounts
POST  /api/touch/compound       start | stop | mode | config | cycle | reset | preflight
GET   /api/touch/tick           tick tape
GET|POST /api/touch/bot
/api/bot  /api/signals  /api/signals/[id]  /api/ledger  /api/contracts
/api/market  /api/backtest  /api/health  /api/feed  /api/feed/stream  /api/feed/ingest
/api/deriv/diagnose  /api/deriv/oauth/start  /api/deriv/oauth/callback
GET|POST /api/cron              Rise/Fall heartbeat, Bearer CRON_SECRET
```

`POST /api/touch/compound` config accepts **both** `{ config: {...} }` (the settings
form) and a top-level field (the individual switches). Reading only the nested one
made the account picker, the arming switch and the payout toggles report "saved" and
change nothing.

---

## 7. Build and run

```bash
npm ci
node scripts/dev-db.mjs          # embedded postgres on :5432, data in .cache/pgdata
npm run dev                      # http://localhost:3000
```

Environment (`.env`; see `.env.example`):

| Key | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | `postgresql://postgres:postgres@127.0.0.1:5432/app_db` locally |
| `APP_SECRET` | strongly | AES-256-GCM key for stored tokens. Unset ⇒ derived from `DATABASE_URL`, which is weaker. |
| `DERIV_APP_ID` | yes | `1089` is Deriv's public app id |
| `DERIV_CLIENT_ID` / `DERIV_REDIRECT_URI` | OAuth | PKCE public client; no client secret |
| `CRON_SECRET` | optional | protects `/api/cron` |
| `DERIV_WS_URL` | optional | endpoint override, incl. the local mock |

`next.config.ts` sets `output: "standalone"`, `serverExternalPackages: ["ws","pg",
"@electric-sql/pglite"]`, `allowedDevOrigins` for `.e2b.app`/`.arena.ai`/`.vercel.app`
preview hosts, and `no-store` on `/api/*`.

Previews must bind `0.0.0.0`; the sandbox preview proxy rejects `127.0.0.1`.

### 7.1 `dev-db.mjs` hardcodes port 5432

`node scripts/dev-db.mjs` always starts embedded PostgreSQL on `127.0.0.1:5432` and
fails with `could not create any TCP/IP sockets` if something already holds that
port (a system Postgres, or an earlier run of the script). Stop the other server,
or point `DATABASE_URL` at an existing cluster and skip the script. The app does
not care which Postgres it talks to — the schema bootstraps itself either way.

### 7.2 `npm run build` must be the last thing you run

The build ends with `scripts/stage-next.mjs`, which copies `.next/static` into
`.next/standalone/.next/static`. `next build` empties the standalone tree and does
not refill it, so running the stages out of order produces a server that answers
200 on every HTML route while all 17 chunk requests 404 — pages arrive as
unhydrated, blank skeletons that pass every server-side health check. That defect
is why the staging step is welded to the end of `build` rather than left as a
separate command to remember.

Also note `output: "standalone"` infers the project root by walking up for
`package.json`. If any ancestor directory of the extracted project contains one,
`server.js` lands at `.next/standalone/<nested path>/server.js` instead of
`.next/standalone/server.js`. Extract into a directory with no `package.json`
above it.

---

## 8. Verification, and what it does not prove

17 verify scripts under `scripts/`, run with `npx tsx scripts/verify-*.ts`, printing
`N passed, M failed`. Current tallies, all zero failures:

```
touch-bot 108 · touch-engine 80 · compound-engine 108 · compound-ladder 93
rise-fall 62 · touch-preflight 23 · touch-cycle 22 · strategies 35 · contracts 39
touch 26 · deriv-transport 30 · deriv-socket 11 · proposals 13 · bot-shape 18
```

Three more (`legacy-trade`, `trading-path`, `accounts`) need outbound reach to
`api.derivws.com` or the local mock on `:4011`, so they are environment-gated
rather than green-by-default. `verify-rise-fall` is the one that pins the
Rise/Fall gate: it asserts that a confluence score clearing the old threshold
still does **not** open a trade, which no behavioural test would have caught
while the confluence gate was still wired in.

They are worth rebuilding: several caught real regressions, and the number of times
a test's own **premise** was wrong (asserting a 38-entry table stays under $1M when
0.35 × 2³⁷ is genuinely astronomical) is a warning that a passing suite can encode a
misunderstanding.

`tsc --noEmit`, `eslint .`, and `npm run build` must all be clean.

### 8.1 Test the mock, then test reality

`scripts/mock-deriv-v1.mjs` is a Deriv v1 double (ticks, proposals, buy, contract
state) and `scripts/mock-deriv-feed.mjs` a feed. Point `DERIV_WS_URL=ws://127.0.0.1:4011`
at it. The mock fabricates prices and the app labels an overridden endpoint as a
mock; funded execution must be refused when the feed is not Deriv's.

**A green suite against a mock proves the plumbing, not the edge.** This app's own
record demonstrates that: 64W/22L (74.4%) over 86 settled Touch legs against a
break-even near 84.7% is a losing book that *looks* like a winner, and no unit test
would ever say so.

---

## 9. Known unsolved problems — do not quietly declare these fixed

1. **The strategy has not been shown profitable.** 74.4% observed win rate against
   an ~84.7% break-even is negative expectancy. Whatever else is rebuilt, the default
   config should not be presented as having an edge.
2. **Sub-0.02% barriers fail.** A 0.02% barrier on R_75 is ~1.5s of ordinary drift,
   and placing an order takes about that long. Entries still fail with "barrier must
   be at least … away from the spot." The honest fix is a **minimum quotable
   distance** per symbol, not a luckier retry. Not done.
3. **No hard per-rung stake ceiling.** The ladder will stake whatever the compounding
   produces; the only guard is the affordability marker.
4. **No paper soak.** A several-hundred-leg paper run proving the edge has not been
   done, and cannot be replaced by a reasoning argument.
5. **Time-of-day performance is unresolved.** The operator reported worse results
   during the day (CAT). With 21 settled legs (12W/9L, one-tail p ≈ 0.33) a
   clock-based effect cannot be distinguished from noise. Record drift and side per
   cycle so the data can accumulate; do not invent a session filter.
6. **Vercel Hobby crons run daily**, so nothing trades unless the desk is open. This
   is a deployment limitation presented as a feature, not a design choice.

---

## 10. How to work on this without repeating the history

- **State a limit rather than defending arithmetic.** A projection describing a bot
  that cannot exist is a bug, even when the multiplication is right.
- **A skip reason is a claim, not a diagnostic.** Any new filter must extend the
  dropped-cause tally so the refusal can name it. A confident wrong cause is worse
  than no message.
- **`ok: true` from a config route proves nothing.** Assert the persisted value.
- **Prefer the nearest barrier** among those that clear break-even — and make sure
  the nearest is *executable* rather than substituting a far one.
- **Verify in production, not the sandbox.** A local preview cannot verify anything
  that depends on Deriv's gateway (no egress). Read the deployed API with an HTTP GET.
- **Do not ask for credentials.** If Deriv needs re-authorising, the operator does it
  through OAuth in the UI.

---

*The bundle this came from opens with the commit it was generated from. Rebuild it
with `npm run bundle:text`; the file is a deterministic function of the tracked tree.*
