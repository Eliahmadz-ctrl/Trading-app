export async function GET() {
  return Response.json({ status: "ok", app: "ai-trade-forge-web", time: new Date().toISOString() })
}
