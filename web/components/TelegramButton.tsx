"use client"
import { useState } from "react"
import { ExternalLink, Copy, Check, QrCode, X } from "lucide-react"

const BOT_URL = process.env.NEXT_PUBLIC_BOT_URL || "https://t.me/aitradeforge_bot"
const TG_URL = "tg://resolve?domain=aitradeforge_bot"

export function getBotUrl() {
  return BOT_URL
}

export default function TelegramButton({ 
  variant = "primary", 
  size = "md",
  children,
  className = "",
  showIcon = true
}: { 
  variant?: "primary" | "secondary" | "ghost"
  size?: "sm" | "md" | "lg"
  children?: React.ReactNode
  className?: string
  showIcon?: boolean
}) {
  const [showModal, setShowModal] = useState(false)
  const [copied, setCopied] = useState(false)

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault()
    // Try to open - detect if blocked
    const win = window.open(BOT_URL, "_blank", "noopener,noreferrer")
    // If popup blocked (win === null), show modal
    // Also try tg:// after 500ms as fallback
    if (!win || win.closed || typeof win.closed === 'undefined') {
      // Some browsers return null when blocked
      setShowModal(true)
    } else {
      // Try secondary deep link after delay for mobile
      setTimeout(() => {
        // If window still exists, user might be on desktop - also show option to copy
      }, 500)
    }
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(BOT_URL)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // fallback
      const el = document.createElement("textarea")
      el.value = BOT_URL
      document.body.appendChild(el)
      el.select()
      document.execCommand("copy")
      document.body.removeChild(el)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  const baseStyles = {
    primary: "bg-accent text-white hover:bg-accent/90 shadow-glow",
    secondary: "bg-surface border border-border hover:bg-surface2 text-white",
    ghost: "bg-transparent hover:bg-surface text-muted hover:text-white"
  }[variant]

  const sizes = {
    sm: "px-4 py-2 text-sm",
    md: "px-5 py-2.5 text-sm",
    lg: "px-6 py-3.5 text-[15px]"
  }[size]

  return (
    <>
      <button
        onClick={handleClick}
        className={`inline-flex items-center justify-center gap-2 rounded-full font-bold transition whitespace-nowrap ${baseStyles} ${sizes} ${className}`}
      >
        {children || "Open Telegram Bot"}
        {showIcon && <ExternalLink size={size === "lg" ? 16 : 14} />}
      </button>

      {showModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-bg/80 backdrop-blur-sm" onClick={() => setShowModal(false)} />
          <div className="relative bg-surface border border-border rounded-[24px] max-w-md w-full p-6 shadow-2xl">
            <button onClick={() => setShowModal(false)} className="absolute top-4 right-4 w-8 h-8 rounded-full bg-bg border border-border grid place-items-center hover:bg-surface2">
              <X size={14} />
            </button>
            
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-accent to-accent2 grid place-items-center">
                <QrCode size={20} className="text-white" />
              </div>
              <div>
                <div className="font-black">Open in Telegram</div>
                <div className="text-xs text-muted">If auto-open was blocked</div>
              </div>
            </div>

            <div className="rounded-2xl bg-bg border border-border p-4 mb-4">
              <div className="text-xs font-mono text-muted mb-2">BOT LINK</div>
              <div className="font-mono text-sm break-all bg-surface border border-border rounded-xl px-3 py-2.5">
                {BOT_URL}
              </div>
              <div className="grid grid-cols-2 gap-2 mt-3">
                <a
                  href={BOT_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-center gap-2 py-2.5 rounded-full bg-accent text-white font-bold text-sm"
                >
                  Try Again <ExternalLink size={14} />
                </a>
                <a
                  href={TG_URL}
                  className="flex items-center justify-center gap-2 py-2.5 rounded-full bg-surface border border-border font-bold text-sm"
                >
                  TG App
                </a>
              </div>
              <button
                onClick={handleCopy}
                className="w-full mt-2 flex items-center justify-center gap-2 py-2.5 rounded-full bg-bg border border-border font-bold text-sm hover:bg-surface"
              >
                {copied ? <Check size={14} className="text-accent2" /> : <Copy size={14} />}
                {copied ? "Copied!" : "Copy Link"}
              </button>
            </div>

            <div className="rounded-2xl bg-accent/10 border border-accent/20 p-3">
              <div className="text-xs font-bold text-accent mb-1">How to open:</div>
              <ol className="text-xs text-muted leading-5 list-decimal list-inside space-y-0.5">
                <li>Copy link above</li>
                <li>Open Telegram app</li>
                <li>Paste in any chat → tap it</li>
                <li>Or search <b className="text-white">@aitradeforge_bot</b> in Telegram</li>
              </ol>
            </div>

            <div className="mt-4 flex gap-2">
              <button onClick={() => setShowModal(false)} className="flex-1 py-2.5 rounded-full bg-bg border border-border font-bold text-sm">
                Close
              </button>
              <a href={BOT_URL} target="_blank" rel="noopener noreferrer" className="flex-1 py-2.5 rounded-full bg-accent text-white font-bold text-sm text-center">
                Open Telegram
              </a>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// Export helper for direct links elsewhere
export function TelegramLink({ children, className = "" }: { children: React.ReactNode, className?: string }) {
  const [showModal, setShowModal] = useState(false)
  return (
    <>
      <button onClick={() => setShowModal(true)} className={className}>
        {children}
      </button>
      {showModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-bg/80 backdrop-blur-sm" onClick={() => setShowModal(false)} />
          <div className="relative bg-surface border border-border rounded-[24px] max-w-md w-full p-6">
            <div className="font-black mb-3">Telegram Link</div>
            <div className="font-mono text-sm break-all bg-bg border border-border rounded-xl px-3 py-2.5 mb-3">
              {BOT_URL}
            </div>
            <div className="flex gap-2">
              <a href={BOT_URL} target="_blank" rel="noopener noreferrer" className="flex-1 py-2.5 rounded-full bg-accent text-white font-bold text-sm text-center">Open</a>
              <button onClick={() => setShowModal(false)} className="flex-1 py-2.5 rounded-full bg-bg border border-border font-bold text-sm">Close</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
