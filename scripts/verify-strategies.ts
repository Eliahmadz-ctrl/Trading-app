// Verifies the strategy registry stays coherent.
// Run: npx tsx scripts/verify-strategies.ts
//
// The registry is the single source of truth for navigation and the picker. A
// broken entry means a dead nav link or a strategy nobody can reach, so the
// invariants are worth asserting rather than eyeballing.
import { readFileSync, existsSync } from "node:fs";
import { STRATEGIES, STRATEGY_BY_ID, strategyForPath } from "../src/lib/strategies";

let pass = 0, fail = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; } else { fail++; console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};

check("registry is non-empty", STRATEGIES.length > 0, true);
check("ids unique", new Set(STRATEGIES.map((s) => s.id)).size, STRATEGIES.length);
check("hrefs unique", new Set(STRATEGIES.map((s) => s.href)).size, STRATEGIES.length);

for (const s of STRATEGIES) {
  // Every strategy must justify itself in the UI.
  check(`${s.id}: has a premise`, s.premise.length > 20, true);
  check(`${s.id}: has an evidence line`, s.evidence.length > 40, true);
  check(`${s.id}: names contracts`, s.contracts.length > 0, true);
  check(`${s.id}: valid status`, ["live", "research"].includes(s.status), true);
  check(`${s.id}: href is absolute`, s.href.startsWith("/"), true);

  // The page must actually exist on disk.
  const pagePath = `src/app${s.href}/page.tsx`;
  check(`${s.id}: page exists (${pagePath})`, existsSync(pagePath), true);
}

// Lookup map and path resolution agree with the list.
check("map size matches", STRATEGY_BY_ID.size, STRATEGIES.length);
check("resolves touch path", strategyForPath("/strategies/touch")?.id, "touch");
check("resolves nested touch path", strategyForPath("/strategies/touch/anything")?.id, "touch");
check("resolves contracts", strategyForPath("/strategies/contracts")?.id, "contracts");
check("resolves dashboard to rise-fall", strategyForPath("/dashboard")?.id, "rise-fall");
check("unknown path unresolved", strategyForPath("/signals"), undefined);

// The registries the UI reads must not have drifted into hardcoding.
const layout = readFileSync(new URL("../src/app/layout.tsx", import.meta.url), "utf8");
check("nav links to /strategies", /href="\/strategies"/.test(layout), true);

const switcher = readFileSync(new URL("../src/components/strategy-switcher.tsx", import.meta.url), "utf8");
check("switcher reads the registry", /from "@\/lib\/strategies"/.test(switcher), true);
check("switcher does not hardcode names", /Rise \/ Fall|Touch \/ No Touch/.test(switcher), false);

const picker = readFileSync(new URL("../src/components/strategy-picker.tsx", import.meta.url), "utf8");
check("picker reads the registry", /from "@\/lib\/strategies"/.test(picker), true);

// The terminal must no longer embed the barrier panels.
const console_ = readFileSync(new URL("../src/components/bot-console.tsx", import.meta.url), "utf8");
check("terminal no longer renders TouchBot", /<TouchBot/.test(console_), false);
check("terminal no longer renders TouchAnalyser", /<TouchAnalyser/.test(console_), false);
check("terminal no longer renders ContractCatalogue", /<ContractCatalogue/.test(console_), false);
check("terminal points to /strategies", /href="\/strategies"/.test(console_), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
