from aiogram import Router, F
from aiogram.types import Message, CallbackQuery
from aiogram.filters import CommandStart, Command
from aiogram.fsm.context import FSMContext
from aiogram.fsm.state import StatesGroup, State
from sqlalchemy.ext.asyncio import AsyncSession
from database.db import SessionLocal
from database.crud import get_or_create_user, get_user, add_referral
from bot.keyboards import main_menu, registration_kb, verify_kb, referral_kb, profile_kb, settings_kb, asset_kb, expiry_kb
from bot.texts import WELCOME, REG_GUIDE, REFERRAL_TMPL, PROFILE_TMPL, SETTINGS_TMPL, QUOTA_HIT
from bot.config import SUPPORT_USERNAME, PO_REFERRAL_CODE, MIN_DEPOSIT_USD, ADMIN_IDS, BOT_USERNAME, TIER_LABELS
from engine.data_provider import ASSET_UNIVERSE

router = Router()

class EnterTraderId(StatesGroup):
    waiting = State()

@router.message(CommandStart())
async def cmd_start(msg: Message, state: FSMContext):
    args = msg.text.split(maxsplit=1)
    referred_by = None
    if len(args) > 1 and args[1].startswith("ref_"):
        try:
            referred_by = int(args[1].replace("ref_", "").strip())
            if referred_by == msg.from_user.id:
                referred_by = None
        except: pass

    async with SessionLocal() as db:
        user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name, referred_by)
        # handle referral increment
        if referred_by and user.referred_by == referred_by:
            # count once per new user creation; if already existing, don't double count
            # For existing users, referral already set; we still ensure referrer count
            pass
        # If this is a referral activation, increment referrer
        if referred_by:
            # Prevent double counting if user already existed: check if they were just created
            # Simple: if referrals_count of referrer doesn't include this id yet, we increment
            # For now increment each time a new user starts via ref (idempotent via check)
            # fetch ref user
            from database.crud import get_user as gu
            ref_user = await gu(db, referred_by)
            if ref_user and ref_user.id != msg.from_user.id:
                # naive increment, in production track referral mapping table
                if user.created_at and (user.referred_by == referred_by):
                    # increment only once - we can abuse referrals_count as is
                    # but avoid infinite increment on repeated /start: only if not already counted
                    # We'll store count by increment if user was newly created in this call
                    # Since get_or_create creates only once, we can increment when user was just created (signals_used_total==0 and referrals_count==0 path)
                    # Simpler: increment now, but guard by checking if user created_at is very recent (within 5 sec)
                    from datetime import datetime, timezone
                    if (datetime.now(timezone.utc) - user.created_at).total_seconds() < 5:
                        await add_referral(db, referred_by, user)
                        await msg.answer(f"🎉 Joined via referral! Your referrer has been credited. Welcome!")

        tier_label = TIER_LABELS.get(user.tier, "Preview")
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
        from database.crud import tier_daily_limit
        limit = tier_daily_limit(user.tier)
        text = PROFILE_TMPL.format(
            uid=user.id, tier_name=user.tier_name, limit_label=TIER_LABELS.get(user.tier, ""),
            today=user.signals_used_today, limit=limit, total=user.signals_used_total,
            reg="✅" if user.is_registered else "❌", dep="✅" if user.has_deposit else "❌",
            amount=f"${user.deposit_amount:.0f}" if user.deposit_amount else "—",
            trader_id=user.trader_id or "—", refs=user.referrals_count, dep_refs=user.referrals_deposit_count,
            assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence,
            alerts="ON" if user.alerts_enabled else "OFF"
        )
        await msg.answer(text, reply_markup=profile_kb(), parse_mode="HTML")

@router.message(Command("referral"))
async def cmd_ref(msg: Message):
    async with SessionLocal() as db:
        user = await get_user(db, msg.from_user.id)
        if not user:
            user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        link = f"https://t.me/{BOT_USERNAME}?start=ref_{msg.from_user.id}"
        text = REFERRAL_TMPL.format(link=link, count=user.referrals_count, dep_count=user.referrals_deposit_count)
        await msg.answer(text, reply_markup=referral_kb(BOT_USERNAME, msg.from_user.id), parse_mode="HTML")

