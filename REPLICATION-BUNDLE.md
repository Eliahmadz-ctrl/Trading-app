# Pulsebot / Northstar Deriv Desk — replication bundle

**One file: `pulsebot-source.txt`.** Plain text, ~1.5 MB, opens anywhere and pastes
into any chat. It is the entire tracked source tree, verbatim, with every file
delimited. A zip is also generated (`pulsebot-source.zip`) for anyone who prefers an
archive, but the text file is the deliverable — a binary you cannot preview is a
binary you have to trust blindly.

Rebuild either one from the repo at any commit:

```bash
npm run bundle:text              # -> pulsebot-source.txt
```

Drop the text file into a fresh chat and say:

> This is a complete Next.js app as one text file. Recreate every file at the path in
> its FILE marker, then read `REPLICATION-SPEC.md` before the source.

## How the text file is structured

Each file is wrapped in two markers:

```
============ FILE: src/lib/touch-bot.ts (55421 bytes) ============
...exact contents...
============ END FILE: src/lib/touch-bot.ts ============
```

The declared byte count and the END marker exist so truncation is detectable. Chat
windows and copy-paste both eat trailing newlines, and without a closing marker a
cut-off file is indistinguishable from a complete one. The bundle opens with a
**manifest** — every path with its byte count — so completeness can be checked
before reading 1.5 MB of code.

Order is deliberate: `REPLICATION-SPEC.md` and this README come first, then
`package.json` and the lockfile, then everything else. A reader who starts at the
top meets the constraints before the code, which is the order the documents ask for.

## What is in it

| Path in bundle | What it is |
|---|---|
| `PULSEBOT … ONE TEXT FILE` header | Manifest, format, and rebuild instructions for the next agent |
| `REPLICATION-SPEC.md` | The ten non-negotiable constraints, six defects that shaped the code, load-bearing architecture, unsolved problems |
| `src/` (74 files) | App Router pages, 20 API routes, 15 client desks, engines, Deriv transport, DB schema + bootstrap |
| `scripts/` (23 files) | 17 verify suites, embedded-Postgres bootstrap, three Deriv mocks, standalone staging, this bundler |
| `package.json` + `package-lock.json` | Build definition, exact dependency tree (`npm ci` reproduces it) |

120 files, roughly 1.5 MB of source. No `node_modules`, no `.next`, no database, no
`.env`, no secrets — none of those are tracked, and the bundler reads `git ls-files`
rather than walking the disk, so headless build output cannot leak in.

## Quick start once recreated

```bash
npm ci
node scripts/dev-db.mjs     # embedded PostgreSQL, no system install
npm run dev                 # http://localhost:3000
```

Needs `DATABASE_URL` and `DERIV_APP_ID` in `.env` — see `.env.example` and spec §7.

**The build must be your last step:** `npm run build` ends with a staging copy into
`.next/standalone`. Running `npm run dev` before it wipes the staged chunks and
leaves a server that returns 200 on every page with all JS 404ing. Also recreate
somewhere with no `package.json` in any parent directory — Next walks up to infer
the project root, and a stray ancestor lockfile nests `server.js` a level deeper.

## This bundle was verified, not assumed

The text file was parsed back out into an empty directory using only its FILE
markers, with no git and no zip involved, then built and run:

| Check | Result |
|---|---|
| Round-trip of all files against `git ls-files` | **120 / 120 byte-identical**, no extras |
| Reconstruction from the text file alone | 120 files, paths and contents intact |
| `npm ci` from the reconstructed lockfile | clean, Next 16.4.6 |
| `npx tsc --noEmit` | clean |
| `npm run build` | compiled, 17 chunks staged |
| Standalone server, **empty** database | `/`, `/dashboard`, `/strategies/touch`, `/api/health` all 200; schema self-created, **13 tables** |
| `/api/health` `dbKind` | `postgres` when `DATABASE_URL` points at a real cluster, `pglite` in-memory fallback otherwise — no database needed to boot |
| Instrument picker (newest feature) | `/strategies/touch` renders `Instrument` from the live catalogue — 24 bundled synthetics, widened to whatever Deriv's `active_symbols` returns |

`node scripts/dev-db.mjs` was the one step not run here, because this machine
already had PostgreSQL holding port 5432. That is an environmental collision, not a
bundle defect — the script hardcodes 5432 (spec §7.1).

## What a fresh build will *not* reproduce

- **The database contents.** Accounts, legs, config and OAuth tokens live in
  PostgreSQL, not in the text. A fresh install boots with an empty schema and starts
  in paper mode. Linking a Deriv account is an OAuth flow a human has to perform —
  no credential is stored here, by design (spec §2.9).
- **The edge.** 64W/22L over 86 settled legs is a 74.4% win rate against a break-even
  near 84.7%, which is negative expectancy. The default config is not a profitable
  strategy and should not be presented as one. See spec §9.
