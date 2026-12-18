# Setup Guide — AI Trade Forge (Pocket Option) — Open Access

## 1) Create Telegram Bot
1. Talk to [@BotFather](https://t.me/BotFather) → `/newbot` → name `AI Trade Forge` → username `your_bot`
2. Copy `BOT_TOKEN`, set in `.env` (only required var)
3. Set bot description: paste from `bot/texts.py` WELCOME, set commands via `/setcommands`:
```
start - Launch bot & get signals instantly
profile - Your stats
settings - Assets, expiry, confidence
assets - Browse assets
scan - Scan for signal now
status - Session & news shield
```

No referral link, no Trader ID, no verification — open access.

## 2) Run Locally

### Bot (Python)
```bash
cp .env.example .env   # set BOT_TOKEN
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

## 3) Deploy

- **Bot**: Railway / Render / Fly — deploy `main.py` with env `BOT_TOKEN`, `DATABASE_URL` (Supabase Postgres optional). Expose 8080 if you want healthcheck.
- **Web**: Vercel — import repo, Framework: Next.js, Root Directory: `web`, add `NEXT_PUBLIC_BOT_URL`.

## 4) Supabase (optional)
1. Create Supabase project → Settings → Database → Connection string (asyncpg)
2. Set `DATABASE_URL=postgresql+asyncpg://postgres:...@db.supabase.co:5432/postgres`
3. Restart bot — tables auto-create via `init_db()`. Or use default SQLite.

## 5) Admin
In `.env` set `ADMIN_IDS=123456789` (your Telegram ID from @userinfobot). Then in bot:
- `/broadcast Hello!` — announce to all users
- `/stats` — user counts

## Troubleshooting
- **No signals**: lower `min_confidence` in Settings, try OTC assets.
- **Quota**: none — unlimited for everyone.
