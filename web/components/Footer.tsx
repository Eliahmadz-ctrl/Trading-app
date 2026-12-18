"use client"
import TelegramButton from "./TelegramButton"

export default function Footer() {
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
            <TelegramButton size="sm" />
            <a href="#tiers" className="px-5 py-2.5 rounded-full bg-surface border border-border font-bold text-sm">View tiers</a>
          </div>
        </div>
        <div className="mt-6 text-xs text-muted bg-surface border border-border rounded-2xl p-3">
          <b className="text-white">Can’t open Telegram?</b> Use the <a href="#live-demo" className="text-accent underline">Live Demo</a> above — same signals without Telegram. Or copy <code className="px-1.5 py-0.5 rounded bg-bg border border-border">https://t.me/aitradeforge_bot</code> and paste in Telegram app → search @aitradeforge_bot.
        </div>
        <div className="mt-6 pt-6 border-t border-border flex flex-col md:flex-row items-center justify-between gap-3 text-xs text-muted">
          <span>© {new Date().getFullYear()} AI Trade Forge • Built for Pocket Option (unofficial)</span>
          <span className="font-mono">Support: @SuppTFAI_bot • Web demo: /api/signal</span>
        </div>
      </div>
    </footer>
  )
}
