/**
 * Copy the built static output into the standalone server's own tree.
 *
 * Why this exists: `next build` writes chunks to `.next/static`, but the
 * standalone server (`node .next/standalone/server.js`) serves them from
 * `.next/standalone/.next/static` — a separate copy that `next build` empties
 * and does not refill. Running the two in the wrong order produced a server that
 * answered 200 on every HTML route while all 17 chunk requests 404'd, so pages
 * arrived as unhydrated skeletons: a blank, "stuck" site that looked like a
 * backend outage and passed every server-side health check.
 *
 * It was previously an `npm run stage` step that had to be remembered. It is now
 * the tail of `npm run build`, because a build whose artifacts do not serve is
 * not a finished build.
 *
 * Verified by counting files rather than trusting the copy: a silent empty
 * source directory is what made this bug invisible the first time.
 */
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();

/** Recursively count files, so "copied successfully" can be checked. */
function countFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? countFiles(full) : 1;
  }
  return total;
}

function stage(from, to, { required = false } = {}) {
  const source = path.join(root, from);
  if (!fs.existsSync(source)) {
    console.log(`stage: skip ${from} (absent)`);
    return { copied: 0, required };
  }
  const dest = path.join(root, to);
  // Replace rather than merge: a stale chunk from a previous build is a request
  // the new HTML will never make, and leaving it behind hides the real count.
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(source, dest, { recursive: true });
  const copied = countFiles(dest);
  const origin = countFiles(source);
  console.log(`stage: ${from} -> ${to} (${copied}/${origin} files)`);
  if (copied !== origin) {
    throw new Error(`stage: ${from} copied ${copied} of ${origin} files`);
  }
  return { copied, required };
}

stage(".next/static", ".next/standalone/.next/static", { required: true });
stage("public", ".next/standalone/public");

const chunks = countFiles(path.join(root, ".next/standalone/.next/static/chunks"));
if (chunks === 0) {
  throw new Error(
    "stage: .next/standalone/.next/static/chunks is empty — the standalone server would serve 404 for every " +
      "JS chunk. Re-run `npm run build`.",
  );
}
console.log(`stage: ${chunks} chunks ready for the standalone server`);
