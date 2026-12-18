"use client"
import { motion } from "framer-motion"
import { Sparkles, Shield, Zap, ArrowRight, Play, Monitor } from "lucide-react"
import TelegramButton from "./TelegramButton"

export default function Hero() {
  return (
    <section className="relative overflow-hidden pt-28 pb-10">
      <div className="absolute inset-0 grid-pattern opacity-40" />
      <div className="absolute -top-40 -right-40 w-[700px] h-[700px] rounded-full bg-accent/20 blur-[120px]" />
      <div className="absolute -bottom-40 -left-40 w-[700px] h-[700px] rounded-full bg-accent2/15 blur-[120px]" />
      <div className="relative max-w-7xl mx-auto px-6">
        <div className="grid lg:grid-cols-[1.15fr_0.85fr] gap-8 items-center">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-accent/10 border border-accent/20 text-xs font-bold text-accent">
              <Sparkles size={14} /> POCKET OPTION EDITION — OTC 24/7
            </div>
            <h1 className="mt-5 text-5xl md:text-[56px] font-black leading-[0.95] tracking-tight">
              AI signals that<br />
              <span className="bg-gradient-to-r from-accent to-accent2 bg-clip-text text-transparent">respect the candle.</span>
            </h1>
            <p className="mt-4 text-[17px] leading-7 text-muted max-w-xl">
              Dual-regime engine (TREND vs RANGE) with ADX gating, session killzones &amp; news shock shield. Every signal is <b className="text-white">closed-candle only</b> — no repaint, with chart &amp; expiry suggestion. You approve every trade.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <TelegramButton variant="primary" size="lg">
                Launch Telegram Bot <ArrowRight size={16} />
              </TelegramButton>
              <a href="#live-demo" className="px-6 py-3.5 rounded-full bg-surface border border-border font-bold flex items-center gap-2 hover:bg-surface2">
                <Monitor size={16} /> Try in Browser
              </a>
              <a href="#how" className="px-6 py-3.5 rounded-full bg-surface border border-border font-bold flex items-center gap-2 hover:bg-surface2">
                <Play size={16} /> How it works
              </a>
            </div>
            <div className="mt-3 text-xs text-muted">
              Can’t open Telegram? Use <a href="#live-demo" className="text-accent underline">Live Demo below</a> — same engine, no app needed.
            </div>
            <div className="mt-4 flex flex-wrap gap-2 text-xs">
              <span className="px-3 py-1.5 rounded-full bg-surface border border-border flex items-center gap-2"><Shield size={12} className="text-accent2" /> Manual approval — no auto-trade</span>
              <span className="px-3 py-1.5 rounded-full bg-surface border border-border flex items-center gap-2"><Zap size={12} className="text-accent" /> 45 assets • 30s–15m expiries</span>
            </div>
            <div className="mt-6 grid grid-cols-3 gap-4 max-w-lg">
              {[
                { k: "Signals/day", v: "Unlimited", s: "open access" },
                { k: "Avg. confidence", v: "68–82%", s: "threshold" },
                { k: "Assets", v: "45", s: "forex/crypto/OTC" },
              ].map(i => (
                <div key={i.k} className="rounded-2xl bg-surface border border-border p-4">
                  <div className="text-xs text-muted font-mono">{i.k}</div>
                  <div className="text-xl font-black">{i.v}</div>
                  <div className="text-[11px] text-muted">{i.s}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Signal card preview */}
          <motion.div initial={{ y: 20, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ duration: 0.6 }} className="relative">
            <div className="rounded-[28px] bg-surface border border-border overflow-hidden shadow-2xl">
              <div className="h-1 bg-gradient-to-r from-accent to-accent2" />
              <div className="p-5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-accent2 animate-pulse" />
                    <span className="text-xs font-mono text-muted">LIVE SCAN • LONDON SESSION</span>
                  </div>
                  <span className="text-xs px-2 py-1 rounded-full bg-accent/10 border border-accent/20 text-accent font-bold">TREND MODE ADX 27.4</span>
                </div>

                <div className="mt-4 rounded-2xl bg-bg border border-border p-4">
                  <div className="flex items-center justify-between">
                    <div className="font-black">EUR/USD OTC — <span className="text-accent2">CALL</span></div>
                    <span className="px-2.5 py-1 rounded-full bg-accent2 text-bg text-xs font-black">76.3%</span>
                  </div>
                  <div className="mt-2 text-xs font-mono text-muted">Price 1.08342 • Expiry 3m • Price above EMA20 + RSI 61.2 + Stoch K&gt;D</div>
                  <div className="mt-3 h-[160px] rounded-xl bg-gradient-to-b from-accent/10 to-transparent border border-border flex items-end p-2 gap-[3px]">
                    {Array.from({ length: 28 }).map((_, i) => (
                      <div key={i} className="flex-1 rounded-sm" style={{
                        height: `${40 + Math.sin(i * 0.6) * 20 + Math.random() * 30}px`,
                        background: i > 20 ? "#00D084" : i % 3 === 0 ? "#FF3B5B" : "#4F8CFF",
                        opacity: 0.9
                      }} />
                    ))}
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                    <div className="rounded-xl bg-surface border border-border p-2.5"><div className="text-muted font-mono">Confidence</div><div className="font-black text-accent2">76.3% • High</div></div>
                    <div className="rounded-xl bg-surface border border-border p-2.5"><div className="text-muted font-mono">Expiry</div><div className="font-black">3m • Trend confirmed</div></div>
                  </div>
                </div>

                <div className="mt-4 grid grid-cols-3 gap-2">
                  <div className="rounded-2xl bg-bg border border-border p-3 text-center"><div className="text-[11px] text-muted">RSI</div><div className="font-bold">61.2</div></div>
                  <div className="rounded-2xl bg-bg border border-border p-3 text-center"><div className="text-[11px] text-muted">ADX</div><div className="font-bold">27.4</div></div>
                  <div className="rounded-2xl bg-bg border border-border p-3 text-center"><div className="text-[11px] text-muted">%B</div><div className="font-bold">0.68</div></div>
                </div>

                <div className="mt-4 flex gap-2">
                  <button className="flex-1 py-3 rounded-full bg-accent2 text-bg font-black">CALL ✓</button>
                  <button className="flex-1 py-3 rounded-full bg-surface border border-border font-bold">Details</button>
                </div>
                <div className="mt-3 text-[11px] text-center text-muted">Anti-repaint • Closed candles only • Not financial advice</div>
              </div>
            </div>
            <div className="absolute -z-10 inset-0 blur-2xl bg-accent/10 rounded-[40px]" />
          </motion.div>
        </div>
      </div>
    </section>
  )
}
