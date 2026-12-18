# AI Trade Forge — Pocket Option Edition (Open Access)

Telegram signal bot + web dashboard for Pocket Option (OTC & live). Rebuilt from the original [aitradeforge_bot](https://t.me/aitradeforge_bot) profile — **referral-free, unlimited, no gates**.

> **Signal-only, manual approval.** The bot sends CALL/PUT + expiry + confidence + chart and stops. You place the trade on Pocket Option after checking stake & payout. No password in Telegram, no hidden auto-trading, no referral wall.

---

## ✨ What you get

**Telegram bot** (aiogram 3) — **open access**
- One-tap signals: pick asset → instant CALL/PUT with confidence, expiry & chart — no registration, no Trader ID
- 45 assets (majors, OTC 24/7, crypto, gold/oil) + expiry 30s–15m + adaptive suggestion
- 4-stage scanning UX, chart PNGs (BUY green / SELL red), cooldown 5s, news shield ±12min
- `/start` `/profile` `/settings` `/assets` `/scan` `/status` `/watch` + admin `/broadcast` `/stats` — all unlimited

**Dual-regime engine** (`engine/`)
- Pure NumPy/Pandas — no TA-Lib, anti-repaint (closed candles only)
- Indicators: EMA 9/20/21/50, Wilder RSI 14 + divergences, Stoch, ADX 14, ATR, Bollinger + %B/Bandwidth, Keltner squeeze, Session VWAP, engulfing/hammer patterns
- **TREND** (ADX≥20): oscillators = momentum confirmation. **RANGE** (ADX<20): mean-reversion + BB/Stoch/VWAP
- `confidence = 100*(0.7*agreement + 0.3*min(ADX/40,1))` × session & day-of-week calibration
- Session killzones (London/NY/Asian) + Day-of-Week bias + volatility-adaptive expiry (ATR + bandwidth → 1m/3m/5m)

**Postback server** (FastAPI) — optional, kept for legacy compatibility
- `GET/POST /webhook/pocket` & `/api/postback/pocket-option` still live, but **not needed** for signals (open access)

**Web dashboard** (Next.js 14 + Tailwind + Framer Motion)
- Landing: hero, how-it-works, engine, open-access pricing, FAQ — dark trading aesthetic
- Preview dashboard + `/api/signal?asset=EUR/USD` demo endpoint — deploy to Vercel in 1 click

---

## 🚀 Quick start

```bash
git clone https://github.com/Eliahmadz-ctrl/Trading-app.git
cd Trading-app
cp .env.example .env   # only BOT_TOKEN needed

python -m venv .venv && source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python main.py         # bot + FastAPI on :8080

# Web (separate terminal)
cd web && npm install && npm run dev   # http://localhost:3000
```

### Stub mode (no keys needed)
`ANALYZER_BACKEND=stub` (default) — synthetic candles, full pipeline testable offline. No Pocket Option creds.

### Live mode (optional)
1. Get `POCKET_OPTION_SSID` (browser cookie `ssid`) → `ANALYZER_BACKEND=pocketlive`
2. Optional: `OPENAI_API_KEY` + `CHARTIMG_API_KEY` + `OANDA_API_TOKEN` for AI vision & TradingView charts
3. Set `DATABASE_URL=postgresql+asyncpg://...` (Supabase) for persistence — or use SQLite default.

### Pocket Option SSID (live)
1. Log in to Pocket Option web, open DevTools → Application → Cookies → `ssid` → copy value
2. Paste into `.env` as `POCKET_OPTION_SSID="42[...]\""` (keep quotes)
3. ⚠️ Unofficial API — against ToS, may break. Always test on DEMO first.

---

## 🔧 Env (minimal — no referral vars)

| Var | Purpose |
|-----|---------|
| `BOT_TOKEN` | From @BotFather (only required) |
| `SUPPORT_USERNAME` | Shown to users |
| `ADMIN_IDS` | Comma IDs for `/broadcast` |
| `ANALYZER_BACKEND` | `stub` \| `pocketlive` |
| `DATABASE_URL` | SQLite or `postgresql+asyncpg://` (Supabase) |
| `NEXT_PUBLIC_BOT_URL` | Telegram bot link for web CTA |

Full list in `.env.example`.

---

## 📦 Deploy

**Vercel** (web): import repo, root `web/`, set `NEXT_PUBLIC_BOT_URL`. `vercel.json` included.

**Bot**: Render, Fly, Railway, or VPS:
```bash
docker compose up -d --build
# or
pip install -r requirements.txt && python main.py
```

**Supabase**: create project → copy `DATABASE_URL` → set in bot env → migrations auto on `init_db()`.

---

## 🛡️ Risk & honesty

- Break-even win rate = `1 / (1 + payout)`. At 80% payout, break-even ≈ 55.6%.
- No martingale by default. Position size, daily loss cap & kill switch are **your** job.
- Synthetic OTC series ≠ real FX — history the AI matches is the synthetic series.
- Binary options are high-risk & restricted in some regions. This is an engineering demo, not financial advice.

---

## 📂 Structure

```
Trading-app/
├── main.py                # unified bot+postback+notifier
├── bot/                   # aiogram handlers, keyboards, texts
├── engine/                # indicators, confluence, session_manager, news_filter, chart_generator, data_provider
├── database/              # SQLAlchemy models, crud (open access)
├── web/                   # Next.js landing + dashboard
├── .env.example
├── requirements.txt
├── docker-compose.yml
└── vercel.json
```

---

## 📄 License

MIT — use at your own risk. Not affiliated with Pocket Option.
