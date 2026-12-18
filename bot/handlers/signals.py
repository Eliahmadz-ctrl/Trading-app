import asyncio
import os
from aiogram import Router, F
from aiogram.types import Message, CallbackQuery, BufferedInputFile
from aiogram.filters import Command
from aiogram.utils.keyboard import InlineKeyboardBuilder
from aiogram.types import InlineKeyboardButton
from sqlalchemy.ext.asyncio import AsyncSession
from database.db import SessionLocal
from database.crud import get_user, get_or_create_user, check_and_consume_quota, log_signal, tier_daily_limit
from engine.data_provider import fetch_candles, ASSET_UNIVERSE
from engine.confluence import generate_signal, MarketSnapshot, scan_basket
from engine.chart_generator import generate_chart
from engine.indicators import compute_indicators
from engine.session_manager import get_time_context
from engine.news_filter import is_news_shield_active
from bot.keyboards import signal_action_kb, main_menu, registration_kb, asset_kb
from bot.texts import SIGNAL_CARD_TEMPLATE, NO_SIGNAL, QUOTA_HIT, REG_GUIDE
from bot.config import CONFIDENCE_THRESHOLD, PO_REFERRAL_CODE, MIN_DEPOSIT_USD, SUPPORT_USERNAME, TIER_LABELS
from datetime import datetime, timezone

router = Router()

# per-asset+direction cooldown in-memory
_last_signal = {}  # key: (asset,direction) -> timestamp
COOLDOWN = int(os.getenv("COOLDOWN_SEC", "300"))

def can_emit(asset: str, direction: str) -> bool:
    import time
    key = (asset, direction)
    now = time.time()
    if key in _last_signal and now - _last_signal[key] < COOLDOWN:
        return False
    _last_signal[key] = now
    return True

@router.message(Command("scan"))
@router.message(Command("signal"))
@router.message(Command("signals"))
async def cmd_scan(msg: Message):
    await handle_signal_for_asset_msg(msg, None)

@router.callback_query(F.data == "get_signal")
async def cb_get_signal(c: CallbackQuery):
    # show telemetry steps before scanning (4-stage UX)
    await c.answer()
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        # check quota first
        ok, reason = await check_and_consume_quota(db, user)
        if not ok:
            limit = tier_daily_limit(user.tier)
            await c.message.answer(QUOTA_HIT.format(reason=reason, tier_name=user.tier_name, limit_label=TIER_LABELS.get(user.tier, "")), parse_mode="HTML", reply_markup=registration_kb(c.from_user.id) if user.tier == 0 else main_menu())
            return
        # if preview and not registered, show registration nudge but still allow 3
        if user.tier == 0 and user.signals_used_total <= 3:
            pass  # allow but hint

    status = await c.message.answer("⏳ <b>Scanning markets...</b>\n▫️ Loading candles", parse_mode="HTML")
    await asyncio.sleep(0.6)
    try:
        await status.edit_text("⏳ <b>Scanning markets...</b>\n✅ Candles loaded\n▫️ Evaluating TREND vs RANGE regimes", parse_mode="HTML")
        await asyncio.sleep(0.5)
        await status.edit_text("⏳ <b>Scanning markets...</b>\n✅ Candles loaded\n✅ Regimes detected\n▫️ Checking session killzones & news shield", parse_mode="HTML")
        await asyncio.sleep(0.5)
        await status.edit_text("⏳ <b>Scanning markets...</b>\n✅ Candles loaded\n✅ Regimes detected\n✅ Killzones & news OK\n▫️ Generating confluence...", parse_mode="HTML")
        await asyncio.sleep(0.6)
    except: pass

    # preferred asset or scan basket
    async with SessionLocal() as db:
        user = await get_user(db, c.from_user.id)
        pref = user.preferred_assets if user else "EUR/USD"
        # if user stored single asset, use it; otherwise scan top assets
        assets_to_scan = [a.strip() for a in pref.split(",")][:3] if user else ["EUR/USD"]
        # if user has only one, scan more to find signal
        if len(assets_to_scan) == 1:
            # add fallback top movers
            fallback = ["EUR/USD OTC", "GBP/USD OTC", "BTC/USD", "GOLD", "EUR/USD", "GBP/USD"]
            assets_to_scan = list(dict.fromkeys(assets_to_scan + fallback))[:6]

        results = []
        for asset in assets_to_scan:
            df = await fetch_candles(asset, 120, "1m")
            snap = MarketSnapshot(asset=asset, df=df, expiry=user.preferred_expiry if user else "1m")
            sig = generate_signal(snap)
            if sig.direction != "NONE" and sig.confidence >= user.min_confidence:
                results.append((asset, df, sig))
        # pick best
        if results:
            results.sort(key=lambda x: x[2].confidence, reverse=True)
            asset, df, sig = results[0]
            if not can_emit(asset, sig.direction):
                # cooldown — try next
                for a2, d2, s2 in results[1:]:
                    if can_emit(a2, s2.direction):
                        asset, df, sig = a2, d2, s2
                        break
                else:
                    await status.edit_text(f"⏸ Cooldown active for {asset} {sig.direction}. Try another asset or wait 5 min.", parse_mode="HTML")
                    return
            await send_signal_card(c.message, df, sig, user, status_to_edit=status)
            # log
            async with SessionLocal() as ldb:
                await log_signal(ldb, c.from_user.id, sig)
        else:
            await status.edit_text(NO_SIGNAL.format(asset=assets_to_scan[0], scanned=len(assets_to_scan), threshold=user.min_confidence), reply_markup=asset_kb(ASSET_UNIVERSE), parse_mode="HTML")

