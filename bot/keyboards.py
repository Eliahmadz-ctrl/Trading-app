from aiogram.types import InlineKeyboardMarkup, InlineKeyboardButton
from aiogram.utils.keyboard import InlineKeyboardBuilder
import os
from .config import REFERRAL_BASE_URL, SUPPORT_USERNAME, REFERRAL_RU_URL

def main_menu():
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="📈 Get Signal", callback_data="get_signal"))
    b.row(InlineKeyboardButton(text="🎯 Choose Asset", callback_data="choose_asset"),
          InlineKeyboardButton(text="⏱ Expiry", callback_data="choose_expiry"))
    b.row(InlineKeyboardButton(text="👤 Profile", callback_data="profile"),
          InlineKeyboardButton(text="⚙️ Settings", callback_data="settings"))
    b.row(InlineKeyboardButton(text="🎁 Invite Friends", callback_data="referral"),
          InlineKeyboardButton(text="💬 Support", url=f"https://t.me/{SUPPORT_USERNAME}"))
    b.row(InlineKeyboardButton(text="🌐 Web Dashboard", url="https://your-vercel-url.vercel.app"))
    return b.as_markup()

def registration_kb(user_id: int):
    base = REFERRAL_BASE_URL
    # attach click_id = user_id for postback tracking
    sep = "&" if "?" in base else "?"
    url = f"{base}{sep}click_id={user_id}&sub_id={user_id}"
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="🔗 Step 1 — Register on Pocket Option", url=url))
    b.row(InlineKeyboardButton(text="✅ Step 2 — I Registered", callback_data="check_reg"))
    b.row(InlineKeyboardButton(text="💳 I Deposited", callback_data="check_deposit"))
    b.row(InlineKeyboardButton(text="🆘 Support", url=f"https://t.me/{SUPPORT_USERNAME}"))
    return b.as_markup()

def verify_kb():
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="🔄 Re-check Status", callback_data="check_reg"))
    b.row(InlineKeyboardButton(text="🆔 Enter Trader ID", callback_data="enter_trader_id"))
    b.row(InlineKeyboardButton(text="⬅️ Back", callback_data="back_main"))
    return b.as_markup()

def asset_kb(assets: list, page: int = 0, per_page: int = 12):
    b = InlineKeyboardBuilder()
    start = page * per_page
    chunk = assets[start:start+per_page]
    for a in chunk:
        b.add(InlineKeyboardButton(text=a, callback_data=f"asset:{a}"))
    b.adjust(3)
    nav = []
    if page > 0:
        nav.append(InlineKeyboardButton(text="⬅️ Prev", callback_data=f"assets_page:{page-1}"))
    if start + per_page < len(assets):
        nav.append(InlineKeyboardButton(text="Next ➡️", callback_data=f"assets_page:{page+1}"))
    if nav:
        b.row(*nav)
    b.row(InlineKeyboardButton(text="⬅️ Back", callback_data="back_main"))
    return b.as_markup()

def expiry_kb():
    b = InlineKeyboardBuilder()
    for e in ["30s", "1m", "3m", "5m", "15m"]:
        b.add(InlineKeyboardButton(text=e, callback_data=f"expiry:{e}"))
    b.adjust(3)
    b.row(InlineKeyboardButton(text="⬅️ Back", callback_data="back_main"))
    return b.as_markup()

def signal_action_kb(asset: str):
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="🔄 New Signal", callback_data=f"asset:{asset}"))
    b.row(InlineKeyboardButton(text="🎯 Change Asset", callback_data="choose_asset"))
    b.row(InlineKeyboardButton(text="⬅️ Menu", callback_data="back_main"))
    return b.as_markup()

def profile_kb():
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="🔄 Refresh", callback_data="profile"))
    b.row(InlineKeyboardButton(text="🎁 Invite Friends", callback_data="referral"))
    b.row(InlineKeyboardButton(text="⬅️ Menu", callback_data="back_main"))
    return b.as_markup()

def settings_kb(min_conf: int):
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text=f"🎯 Min Confidence: {min_conf}%", callback_data="noop"))
    b.add(InlineKeyboardButton(text="➖", callback_data="conf:down"))
    b.add(InlineKeyboardButton(text="➕", callback_data="conf:up"))
    b.adjust(3)
    b.row(InlineKeyboardButton(text="🔔 Alerts ON/OFF", callback_data="toggle_alerts"))
    b.row(InlineKeyboardButton(text="⬅️ Back", callback_data="back_main"))
    return b.as_markup()

def referral_kb(bot_username: str, user_id: int):
    link = f"https://t.me/{bot_username}?start=ref_{user_id}"
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="📤 Share Invite Link", url=f"https://t.me/share/url?url={link}&text=Join%20AI%20Trade%20Forge%20-%20Pocket%20Option%20AI%20Signals"))
    b.row(InlineKeyboardButton(text="📋 Copy Link", callback_data="copy_ref"))
    b.row(InlineKeyboardButton(text="⬅️ Back", callback_data="back_main"))
    return b.as_markup()
