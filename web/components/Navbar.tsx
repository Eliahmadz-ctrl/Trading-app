"use client"
import { useState } from "react"
import { Menu, X } from "lucide-react"
import TelegramButton from "./TelegramButton"

export default function Navbar() {
  const [open, setOpen] = useState(false)
  return (
    <nav className="fixed top-0 inset-x-0 z-50 glass">
      <div className="max-w-7xl mx-auto px-6 h-[64px] flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-accent to-accent2 flex items-center justify-center font-black text-white text-sm">ATF</div>
          <div className="leading-tight">
            <div className="font-extrabold tracking-tight">AI TRADE FORGE</div>
            <div className="text-[11px] text-muted tracking-widest font-mono">POCKET OPTION • OTC • AI</div>
          </div>
          <span className="hidden md:inline-flex ml-3 px-2.5 py-1 rounded-full bg-accent/10 border border-accent/20 text-accent text-xs font-bold">LIVE</span>
        </div>
        <div className="hidden md:flex items-center gap-6 text-sm">
          <a href="#how" className="text-muted hover:text-white transition">How it works</a>
          <a href="#features" className="text-muted hover:text-white transition">Engine</a>
          <a href="#live-demo" className="text-muted hover:text-white transition">Live Demo</a>
          <a href="#tiers" className="text-muted hover:text-white transition">Access</a>
          <a href="#faq" className="text-muted hover:text-white transition">FAQ</a>
          <TelegramButton size="sm" />
        </div>
        <button onClick={() => setOpen(!open)} className="md:hidden p-2 rounded-xl bg-surface border border-border">{open ? <X size={18} /> : <Menu size={18} />}</button>
      </div>
      {open && (
        <div className="md:hidden border-t border-border bg-bg px-6 py-4 space-y-3">
          <a href="#how" className="block text-muted">How it works</a>
          <a href="#features" className="block text-muted">Engine</a>
          <a href="#live-demo" className="block text-muted">Live Demo (no Telegram needed)</a>
          <a href="#tiers" className="block text-muted">Access</a>
          <div className="pt-2">
            <TelegramButton size="md" className="w-full" />
          </div>
          <div className="text-xs text-muted text-center pt-2">If blocked, link copies to clipboard</div>
        </div>
      )}
    </nav>
  )
}
