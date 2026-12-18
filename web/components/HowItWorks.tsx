"use client"
export default function HowItWorks() {
  const steps = [
    { n: "01", t: "Open the bot", d: "Tap Open Telegram Bot — no sign-up form, no referral link, no Trader ID needed.", c: "One tap → ready" },
    { n: "02", t: "Pick asset & expiry", d: "Choose EUR/USD OTC, BTC, GOLD… or override expiry. OTC works 24/7 for weekends.", c: "45 assets • 30s–15m" },
    { n: "03", t: "Get signal + chart", d: "Engine scans with TREND vs RANGE, killzones & news shield, then sends CALL/PUT with confidence & chart.", c: "Closed-candle confluence" },
    { n: "04", t: "Confirm on Pocket Option", d: "Check stake, payout % & expiry on your ticket. Signal is a suggestion with a timestamp — not a reservation.", c: "You approve every trade" },
  ]
  return (
    <section id="how" className="py-14 bg-surface/50 border-y border-border">
      <div className="max-w-7xl mx-auto px-6">
        <div className="flex items-center justify-between flex-wrap gap-4">
          <h2 className="text-3xl font-black">How it works</h2>
          <span className="text-xs font-mono px-3 py-1 rounded-full bg-accent/10 border border-accent/20 text-accent">4 STEPS • UNDER 1 MIN</span>
        </div>
        <div className="mt-8 grid md:grid-cols-4 gap-4">
          {steps.map(s => (
            <div key={s.n} className="rounded-[22px] bg-bg border border-border p-6">
              <div className="text-3xl font-black text-accent/20">{s.n}</div>
              <div className="mt-2 font-extrabold">{s.t}</div>
              <div className="mt-2 text-sm text-muted leading-6">{s.d}</div>
              <div className="mt-4 text-xs font-mono px-2.5 py-1 rounded-full bg-surface border border-border inline-block">{s.c}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
