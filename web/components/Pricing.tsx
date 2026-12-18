"use client"
export default function Pricing() {
  const botUrl = process.env.NEXT_PUBLIC_BOT_URL || "https://t.me/aitradeforge_bot?profile"
  return (
    <section id="tiers" className="py-14">
      <div className="max-w-7xl mx-auto px-6">
        <div className="max-w-2xl">
          <div className="text-xs font-mono tracking-widest text-accent">ACCESS</div>
          <h2 className="mt-2 text-3xl font-black">100% free — open access</h2>
          <p className="mt-3 text-muted">No referral, no registration wall, no invite gating. Every user gets unlimited AI signals, 45 assets, all expiries. Just tap <b className="text-white">Get Signal</b> in Telegram.</p>
        </div>
        <div className="mt-8 grid md:grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="rounded-[22px] p-8 border bg-surface border-border">
            <div className="text-xs font-mono tracking-widest text-muted">EVERYONE</div>
            <div className="mt-2 text-3xl font-black">Free</div>
            <div className="text-sm font-bold text-accent">Unlimited signals</div>
            <ul className="mt-4 space-y-2 text-sm text-muted">
              <li className="flex gap-2"><span className="text-accent2">✓</span> All 45 assets (forex / OTC 24/7 / crypto / gold)</li>
              <li className="flex gap-2"><span className="text-accent2">✓</span> All expiries: 30s, 1m, 3m, 5m, 15m + adaptive suggestion</li>
              <li className="flex gap-2"><span className="text-accent2">✓</span> Dual-regime engine + charts + confidence & reasons</li>
              <li className="flex gap-2"><span className="text-accent2">✓</span> Session killzones + news shield + anti-repaint</li>
            </ul>
            <a href={botUrl} target="_blank" className="mt-6 block text-center py-3.5 rounded-full font-black bg-accent text-white shadow-glow">Open Telegram Bot — Free</a>
          </div>
          <div className="rounded-[22px] p-8 border bg-accent border-accent text-white shadow-glow">
            <div className="text-xs font-mono tracking-widest text-white/80">POCKET OPTION</div>
            <div className="mt-2 text-3xl font-black">No limits</div>
            <div className="text-sm font-bold">No referral needed</div>
            <ul className="mt-4 space-y-2 text-sm text-white/90">
              <li className="flex gap-2"><span>✓</span> No partner-link verification</li>
              <li className="flex gap-2"><span>✓</span> No Trader ID requirement</li>
              <li className="flex gap-2"><span>✓</span> No invite / deposit gating</li>
              <li className="flex gap-2"><span>✓</span> Signals are yours instantly</li>
            </ul>
            <a href={botUrl} target="_blank" className="mt-6 block text-center py-3.5 rounded-full font-black bg-white text-accent">Start trading free</a>
          </div>
          <div className="rounded-[22px] p-8 border bg-surface border-border">
            <div className="text-xs font-mono tracking-widest text-muted">WHY FREE?</div>
            <div className="mt-2 text-xl font-black">Yours to keep & modify</div>
            <p className="mt-3 text-sm text-muted leading-6">This fork removed all postback / referral logic. Run on your own bot token, host anywhere (VPS, Render, Fly), keep data in Supabase / SQLite. No caps, no paywall — just clean signals.</p>
            <div className="mt-4 text-xs font-mono px-3 py-2 rounded-full bg-bg border border-border">TIER: Open Access • Unlimited / day</div>
          </div>
        </div>
        <div className="mt-6 rounded-2xl bg-bg border border-border p-4 text-xs text-muted">
          ⚠️ <b className="text-white">Risk note:</b> Binary options are high-risk & may be restricted in your region. No bot guarantees profit. The Pocket Option API is reverse-engineered & may break; run on <b className="text-white">DEMO first</b>, never share password in chat. Losses cap at stake; wins return payout% only — know your break-even math.
        </div>
      </div>
    </section>
  )
}
