/**
 * Assemble the whole tracked source tree into ONE plain-text file.
 *
 * Why: a zip cannot be opened in a chat preview, and a code archive the operator
 * cannot see is a code archive they cannot hand to anyone. A single UTF-8 file
 * pastes into a fresh conversation, opens in any viewer, and is greppable — so
 * every file is delimited by a marker that is both human-readable and trivial to
 * split on:
 *
 *   ============ FILE: <path> (<bytes> bytes) ============
 *   ...contents, verbatim...
 *   ============ END FILE: <path> ============
 *
 * The END marker matters: without it a reader cannot tell whether a file's last
 * line was truncated, and trailing newlines are exactly what gets eaten when
 * something is copied out of a chat window.
 *
 *   node scripts/make-text-bundle.mjs [output]
 *
 * Default output: pulsebot-source.txt (gitignored — it duplicates the tree).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const output = process.argv[2] ?? "pulsebot-source.txt";

/** Files exactly as git tracks them — no build output, no secrets, no modules. */
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root })
  .toString("utf8")
  .split("\0")
  .filter(Boolean);

if (tracked.length === 0) {
  throw new Error("make-text-bundle: git ls-files returned nothing — run from the repo root");
}

// The spec first: a reader who starts at the top meets the constraints before the
// code, which is the order the documents themselves ask for.
const PRIORITY = ["REPLICATION-SPEC.md", "REPLICATION-BUNDLE.md", "README.md"];
const ordered = [
  ...PRIORITY.filter((f) => tracked.includes(f)),
  ...tracked
    .filter((f) => !PRIORITY.includes(f))
    .sort((a, b) => {
      // package.json / lockfile define the build; put them ahead of source.
      const rank = (f) => (f.startsWith("package") ? 0 : f.startsWith("src/") ? 2 : 1);
      return rank(a) - rank(b) || a.localeCompare(b);
    }),
];

const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root }).toString().trim();
const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root }).toString().trim();

const parts = [];
const manifest = [];

parts.push(
  [
    "PULSEBOT / NORTHSTAR DERIV DESK — COMPLETE SOURCE AS ONE TEXT FILE",
    "=".repeat(72),
    "",
    `Commit ${commit} on ${branch}. ${ordered.length} files, assembled verbatim from git.`,
    "All contents are UTF-8 text. Nothing is omitted except node_modules, build",
    "output, the local database, and .env secrets — none of which are tracked.",
    "",
    "IF YOU ARE AN AI REBUILDING THIS APP:",
    "",
    "  1. Read the two documents below BEFORE the source. REPLICATION-SPEC.md holds",
    "     the constraints and the six defects that shaped the code; none of that is",
    "     recoverable by reading the files.",
    "  2. Recreate every file listed in the manifest at its exact path.",
    "  3. Then: npm ci && node scripts/dev-db.mjs && npm run dev",
    "",
    "FILE FORMAT",
    "",
    "  Each file starts with:  ============ FILE: <path> (<n> bytes) ============",
    "  and ends with:          ============ END FILE: <path> ============",
    "  Everything between the two markers is the file's exact contents. Verify a",
    "  file's byte count against its manifest entry below to detect truncation.",
    "",
  ].join("\n"),
);

// Manifest up front so a reader can check completeness before reading 1.5 MB.
const rows = ordered.map((file) => {
  const bytes = fs.statSync(path.join(root, file)).size;
  return { file, bytes };
});
const pathWidth = Math.max(...rows.map((r) => r.file.length));
manifest.push("MANIFEST", "-".repeat(72));
for (const { file, bytes } of rows) {
  manifest.push(`${file.padEnd(pathWidth)}  ${String(bytes).padStart(8)}`);
}
const totalBytes = rows.reduce((sum, r) => sum + r.bytes, 0);
manifest.push("-".repeat(72));
manifest.push(`${String(rows.length).padStart(pathWidth, " ")} files`.padEnd(pathWidth + 2) + `  ${String(totalBytes).padStart(8)}`);
parts.push(manifest.join("\n") + "\n");

let written = 0;
for (const file of ordered) {
  const abs = path.join(root, file);
  const raw = fs.readFileSync(abs, "utf8");
  if (raw.includes("\0")) throw new Error(`make-text-bundle: ${file} is binary`);
  const bytes = Buffer.byteLength(raw, "utf8");
  const endsWithNewline = raw.endsWith("\n");
  parts.push(
    `\n${"=".repeat(12)} FILE: ${file} (${bytes} bytes) ${"=".repeat(12)}\n` +
      raw +
      (endsWithNewline ? "" : "\n") +
      `${"=".repeat(12)} END FILE: ${file} ${"=".repeat(12)}\n`,
  );
  written += bytes;
}

parts.push(
  [
    "",
    "=".repeat(72),
    "END OF BUNDLE",
    `${rows.length} files, ${written} bytes of source, commit ${commit}.`,
    "If a file's contents look cut short, compare its length to the manifest above.",
    "=".repeat(72),
    "",
  ].join("\n"),
);

const out = parts.join("");
fs.writeFileSync(path.join(root, output), out, "utf8");
const size = fs.statSync(path.join(root, output)).size;
console.log(`wrote ${output}`);
console.log(`  ${rows.length} files, ${written} source bytes, ${size} file bytes`);
console.log(`  largest: ${rows.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((r) => `${r.file} ${r.bytes}`).join(", ")}`);
