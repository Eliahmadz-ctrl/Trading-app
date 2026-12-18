"""
High-Impact News Shock Shield — ±12 min no-trade window.
In stub mode uses synthetic schedule; in live mode fetch from ForexFactory / API.
"""
from datetime import datetime, timedelta, timezone
from typing import List, Dict

# Synthetic high-impact events for demo (UTC)
SYNTHETIC_NEWS = [
    {"time": "14:30", "currency": "USD", "event": "CPI / NFP window"},
    {"time": "15:45", "currency": "EUR", "event": "ECB Presser"},
    {"time": "09:30", "currency": "GBP", "event": "UK GDP"},
]

def _parse_hhmm(s: str, base_date: datetime) -> datetime:
    h, m = map(int, s.split(":"))
    return base_date.replace(hour=h, minute=m, second=0, microsecond=0)

def is_news_shield_active(now: datetime = None, window_min: int = 12) -> Dict:
    now = now or datetime.now(timezone.utc)
    today_midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    for ev in SYNTHETIC_NEWS:
        ev_time = _parse_hhmm(ev["time"], today_midnight)
        delta = abs((now - ev_time).total_seconds()) / 60
        if delta <= window_min:
            return {"shield": True, "event": ev["event"], "currency": ev["currency"], "minutes_to_event": round(delta, 1)}
    return {"shield": False}

def filter_by_news(asset: str, now: datetime = None) -> bool:
    """Return True if asset should be blocked due to news."""
    res = is_news_shield_active(now)
    if not res["shield"]:
        return False
    cur = res["currency"]
    # Block only pairs containing that currency
    return cur in asset.upper()
