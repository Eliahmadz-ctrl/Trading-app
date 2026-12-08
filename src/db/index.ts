import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { PgliteDatabase } from "drizzle-orm/pglite";

/**
 * Database handle.
 *
 * Two backends behind one object:
 *
 *  - `DATABASE_URL` set  → real PostgreSQL over a pooled TCP connection
 *    (Neon, Supabase, Render, Railway, local Postgres).
 *  - `DATABASE_URL` unset → PGlite: PostgreSQL compiled to WebAssembly, running
 *    inside the deployment with no external service. Same SQL and schema, so
 *    signals, positions and the paper engine work on a bare Vercel deploy.
 *
 * Both are constructed synchronously. PGlite buffers queries issued before its
 * runtime is ready, so `db` is always a real Drizzle instance and no caller has
 * to care which backend is active. A missing database never throws at import
 * time, so the public pages and browser-side market feed keep working.
 */
const databaseUrl = process.env.DATABASE_URL;

export const hasDatabase = Boolean(databaseUrl);
export const databaseKind: "postgres" | "pglite" = databaseUrl ? "postgres" : "pglite";

type AnyDb = ReturnType<typeof drizzle> | PgliteDatabase;

const globalForDb = globalThis as typeof globalThis & {
  __pulsebotPool?: Pool;
  __pulsebotDb?: ReturnType<typeof drizzle>;
  __pulsebotPglite?: { instance: import("@electric-sql/pglite").PGlite; db: PgliteDatabase };
  __pulsebotPgliteDb?: PgliteDatabase;
};

function pgPool(): Pool {
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  if (!globalForDb.__pulsebotPool) {
    globalForDb.__pulsebotPool = new Pool({
      connectionString: databaseUrl,
      max: 3,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 10_000,
    });
    globalForDb.__pulsebotPool.on("error", (error) => console.error("[db] idle client error", error.message));
  }
  return globalForDb.__pulsebotPool;
}

function postgresDb(): ReturnType<typeof drizzle> {
  return (globalForDb.__pulsebotDb ??= drizzle(pgPool()));
}

/**
 * Embedded backend. `new PGlite()` starts loading its WASM runtime in the
 * background and queues every statement sent before it is ready, which is what
 * lets this whole module stay synchronous.
 */
function pgliteDb(): PgliteDatabase {
  if (globalForDb.__pulsebotPgliteDb) return globalForDb.__pulsebotPgliteDb;
  // Loaded lazily so a PostgreSQL deployment never pays for the WASM bundle.
  const { PGlite } = require("@electric-sql/pglite") as typeof import("@electric-sql/pglite");
  const { drizzle: drizzlePglite } = require("drizzle-orm/pglite") as typeof import("drizzle-orm/pglite");
  const dataDir = process.env.PGLITE_DATA_DIR;
  const instance = dataDir ? new PGlite(dataDir) : new PGlite();
  const db = drizzlePglite(instance) as PgliteDatabase;
  globalForDb.__pulsebotPglite = { instance, db };
  globalForDb.__pulsebotPgliteDb = db;
  return db;
}

export const db: AnyDb = (databaseUrl ? postgresDb() : pgliteDb()) as AnyDb;

export const pool: Pool | null = databaseUrl ? pgPool() : null;
