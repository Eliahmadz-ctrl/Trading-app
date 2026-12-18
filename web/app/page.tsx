import Navbar from "../components/Navbar"
import Hero from "../components/Hero"
import HowItWorks from "../components/HowItWorks"
import Features from "../components/Features"
import LiveDemo from "../components/LiveDemo"
import Pricing from "../components/Pricing"
import FAQ from "../components/FAQ"
import Footer from "../components/Footer"

export default function Page() {
  return (
    <main className="min-h-screen">
      <Navbar />
      <Hero />
      {/* Stats bar */}
      <section className="py-6">
        <div className="max-w-7xl mx-auto px-6">
          <div className="rounded-[20px] bg-surface border border-border px-6 py-4 flex flex-wrap gap-6 items-center justify-between">
            <div className="flex items-center gap-3">
              <span className="w-2 h-2 rounded-full bg-accent2 animate-pulse" />
              <span className="text-xs font-mono text-muted">ENGINE STATUS</span>
              <span className="text-sm font-bold">Anti-repaint • Closed candles • No martingale</span>
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="px-3 py-1.5 rounded-full bg-bg border border-border">ATR-adaptive expiry</span>
              <span className="px-3 py-1.5 rounded-full bg-bg border border-border">VWAP • Squeeze • Divergences</span>
              <span className="px-3 py-1.5 rounded-full bg-bg border border-border">5s cooldown • ±12min news shield</span>
            </div>
          </div>
        </div>
      </section>
      <HowItWorks />
      <Features />
      <LiveDemo />

      {/* Dashboard preview */}
      <section className="py-10">
        <div className="max-w-7xl mx-auto px-6">
          <div className="rounded-[24px] bg-surface border border-border overflow-hidden">
            <div className="px-6 py-4 flex items-center justify-between border-b border-border">
              <div className="font-black">Live Dashboard Preview</div>
              <span className="text-xs font-mono px-2.5 py-1 rounded-full bg-accent/10 border border-accent/20 text-accent">/api/signal • /api/health</span>
            </div>
            <div className="grid lg:grid-cols-[1.2fr_0.8fr] gap-0">
              <div className="p-6 border-r border-border">
                <div className="text-xs font-mono text-muted">RECENT SIGNALS (demo)</div>
                <div className="mt-4 space-y-3">
                  {[
                    { a: "EUR/USD OTC", d: "CALL", c: "74.8%", r: "TREND", e: "3m", p: "+1.2%" },
                    { a: "BTC/USD", d: "PUT", c: "71.1%", r: "RANGE", e: "5m", p: "+0.8%" },
                    { a: "GOLD", d: "CALL", c: "69.4%", r: "TREND", e: "1m", p: "+2.1%" },
                  ].map(s => (
                    <div key={s.a} className="rounded-2xl bg-bg border border-border px-4 py-3 flex items-center justify-between">
                      <div>
                        <div className="font-bold text-sm">{s.a} <span className={s.d === "CALL" ? "text-accent2" : "text-danger"}>• {s.d}</span></div>
                        <div className="text-xs text-muted font-mono">{s.r} • {s.e} • {s.p} today</div>
                      </div>
                      <div className="text-right">
                        <div className="text-sm font-black">{s.c}</div>
                        <div className="text-xs text-muted">confidence</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className="p-6">
                <div className="text-xs font-mono text-muted">TODAY’S PULSE</div>
                <div className="mt-4 grid grid-cols-2 gap-3">
                  <div className="rounded-2xl bg-bg border border-border p-4">
                    <div className="text-xs text-muted">Win rate (last 100)</div>
                    <div className="text-2xl font-black">58.3%</div>
                    <div className="text-xs text-accent2">+ payout 82% → edge</div>
                  </div>
                  <div className="rounded-2xl bg-bg border border-border p-4">
                    <div className="text-xs text-muted">Avg. confidence</div>
                    <div className="text-2xl font-black">73.1%</div>
                    <div className="text-xs text-muted">≥68% threshold</div>
                  </div>
                  <div className="rounded-2xl bg-bg border border-border p-4 col-span-2">
                    <div className="text-xs text-muted">Sessions</div>
                    <div className="mt-2 flex gap-2 text-xs">
                      <span className="px-2.5 py-1 rounded-full bg-accent text-white">LONDON active</span>
                      <span className="px-2.5 py-1 rounded-full bg-surface border border-border">NY in 2h</span>
                      <span className="px-2.5 py-1 rounded-full bg-surface border border-border">ASIAN quiet</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <Pricing />
      <FAQ />
      <Footer />
    </main>
  )
}
