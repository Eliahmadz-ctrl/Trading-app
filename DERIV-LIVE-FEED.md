# Connecting a website to Deriv's live options market feed

Everything learned while wiring Pulsebot to Deriv, and how this codebase applies it. Verified against
Deriv's current documentation (`developers.deriv.com/llms.txt` and the per-endpoint pages linked from it) on
2026-12-08.

**Short version:** market data is WebSocket-only, on a public gateway that needs no credentials, no OTP and no
query parameters. Trading uses a *separate* socket whose URL is minted per account by a REST call with a Bearer
token. Authenticate after connect? No — in v1 the authentication is the URL itself.

## 1. The current API is v1, not v3

| | Legacy v3 (what older tutorials show) | **Options API v1 (what works now)** |
| --- | --- | --- |
| Market data | `wss://ws.derivws.com/websockets/v3?app_id=…` | `wss://api.derivws.com/trading/v1/options/ws/public` |
| Auth | `{ authorize: "<token>" }` message after connect | `Authorization: Bearer <token>` over REST; the socket URL carries a one-time password |
| Trading socket | same socket as market data | `POST /trading/v1/options/accounts/{accountId}/otp` → `{ data: { url } }` |
| Symbol field | `symbol` | `underlying_symbol` on trading calls (`ticks`/`ticks_history` still take the short symbol) |
| App identity | `app_id` query parameter | `Deriv-App-ID` header — **required** for Personal Access Tokens |

`src/lib/deriv.ts` (v3) was deleted during this migration; `src/lib/deriv-v1.ts` (REST) and
`src/lib/deriv-trading.ts` (WebSocket) replace it.

## 2. Public market data: two calls, one socket, zero auth

```js
const ws = new WebSocket("wss://api.derivws.com/trading/v1/options/ws/public");

ws.onopen = () => {
  // 1. seed a buffer — returns { history: { prices: [...], times: [...] } }
  ws.send(JSON.stringify({ ticks_history: "R_100", style: "ticks", count: 320, end: "latest", req_id: 1 }));
  // 2. stream every new tick — returns { tick: { epoch, quote, … }, subscription: { id } }
  ws.send(JSON.stringify({ ticks: "R_100", subscribe: 1, req_id: 2 }));
};
```

- **Always send `req_id`** — it is how a response (or an error) is matched to its request.
- **Check `error` before anything else.** A bad symbol returns `{ error: { code: "BadSymbol", … } }`; retrying
  forever on a typo just burns rate limit.
- Setting `subscribe: 1` *on the `ticks_history` call* also starts the stream, so one message can do both.
- Unsubscribe with `{ forget: "<subscription.id>" }` or `{ forget_all: "ticks" }`.
- **Ping every 30 s** (`{ ping: 1 }`). An idle socket is dropped and shows up as a mysterious disconnect.
- Synthetics (`R_10`, `R_25`, `R_50`, `R_75`, `R_100`) tick about once every 1–2 s; measured cadence is surfaced
  in `GET /api/feed` as `tickIntervalMs`. Use it as your staleness threshold, not a guessed constant.

## 3. Authenticated trading: REST mints the socket

```bash
# 1. what can this token reach? (one token may expose demo AND real accounts)
curl https://api.derivws.com/trading/v1/options/accounts \
  -H "Authorization: Bearer $DERIV_TOKEN" \
  -H "Deriv-App-ID: $DERIV_APP_ID"
# → { "data": [ { "account_id": "VRTC…", "balance": 10000, "currency": "USD",
#                 "account_type": "demo", "status": "active", "group": "…" } ] }

# 2. mint a WebSocket URL for ONE account
curl -X POST https://api.derivws.com/trading/v1/options/accounts/VRTC…/otp \
  -H "Authorization: Bearer $DERIV_TOKEN" -H "Deriv-App-ID: $DERIV_APP_ID"
# → { "data": { "url": "wss://api.derivws.com/trading/v1/options/ws/demo?otp=…" } }
```

Then connect to that URL and send trade messages directly — **do not** send an `authorize` message.

```js
ws.send(JSON.stringify({
  proposal: 1, amount: 1, basis: "stake", contract_type: "CALL",
  currency: "USD", duration: 5, duration_unit: "t", underlying_symbol: "R_100", req_id: 3,
}));
// → { proposal: { id, ask_price, payout, spot, longcode } }
ws.send(JSON.stringify({ buy: "<proposal id>", price: 1, req_id: 4 }));
// → { buy: { contract_id, buy_price, payout, balance_after, start_time, longcode } }
ws.send(JSON.stringify({ proposal_open_contract: 1, contract_id: 123, subscribe: 1, req_id: 5 }));
// → { proposal_open_contract: { is_sold, profit, entry_spot, exit_spot, current_spot, status } }
```

