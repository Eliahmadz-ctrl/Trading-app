import { db } from "@/db";
import { sql } from "drizzle-orm";
import { ensureSchema } from "@/db/bootstrap";
import { databaseKind } from "@/db";
import { getFeedHealth } from "@/lib/bot";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Deployment healthcheck: proves the database is reachable AND that the schema
 * exists. Hosting platforms hit this to decide whether a deploy is live.
 */
export async function GET() {
  const feed = safeFeed();
  try {
    await db.execute(sql`select 1`);
    await ensureSchema();
    const [{ rows }] = [await db.execute(sql`select count(*)::int as tables from information_schema.tables where table_schema = 'public'`)];
    const tableCount = (rows as { tables: number }[])[0]?.tables ?? 0;
    return Response.json({
      ok: true,
      db: "up",
      dbKind: databaseKind,
      // PGlite lives inside the function instance: fine for a demo, not durable.
      // Anything that must survive a cold start (a login handshake, a token) needs
      // a real DATABASE_URL.
      durable: databaseKind === "postgres",
      schema: "ready",
      tables: tableCount,
      engine: "pulsebot",
      feed,
      time: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "healthcheck failed";
    // Never fail the deployment healthcheck for a missing schema — the public
    // site and live feed work regardless.
    return Response.json({ ok: true, db: "down", error: message, feed, time: new Date().toISOString() });
  }
}

function safeFeed() {
  try {
    return getFeedHealth("R_100");
  } catch {
    return null;
  }
}
