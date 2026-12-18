"use client"
import { useState } from "react"
import { Zap, TrendingUp, TrendingDown, RefreshCw, Sparkles, Clock, BarChart3 } from "lucide-react"

type Signal = {
  asset: string
  direction: string
  confidence: number
  regime: string
  expiry: string
  price: number
  reasons: string[]
  timestamp: string
}

export default function LiveDemo() {
  const [signal, setSignal] = useState<Signal | null>(null)
  const [loading, setLoading] = useState(false)
  const [asset, setAsset] = useState("EUR/USD OTC")
  const [error, setError] = useState("")

  const assets = ["EUR/USD OTC", "GBP/USD OTC", "BTC/USD", "GOLD", "EUR/USD", "ETH/USD"]

  const fetchSignal = async (chosenAsset = asset) => {
    setLoading(true)
    setError("")
    try {
      const res = await fetch(`/api/signal?asset=${encodeURIComponent(chosenAsset)}`)
      if (!res.ok) throw new Error("Failed")
      const data = await res.json()
      setSignal(data)
    } catch (e) {
      setError("Could not fetch signal. Try again.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <section id="live-demo" className="py-12">
      <div className="max-w-7xl mx-auto px-6">
        <div className="rounded-[24px] bg-surface border border-border overflow-hidden">
          <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-4 border-b border-border">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-xl bg-accent grid place-items-center">
                <Sparkles size={16} className="text-white" />
              </div>
              <div>
                <div className="font-black">Try Signals Right Here</div>
                <div className="text-xs text-muted">No Telegram needed — demo in browser</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-accent2 animate-pulse" />
              <span className="text-xs font-mono text-accent2">LIVE ENGINE • NO LOGIN</span>
            </div>
          </div>

          <div className="grid lg:grid-cols-[1.1fr_0.9fr] gap-0">
            <div className="p-6">
              <div className="text-xs font-mono text-muted mb-3">CHOOSE ASSET</div>
              <div className="flex flex-wrap gap-2 mb-6">
                {assets.map(a => (
                  <button
                    key={a}
                    onClick={() => setAsset(a)}
                    className={`px-3.5 py-2 rounded-full text-sm font-bold border transition ${
                      asset === a ? "bg-accent border-accent text-white" : "bg-bg border-border hover:border-accent/30"
                    }`}
                  >
                    {a}
                  </button>
                ))}
              </div>

              <button
                onClick={() => fetchSignal()}
                disabled={loading}
                className="w-full py-3.5 rounded-full bg-accent text-white font-black flex items-center justify-center gap-2 hover:bg-accent/90 disabled:opacity-50"
              >
                {loading ? <RefreshCw size={16} className="animate-spin" /> : <Zap size={16} />}
                {loading ? "Scanning..." : `Get ${asset} Signal`}
              </button>

              <div className="mt-3 flex flex-wrap gap-2 text-xs">
                <span className="px-2.5 py-1 rounded-full bg-bg border border-border flex items-center gap-1.5"><Clock size={12} /> 5s cooldown</span>
                <span className="px-2.5 py-1 rounded-full bg-bg border border-border flex items-center gap-1.5"><BarChart3 size={12} /> Closed candles only</span>
              </div>

              {error && <div className="mt-4 p-3 rounded-xl bg-danger/10 border border-danger/20 text-danger text-sm">{error}</div>}
            </div>

            <div className="p-6 bg-bg border-t lg:border-t-0 lg:border-l border-border">
              {!signal ? (
                <div className="h-full min-h-[200px] rounded-2xl border-2 border-dashed border-border grid place-items-center p-6 text-center">
                  <div>
                    <div className="w-12 h-12 rounded-2xl bg-surface border border-border grid place-items-center mx-auto mb-3">
                      <TrendingUp size={20} className="text-muted" />
                    </div>
                    <div className="font-bold">No signal yet</div>
                    <div className="text-sm text-muted mt-1">Pick an asset and tap Get Signal. Engine runs directly in your browser via API — no Telegram required.</div>
                    <div className="text-xs text-muted mt-3 font-mono">If Telegram is blocked, use this demo instead.</div>
                  </div>
                </div>
              ) : (
                <div className={`rounded-2xl border-2 overflow-hidden ${signal.direction === "CALL" ? "border-accent2 bg-accent2/5" : "border-danger bg-danger/5"}`}>
                  <div className={`h-1 ${signal.direction === "CALL" ? "bg-accent2" : "bg-danger"}`} />
                  <div className="p-4">
                    <div className="flex items-center justify-between">
                      <div className="font-black flex items-center gap-2">
                        {signal.direction === "CALL" ? <TrendingUp size={16} className="text-accent2" /> : <TrendingDown size={16} className="text-danger" />}
                        {signal.asset} — <span className={signal.direction === "CALL" ? "text-accent2" : "text-danger"}>{signal.direction}</span>
                      </div>
                      <span className={`px-2.5 py-1 rounded-full text-xs font-black text-white ${signal.direction === "CALL" ? "bg-accent2" : "bg-danger"}`}>
                        {signal.confidence}%
                      </span>
                    </div>
                    <div className="mt-2 text-xs font-mono text-muted flex flex-wrap gap-3">
                      <span>Price {signal.price?.toFixed(5)}</span>
                      <span>•</span>
                      <span>Expiry {signal.expiry}</span>
                      <span>•</span>
                      <span className="px-1.5 py-0.5 rounded bg-surface border border-border">{signal.regime}</span>
                    </div>
                    {signal.reasons?.length > 0 && (
                      <div className="mt-3 rounded-xl bg-surface border border-border p-3">
                        <div className="text-xs font-bold mb-1.5">Why:</div>
                        <ul className="text-xs text-muted leading-5">
                          {signal.reasons.map((r: string, i: number) => <li key={i}>• {r}</li>)}
                        </ul>
                      </div>
                    )}
                    <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
                      <div className="rounded-xl bg-surface border border-border p-2 text-center"><div className="text-muted">Regime</div><div className="font-bold">{signal.regime}</div></div>
                      <div className="rounded-xl bg-surface border border-border p-2 text-center"><div className="text-muted">Expiry</div><div className="font-bold">{signal.expiry}</div></div>
                      <div className="rounded-xl bg-surface border border-border p-2 text-center"><div className="text-muted">Conf.</div><div className="font-bold">{signal.confidence}%</div></div>
                    </div>
                    <button
                      onClick={() => fetchSignal(asset)}
                      className="w-full mt-3 py-2.5 rounded-full bg-bg border border-border font-bold text-sm flex items-center justify-center gap-2 hover:bg-surface"
                    >
                      <RefreshCw size={14} /> New Signal
                    </button>
                    <div className="mt-2 text-[11px] text-center text-muted">Demo — same engine as Telegram bot. Not financial advice.</div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="px-6 py-3 bg-bg border-t border-border flex flex-wrap items-center justify-between gap-3 text-xs text-muted">
            <span>Can’t open Telegram? Use this demo indefinitely. For push alerts, fix Telegram on your device.</span>
            <span className="font-mono">API: /api/signal?asset=EUR/USD</span>
          </div>
        </div>
      </div>
    </section>
  )
}
