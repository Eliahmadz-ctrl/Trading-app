import asyncio
import logging
import os
from aiogram import Bot, Dispatcher
from aiogram.enums import ParseMode
from aiogram.client.default import DefaultBotProperties
from dotenv import load_dotenv
load_dotenv()

from database.db import init_db
from bot.handlers import start, signals, admin
from bot.config import BOT_TOKEN

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger(__name__)

async def main():
    if not BOT_TOKEN or BOT_TOKEN == "your_bot_token_from_botfather":
        log.error("BOT_TOKEN not set! Set it in .env (get from @BotFather)")
        return

    await init_db()
    bot = Bot(token=BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    dp = Dispatcher()
    dp.include_router(start.router)
    dp.include_router(signals.router)
    dp.include_router(admin.router)

    # Background: postback server is run separately via main.py unified or uvicorn
    log.info("Starting AI Trade Forge bot (Pocket Option edition)...")
    await dp.start_polling(bot)

if __name__ == "__main__":
    asyncio.run(main())
