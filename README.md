# AI Trade Forge — Pocket Option Edition

Telegram signal bot + web dashboard for Pocket Option (OTC & live). Rebuilt from the original [aitradeforge_bot](https://t.me/aitradeforge_bot) profile — same flow, own infra.

> **Signal-only, manual approval.** The bot sends CALL/PUT + expiry + confidence + chart and stops. You place the trade on Pocket Option after checking stake & payout. No password in Telegram, no hidden auto-trading.

---

## ✨ What you get

**Telegram bot** (aiogram 3)
- Registration flow via partner link → postback verification (`trader_id` + `click_id`)
- Tiered quota: Preview 3, Starter 15/d, Pro 25/d, Elite 50/d, VIP∞ unlimited (referral + deposit tracking)
- Asset picker (45: majors, OTC 24/7, crypto, gold/oil) + expiry 30s–15m
- 4-stage scanning UX, chart PNGs (BUY green / SELL red), cooldown 5s, news shield ±12min
- `/start` `/profile` `/settings` `/assets` `/scan` `/status` `/watch` + admin `/broadcast` `/grant_vip` `/add` `/stats`

**Dual-regime engine** (`engine/`)
- Pure NumPy/Pandas — no TA-Lib, anti-repaint (closed candles only)
- Indicators: EMA 9/20/21/50, Wilder RSI 14 + divergences, Stoch, ADX 14, ATR, Bollinger + %B/Bandwidth, Keltner squeeze, Session VWAP, engulfing/hammer patterns
- **TREND** (ADX≥20): oscillators = momentum confirmation. **RANGE** (ADX<20): mean-reversion + BB/Stoch/VWAP
- `confidence = 100*(0.7*agreement + 0.3*min(ADX/40,1))` × session & day-of-week calibration
- Session killzones (London/NY/Asian) + Day-of-Week bias (Mon Hunt, Midweek Peak, Fri Reversal, Weekend Crypto)
- Volatility-adaptive expiry (ATR + bandwidth → 1m/3m/5m)

**Postback server** (FastAPI)
- `GET/POST /webhook/pocket` & `/api/postback/pocket-option` — Pocket Option Partners `event=reg|ftd|dep` with `trader_id={trader_id}&click_id={click_id}&sumdep={sumdep}&country={country}&secret=SECRET`
- Constant-time secret, auto tier upgrades, referral rewards
- `GET /health`

**Web dashboard** (Next.js 14 + Tailwind + Framer Motion)
- Landing: hero, how-it-works, engine cards, tiers, FAQ — dark trading aesthetic (AI Trade Forge style)
- Preview dashboard + `/api/signal?asset=EUR/USD` demo endpoint
- Deploy to Vercel in 1 click

---

## 🚀 Quick start

```bash
git clone https://github.com/Eliahmadz-ctrl/Trading-app.git
cd Trading-app
cp .env.example .env   # set BOT_TOKEN, ADMIN_IDS, REFERRAL_BASE_URL, POSTBACK_SECRET

python -m venv .venv && source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python main.py         # bot + FastAPI postback + notifier (postback on :8080)

# Web (separate terminal)
cd web && npm install && npm run dev   # http://localhost:3000
```

### Stub mode (no keys needed)
`ANALYZER_BACKEND=stub` (default) — synthetic candles, full pipeline testable offline. No Pocket Option creds.

### Live mode
1. Get `POCKET_OPTION_SSID` (browser cookie `ssid`, see below) → `ANALYZER_BACKEND=pocketlive`
2. Optional: `OPENAI_API_KEY` + `CHARTIMG_API_KEY` + `OANDA_API_TOKEN` for AI vision & TradingView charts
3. Set `DATABASE_URL=postgresql+asyncpg://...` (Supabase) for persistence

### Pocket Option SSID (live)
1. Log in to Pocket Option web, open DevTools → Application → Cookies → `ssid` → copy value
2. Paste into `.env` as `POCKET_OPTION_SSID="42[...]\""` (keep quotes)
3. ⚠️ Unofficial API — against ToS, may break. Always test on DEMO first.

### Postback URLs (Pocket Option Partners)
Behind HTTPS (Caddy/Nginx → :8080):
```
Registration: https://your-domain.com/webhook/pocket?event=reg&trader_id={trader_id}&click_id={click_id}&country={country}&secret=YOUR_SECRET
First deposit: https://your-domain.com/webhook/pocket?event=ftd&trader_id={trader_id}&sumdep={sumdep}&click_id={click_id}&secret=YOUR_SECRET
Repeat deposit: https://your-domain.com/webhook/pocket?event=dep&trader_id={trader_id}&sumdep={sumdep}&click_id={click_id}&secret=YOUR_SECRET
```
Both `/webhook/pocket` and `/api/postback/pocket-option` work, GET or POST.

---

## 🔧 Env

| Var | Purpose |
|-----|---------|
| `BOT_TOKEN` | From @BotFather |
| `SUPPORT_USERNAME` | Shown to users |
| `ADMIN_IDS` | Comma IDs for `/broadcast` `/grant_vip` |
| `REFERRAL_BASE_URL` | Pocket Partners click URL |
| `POSTBACK_SECRET` | Must match postback `secret=` |
| `ANALYZER_BACKEND` | `stub` \| `pocketlive` |
| `DATABASE_URL` | SQLite or `postgresql+asyncpg://` (Supabase) |
| `NEXT_PUBLIC_BOT_URL` | Telegram bot link for web CTA |

Full list in `.env.example`.

---

## 📦 Deploy

**Vercel** (web): import repo, root `web/`, set `NEXT_PUBLIC_BOT_URL`. `vercel.json` included.

**Bot/postback**: Render, Fly, Railway, or VPS:
```bash
docker compose up -d --build
# or
pip install -r requirements.txt && python main.py
```
Set env, expose 8080 via HTTPS reverse proxy for postbacks.

**Supabase**: create project → copy `DATABASE_URL` → set in bot env → migrations auto on `init_db()`.

---

## 🛡️ Risk & honesty

- Break-even win rate = `1 / (1 + payout)`. At 80% payout, break-even ≈ 55.6%. A historical win rate without payout is an unfinished sentence.
- No martingale by default. Position size, daily loss cap & kill switch are **your** job.
- Synthetic OTC series ≠ real FX — history the AI matches is the synthetic series.
- Binary options are high-risk & restricted in some regions. This is an engineering demo, not financial advice.

---

## 📂 Structure

```
Trading-app/
├── main.py                # unified bot+postback+notifier
├── bot/                   # aiogram handlers, keyboards, texts, postback FastAPI
├── engine/                # indicators, confluence, session_manager, news_filter, chart_generator, data_provider
├── database/              # SQLAlchemy models, crud, tiers/quotas
├── web/                   # Next.js landing + dashboard
├── .env.example
├── requirements.txt
├── docker-compose.yml
└── vercel.json
```

---

## 📄 License

MIT — use at your own risk. Not affiliated with Pocket Option.
