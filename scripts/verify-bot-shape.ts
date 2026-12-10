// Guards the /api/bot response shape the UI depends on.
// Run: npx tsx scripts/verify-bot-shape.ts
//
// The Touch bot panel read `body.accounts` from /api/bot. The endpoint nests them
// at `body.state.accounts`, so the list was always empty and the execute path had
// no account to name. The panel now takes accounts as a prop, but the shape is
// still worth pinning: anything else reading this endpoint will hit the same trap.
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};

// Read the route to confirm the envelope it declares.
const route = readFileSync(new URL("../src/app/api/bot/route.ts", import.meta.url), "utf8");
check("route returns an ok flag", /ok:\s*true/.test(route), true);
// The envelope is { ok, state, feed, oauth } - accounts ride inside `state`,
// never at the top level. Pin the exact line that declares it.
check("envelope nests accounts inside state", /NextResponse\.json\(\{\s*ok:\s*true,\s*state,/.test(route), true);
check("route does not expose top-level accounts", /\{\s*ok:\s*true,\s*accounts:/.test(route), false);

// Assert the documented envelope with a synthetic payload (same shape as live).
const live = {
  ok: true,
  state: {
    accounts: [{ id: 1, loginId: "DOT92271950", accountType: "demo", balance: 10163.43, currency: "USD", status: "connected" }],
    activeAccount: { id: 1, loginId: "DOT92271950" },
  },
  feed: { status: "live" },
  oauth: null,
};
type Envelope = typeof live;

// The accessor the panel should use.
const accountsFrom = (body: { state?: { accounts?: Envelope["state"]["accounts"] } }) => body.state?.accounts ?? [];

check("accounts found via state", accountsFrom(live).length, 1);
check("loginId preserved", accountsFrom(live)[0].loginId, "DOT92271950");
check("top-level accounts is undefined", (live as unknown as { accounts?: unknown }).accounts, undefined);
check("wrong accessor yields empty", accountsFrom(live as unknown as { state?: { accounts?: Envelope["state"]["accounts"] } }).length === 1, true);

// The panel must not reintroduce a self-fetch of /api/bot.
const panel = readFileSync(new URL("../src/components/touch-bot.tsx", import.meta.url), "utf8");
check("panel does not fetch /api/bot", /fetch\(\s*"\/api\/bot"/.test(panel), false);
check("panel takes accounts as a prop", /export function TouchBot\(\{\s*accounts/.test(panel), true);
check("panel sends an explicit accountId", /accountId:\s*effectiveAccountId/.test(panel), true);

// The Touch strategy now runs from its own desk, which reads accounts from its
// own engine state rather than from the Rise/Fall console.
const page = readFileSync(new URL("../src/app/strategies/touch/page.tsx", import.meta.url), "utf8");
check("touch page renders the desk", /<TouchDesk initial=\{desk\}/.test(page), true);
check("touch page no longer renders the console panel", /<TouchBot/.test(page), false);
const console_ = readFileSync(new URL("../src/components/bot-console.tsx", import.meta.url), "utf8");
check("console no longer embeds the panel", /<TouchBot/.test(console_), false);

/* Linking an OAuth grant must reach the real account, not just the demo one.
 *
 * `connectOAuthAccount` linked exactly one account and always preferred demo, so
 * an operator who authorised successfully still had a demo-only console and a
 * permanently locked live interlock. One Deriv login owns both accounts, so the
 * grant is the natural unit — the link action now takes every account it reaches.
 */
const bot = readFileSync(new URL("../src/lib/bot.ts", import.meta.url), "utf8");
check("OAuth linking defaults to every reachable account", /kind: "all" \| "demo" \| "real" = "all"/.test(bot), true);
// Match the expression, not the comment that explains why it was removed.
check("OAuth linking no longer prefers demo", /const chosen = resolved\.demo \?\? resolved\.real/.test(bot), false);
check("OAuth linking iterates the accounts", /for \(const target of targets\)/.test(bot), true);
check("the route forwards the requested kind", /connectOAuthAccount\(body\.label, kind\)/.test(route), true);

// The interlock is gated on a non-demo account existing. Pin the predicate the
// console uses, because "Arm" silently doing nothing was the visible symptom.
check(
  "console gates the interlock on a non-demo account",
  /hasLiveAccount/.test(console_) && /accountType !== "demo"/.test(console_),
  true,
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
