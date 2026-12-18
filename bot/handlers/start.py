from aiogram import Router, F
from aiogram.types import Message, CallbackQuery
from aiogram.filters import CommandStart, Command
from aiogram.fsm.context import FSMContext
from sqlalchemy.ext.asyncio import AsyncSession
from database.db import SessionLocal
from database.crud import get_or_create_user, get_user
from bot.keyboards import main_menu, profile_kb, settings_kb, asset_kb, expiry_kb
from bot.texts import WELCOME, PROFILE_TMPL, SETTINGS_TMPL
from bot.config import ADMIN_IDS, TIER_LABELS
from engine.data_provider import ASSET_UNIVERSE

router = Router()

@router.message(CommandStart())
async def cmd_start(msg: Message, state: FSMContext):
    async with SessionLocal() as db:
        user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        # ensure open-access tier
        if user.tier != 0 or user.tier_name != "Open Access":
            user.tier = 0
            user.tier_name = "Open Access"
            await db.commit()
    await msg.answer(WELCOME, reply_markup=main_menu(), parse_mode="HTML")

@router.message(Command("help"))
async def cmd_help(msg: Message):
    await msg.answer(WELCOME, reply_markup=main_menu(), parse_mode="HTML")

@router.message(Command("profile"))
async def cmd_profile(msg: Message):
    async with SessionLocal() as db:
        user = await get_user(db, msg.from_user.id)
        if not user:
            user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        text = PROFILE_TMPL.format(
            uid=user.id,
            today=user.signals_used_today, total=user.signals_used_total,
            assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence,
            alerts="ON" if user.alerts_enabled else "OFF"
        )
        await msg.answer(text, reply_markup=profile_kb(), parse_mode="HTML")

@router.callback_query(F.data == "profile")
async def cb_profile(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        if not user:
            user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        text = PROFILE_TMPL.format(
            uid=user.id,
            today=user.signals_used_today, total=user.signals_used_total,
            assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence,
            alerts="ON" if user.alerts_enabled else "OFF"
        )
        await c.message.edit_text(text, reply_markup=profile_kb(), parse_mode="HTML")
        await c.answer()

@router.callback_query(F.data == "settings")
async def cb_settings(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        if not user:
            user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        text = SETTINGS_TMPL.format(assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence, alerts="ON" if user.alerts_enabled else "OFF")
        await c.message.edit_text(text, reply_markup=settings_kb(user.min_confidence), parse_mode="HTML")
        await c.answer()

@router.callback_query(F.data == "back_main")
async def cb_back(c: CallbackQuery):
    await c.message.edit_text(WELCOME, reply_markup=main_menu(), parse_mode="HTML")
    await c.answer()

@router.callback_query(F.data == "choose_asset")
async def cb_choose_asset(c: CallbackQuery):
    await c.message.edit_text("🎯 <b>Choose asset</b>\nPick an asset you trade. OTC works 24/7 — use them on weekends.", reply_markup=asset_kb(ASSET_UNIVERSE, 0), parse_mode="HTML")
    await c.answer()

@router.callback_query(F.data.startswith("assets_page:"))
async def cb_asset_page(c: CallbackQuery):
    page = int(c.data.split(":")[1])
    await c.message.edit_text("🎯 <b>Choose asset</b>", reply_markup=asset_kb(ASSET_UNIVERSE, page), parse_mode="HTML")
    await c.answer()

@router.callback_query(F.data == "choose_expiry")
async def cb_choose_expiry(c: CallbackQuery):
    await c.message.edit_text("⏱ <b>Choose expiry</b>\nSignal suggests optimal, you can override.", reply_markup=expiry_kb(), parse_mode="HTML")
    await c.answer()

@router.callback_query(F.data.startswith("expiry:"))
async def cb_expiry_set(c: CallbackQuery):
    expiry = c.data.split(":")[1]
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        user.preferred_expiry = expiry
        await db.commit()
    await c.answer(f"Expiry set to {expiry}", show_alert=True)
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        text = SETTINGS_TMPL.format(assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence, alerts="ON" if user.alerts_enabled else "OFF")
        await c.message.edit_text(text, reply_markup=settings_kb(user.min_confidence), parse_mode="HTML")

@router.callback_query(F.data.startswith("asset:"))
async def cb_asset_pick(c: CallbackQuery):
    asset = c.data.split(":", 1)[1]
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        user.preferred_assets = asset
        await db.commit()
    await c.answer(f"Asset set to {asset}", show_alert=True)
    from .signals import handle_signal_for_asset
    await handle_signal_for_asset(c, asset)

@router.callback_query(F.data.startswith("conf:"))
async def cb_conf(c: CallbackQuery):
    direction = c.data.split(":")[1]
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        if direction == "up":
            user.min_confidence = min(85, user.min_confidence + 2)
        else:
            user.min_confidence = max(55, user.min_confidence - 2)
        await db.commit()
        text = SETTINGS_TMPL.format(assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence, alerts="ON" if user.alerts_enabled else "OFF")
        await c.message.edit_text(text, reply_markup=settings_kb(user.min_confidence), parse_mode="HTML")
    await c.answer()

@router.callback_query(F.data == "toggle_alerts")
async def cb_toggle_alerts(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        user.alerts_enabled = not user.alerts_enabled
        await db.commit()
        text = SETTINGS_TMPL.format(assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence, alerts="ON" if user.alerts_enabled else "OFF")
        await c.message.edit_text(text, reply_markup=settings_kb(user.min_confidence), parse_mode="HTML")
    await c.answer("Alerts toggled")

@router.callback_query(F.data == "noop")
async def cb_noop(c: CallbackQuery):
    await c.answer()

# Admin helpers: /add <id> kept for manual tier override if needed, but all open now
@router.message(Command("add"))
async def cmd_add(msg: Message):
    if msg.from_user.id not in ADMIN_IDS:
        return
    parts = msg.text.split()
    if len(parts) < 2:
        await msg.answer("Usage: /add <telegram_id>")
        return
    try:
        tid = int(parts[1])
    except:
        await msg.answer("Invalid ID")
        return
    async with SessionLocal() as db:
        user = await get_or_create_user(db, tid, None, None)
        user.is_registered = True
        user.tier = 0
        user.tier_name = "Open Access"
        await db.commit()
        await msg.answer(f"✅ Confirmed {tid} as Open Access")