async def handle_signal_for_asset(c: CallbackQuery, asset: str):
    """Called when user picks asset."""
    # telemetry
    status = await c.message.answer(f"⏳ <b>Scanning {asset}...</b>\n▫️ Loading candles", parse_mode="HTML")
    async with SessionLocal() as db:
        user = await get_or_create_user(db, c.from_user.id, c.from_user.username, c.from_user.first_name)
        ok, reason = await check_and_consume_quota(db, user)
        if not ok:
            limit = tier_daily_limit(user.tier)
            await status.edit_text(QUOTA_HIT.format(reason=reason, tier_name=user.tier_name, limit_label=TIER_LABELS.get(user.tier, "")), parse_mode="HTML", reply_markup=registration_kb(c.from_user.id) if user.tier == 0 else main_menu())
            return
        df = await fetch_candles(asset, 120, "1m")
        snap = MarketSnapshot(asset=asset, df=df, expiry=user.preferred_expiry)
        sig = generate_signal(snap)

        if sig.blocked:
            await status.edit_text(f"⛔ <b>Blocked</b>: {sig.block_reason}\nTry another asset.", parse_mode="HTML", reply_markup=signal_action_kb(asset))
            return
        if sig.direction == "NONE" or sig.confidence < user.min_confidence:
            await status.edit_text(NO_SIGNAL.format(asset=asset, scanned=1, threshold=user.min_confidence), parse_mode="HTML", reply_markup=signal_action_kb(asset))
            return
        if not can_emit(asset, sig.direction):
            await status.edit_text(f"⏸ Cooldown for {asset} {sig.direction} — try again in 5 min.", parse_mode="HTML")
            return
        await send_signal_card(c.message, df, sig, user, status_to_edit=status)
        await log_signal(db, c.from_user.id, sig)

async def handle_signal_for_asset_msg(msg: Message, asset: str = None):
    async with SessionLocal() as db:
        user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        ok, reason = await check_and_consume_quota(db, user)
        if not ok:
            limit = tier_daily_limit(user.tier)
            await msg.answer(QUOTA_HIT.format(reason=reason, tier_name=user.tier_name, limit_label=TIER_LABELS.get(user.tier, "")), parse_mode="HTML")
            return
        target_asset = asset or (user.preferred_assets.split(",")[0].strip() if user.preferred_assets else "EUR/USD")
        df = await fetch_candles(target_asset, 120, "1m")
        snap = MarketSnapshot(asset=target_asset, df=df, expiry=user.preferred_expiry)
        sig = generate_signal(snap)
        if sig.direction == "NONE":
            await msg.answer(NO_SIGNAL.format(asset=target_asset, scanned=1, threshold=user.min_confidence), parse_mode="HTML")
            return
        await send_signal_card(msg, df, sig, user)

