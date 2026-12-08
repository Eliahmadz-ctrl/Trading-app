#!/usr/bin/env node
/**
 * Local Deriv Options-API-v1 test double — FOR VERIFICATION ONLY.
 *
 * It speaks the v1 message shapes (ticks / ticks_history / proposal / buy /
 * proposal_open_contract / balance / ping) so the trading path in
 * `src/lib/deriv-trading.ts` can be exercised on a host with blocked egress.
 *
 * It fabricates prices. Never point a real deployment at it; the app labels an
 * overridden endpoint as a mock, and funded execution is refused when the feed
 * is not Deriv's.
 *
 *   node scripts/mock-deriv-v1.mjs
 *   # then: DERIV_WS_URL=ws://127.0.0.1:4011
 */
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.MOCK_PORT ?? 4011);
const REST_PORT = Number(process.env.MOCK_REST_PORT ?? 4012);
const wss = new WebSocketServer({ port: PORT });
/** The one token the mock legacy API accepts (stands in for a legacy PAT). */
const LEGACY_TOKEN = process.env.MOCK_LEGACY_TOKEN ?? "legacy-pat-0001";

const base = { R_10: 6050.1, R_25: 2100.4, R_50: 1601.2, R_75: 98000.5, R_100: 1200.6 };
const quotes = new Map(Object.entries(base));
let contractSeq = 900000;

const drift = (symbol) => {
  const prev = quotes.get(symbol) ?? base[symbol] ?? 1000;
  const next = Math.max(1, prev + (Math.random() - 0.5) * (prev * 0.0004));
  quotes.set(symbol, Number(next.toFixed(4)));
  return quotes.get(symbol);
};

wss.on("connection", (socket) => {
  const subscriptions = new Map(); // subscription id -> symbol
  const contracts = new Map(); // contract id -> contract state
  let subSeq = 0;

  const send = (payload) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
  };

  const history = (symbol, count) => {
    const now = Math.floor(Date.now() / 1000);
    const prices = [];
    const times = [];
    for (let i = count - 1; i >= 0; i -= 1) {
      prices.push(drift(symbol));
      times.push(now - i * 2);
    }
    return { history: { prices, times }, msg_type: "history" };
  };

  let authorizedLoginId = null;

  socket.on("message", (raw) => {
    let request;
    try {
      request = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const reqId = request.req_id;
    const reply = (payload) => send({ ...payload, req_id: reqId, echo_req: request });

    if (request.ping) return reply({ ping: "pong", msg_type: "ping" });

    // Legacy v3 auth: the token is a message, and it authorises one account.
    if (request.authorize) {
      if (request.authorize !== LEGACY_TOKEN) {
        return reply({ error: { code: "InvalidToken", message: "Invalid token" } });
      }
      authorizedLoginId = "VRTC900011";
      return reply({
        authorize: { loginid: "VRTC900011", currency: "USD", balance: 10000, is_virtual: 1, country: "ZA", scopes: ["read", "trade"] },
        msg_type: "authorize",
      });
    }

    if (request.balance && authorizedLoginId) {
      return reply({ balance: { balance: 10000, currency: "USD", loginid: authorizedLoginId }, msg_type: "balance" });
    }

    if (request.balance) {
      return reply({ error: { code: "AuthorizationRequired", message: "Please log in" } });
    }

    // Legacy trading uses `symbol`, not `underlying_symbol`.
    if (request.buy && authorizedLoginId) {
      contractSeq += 1;
      const id = String(contractSeq);
      const entry = quotes.get("R_100") ?? 1200;
      contracts.set(id, { entry_spot: entry, buy_price: 1 });
      return reply({
        buy: { contract_id: id, buy_price: 1, payout: 1.95, balance_after: 9999.05,
               purchase_time: Math.floor(Date.now() / 1000), longcode: "mock legacy contract" },
        msg_type: "buy",
      });
    }

    if (request.proposal && authorizedLoginId) {
      if (!request.symbol) {
        return reply({ error: { code: "InputValidationFailed", message: "symbol is required" } });
      }
      const spot = drift(request.symbol);
      const amount = Number(request.amount ?? 1);
      return reply({
        proposal: { id: `legacy-${Math.random().toString(36).slice(2, 10)}`, ask_price: Number(amount.toFixed(2)),
                    payout: Number((amount * 1.95).toFixed(2)), spot, longcode: "legacy proposal" },
        msg_type: "proposal",
      });
    }

    if (request.ticks_history) {
      const symbol = request.ticks_history;
      if (!base[symbol]) {
        return reply({ error: { code: "BadSymbol", message: `Symbol ${symbol} is not available` } });
      }
      reply(history(symbol, Number(request.count ?? 100)));
      if (request.subscribe) {
        subSeq += 1;
        const id = `sub-${subSeq}`;
        subscriptions.set(id, symbol);
        reply({ subscription: { id }, msg_type: "history" });
      }
      return undefined;
    }

    if (request.ticks) {
      const symbol = Array.isArray(request.ticks) ? request.ticks[0] : request.ticks;
      if (!base[symbol]) {
        return reply({ error: { code: "BadSymbol", message: `Symbol ${symbol} is not available` } });
      }
      subSeq += 1;
      const id = `sub-${subSeq}`;
      subscriptions.set(id, symbol);
      const timer = setInterval(() => {
        if (!subscriptions.has(id)) return clearInterval(timer);
        send({
          tick: { epoch: Math.floor(Date.now() / 1000), quote: drift(symbol), symbol, pip_size: 2 },
          subscription: { id },
          msg_type: "tick",
        });
      }, 1000);
      socket.once("close", () => clearInterval(timer));
      return reply({ subscription: { id }, msg_type: "tick" });
    }

    if (request.forget_all || request.forget) {
      if (request.forget) subscriptions.delete(request.forget);
      else subscriptions.clear();
      return reply({ forget: 1, msg_type: "forget" });
    }

    if (request.proposal) {
      if (!request.underlying_symbol) {
        return reply({ error: { code: "InputValidationFailed", message: "underlying_symbol is required" } });
      }
      const spot = drift(request.underlying_symbol);
      const amount = Number(request.amount ?? 1);
      return reply({
        proposal: {
          id: `prop-${Math.random().toString(36).slice(2, 10)}`,
          ask_price: Number(amount.toFixed(2)),
          payout: Number((amount * 1.95).toFixed(2)),
          spot,
          date_start: Math.floor(Date.now() / 1000),
          longcode: `${request.contract_type} ${request.underlying_symbol} for ${request.duration} ticks`,
        },
        msg_type: "proposal",
      });
    }

    if (request.buy) {
      contractSeq += 1;
      const id = String(contractSeq);
      const entry = quotes.get("R_100") ?? 1200;
      contracts.set(id, { entry_spot: entry, buy_price: 1, entry_tick: entry });
      return reply({
        buy: {
          contract_id: id,
          buy_price: 1,
          payout: 1.95,
          balance_after: 9999.05,
          purchase_time: Math.floor(Date.now() / 1000),
          start_time: Math.floor(Date.now() / 1000),
          longcode: "mock contract",
        },
        msg_type: "buy",
      });
    }

    if (request.proposal_open_contract) {
      const id = String(request.contract_id ?? "");
      const known = contracts.get(id) ?? { entry_spot: 1200, buy_price: 1 };
      const current = quotes.get("R_100") ?? 1200;
      const profit = Number(((current - known.entry_spot) * 0.1).toFixed(2));
      return reply({
        proposal_open_contract: {
          contract_id: Number(id) || 0,
          is_sold: 1,
          is_expired: 1,
          status: "sold",
          profit,
          entry_spot: known.entry_spot,
          exit_spot: current,
          current_spot: current,
          payout: 1.95,
          longcode: "mock contract",
        },
        msg_type: "proposal_open_contract",
      });
    }

    if (request.balance) {
      return reply({ balance: { balance: 9999.05, currency: "USD", loginid: "VRTC-MOCK" }, msg_type: "balance" });
    }

    return reply({ error: { code: "UnrecognisedRequest", message: "mock: unknown request" } });
  });
});

