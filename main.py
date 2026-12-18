"""
Unified entry — runs bot + FastAPI postback + background retention notifier.
Matches original AI Trade Forge deployment: single python main.py
"""
import asyncio
import logging
import os
import threading
from dotenv import load_dotenv
load_dotenv()
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("unified")

async def run_all():
    from database.db import init_db
    await init_db()

    # Start FastAPI postback server in background thread
    port = int(os.getenv("POSTBACK_PORT", "8080"))
    def run_fastapi():
        import uvicorn
        from bot.services.postback import app
        uvicorn.run(app, host="0.0.0.0", port=port, log_level="info")
    t = threading.Thread(target=run_fastapi, daemon=True)
    t.start()
    log.info(f"Postback server on :{port}")

    # Start bot polling (main)
    from aiogram import Bot, Dispatcher
    from aiogram.enums import ParseMode
    from aiogram.client.default import DefaultBotProperties
    from bot.handlers import start, signals, admin
    from bot.config import BOT_TOKEN

    if not BOT_TOKEN or BOT_TOKEN.startswith("your_"):
        log.warning("BOT_TOKEN not set — running in DRY MODE (postback server only). Set BOT_TOKEN in .env to enable Telegram.")
        # keep postback alive
        while True:
            await asyncio.sleep(3600)
        return

    bot = Bot(token=BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    dp = Dispatcher()
    dp.include_router(start.router)
    dp.include_router(signals.router)
    dp.include_router(admin.router)

    # Retention notifier (every 15 min) — only if users have alerts_enabled
    async def notifier_loop():
        await asyncio.sleep(30)  # warmup
        while True:
            try:
                from engine.data_provider import fetch_candles, ASSET_UNIVERSE
                from engine.confluence import MarketSnapshot, generate_signal, scan_basket
                from database.db import SessionLocal
                from sqlalchemy import select
                from database.models import User
                from engine.session_manager import get_time_context
                from datetime import datetime, timezone

                ctx = get_time_context()
                # only during liquid sessions
                if ctx["session"] in ("LONDON", "NEW_YORK"):
                    # scan subset
                    basket = []
                    for asset in ASSET_UNIVERSE[:12]:
                        df = await fetch_candles(asset, 80, "1m")
                        basket.append(MarketSnapshot(asset=asset, df=df))
                    hits = scan_basket(basket, threshold=78)
                    if len(hits) >= 3:
                        # notify eligible users (throttled by bot, not here)
                        async with SessionLocal() as db:
                            res = await db.execute(select(User).where(User.alerts_enabled == True, User.is_registered == True))
                            users = res.scalars().all()
                            for u in users[:10]:  # cap to avoid spam
                                try:
                                    # direction-masked alert (don’t reveal direction in push)
                                    await bot.send_message(u.id, f"⚡ <b>Market pulse</b> — {len(hits)} pairs showing high confluence ({ctx['session']}).\nOpen the bot and tap <b>Get Signal</b> to view.", parse_mode="HTML")
                                except: pass
            except Exception as e:
                log.error(f"Notifier error: {e}")
            await asyncio.sleep(900)  # 15 min

    asyncio.create_task(notifier_loop())
    log.info("Bot polling started — AI Trade Forge Pocket Edition ready")
    await dp.start_polling(bot)

if __name__ == "__main__":
    asyncio.run(run_all())
