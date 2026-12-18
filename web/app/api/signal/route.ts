export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const asset = searchParams.get("asset") || "EUR/USD"
  // Demo synthetic signal (real engine lives in Python; this is for web demo)
  const direction = Math.random() > 0.5 ? "CALL" : "PUT"
  const confidence = (68 + Math.random() * 12).toFixed(1)
  const regimes = ["TREND", "RANGE"]
  return Response.json({
    asset, direction, confidence: parseFloat(confidence),
    regime: regimes[Math.floor(Math.random()*2)],
    expiry: ["1m","3m","5m"][Math.floor(Math.random()*3)],
    price: 1 + Math.random(),
    reasons: ["EMA alignment", "RSI momentum", "Stoch confirmation"],
    timestamp: new Date().toISOString(),
    note: "Demo — Python engine is source of truth (engine/confluence.py)"
  })
}
