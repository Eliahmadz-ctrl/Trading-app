"use client"
import { Brain, Layers, Clock, ShieldAlert, BarChart3, Globe } from "lucide-react"

const features = [
  { icon: Brain, title: "Dual-regime engine", desc: "Auto-switches TREND (ADX≥20) vs RANGE (ADX<20). In trend, RSI & Stoch become momentum confirmation — not naive reversal.", accent: "from-accent to-accent2" },
  { icon: Layers, title: "Confluence, not one indicator", desc: "EMA 9/20/50 alignment, RSI, Stoch K/D, ADX, %B, VWAP, squeeze & engulfing — signal fires only when 3+ agree.", accent: "from-accent2 to-accent" },
  { icon: Clock, title: "Session killzones", desc: "London 08-13 UTC, NY 13-21 UTC, Asian 00-08 UTC — strength adapts per asset (JPY in Asian, EUR/GBP in London).", accent: "from-accent to-accent2" },
  { icon: ShieldAlert, title: "News shock shield", desc: "±12 min no-trade window around high-impact events (USD CPI/NFP, EUR ECB, GBP GDP). Timestamp decides if still tradable.", accent: "from-danger to-accent" },
  { icon: BarChart3, title: "Volatility-aware expiry", desc: "ATR + Bollinger bandwidth picks 1m / 3m / 5m. Jumpy → shorter, quiet → longer. You still confirm stake & payout.", accent: "from-accent to-accent2" },
  { icon: Globe, title: "45 assets • OTC 24/7", desc: "Forex majors/minors, OTC synthetics, crypto, gold/oil, indices. Weekends use BTC/OTC — tested on synthetic series.", accent: "from-accent2 to-accent" },
]

export default function Features() {
  return (
    <section id="features" className="py-14">
      <div className="max-w-7xl mx-auto px-6">
        <div className="max-w-2xl">
          <div className="text-xs font-mono tracking-widest text-accent">ENGINE</div>
          <h2 className="mt-2 text-3xl font-black">Built for Pocket Option’s reality</h2>
          <p className="mt-3 text-muted">Binary payout math: break-even needs {'>'}50%. A win rate means nothing without the payout it was earned at. We show confidence, regime & reasons — so you can judge margin above break-even at your ticket’s payout.</p>
        </div>
        <div className="mt-8 grid md:grid-cols-2 lg:grid-cols-3 gap-4">
          {features.map(f => (
            <div key={f.title} className="rounded-[22px] bg-surface border border-border p-6 hover:border-accent/20 transition">
              <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${f.accent} flex items-center justify-center text-white`}>
                <f.icon size={18} />
              </div>
              <div className="mt-4 font-extrabold">{f.title}</div>
              <div className="mt-2 text-sm text-muted leading-6">{f.desc}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