Rules that matter in practice:

- **Buy by proposal id, exactly once.** If the response is lost, query the contract — never re-send `buy`.
- **Do not reuse an OTP URL forever.** Re-mint it per session; treat it like a credential and never log it.
- **Free demo balance:** `POST /trading/v1/options/accounts/{accountId}/reset-demo-balance` when a demo run
  blows up.
- Bulk purchase is the one flow that wants raw PATs per account in the request body with a `Deriv-App-ID` header —
  it deliberately does *not* use the Bearer token.

## 4. Rate limits (per socket unless stated)

| Bucket | Limit |
| --- | --- |
| `portfolio`, `profit_table`, `statement` | 30 / min |
| `proposal`, `proposal_open_contract`, `buy`, `sell` | 80 / min |
| everything else (ticks, history, ping) | 220 / min |
| REST, per logged-in user | 80 / min |
| REST, per IP | 300 / min |

Practical consequence: **one long-lived subscription beats polling**. A 320-tick history request per page view per
visitor is fine; a poll loop at 1 Hz per user is not.

## 5. Browser or server? Both.

The awkward truth about hosting this on a CDN/serverless platform:

- A serverless function **cannot hold a socket** between requests. Anything "live" it reports was true for that
  invocation only.
- A private host may be **blocked from opening outbound WSS to Deriv** (egress proxy). The browser on the
  visitor's own network usually is not.
- But the browser is not a reliable single source either: a visitor on a restricted corporate network may be the
  blocked one.

So this codebase does not pick one. It runs two real paths into one pipeline:

| Path | Who holds the Deriv socket | Where ticks land |
| --- | --- | --- |
| `market` | the server (`src/lib/feed-hub.ts`) | hub buffer → engine + SSE |
| `relayed` | a visitor's browser (`src/lib/deriv-stream.ts`) | `POST /api/feed/ingest` → **same** hub buffer + engine |

`GET /api/feed/stream?symbol=R_100` (SSE) carries the hub buffer to the page, so every visitor sees the same tape
the engine reasons about. The browser also opens its own direct socket and merges whichever arrives first; the
snapshot's `transport` field says `direct` or `relay`, and the health payload's `dataPath` says `market`, `relayed`,
`starting` or `offline`. Nothing is ever labelled live unless Deriv ticks are actually arriving.

**What is never done:** generating ticks, interpolating between ticks, or replaying a stored tape as if it were
current. When no path has data the engine skips the cycle, logs that it is waiting for Deriv, and funded
execution stays blocked.

## 6. Verification recipe

```bash
# is the API reachable at all? (no auth needed)
curl https://api.derivws.com/v1/health              # → OK

# is a socket up and ticking from this host?
node -e 'const W=require("ws");const s=new W("wss://api.derivws.com/trading/v1/options/ws/public");
s.on("open",()=>s.send(JSON.stringify({ticks:"R_100",subscribe:1,req_id:1})));
s.on("message",m=>{console.log(String(m).slice(0,160));process.exit(0)});
s.on("error",e=>{console.error("ERR",e.message);process.exit(1)})'

# what is the app itself reporting?
curl -s localhost:3000/api/feed | jq '.live, .derivSocket, .feed'
curl -N localhost:3000/api/feed/stream?symbol=R_100 | head -5   # SSE snapshot + ticks
```

## 7. Sources

- `https://developers.deriv.com/llms.txt` — index of every endpoint page (authoritative; the docs site itself
  redirects and varies, the `llms/` markdown is stable).
- `llms/getting-started.md`, `llms/authentication.md`, `llms/oauth.md` — transports, PAT vs OAuth, PKCE, scopes.
- `llms/api-overview.md` — base URLs, gateways, rate limits.
- `llms/ws-public.md`, `llms/ticks.md`, `llms/ticks-history.md` — market data.
- `llms/get-accounts.md`, `llms/websocket.md`, `llms/proposal.md`, `llms/buy.md`,
  `llms/proposal-open-contract.md`, `llms/reset-demo-balance.md` — trading.
- `llms/errors.md`, `llms/workflows.md` — error codes, subscribe/unsubscribe patterns.