/* ---- REST half: account discovery, OTP, health ------------------------ */
const MOCK_V1_TOKEN = process.env.MOCK_V1_TOKEN ?? "ory_at_mock_access_token";
/** token → the only Deriv-App-ID it is valid under (PAT binding). */
const PAT_APP_BINDING = { "pat-for-other-app-0001": "9999" };
const ACCOUNTS = [
  { account_id: "VRTC900011", balance: 10000, currency: "USD", group: "row", status: "active", account_type: "demo", display_name: "Demo USD" },
  { account_id: "CR900022", balance: 42.5, currency: "USD", group: "row", status: "active", account_type: "real", display_name: "Real USD" },
];

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${REST_PORT}`);
  const json = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify(body));
  };

  if (url.pathname === "/v1/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("OK");
  }

  // PAT auth in v1 requires this header; a double should be just as strict.
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const appId = req.headers["deriv-app-id"];
  if (!appId) {
    // Deriv's real wording for a PAT without the header.
    return json(401, { errors: [{ status: 401, code: "Unauthorized", message: "Deriv-App-ID header is required for PAT tokens" }] });
  }
  if (!bearer) {
    return json(401, { errors: [{ status: 401, code: "Unauthorized", message: "Missing Authorization header" }] });
  }
  // A PAT is bound to the app it was created for: same token, different app id
  // = rejected. This mirrors the real failure that produced the 401.
  const expectedAppId = PAT_APP_BINDING[bearer];
  if (expectedAppId && String(appId) !== String(expectedAppId)) {
    return json(401, {
      errors: [{
        status: 401,
        code: "InvalidToken",
        message: `Token was not created for app ${appId}`,
      }],
    });
  }
  if (bearer !== MOCK_V1_TOKEN && !expectedAppId) {
    // Legacy tokens are not valid Bearer credentials — the case the router
    // has to survive.
    return json(401, { errors: [{ status: 401, code: "InvalidToken", message: "Invalid token" }] });
  }

  if (url.pathname === "/trading/v1/options/accounts" && req.method === "GET") {
    return json(200, { data: ACCOUNTS });
  }

  const otp = url.pathname.match(/^\/trading\/v1\/options\/accounts\/([^/]+)\/otp$/);
  if (otp && req.method === "POST") {
    const accountId = decodeURIComponent(otp[1]);
    if (!ACCOUNTS.some((row) => row.account_id === accountId)) {
      return json(404, { error: { code: "AccountNotFound", message: `No account ${accountId}` } });
    }
    const kind = accountId.startsWith("V") ? "demo" : "real";
    return json(200, { data: { url: `ws://127.0.0.1:${PORT}?otp=mock-${kind}` } });
  }

  return json(404, { error: { code: "NotFound", message: url.pathname } });
}).listen(REST_PORT, "127.0.0.1", () => {
  console.log(`mock Deriv v1 REST on http://127.0.0.1:${REST_PORT} (accounts, otp, health)`);
});

console.log(`mock Deriv v1 double listening on ws://127.0.0.1:${PORT}`);
