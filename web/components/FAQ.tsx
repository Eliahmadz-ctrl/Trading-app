"use client"
import { useState } from "react"
const faqs = [
  { q: "Does it auto-trade for me?", a: "No. This build is signal-only — it sends CALL/PUT + expiry + chart and stops. You place the trade. That keeps you responsible for stake, payout check & stop rules. If you want auto-execution later, it’s a separate product with browser-extension risk." },
  { q: "Why not 90% win rate?", a: "Sustained 90%+ on binaries doesn’t exist at scale. Realistic edge is 55–60% long-run and must be judged against the payout% break-even. We show confidence, regime & reasons so you can assess margin above break-even on your ticket." },
  { q: "Do I need to pay? What’s the catch?", a: "No payment to us. You register via our partner link and verify Trader ID; postback upgrades your quota. The ‘catch’ is the affiliate model — we earn when you trade, so it’s in our interest to keep signals useful." },
  { q: "Weekends — OTC assets?", a: "Yes. Pocket Option keeps running synthetic OTC prices weekends. The engine covers 7 OTC pairs + crypto. Remember synthetic history ≠ real FX history." },
  { q: "What data powers live mode?", a: "Stub mode (default) uses synthetic candles for demo — works without keys. Switch ANALYZER_BACKEND=pocketlive + POCKET_OPTION_SSID for real candles (unofficial API). TradingView/OANDA/OpenAI chart vision optional." },
  { q: "Can I host it myself?", a: "Yes. Clone, set .env (BOT_TOKEN, POSTBACK_SECRET), python main.py for bot+postback, and npm run dev for web. Vercel + Render/Fly works; Postgres (Supabase) for persistence." },
]
export default function FAQ() {
  const [open, setOpen] = useState<number | null>(0)
  return (
    <section id="faq" className="py-14 bg-surface/50 border-y border-border">
      <div className="max-w-7xl mx-auto px-6 grid lg:grid-cols-[0.9fr_1.1fr] gap-8">
        <div>
          <div className="text-xs font-mono tracking-widest text-accent">FAQ</div>
          <h2 className="mt-2 text-3xl font-black">Straight answers</h2>
          <p className="mt-3 text-muted">No guaranteed returns, no password requests, no hidden auto-trading. If a tool advertised as ‘signal’ asks for credentials or wants to live inside your trading tab, it can place orders — treat it as auto-trading.</p>
        </div>
        <div className="space-y-3">
          {faqs.map((f, i) => (
            <div key={i} className="rounded-2xl bg-bg border border-border overflow-hidden">
              <button onClick={() => setOpen(open === i ? null : i)} className="w-full text-left px-5 py-4 flex items-center justify-between gap-4">
                <span className="font-bold">{f.q}</span>
                <span className="w-7 h-7 rounded-full bg-surface border border-border grid place-items-center text-sm">{open === i ? "−" : "+"}</span>
              </button>
              {open === i && <div className="px-5 pb-4 text-sm text-muted leading-6">{f.a}</div>}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
