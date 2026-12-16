import Link from "next/link";

export const metadata = {
  title: "The Pulsebot playbook — Deriv Rise/Fall strategy, connection & API",
  description:
    "The exact pricing model, payout math, risk model, Deriv demo/live connection guide and public signal API behind Pulsebot.",
};

const RULES = [
  ["EMA stack", "25", "EMA9 > EMA21 ≥ EMA55 (Rise) or EMA9 < EMA21 ≤ EMA55 (Fall). Any other shape is a veto."],
  ["Momentum", "20", "10-tick % change must exceed max(0.008%, 0.25 × ATR%). Direction sets the sign."],
  ["RSI(14)", "15", "Rise band 48–72, Fall band 28–52. Outside the band the filter abstains (no counter-trend fading)."],
  ["Bollinger", "15", "20-tick band, 2σ. Price must sit in the directional half and inside the band."],
  ["Tick run", "10", "At least two consecutive same-direction ticks, signed toward the bias."],
  ["Volatility", "15", "ATR% between 0.045% and 0.34%. Compressed or expanded tape blocks execution."],
];

const DEMO_STEPS = [
  "Log in to your Deriv account and open a demo (VRTC) account from the account switcher.",
  "Go to app.deriv.com/account/api-token and create a token for the demo account with Read + Trade scopes.",
  "Copy the token once — Deriv will not show it again. Do not paste it into chat tools or screenshots.",
  "Open the Pulsebot terminal, paste the token into Deriv accounts and press Connect. The server resolves your accounts with the token as a Bearer credential and stores it AES-256-GCM encrypted.",
  "The engine reads the account as virtual, enables DEMO mode and refuses to switch itself to real money.",
  "Start the engine in DEMO, watch the order loop (proposal → buy → proposal_open_contract → settle) and compare fills against the paper tape.",
];

const LIVE_STEPS = [
  "Only after an extended demo run, create a separate token for your real account with Read + Trade.",
  "Connect it in the terminal. Pulsebot will NOT auto-start real-money execution — the mode stays locked.",
  "Set stake, max stake, cooldown, trade cap, stop-loss, take-profit and consecutive-loss limit first.",
  "Type LIVE into the interlock field and arm it. Arming resets whenever you switch accounts, stop the engine or disconnect.",
  "Start the LIVE engine, then keep the terminal heartbeat visible. The server enforces every rail before a proposal is requested.",
  "Revoke the token on Deriv immediately if anything looks wrong. Removing the account in Pulsebot wipes the encrypted copy.",
];

