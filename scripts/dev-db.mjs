/**
 * Local development database.
 *
 * Starts a PostgreSQL server from the embedded-postgres binaries (no system
 * install required) using the data directory `.cache/pgdata`, then creates the
 * `app_db` database if it is missing.
 *
 *   node scripts/dev-db.mjs
 *
 * The cluster is persistent, so restarting this script keeps every signal,
 * trade and account row you created in the terminal. Production deployments use
 * a managed Postgres and never touch this file.
 */
import EmbeddedPostgres from "embedded-postgres";
import path from "node:path";

const databaseDir = path.join(process.cwd(), ".cache", "pgdata");

const pg = new EmbeddedPostgres({
  databaseDir,
  user: "postgres",
  password: "postgres",
  port: 5432,
  persistent: true,
});

try {
  await pg.initialise();
} catch {
  // Already initialised from an earlier run.
}

await pg.start();

try {
  await pg.createDatabase("app_db");
  console.log("created database app_db");
} catch {
  // Already exists.
}

console.log("postgres ready on 127.0.0.1:5432 (db app_db, user postgres)");

const shutdown = async () => {
  try {
    await pg.stop();
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
