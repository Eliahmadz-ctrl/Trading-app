"""
Session Killzones + Day-of-Week calibration.
Mirrors AteshBaliyev dual-regime design but simplified.
"""
from datetime import datetime, timezone
from typing import Tuple

def get_session(utc_hour: int) -> str:
    # London: 08-16 UTC, NY: 13-21 UTC, Asian: 00-08 UTC
    if 0 <= utc_hour < 8:
        return "ASIAN"
    elif 8 <= utc_hour < 13:
        return "LONDON"
    elif 13 <= utc_hour < 21:
        return "NEW_YORK"
    else:
        return "LATE_NY"

def session_multiplier(session: str, asset: str) -> float:
    """Boost confluence threshold based on session relevance."""
    asset = asset.upper()
    if "JPY" in asset or "AUD" in asset or "NZD" in asset:
        return 1.1 if session == "ASIAN" else 0.95
    if "EUR" in asset or "GBP" in asset:
        return 1.15 if session == "LONDON" else 1.0
    if "USD" in asset and session == "NEW_YORK":
        return 1.15
    # Crypto 24/7
    if any(c in asset for c in ["BTC", "ETH", "SOL", "BNB"]):
        return 1.05
    return 1.0

def day_of_week_bias(weekday: int) -> dict:
    """
    0=Mon ... 6=Sun
    Monday Hunt: fake moves early week
    Midweek Peak: Tue-Thu best trends
    Friday Reversal: profit taking
    Weekend: crypto only
    """
    if weekday == 0:
        return {"label": "Monday Hunt", "trend_bias": 0.92, "note": "⚠️ Monday — filter weak breakouts"}
    elif weekday in (1, 2, 3):
        return {"label": "Midweek Peak", "trend_bias": 1.08, "note": "● Midweek — prime trend window"}
    elif weekday == 4:
        return {"label": "Friday Reversal", "trend_bias": 0.95, "note": "↩ Friday — watch reversals"}
    else:
        return {"label": "Weekend Crypto", "trend_bias": 0.9, "note": "₿ Weekend — crypto/OTC only"}

def volatility_regime(median_atr: float, current_atr: float) -> str:
    ratio = current_atr / median_atr if median_atr else 1
    if ratio < 0.7:
        return "LOW_VOL"
    elif ratio > 1.5:
        return "HIGH_VOL"
    return "NORMAL"

def get_time_context(now: datetime = None) -> dict:
    now = now or datetime.now(timezone.utc)
    session = get_session(now.hour)
    dow = day_of_week_bias(now.weekday())
    return {
        "utc_hour": now.hour,
        "session": session,
        "dow_label": dow["label"],
        "trend_bias": dow["trend_bias"],
        "note": dow["note"],
        "weekday": now.weekday(),
    }
