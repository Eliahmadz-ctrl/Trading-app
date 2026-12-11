# Pulsebot / Northstar Deriv Desk — replication bundle

Drop this zip into a fresh chat and say:

> Rebuild this app exactly. Unzip `pulsebot-source.zip`, read `REPLICATION-SPEC.md`
> first, then the source.

The zip unpacks to a `Trading-app/` folder holding 111 tracked source files, the
lockfile, and both documents described below.

| File | What it is |
|---|---|
| `pulsebot-source.zip` | Complete tracked source at commit `35840a1`, plus this README and the spec inside the archive so it is self-describing. No `node_modules`, no `.next`, no database, no secrets. |
| `REPLICATION-SPEC.md` | What the app is, the ten non-negotiable constraints, the six defects that shaped the code, the architecture decisions that are load-bearing, and the problems still unsolved. Also inside the zip. |

## Why the spec matters more than the code

The code can be re-read. The *decisions* cannot be recovered from it, and several of
them were learned by shipping something that looked right and was not:

- Touch/No Touch has no directional view, so the desk must never show a Rise/Fall verdict for it.
- A driftless model prices a barrier above spot the same as the mirror one below it — which is why falling markets lost. The fix has two cases that both collapse to the old formula at zero drift, and collapsing them into one signed expression silently saturates the answer at 1.0.
- A distance is unsigned; a barrier is not. The order path rebuilt every barrier above spot for a while.
- A payout *demand* is a hurdle for one rung, not a rate every rung pays. Compounding it printed a $46,870,960 table.
- A refusal must name the filter that actually rejected the quotes.

`REPLICATION-SPEC.md` §3 explains each of those with the numbers that exposed them.

## Quick start once unzipped

```bash
unzip pulsebot-source.zip && cd Trading-app
npm ci
node scripts/dev-db.mjs     # embedded PostgreSQL, no system install
npm run dev                 # http://localhost:3000
```

Needs `DATABASE_URL` and `DERIV_APP_ID` in `.env` — see `.env.example` and spec §7.

**The build must be your last step:** `npm run build` ends with a staging copy into
`.next/standalone`. Running `npm run dev` before it wipes the staged chunks and
leaves a server that returns 200 on every page with all JS 404ing. Also extract
somewhere with no `package.json` in any parent directory — Next walks up to infer
the project root, and a stray ancestor lockfile nests `server.js` a level deeper.

## This bundle was verified, not assumed

Unzipped into an empty directory with no `node_modules`, and run end to end:

| Check | Result |
|---|---|
| `npm ci` from the bundled lockfile | clean, Next 16.4.6 |
| `npx tsc --noEmit` | clean |
| `npm run build` | 17 chunks staged |
| Standalone server on an **empty** database | `/`, `/dashboard`, `/strategies/touch`, `/api/health` all 200; schema self-created, **13 tables** |
| `/api/health` `dbKind` | `postgres` when `DATABASE_URL` points at a real cluster, `pglite` fallback otherwise — no database required to boot |
| Instrument picker (the newest feature) | `/strategies/touch` renders `Instrument` with R_10/25/50/75/100 options |

The only step that did not run here was `node scripts/dev-db.mjs`, because this
machine already had PostgreSQL holding port 5432. That is an environmental
collision, not a bundle defect — the script hardcodes 5432 (spec §7.1).

## What a fresh build will *not* reproduce

- **The database contents.** Accounts, legs, config and OAuth tokens live in
  PostgreSQL, not in the zip. A fresh install boots with an empty schema and starts
  in paper mode. Linking a Deriv account is an OAuth flow a human has to perform —
  no credential is stored here, by design (spec §2.9).
- **The edge.** 64W/22L over 86 settled legs is a 74.4% win rate against a break-even
  near 84.7%, which is negative expectancy. The default config is not a profitable
  strategy and should not be presented as one. See spec §9.
