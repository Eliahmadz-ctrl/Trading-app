import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pulsebot — Deriv Rise/Fall signal engine & auto-trader",
  description:
    "Institutional-grade confluence engine for Deriv Rise/Fall: live signals, shareable signal cards, paper + demo + live auto-execution, and hard risk rails.",
};

function Mark() {
  return (
    <span className="relative grid h-8 w-8 place-items-center rounded-lg bg-lime/12 ring-1 ring-lime/35">
      <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" aria-hidden>
        <path d="M2 15h4l2.5-7 3.5 11 3-8 2 4h5" stroke="#c9f75c" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-ink-950 text-slate-100 antialiased">
        <div className="page-shell">
          <header className="sticky top-0 z-50 border-b border-white/6 bg-ink-950/72 backdrop-blur-xl">
            <div className="mx-auto flex h-15 max-w-[1320px] items-center gap-6 px-4 py-3 sm:px-6">
              <Link href="/" className="flex items-center gap-2.5">
                <Mark />
                <span className="text-[15px] font-bold tracking-tight text-white">
                  Pulse<span className="text-lime">bot</span>
                </span>
                <span className="hidden rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[9px] font-semibold tracking-[0.12em] text-slate-400 sm:inline">
                  DERIV
                </span>
              </Link>
              <nav className="ml-2 hidden items-center gap-1 text-[13px] font-medium text-slate-400 md:flex">
                <Link className="rounded-lg px-3 py-1.5 transition hover:bg-white/5 hover:text-white" href="/dashboard">
                  Terminal
                </Link>
                <Link className="rounded-lg px-3 py-1.5 transition hover:bg-white/5 hover:text-white" href="/strategies">
                  Strategies
                </Link>
                <Link className="rounded-lg px-3 py-1.5 transition hover:bg-white/5 hover:text-white" href="/signals">
                  Signals
                </Link>
                <Link className="rounded-lg px-3 py-1.5 transition hover:bg-white/5 hover:text-white" href="/strategy">
                  Playbook
                </Link>
                <Link className="rounded-lg px-3 py-1.5 transition hover:bg-white/5 hover:text-white" href="/strategy#api">
                  API
                </Link>
              </nav>
              <div className="ml-auto flex items-center gap-2.5">
                <span className="hidden items-center gap-1.5 rounded-full border border-rise/30 bg-rise/10 px-2.5 py-1 text-[10px] font-semibold tracking-[0.1em] text-emerald-300 sm:inline-flex">
                  <span className="live-dot h-1.5 w-1.5 rounded-full bg-rise" />
                  LIVE ENGINE
                </span>
                <Link href="/dashboard" className="btn btn-primary !py-1.5 text-[12.5px]">
                  Open terminal
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" aria-hidden>
                    <path d="M3 8h9M8.5 4l4 4-4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </Link>
              </div>
            </div>
          </header>
          {children}
          <footer className="mt-20 border-t border-white/6 bg-black/25">
            <div className="mx-auto max-w-[1320px] px-4 py-10 sm:px-6">
              <div className="flex flex-col gap-8 md:flex-row md:items-start md:justify-between">
                <div className="max-w-md">
                  <div className="flex items-center gap-2.5">
                    <Mark />
                    <span className="text-sm font-bold text-white">
                      Pulse<span className="text-lime">bot</span>
                    </span>
                  </div>
                  <p className="mt-3 text-[12.5px] leading-relaxed text-slate-500">
                    A Deriv Rise/Fall confluence engine, signal broadcaster and execution bot. Signals are generated from
                    public market data; execution happens only through your own authorised Deriv account.
                  </p>
                  <div className="mt-4 flex flex-wrap gap-2 text-[11px] text-slate-500">
                    <span className="pill">Next.js</span>
                    <span className="pill">PostgreSQL</span>
                    <span className="pill">Deriv Options API v1</span>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-x-12 gap-y-2 text-[13px] text-slate-400 sm:grid-cols-3">
                  <div className="space-y-2">
                    <p className="label">Product</p>
                    <Link className="block hover:text-white" href="/dashboard">Trading terminal</Link>
                    <Link className="block hover:text-white" href="/signals">Signal feed</Link>
                    <Link className="block hover:text-white" href="/strategy">Strategy playbook</Link>
                  </div>
                  <div className="space-y-2">
                    <p className="label">Developers</p>
                    <Link className="block hover:text-white" href="/api/signals">Signals API</Link>
                    <Link className="block hover:text-white" href="/strategy#connection">Connect guide</Link>
                    <Link className="block hover:text-white" href="/api/health">Health check</Link>
                  </div>
                  <div className="space-y-2">
                    <p className="label">Safety</p>
                    <span className="block text-slate-500">Paper mode by default</span>
                    <span className="block text-slate-500">Demo-first workflow</span>
                    <span className="block text-slate-500">Live needs arming</span>
                  </div>
                </div>
              </div>
              <div className="mt-8 rounded-xl border border-amber-400/20 bg-amber-400/[0.06] p-4 text-[11.5px] leading-relaxed text-amber-200/85">
                <strong className="font-semibold text-amber-200">Risk disclosure.</strong> Deriv Rise/Fall contracts pay less
                than 1:1, so the break-even win rate at a 95% payout is roughly 51.3%. Synthetic indices are random by design
                and no indicator, bot or signal can guarantee profit. Confluence scores describe how many filters aligned —
                they are not win probabilities. Practise on a demo account, never risk funds you cannot afford to lose, and
                check that Deriv is available in your jurisdiction.
              </div>
              <p className="mt-6 text-[11px] text-slate-600">
                © {new Date().getFullYear()} Pulsebot. Not affiliated with, endorsed by, or operated by Deriv. Not financial advice.
              </p>
            </div>
          </footer>
        </div>
      </body>
    </html>
  );
}
