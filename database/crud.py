from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from datetime import datetime, timezone
from .models import User, SignalLog

# Open access — all tiers unlimited
TIER_LIMITS = {0: 999999, 1: 999999, 2: 999999, 3: 999999, 4: 999999}
TIER_NAMES = {0: "Open Access", 1: "Open Access", 2: "Open Access", 3: "Open Access", 4: "Open Access"}

def tier_daily_limit(tier: int) -> int:
    return 999999

async def get_user(db: AsyncSession, user_id: int) -> User | None:
    res = await db.execute(select(User).where(User.id == user_id))
    return res.scalar_one_or_none()

async def get_or_create_user(db: AsyncSession, user_id: int, username: str = None, first_name: str = None, referred_by: int = None) -> User:
    user = await get_user(db, user_id)
    if user:
        return user
    user = User(id=user_id, username=username, first_name=first_name, referred_by=referred_by,
                last_reset=datetime.now(timezone.utc), tier=0, tier_name="Open Access", is_registered=True)
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user

async def check_and_consume_quota(db: AsyncSession, user: User) -> tuple[bool, str]:
    """Open access — always allow, just increment stats."""
    now = datetime.now(timezone.utc)
    if user.last_reset and (now - user.last_reset).days >= 1:
        user.signals_used_today = 0
        user.last_reset = now
    elif not user.last_reset:
        user.last_reset = now
    user.signals_used_today += 1
    user.signals_used_total += 1
    user.last_signal_at = now
    await db.commit()
    return True, ""

async def update_user_status(db: AsyncSession, trader_id: str = None, click_id: str = None, event: str = "reg", amount: float = 0, country: str = None):
    # Kept for backward compatibility; no-op for open access
    return None

async def log_signal(db: AsyncSession, user_id: int, sig) -> SignalLog:
    entry = SignalLog(
        user_id=user_id, asset=sig.asset, direction=sig.direction,
        confidence=sig.confidence, regime=sig.regime, expiry=sig.expiry,
        price=sig.price, reasons_json={"reasons": sig.reasons, "indicators": sig.indicators}
    )
    db.add(entry)
    await db.commit()
    return entry

async def get_user_signals(db: AsyncSession, user_id: int, limit: int = 10):
    res = await db.execute(select(SignalLog).where(SignalLog.user_id == user_id).order_by(SignalLog.created_at.desc()).limit(limit))
    return res.scalars().all()

# Stub for legacy references
async def add_referral(db: AsyncSession, referrer_id: int, referee: User):
    return None
