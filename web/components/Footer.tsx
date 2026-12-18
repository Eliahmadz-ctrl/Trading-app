export default function Footer() {
  const botUrl = process.env.NEXT_PUBLIC_BOT_URL || "https://t.me/aitradeforge_bot?profile"
  return (
    <footer className="py-10 border-t border-border bg-bg">
      <div className="max-w-7xl mx-auto px-6">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
          <div>
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-accent to-accent2 grid place-items-center font-black text-white text-sm">ATF</div>
              <div className="font-black">AI TRADE FORGE</div>
              <span className="text-xs font-mono px-2 py-1 rounded-full bg-surface border border-border">Pocket Option Edition</span>
            </div>
            <div className="mt-3 text-xs text-muted max-w-xl">Not financial advice. Binary options are high-risk. Signals are generated automatically from technical indicators & optional AI vision — they are not guarantees. Always verify payout & expiry on your ticket. Use demo first, set daily loss cap & kill switch.</div>
          </div>
          <div className="flex gap-3">
            <a href={botUrl} target="_blank" className="px-5 py-2.5 rounded-full bg-accent text-white font-bold">Open Bot</a>
            <a href="#tiers" className="px-5 py-2.5 rounded-full bg-surface border border-border font-bold">View tiers</a>
          </div>
        </div>
        <div className="mt-8 pt-6 border-t border-border flex flex-col md:flex-row items-center justify-between gap-3 text-xs text-muted">
          <span>© {new Date().getFullYear()} AI Trade Forge • Built for Pocket Option (unofficial)</span>
          <span className="font-mono">Support: @SuppTFAI_bot • Postback: /webhook/pocket</span>
        </div>
      </div>
    </footer>
  )
}
