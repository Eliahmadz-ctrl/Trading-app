import { db } from "@/db";
import { sql } from "drizzle-orm";
import { ensureSchema } from "@/db/bootstrap";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Deployment healthcheck: proves the database is reachable AND that the schema
 * exists. Hosting platforms hit this to decide whether a deploy is live.
 */
export async function GET() {
  try {
    await db.execute(sql`select 1`);
    await ensureSchema();
    const [{ rows }] = [await db.execute(sql`select count(*)::int as tables from information_schema.tables where table_schema = 'public'`)];
    const tableCount = (rows as { tables: number }[])[0]?.tables ?? 0;
    return Response.json({
      ok: true,
      db: "up",
      schema: "ready",
      tables: tableCount,
      engine: "pulsebot",
      time: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "healthcheck failed";
    return Response.json({ ok: false, db: "down", error: message }, { status: 500 });
  }
}
