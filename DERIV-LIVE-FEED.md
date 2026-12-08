# Connecting a website to Deriv's live options market feed

Everything learned while wiring Pulsebot to Deriv, and how this codebase applies it. Deriv has **no REST endpoint
for market data** — ticks and candles are WebSocket-only. That single fact drives the whole architecture.

## 1. Endpoints

```
wss://ws.derivws.com/websockets/v3?app_id=<APP_ID>&l=EN     # primary
wss://ws.binaryws.com/websockets/v3?app_id=<APP_ID>&l=EN    # legacy alias, same protocol
```

- `app_id=1089` is Deriv's public test id and works out of the box. For production traffic register your own at
  `developers.deriv.com` so your traffic is attributable and rate limits are yours.
- Newer docs describe three endpoints (public / demo / real) resolved through an OTP flow for authenticated
  sessions. For public market data the endpoint above is all you need; trading still authorises with a token on the
  same socket.
- Override with `DERIV_WS_URL` when a regional gateway is needed. `src/lib/deriv.ts` resolves this.

## 2. Market data protocol (no auth)

Seed history, then subscribe. Two calls, one socket:

```js
// 1. seed a buffer (returns prices + times arrays)
ws.send(JSON.stringify({ ticks_history: "R_100", style: "ticks", count: 320, end: "latest", subscribe: 1, req_id: 1 }));

// 2. stream every new tick
ws.send(JSON.stringify({ ticks: "R_100", subscribe: 1, req_id: 2 }));

// 3. stop one stream (keep the socket)
ws.send(JSON.stringify({ forget: "<subscription.id>", req_id: 3 }));
```

Responses:

```json
{ "msg_type": "history", "history": { "prices": [ … ], "times": [ … ] }, "subscription": { "id": "…" } }
{ "msg_type": "tick", "tick": { "epoch": 1796765689, "quote": 1601.78, "symbol": "R_100", "pip_size": 2 }, "subscription": { "id": "…" } }
```

Only `pip_size` is schema-guaranteed on a tick; `quote`, `epoch` and `symbol` normally arrive too but should be
validated (`Number.isFinite`) before use — this codebase drops malformed ticks.

Subscribing via `ticks_history(..., subscribe: 1)` gives history **and** the stream in one round trip, which is why
`src/lib/deriv-stream.ts` and `src/lib/feed-hub.ts` both start that way.

## 3. Keep-alive: the 2-minute rule

**Deriv closes a WebSocket session after 2 minutes of inactivity.** A quiet socket is a dead socket:

```js
setInterval(() => ws.send(JSON.stringify({ ping: 1 })), 20_000);
```

Pulsebot pings every 20 s and replies `{pong: 1}` to server pings. It also runs a watchdog: synthetic indices tick
every 1–2 s, so 20–30 s of silence means the peer is gone even if the socket still looks open.

## 4. Reconnection is your job

The socket will drop (laptop sleep, wifi handoff, server recycle). A correct client:

1. detects close/error/`error` messages and stalls (watchdog);
2. reconnects with exponential backoff plus jitter (Pulsebot: 0.8 s → 20 s browser, 1 s → 30 s server);
3. **re-sends** `ticks_history` + `ticks` after reconnecting — subscriptions are per-connection and do not survive;
4. de-duplicates by epoch, because a reseed can overlap ticks already buffered;
5. drops requests whose socket was replaced (a `generation` counter guards against stale callbacks).

## 5. Browser vs server: where to hold the socket

This is the key architectural decision for a *website*.

| | Browser-held socket | Server-held socket |
| --- | --- | --- |
| Works on serverless (Vercel/Netlify) | **yes** | no — functions freeze between requests |
| Works behind restrictive client networks | usually (WSS/443) | always |
| Shared state across visitors | no (per tab) | yes |
| Can place orders with a stored token | no (never expose tokens) | **yes** |

Deriv's public feed sends `Access-Control-Allow-Origin: *` and needs no credentials, so a browser can subscribe
directly. Pulsebot therefore does **both**:

- **browser** (`src/lib/deriv-stream.ts`) — the live tape, chart and confluence verdict for whatever the visitor is
  looking at. Runs `analyzeTicks` locally on the live ticks. Survives serverless deployment.
- **server** (`src/lib/feed-hub.ts`) — one pinned socket for the engine's market on long-running hosts, where it also
  drives paper/demo/live execution and settlement. Never exposed to the browser; tokens stay server-side.

Tokens, proposals and buys must always go through the server: a token in browser memory is a token an attacker can
read.

## 6. Trading (authenticated, server only)

```js
{ authorize: "<token>" }                                   // then use the same socket
{ proposal: 1, amount: 1, basis: "stake", contract_type: "CALL", currency: "USD",
  duration: 5, duration_unit: "t", symbol: "R_100" }        // CALL = Rise, PUT = Fall
{ buy: "<proposal.id>", price: "<proposal.ask_price>" }     // never retry blindly
{ proposal_open_contract: 1, contract_id: <id>, subscribe: 1 }  // settlement
```

- Tokens are per-account: a VRTC (demo) token cannot trade a real account and vice versa.
- Buy by `proposal.id` exactly once. If the response is lost, query `proposal_open_contract` — do not re-buy.
- Rise/Fall pays ~1.95× (95% profit) → break-even accuracy ≈ 51.3%.

## 7. Symbols used here

`R_10 R_25 R_50 R_75 R_100` (1 tick ≈ 2 s) and the 1-second variants `1HZ10V 1HZ25V 1HZ50V 1HZ75V 1HZ100V`.
Synthetic indices run 24/7 and are generated by a cryptographically secure RNG — outcomes are random by design,
which is exactly why the engine's job is to *abstain* rather than predict.

## 8. Operational rules

- **Rate limits** — query `{ status: 1 }` and read `api_call_limits`; expect 429-style errors with an `error.code`
  if you exceed it. Pulsebot issues 2 calls per symbol connection plus one ping / 20 s.
- **Verify TLS** — WSS only. Never proxy Deriv traffic through an untrusted relay: tokens travel over this socket.
- **Serverless cron** — Vercel Hobby only allows daily crons; a `* * * * *` entry fails the entire build.
- **Compliance** — Deriv availability varies by jurisdiction, and running a third-party trading front-end for others
  usually needs Deriv's written permission plus your own auth. Pulsebot's `/api/bot` has no user login by design;
  put it behind auth before connecting a funded account.

## 9. How to verify a live connection

```bash
# the server's view (long-running hosts)
curl https://<your-app>/api/feed?symbol=R_100

# any machine that can reach Deriv
node -e 'const WebSocket=require("ws");const ws=new WebSocket("wss://ws.derivws.com/websockets/v3?app_id=1089");
ws.on("open",()=>{ws.send(JSON.stringify({ticks_history:"R_100",style:"ticks",count:5,end:"latest",subscribe:1,req_id:1}));
ws.send(JSON.stringify({ticks:"R_100",subscribe:1,req_id:2}))});
ws.on("message",(m)=>{const d=JSON.parse(m);if(d.tick)console.log(d.tick.epoch,d.tick.quote)});'
```

A blocked or filtered network fails during the TLS handshake (`socket disconnected before secure TLS connection`).
That is a network-path problem, not a protocol problem — the same code works from an unfiltered host or a browser.
