from aiogram.types import InlineKeyboardMarkup, InlineKeyboardButton
from aiogram.utils.keyboard import InlineKeyboardBuilder
import os
from .config import SUPPORT_USERNAME

def main_menu():
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="📈 Get Signal", callback_data="get_signal"))
    b.row(InlineKeyboardButton(text="🎯 Choose Asset", callback_data="choose_asset"),
          InlineKeyboardButton(text="⏱ Expiry", callback_data="choose_expiry"))
    b.row(InlineKeyboardButton(text="👤 Profile", callback_data="profile"),
          InlineKeyboardButton(text="⚙️ Settings", callback_data="settings"))
    b.row(InlineKeyboardButton(text="💬 Support", url=f"https://t.me/{SUPPORT_USERNAME}"))
    b.row(InlineKeyboardButton(text="🌐 Web Dashboard", url="https://your-vercel-url.vercel.app"))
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
