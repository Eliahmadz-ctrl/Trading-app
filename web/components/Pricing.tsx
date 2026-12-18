"use client"
import TelegramButton from "./TelegramButton"

export default function Pricing() {
  return (
    <section id="tiers" className="py-14">
      <div className="max-w-7xl mx-auto px-6">
        <div className="max-w-2xl">
          <div className="text-xs font-mono tracking-widest text-accent">ACCESS</div>
          <h2 className="mt-2 text-3xl font-black">100% free — open access</h2>
          <p className="mt-3 text-muted">No referral, no registration wall, no invite gating. Every user gets unlimited AI signals, 45 assets, all expiries. Use Telegram or the <a href="#live-demo" className="text-accent underline">browser demo</a> below.</p>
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
            <div className="mt-6">
              <TelegramButton size="md" className="w-full" />
            </div>
          </div>
          <div className="rounded-[22px] p-8 border bg-accent border-accent text-white shadow-glow">
            <div className="text-xs font-mono tracking-widest text-white/80">POCKET OPTION</div>
            <div className="mt-2 text-3xl font-black">No limits</div>
            <div className="text-sm font-bold">No referral needed</div>
            <ul className="mt-4 space-y-2 text-sm text-white/90">
              <li className="flex gap-2"><span>✓</span> No partner-link verification</li>
              <li className="flex gap-2"><span>✓</span> No Trader ID requirement</li>
              <li className="flex gap-2"><span>✓</span> No invite / deposit gating</li>
              <li className="flex gap-2"><span>✓</span> Also works without Telegram (browser demo)</li>
            </ul>
            <div className="mt-6 bg-white rounded-full p-1">
              <TelegramButton variant="primary" size="md" className="!bg-white !text-accent w-full justify-center" />
            </div>
            <div className="mt-3 text-xs text-center text-white/80">
              or <a href="#live-demo" className="underline font-bold">Try now in browser</a>
            </div>
          </div>
          <div className="rounded-[22px] p-8 border bg-surface border-border">
            <div className="text-xs font-mono tracking-widest text-muted">CAN’T OPEN TELEGRAM?</div>
            <div className="mt-2 text-xl font-black">Use browser demo</div>
            <p className="mt-3 text-sm text-muted leading-6">If your device blocks <code className="px-1 py-0.5 rounded bg-bg border border-border">t.me</code> links, the live demo below runs the same engine without Telegram. No app install needed.</p>
            <div className="mt-4 flex flex-col gap-2">
              <a href="#live-demo" className="py-3 rounded-full bg-bg border border-border font-bold text-center">Open Live Demo ↓</a>
              <div className="text-xs font-mono px-3 py-2 rounded-full bg-bg border border-border text-center">https://t.me/aitradeforge_bot</div>
              <div className="text-xs text-muted text-center">Copy & paste in Telegram app</div>
            </div>
          </div>
        </div>
        <div className="mt-6 rounded-2xl bg-bg border border-border p-4 text-xs text-muted">
          ⚠️ <b className="text-white">Risk note:</b> Binary options are high-risk & may be restricted in your region. No bot guarantees profit. The Pocket Option API is reverse-engineered & may break; run on <b className="text-white">DEMO first</b>, never share password in chat. Losses cap at stake; wins return payout% only — know your break-even math.
        </div>
      </div>
    </section>
  )
}
