"use client"
export default function Pricing() {
  const botUrl = process.env.NEXT_PUBLIC_BOT_URL || "https://t.me/aitradeforge_bot?profile"
  const tiers = [
    { name: "Preview", price: "Free", limit: "3 total", bullets: ["3 trial signals", "1m / 3m / 5m preview", "No registration needed"], cta: "Try now", accent: false },
    { name: "Starter", price: "Free", limit: "15 / day", bullets: ["Verified registration via partner link", "15 signals/day", "All 45 assets"], cta: "Unlock", accent: true },
    { name: "Pro", price: "Deposit $10+", limit: "25 / day", bullets: ["First deposit verified", "25 signals/day", "Priority during killzones"], cta: "Upgrade", accent: false },
    { name: "Elite", price: "1 referral", limit: "50 / day", bullets: ["1 qualified referral", "50 signals/day", "Referral rewards"], cta: "Invite", accent: false },
    { name: "VIP∞", price: "3 refs • 1 dep", limit: "Unlimited", bullets: ["3 referrals or 1 depositing referral", "∞ signals", "Unlimited + early features"], cta: "Go VIP", accent: true },
  ]
  return (
    <section id="tiers" className="py-14">
      <div className="max-w-7xl mx-auto px-6">
        <div className="max-w-2xl">
          <div className="text-xs font-mono tracking-widest text-accent">TIERS & QUOTA</div>
          <h2 className="mt-2 text-3xl font-black">Free to start — scales with commitment</h2>
          <p className="mt-3 text-muted">Referrals are anti-cheat postback-verified. Quota resets at 00:00 UTC. Admin can <code className="px-1.5 py-0.5 rounded bg-surface border border-border">/grant_vip</code>.</p>
        </div>
        <div className="mt-8 grid md:grid-cols-3 lg:grid-cols-5 gap-4">
          {tiers.map(t => (
            <div key={t.name} className={`rounded-[22px] p-6 border flex flex-col ${t.accent ? "bg-accent text-white border-accent shadow-glow" : "bg-surface border-border"}`}>
              <div className={`text-xs font-mono tracking-widest ${t.accent ? "text-white/80" : "text-muted"}`}>{t.name.toUpperCase()}</div>
              <div className="mt-2 text-2xl font-black">{t.price}</div>
              <div className={`text-sm font-bold ${t.accent ? "text-white" : "text-accent"}`}>{t.limit}</div>
              <ul className="mt-4 space-y-2 text-sm">
                {t.bullets.map(b => <li key={b} className={`flex gap-2 ${t.accent ? "text-white/90" : "text-muted"}`}><span>✓</span>{b}</li>)}
              </ul>
              <a href={botUrl} target="_blank" className={`mt-6 text-center py-3 rounded-full font-black ${t.accent ? "bg-white text-accent" : "bg-accent text-white"}`}>{t.cta}</a>
            </div>
          ))}
        </div>
        <div className="mt-6 rounded-2xl bg-bg border border-border p-4 text-xs text-muted">
          ⚠️ <b className="text-white">Risk note:</b> Binary options are high-risk & may be restricted in your region. No bot guarantees profit. The Pocket Option API is reverse-engineered & may break; run on <b className="text-white">DEMO first</b>, never share password in chat. Losses cap at stake; wins return payout% only — know your break-even math.
        </div>
      </div>
    </section>
  )
}