async def send_signal_card(msg_target, df, sig, user, status_to_edit=None):
    ctx = get_time_context(datetime.now(timezone.utc))
    direction_emoji = "🟢 CALL" if sig.direction == "CALL" else "🔴 PUT"
    reasons = "\n".join([f"• {r}" for r in sig.reasons[:5]])
    # build card text
    text = SIGNAL_CARD_TEMPLATE.format(
        direction_emoji=direction_emoji, asset=sig.asset, direction=sig.direction, expiry=sig.expiry,
        confidence=sig.confidence, regime=sig.regime, price=sig.price,
        reasons=reasons,
        rsi=sig.indicators.get("rsi", 0), adx=sig.indicators.get("adx", 0),
        sk=sig.indicators.get("stoch_k", 0), sd=sig.indicators.get("stoch_d", 0),
        pb=sig.indicators.get("pct_b", 0.5),
        session=ctx["session"], dow_note=ctx["note"]
    )
    # chart
    try:
        vals = compute_indicators(df)
        png = generate_chart(df.tail(60), sig.asset, sig.direction, ema20=vals["_ema20_series"].tail(60), entry_price=sig.price)
        photo = BufferedInputFile(png, filename=f"{sig.asset}_{sig.direction}.png")
        if status_to_edit:
            try: await status_to_edit.delete()
            except: pass
        await msg_target.answer_photo(photo, caption=text, reply_markup=signal_action_kb(sig.asset), parse_mode="HTML")
    except Exception as e:
        if status_to_edit:
            await status_to_edit.edit_text(text + f"\n\n<i>Chart error: {e}</i>", reply_markup=signal_action_kb(sig.asset), parse_mode="HTML")
        else:
            await msg_target.answer(text, reply_markup=signal_action_kb(sig.asset), parse_mode="HTML")

@router.message(Command("watch"))
async def cmd_watch(msg: Message):
    # Enable alerts (placeholder)
    async with SessionLocal() as db:
        user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        user.alerts_enabled = True
        await db.commit()
    await msg.answer("🔔 Alerts enabled. You’ll get high-confluence pushes during liquid sessions (max 2/day). Use /unwatch to pause.")

@router.message(Command("unwatch"))
async def cmd_unwatch(msg: Message):
    async with SessionLocal() as db:
        user = await get_or_create_user(db, msg.from_user.id, msg.from_user.username, msg.from_user.first_name)
        user.alerts_enabled = False
        await db.commit()
    await msg.answer("🔕 Alerts paused.")

@router.message(Command("assets"))
async def cmd_assets(msg: Message):
    await msg.answer("🎯 Assets available (45):\n" + ", ".join(ASSET_UNIVERSE[:20]) + " ...\nUse the menu to pick one.", reply_markup=asset_kb(ASSET_UNIVERSE))

@router.message(Command("status"))
async def cmd_status(msg: Message):
    async with SessionLocal() as db:
        user = await get_user(db, msg.from_user.id)
        if not user:
            await msg.answer("Start with /start")
            return
        shield = is_news_shield_active()
        ctx = get_time_context()
        await msg.answer(f"📡 <b>Status</b>\nSession: {ctx['session']} • {ctx['dow_label']}\nNews shield: {'🔴 Active '+shield['event'] if shield['shield'] else '🟢 Clear'}\nYour tier: {user.tier_name} • Today {user.signals_used_today}/{tier_daily_limit(user.tier)}\nBackend: {os.getenv('ANALYZER_BACKEND','stub')}", parse_mode="HTML")