@router.callback_query(F.data == "profile")
async def cb_profile(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        if not user:
            user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        from database.crud import tier_daily_limit
        limit = tier_daily_limit(user.tier)
        text = PROFILE_TMPL.format(
            uid=user.id, tier_name=user.tier_name, limit_label=TIER_LABELS.get(user.tier, ""),
            today=user.signals_used_today, limit=limit, total=user.signals_used_total,
            reg="✅" if user.is_registered else "❌", dep="✅" if user.has_deposit else "❌",
            amount=f"${user.deposit_amount:.0f}" if user.deposit_amount else "—",
            trader_id=user.trader_id or "—", refs=user.referrals_count, dep_refs=user.referrals_deposit_count,
            assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence,
            alerts="ON" if user.alerts_enabled else "OFF"
        )
        await c.message.edit_text(text, reply_markup=profile_kb(), parse_mode="HTML")
        await c.answer()

@router.callback_query(F.data == "referral")
async def cb_referral(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        if not user:
            user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        link = f"https://t.me/{BOT_USERNAME}?start=ref_{c.from_user.id}"
        text = REFERRAL_TMPL.format(link=link, count=user.referrals_count, dep_count=user.referrals_deposit_count)
        await c.message.edit_text(text, reply_markup=referral_kb(BOT_USERNAME, c.from_user.id), parse_mode="HTML")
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
    # refresh settings
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        text = SETTINGS_TMPL.format(assets=user.preferred_assets, expiry=user.preferred_expiry, conf=user.min_confidence, alerts="ON" if user.alerts_enabled else "OFF")
        await c.message.edit_text(text, reply_markup=settings_kb(user.min_confidence), parse_mode="HTML")

@router.callback_query(F.data.startswith("asset:"))
async def cb_asset_pick(c: CallbackQuery):
    asset = c.data.split(":", 1)[1]
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        # store single preferred for quick signal, keep list as well
        user.preferred_assets = asset
        await db.commit()
    await c.answer(f"Asset set to {asset}", show_alert=True)
    # trigger signal generation via signals router handler (import)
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

# Registration flow
@router.callback_query(F.data == "check_reg")
async def cb_check_reg(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        if user.is_registered:
            await c.answer("✅ Verified — you are registered!", show_alert=True)
            await c.message.edit_text(f"✅ <b>Verified</b>\nTier: <b>{user.tier_name}</b> • {TIER_LABELS.get(user.tier,'')}\nYou have <b>{user.signals_used_today}</b> signals today. Tap <b>Get Signal</b>.", reply_markup=main_menu(), parse_mode="HTML")
        else:
            await c.message.edit_text(f"🔎 Checking...\nNot verified yet for ID <code>{c.from_user.id}</code>.\n\n" + f"How to fix:\n• Use the partner link (click_id={c.from_user.id})\n• Enter your Pocket Option Trader ID via <b>Enter Trader ID</b>\n• Wait 2-3 min for postback\n\nSupport: @{SUPPORT_USERNAME}", reply_markup=verify_kb(), parse_mode="HTML")
            await c.answer("Not verified yet — follow steps", show_alert=False)

@router.callback_query(F.data == "check_deposit")
async def cb_check_deposit(c: CallbackQuery):
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        if not user:
            user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        if user.has_deposit:
            await c.answer(f"✅ Deposit verified ${user.deposit_amount:.0f} — upgraded to {user.tier_name}", show_alert=True)
            await c.message.edit_text("✅ <b>Deposit verified!</b> Upgraded to <b>Pro/Elite</b>. Enjoy higher daily quota.", reply_markup=main_menu(), parse_mode="HTML")
        else:
            await c.message.edit_text(f"💳 No deposit yet for Trader ID <code>{user.trader_id or '—'}</code>\nMin: ${MIN_DEPOSIT_USD:.0f}\n\nAfter you deposit via the account registered through the partner link, tap Re-check. It auto-upgrades.", reply_markup=verify_kb(), parse_mode="HTML")
            await c.answer("No deposit found yet")

@router.callback_query(F.data == "enter_trader_id")
async def cb_enter_trader(c: CallbackQuery, state: FSMContext):
    await state.set_state(EnterTraderId.waiting)
    await c.message.answer("🆔 Send your <b>Pocket Option Trader ID</b> (7-8 digits).\nFind it: Pocket Option → Profile → ID\n\n<i>We never ask for password.</i>", parse_mode="HTML")
    await c.answer()

@router.message(EnterTraderId.waiting)
async def msg_trader_id(msg: Message, state: FSMContext):
    trader_id = msg.text.strip()
    # basic validation
    if not trader_id.isdigit() or not (6 <= len(trader_id) <= 10):
        await msg.answer("❌ Invalid format. Send 7-8 digit Trader ID, e.g., <code>12345678</code>", parse_mode="HTML")
        return
    async with SessionLocal() as db:
        user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        user.trader_id = trader_id
        user.click_id = str(msg.from_user.id)
        await db.commit()
        await msg.answer(f"✅ Trader ID saved: <code>{trader_id}</code>\nChecking registration... If you used the partner link, you’ll be upgraded within seconds. Tap Re-check if not.", reply_markup=verify_kb(), parse_mode="HTML")
    await state.clear()

# Admin helpers: /add <id>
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
        if user.tier < 1:
            user.tier = 1
            user.tier_name = "Starter"
        await db.commit()
        await msg.answer(f"✅ Added {tid} as registered (Starter)")
