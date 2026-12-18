from aiogram import Router, F
from aiogram.types import Message
from aiogram.filters import Command
from database.db import SessionLocal
from sqlalchemy import select
from database.models import User
from bot.config import ADMIN_IDS
import os

router = Router()

@router.message(Command("broadcast"))
async def cmd_broadcast(msg: Message):
    if msg.from_user.id not in ADMIN_IDS:
        await msg.answer("⛔ Admin only")
        return
    # format: /broadcast message text
    text = msg.text.partition(" ")[2]
    if not text:
        await msg.answer("Usage: /broadcast <message>\nWill send to all users.")
        return
    async with SessionLocal() as db:
        res = await db.execute(select(User.id))
        ids = [r[0] for r in res.all()]
    await msg.answer(f"📢 Broadcasting to {len(ids)} users...")
    sent = 0
    for uid in ids:
        try:
            await msg.bot.send_message(uid, f"📢 <b>Announcement</b>\n\n{text}", parse_mode="HTML")
            sent += 1
        except: pass
    await msg.answer(f"✅ Sent to {sent}/{len(ids)}")

@router.message(Command("stats"))
async def cmd_stats(msg: Message):
    if msg.from_user.id not in ADMIN_IDS:
        return
    async with SessionLocal() as db:
        from sqlalchemy import func
        res = await db.execute(select(func.count(User.id)))
        total = res.scalar()
        res2 = await db.execute(select(func.count(User.id)).where(User.is_registered == True))
        reg = res2.scalar()
        res3 = await db.execute(select(func.count(User.id)).where(User.has_deposit == True))
        dep = res3.scalar()
    await msg.answer(f"📊 Users: {total}\nRegistered: {reg}\nDeposited: {dep}\nBackend: {os.getenv('ANALYZER_BACKEND','stub')}")

@router.message(Command("grant_vip"))
async def cmd_grant(msg: Message):
    if msg.from_user.id not in ADMIN_IDS:
        return
    parts = msg.text.split()
    if len(parts) < 2:
        await msg.answer("Usage: /grant_vip <telegram_id>")
        return
    try:
        tid = int(parts[1])
    except:
        await msg.answer("Invalid ID")
        return
    async with SessionLocal() as db:
        from database.crud import get_or_create_user
        user = await get_or_create_user(db, tid, None, None)
        user.tier = 4
        user.tier_name = "VIP∞"
        await db.commit()
        await msg.answer(f"✅ Granted VIP∞ to {tid}")
        try:
            await msg.bot.send_message(tid, "🎉 You’ve been upgraded to <b>VIP∞ — Unlimited signals!</b> Enjoy!", parse_mode="HTML")
        except: pass
