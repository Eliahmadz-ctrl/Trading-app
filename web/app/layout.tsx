import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI Trade Forge — Pocket Option AI Signals",
  description: "AI-powered Pocket Option signals via Telegram. Dual-regime engine, OTC & live assets, session killzones, news shield. Manual approval — you stay in control.",
  openGraph: {
    title: "AI Trade Forge — Pocket Option AI Signals",
    description: "Dual-regime AI signals for Pocket Option. Telegram bot + web dashboard.",
    type: "website"
  }
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&family=JetBrains+Mono:wght@500;700&display=swap" rel="stylesheet" />
      </head>
      <body>{children}</body>
    </html>
  );
}