export default function StrategyPage() {
  return (
    <main className="mx-auto max-w-[1320px] px-4 py-10 sm:px-6">
      <div className="max-w-3xl">
        <div className="flex flex-wrap gap-2">
          <span className="pill pill-lime">Playbook</span>
          <span className="pill">Engine v2 · drift model</span>
          <span className="pill">Rise / Fall only</span>
        </div>
        <h1 className="mt-4 text-[34px] font-bold leading-[1.08] tracking-tight text-white sm:text-[44px]">
          The complete Rise/Fall playbook.
        </h1>
        <p className="mt-4 text-[14px] leading-relaxed text-slate-400">
          Everything the engine does, why it abstains most of the time, how to connect demo and live accounts, and how to
          consume the signals from your own software. No black boxes — the pricing model, the diagnostic filter weights and
          the vetoes are published below.
        </p>
        <div className="mt-6 flex flex-wrap gap-2">
          <Link href="/dashboard" className="btn btn-primary text-[12.5px]">Open the terminal</Link>
          <Link href="/signals" className="btn btn-ghost text-[12.5px]">See the signal tape</Link>
        </div>
      </div>

      {/* THE CONTRACT */}
      <section className="mt-12 grid gap-3 lg:grid-cols-3">
        <div className="card p-5 lg:col-span-2">
          <h2 className="section-title">1 · What a Rise/Fall contract actually pays</h2>
          <p className="mt-2 text-[12.5px] leading-relaxed text-slate-400">
            You stake once. At expiry the exit spot is compared with the entry spot. Rise (CALL) wins if the exit is higher,
            Fall (PUT) wins if it is lower. A tie loses both sides on most indices unless &ldquo;allow equals&rdquo; is used
            for a reduced payout. Deriv quotes a payout below 2× the stake, typically about 1.95×.
          </p>
          <div className="mt-4 overflow-hidden rounded-xl border border-white/8">
            <table className="w-full text-left text-[11.5px]">
              <thead className="bg-white/[0.04] text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                <tr><th className="px-3 py-2 font-medium">Scenario</th><th className="px-3 py-2 font-medium">Stake</th><th className="px-3 py-2 font-medium">Return</th><th className="px-3 py-2 text-right font-medium">Net</th></tr>
              </thead>
              <tbody>
                {[
                  ["Win", "$1.00", "$1.95", "+$0.95"],
                  ["Lose", "$1.00", "$0.00", "-$1.00"],
                  ["Break-even accuracy", "$1.00", "—", "52.63%"],
                  ["10-trade losing streak at $1", "$10.00", "$0.00", "-$10.00"],
                ].map((row) => (
                  <tr key={row[0]} className="border-t border-white/5">
                    <td className="px-3 py-2 text-slate-300">{row[0]}</td>
                    <td className="mono px-3 py-2 text-slate-400">{row[1]}</td>
                    <td className="mono px-3 py-2 text-slate-400">{row[2]}</td>
                    <td className={`mono px-3 py-2 text-right font-semibold ${row[3].startsWith("+") ? "text-emerald-300" : row[3] === "52.63%" ? "text-lime" : "text-rose-300"}`}>{row[3]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 rounded-lg border border-amber-400/20 bg-amber-400/[0.05] px-3 py-2 text-[11px] leading-relaxed text-amber-200/85">
            Synthetic indices are generated to be random. There is no persistent edge to find in the tick stream itself. The
            only durable advantages are cost control, position sizing, abstention and stopping while you are behind.
          </p>
        </div>
        <div className="card p-5">
          <h2 className="section-title">2 · Decision thresholds</h2>
          <ul className="mt-3 space-y-2.5 text-[11.5px] leading-relaxed text-slate-400">
            <li><span className="text-white">Publish a signal</span> when the modelled win probability clears the break-even the payout implies (51.28% at a 0.95 payout) by at least your clearance gate — default 3.00 points.</li>
            <li><span className="text-white">Abstain</span> when volatility or drift cannot be measured (under 31 ticks), when the configured duration is not a usable horizon, or when the tape shows no volatility to model.</li>
            <li><span className="text-white">Confidence formula</span> = 46 + 46·|bias| + 3.2·agreement − 7·conflicts + volatility bonus, capped at 97. <span className="text-amber-200/85">Diagnostic only</span> — it is drawn on the gauge and stored on signals, and it does not open a trade.</li>
            <li><span className="text-white">Cooldown</span> of 30 seconds between published signals so the tape stays readable.</li>
            <li><span className="text-white">Execution</span> only when the risk gate returns allowed — never merely because a signal exists.</li>
          </ul>
        </div>
      </section>

      {/* RULES TABLE */}
      <section className="mt-6">
        <div className="card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 px-5 py-4">
            <h2 className="section-title">3 · The six weighted filters</h2>
            <span className="pill">Diagnostic · total weight 100</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left text-[11.5px]">
              <thead className="bg-white/[0.025] text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
                <tr><th className="px-4 py-2.5 font-medium">Filter</th><th className="px-4 py-2.5 font-medium">Weight</th><th className="px-4 py-2.5 font-medium">Rule</th></tr>
              </thead>
              <tbody>
                {RULES.map(([name, weight, rule]) => (
                  <tr key={name} className="border-t border-white/5">
                    <td className="px-4 py-2.5 font-medium text-slate-200">{name}</td>
                    <td className="px-4 py-2.5"><span className="pill !px-2 !py-0.5 !text-[9px]">{weight}%</span></td>
                    <td className="px-4 py-2.5 leading-relaxed text-slate-400">{rule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* RISK */}
      <section className="mt-6 grid gap-3 lg:grid-cols-3">
        <div className="card p-5 lg:col-span-2">
          <h2 className="section-title">4 · Risk model enforced server-side</h2>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {[
              ["Stake ceiling", "Never above your max stake, and on funded modes never above 4% of the account balance."],
              ["Session trade cap", "Engine stops after N trades so a bad day cannot compound indefinitely."],
              ["Stop-loss & take-profit", "Checked after every settlement; either one stops the engine."],
              ["Consecutive-loss halt", "Three losses in a row pause execution by default."],
              ["Cooldown", "Prevents firing multiple contracts on the same burst of momentum."],
              ["One position", "Concurrency is capped (default 1) so exposure stays measurable."],
              ["Martingale off", "Disabled by default, capped by steps and max stake when enabled. It cannot create edge."],
              ["Account interlock", "Demo tokens cannot run LIVE mode; real tokens cannot run DEMO mode."],
            ].map(([title, body]) => (
              <div key={title} className="rounded-xl border border-white/7 bg-black/25 p-3">
                <p className="text-[11.5px] font-semibold text-white">{title}</p>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-500">{body}</p>
              </div>
            ))}
          </div>
        </div>
        <div className="card p-5">
          <h2 className="section-title">Sizing example</h2>
          <p className="mt-2 text-[11.5px] leading-relaxed text-slate-400">
            $100 balance, 2% risk per trade = $2 stake. Nine straight losses would cost about $18 — recoverable. A $20 stake
            loses the account on a normal losing streak. Position size is the difference between variance and ruin.
          </p>
          <div className="mt-3 rounded-lg border border-white/8 bg-black/30 p-3 font-mono text-[10.5px] text-slate-400">
            <p>stake = min(config, balance × 0.04)</p>
            <p className="mt-1">halts = pnl ≤ −SL · pnl ≥ +TP</p>
            <p className="mt-1">streak ≥ 3 → stop &amp; re-test</p>
          </div>
        </div>
      </section>

      {/* CONNECTION */}
      <section id="connection" className="mt-12 scroll-mt-24">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-[26px] font-bold tracking-tight text-white">5 · Connecting Deriv accounts</h2>
            <p className="mt-1 max-w-2xl text-[12.5px] text-slate-500">
              Pulsebot talks to Deriv&apos;s Options API v1. Public market data needs no authorisation at all; orders are
              placed on a per-account socket minted from your token, so the token never leaves this server.
            </p>
          </div>
          <a href="https://app.deriv.com/account/api-token" target="_blank" rel="noreferrer" className="btn btn-ghost text-[12px]">Create a Deriv token →</a>
        </div>
        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          <div className="card p-5">
            <div className="flex items-center gap-2">
              <span className="pill pill-rise">Demo (VRTC)</span>
              <span className="text-[10.5px] text-slate-500">Virtual funds · no risk</span>
            </div>
            <ol className="mt-3 space-y-2">
              {DEMO_STEPS.map((step, index) => (
                <li key={step} className="flex gap-2.5 text-[11.5px] leading-relaxed text-slate-400">
                  <span className="mono grid h-4.5 w-4.5 shrink-0 place-items-center rounded-full border border-rise/25 bg-rise/10 text-[9px] text-rise">{index + 1}</span>
                  {step}
                </li>
              ))}
            </ol>
          </div>
          <div className="card p-5">
            <div className="flex items-center gap-2">
              <span className="pill pill-fall">Live (real)</span>
              <span className="text-[10.5px] text-slate-500">Real funds · interlock required</span>
            </div>
            <ol className="mt-3 space-y-2">
              {LIVE_STEPS.map((step, index) => (
                <li key={step} className="flex gap-2.5 text-[11.5px] leading-relaxed text-slate-400">
                  <span className="mono grid h-4.5 w-4.5 shrink-0 place-items-center rounded-full border border-fall/25 bg-fall/10 text-[9px] text-rose-300">{index + 1}</span>
                  {step}
                </li>
              ))}
            </ol>
          </div>
        </div>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          <div className="card p-5">
            <h3 className="section-title">Calls used by the engine</h3>
            <pre className="mt-3 overflow-x-auto rounded-lg border border-white/8 bg-black/50 p-3 text-[10.5px] leading-relaxed text-slate-300">
{`// market data (public)
// public gateway — no auth, no OTP
{ ticks_history: "R_100", style: "ticks", count: 260, end: "latest" }
{ ticks: "R_100", subscribe: 1 }

// authenticated socket: mint the URL with your Bearer token, then connect
// POST /trading/v1/options/accounts/{accountId}/otp  →  { data: { url } }
{ balance: 1 }

// price the contract (v1 field name: underlying_symbol)
{ proposal: 1, amount: 1, basis: "stake",
  contract_type: "CALL" | "PUT", currency: "USD",
  duration: 5, duration_unit: "t", underlying_symbol: "R_100" }

// execute at the quoted ask, by proposal id (never request twice)
{ buy: "PROPOSAL_ID", price: ASK_PRICE }

// follow the position to settlement
{ proposal_open_contract: 1, contract_id: 123456789 }`}
            </pre>
          </div>
          <div className="card p-5">
            <h3 className="section-title">Security notes</h3>
            <ul className="mt-3 space-y-2 text-[11.5px] leading-relaxed text-slate-400">
              <li>Tokens are encrypted with AES-256-GCM before storage and never returned by any API response — only a masked prefix is logged.</li>
              <li>Use dedicated tokens with only Read + Trade; never your Deriv password.</li>
              <li>The public signal endpoints contain no credentials and no account identifiers.</li>
              <li>Revoking a token in Deriv instantly invalidates the stored session. Remove the account here to delete the ciphertext.</li>
              <li>If a purchase response is lost, the bot does not re-send a parameter-based buy. It buys by proposal ID, which Deriv cannot execute twice.</li>
            </ul>
            <p className="mt-3 rounded-lg border border-white/8 bg-black/25 px-3 py-2 text-[10.5px] leading-relaxed text-slate-500">
              Trading uses Deriv&apos;s OTP flow: this server requests an authenticated socket with{" "}
              <span className="font-mono text-slate-300">POST /trading/v1/options/accounts/&#123;accountId&#125;/otp</span> using your token as a
              Bearer credential, then connects to the returned demo or real URL. OTPs are single-use and short-lived, and the
              token itself is never sent to the browser. Market data uses the separate public gateway, which needs no credentials.
            </p>
          </div>
        </div>
      </section>

      {/* API */}
      <section id="api" className="mt-12 scroll-mt-24">
        <h2 className="text-[26px] font-bold tracking-tight text-white">6 · Signal API</h2>
        <p className="mt-1 max-w-2xl text-[12.5px] text-slate-500">
          Consume the tape from Telegram bots, spreadsheets or another trading system. All endpoints are JSON over HTTPS and
          require no key.
        </p>
        <div className="mt-4 overflow-hidden rounded-xl border border-white/8">
          <table className="w-full min-w-[640px] text-left text-[11.5px]">
            <thead className="bg-white/[0.03] text-[9.5px] uppercase tracking-[0.1em] text-slate-500">
              <tr><th className="px-4 py-2.5 font-medium">Endpoint</th><th className="px-4 py-2.5 font-medium">Purpose</th><th className="px-4 py-2.5 font-medium">Notes</th></tr>
            </thead>
            <tbody>
              {[
                ["GET /api/signals", "Latest published signals", "?limit=1-60, ?symbol=R_100, ?status=won"],
                ["GET /api/signals/:publicId", "Single signal with engine breakdown", "IDs are permanent and shareable"],
                ["POST /api/signals", "Run a fresh scan and publish if qualified", "Returns 422 when the engine abstains"],
                ["GET /api/market?symbol=R_100", "Live ticks + full analysis payload", "Public Deriv gateway"],
                ["GET /api/feed", "Feed health per market", "derivSocket vs live, so a relay is never called a socket"],
                ["GET /api/feed/stream?symbol=R_100", "Server-Sent Events tick stream", "Same buffer the engine reads"],
                ["POST /api/feed/ingest", "Relay genuine Deriv ticks to the hub", "Used by the browser feed; validated"],
                ["POST /api/backtest", "Replay the engine over recent ticks", "symbol, minClearance, duration, payoutRate"],
                ["GET /api/bot", "Full terminal state", "Config, positions, events, stats"],
                ["GET /api/health", "Database liveness", "For uptime monitors"],
              ].map((row) => (
                <tr key={row[0]} className="border-t border-white/5">
                  <td className="mono px-4 py-2.5 text-lime">{row[0]}</td>
                  <td className="px-4 py-2.5 text-slate-300">{row[1]}</td>
                  <td className="px-4 py-2.5 text-slate-500">{row[2]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          <div className="card p-4">
            <p className="label">Fetch the tape</p>
            <pre className="mt-2 overflow-x-auto rounded-lg border border-white/8 bg-black/50 p-3 text-[10.5px] leading-relaxed text-slate-300">
{`curl -s https://your-host/api/signals?limit=3 \\
  | jq '.signals[] | {publicId, contractType,
       confidence, entrySpot, duration, status}'`}
            </pre>
          </div>
          <div className="card p-4">
            <p className="label">Response shape</p>
            <pre className="mt-2 overflow-x-auto rounded-lg border border-white/8 bg-black/50 p-3 text-[10.5px] leading-relaxed text-slate-300">
{`{
  "ok": true,
  "count": 3,
  "signals": [{
    "publicId": "AB7K-92QD",
    "symbol": "R_100",
    "contractType": "RISE",
    "confidence": 78,
    "entrySpot": 1602.34,
    "duration": 5, "durationUnit": "t",
    "entryTime": "2026-01-01T00:00:00.000Z",
    "expiresAt": "2026-01-01T00:00:12.000Z",
    "status": "pending"
  }]
}`}
            </pre>
          </div>
        </div>
      </section>

      {/* LIMITS */}
      <section className="mt-12">
        <h2 className="text-[26px] font-bold tracking-tight text-white">7 · Straight answers</h2>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {[
            ["Can Pulsebot guarantee profit?", "No. Nothing can on a random synthetic index. The engine improves selectivity and enforces survival rules; it cannot change the payout mathematics."],
            ["Is 78% confidence a 78% win rate?", "No. It is a weighted confluence score and it is not the gate — the gate is the modelled win probability minus the break-even. Treat the backtest and the settled track record as your only evidence, and only above ~100 trades."],
            ["Why does it often show NO TRADE?", "Because most tick windows cannot be modelled into a win probability that clears break-even plus your margin. On a driftless walk that probability is 50% against a 51.28% break-even, so refusing is the correct answer. Forced trades are how accounts bleed to spread-equivalent payout gaps."],
            ["Does the bot keep trading if I close the tab?", "The server-side runner continues while this deployment stays alive. It stops when the process restarts, the account is switched, or a rail trips — restart from the terminal."],
            ["Should I use martingale?", "Prefer no. At 1.95× payout a losing streak is normal; doubling stakes converts a drawdown into a wipe-out. If used, cap steps and max stake."],
            ["Which markets work best?", "Every synthetic index Deriv lists is in scope — Volatility, Range Break, Crash/Boom, Step and Jump — discovered at runtime rather than hard-coded, so an instrument added on Deriv's side reaches the desk without a release. Nothing is tuned per symbol: volatility and drift are measured from each instrument's own tape, so a symbol becomes tradeable once it has enough ticks to model."],
          ].map(([question, answer]) => (
            <div key={question} className="card p-4">
              <p className="text-[12.5px] font-semibold text-white">{question}</p>
              <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-500">{answer}</p>
            </div>
          ))}
        </div>
      </section>

      <div className="mt-10 flex flex-wrap gap-2">
        <Link href="/dashboard" className="btn btn-primary text-[12.5px]">Open the terminal</Link>
        <Link href="/signals" className="btn btn-ghost text-[12.5px]">Browse signals</Link>
      </div>
    </main>
  );
}
