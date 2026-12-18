# Setup Guide — AI Trade Forge (Pocket Option)

## 1) Create Telegram Bot
1. Talk to [@BotFather](https://t.me/BotFather) → `/newbot` → name `AI Trade Forge` → username `your_bot`
2. Copy `BOT_TOKEN`, set in `.env`
3. Set bot description: paste from `bot/texts.py` WELCOME, set commands via `/setcommands`:
```
start - Launch bot & register
profile - Your tier & quota
settings - Assets, expiry, confidence
assets - Browse assets
scan - Scan for signal now
status - Session & news shield
broadcast - Admin: announce (admins only)
```

## 2) Pocket Option Partners
1. Sign up at `pocket-option.partners` → get referral link
2. In `.env` set `REFERRAL_BASE_URL` to your link
3. In Partners panel → Postback URLs → paste 3 lines (replace domain & secret):
```
https://YOUR-DOMAIN.com/webhook/pocket?event=reg&trader_id={trader_id}&click_id={click_id}&country={country}&secret=YOUR_POSTBACK_SECRET
https://YOUR-DOMAIN.com/webhook/pocket?event=ftd&trader_id={trader_id}&sumdep={sumdep}&click_id={click_id}&secret=YOUR_POSTBACK_SECRET
https://YOUR-DOMAIN.com/webhook/pocket?event=dep&trader_id={trader_id}&sumdep={sumdep}&click_id={click_id}&secret=YOUR_POSTBACK_SECRET
```
4. Test: register via your link with `click_id=YOUR_TELEGRAM_ID`, then check `/profile` — should show Registered.

## 3) Run Locally

### Bot + Postback (Python)
```bash
cp .env.example .env
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python main.py
# visit http://localhost:8080/health
```

### Web Landing (Next.js)
```bash
cd web
npm install
npm run dev
# http://localhost:3000
```

## 4) Deploy

- **Bot**: Railway / Render / Fly .io — deploy `main.py` with env `BOT_TOKEN`, `POSTBACK_SECRET`, `DATABASE_URL` (Supabase Postgres). Expose 8080 via Caddy/NGINX for HTTPS postbacks.
- **Web**: Vercel — import repo, Framework: Next.js, Root Directory: `web`, add `NEXT_PUBLIC_BOT_URL`.

## 5) Supabase
1. Create Supabase project → Settings → Database → Connection string (asyncpg)
2. Set `DATABASE_URL=postgresql+asyncpg://postgres:...@db.supabase.co:5432/postgres`
3. Restart bot — tables auto-create via `init_db()`.

## 6) Admin
In `.env` set `ADMIN_IDS=123456789` (your Telegram ID from @userinfobot). Then in bot:
- `/add 987654321` — manually verify a user
- `/grant_vip 987654321` — unlimited
- `/broadcast Hello VIP!` — announce
- `/stats` — user counts

## Troubleshooting
- **Not verified**: ensure `click_id` in referral link equals Telegram ID, and user set Trader ID in bot.
- **No signals**: lower `min_confidence` in Settings, try OTC assets.
- **Postback 403**: secret mismatch — compare `POSTBACK_SECRET` vs URL `secret=` param (constant-time check).
- **Quota stuck**: resets at 00:00 UTC daily; Preview 3 is total cap.
