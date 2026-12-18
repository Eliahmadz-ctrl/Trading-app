from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update
from datetime import datetime, timezone, timedelta
from .models import User, SignalLog

TIER_LIMITS = {
    0: 3,        # Preview total (not per day)
    1: 15,       # Registered: 15/day
    2: 25,       # Deposit: 25/day
    3: 50,       # 1 qualified referral: 50/day
    4: 999999,   # Unlimited
}
TIER_NAMES = {0: "Preview", 1: "Starter", 2: "Pro", 3: "Elite", 4: "VIP∞"}

def tier_daily_limit(tier: int) -> int:
    return TIER_LIMITS.get(tier, 3)

async def get_user(db: AsyncSession, user_id: int) -> User | None:
    res = await db.execute(select(User).where(User.id == user_id))
    return res.scalar_one_or_none()

async def get_or_create_user(db: AsyncSession, user_id: int, username: str = None, first_name: str = None, referred_by: int = None) -> User:
    user = await get_user(db, user_id)
    if user:
        return user
    user = User(id=user_id, username=username, first_name=first_name, referred_by=referred_by,
                last_reset=datetime.now(timezone.utc))
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return user

async def check_and_consume_quota(db: AsyncSession, user: User) -> tuple[bool, str]:
    """Check if user can get a signal, consume 1 slot if yes."""
    now = datetime.now(timezone.utc)
    # daily reset
    if user.last_reset and (now - user.last_reset).days >= 1:
        user.signals_used_today = 0
        user.last_reset = now
    elif not user.last_reset:
        user.last_reset = now

    limit = tier_daily_limit(user.tier)
    if user.tier == 0:
        # total preview limit
        if user.signals_used_total >= limit:
            return False, f"Preview limit reached ({limit}). Register via partner link to unlock 15/day."
        # allow
        user.signals_used_total += 1
        user.signals_used_today += 1
        user.last_signal_at = now
        await db.commit()
        return True, ""
    else:
        if user.signals_used_today >= limit:
            return False, f"Daily limit reached ({limit}/day for {user.tier_name}). Resets at 00:00 UTC. Invite friends to upgrade."
        user.signals_used_today += 1
        user.signals_used_total += 1
        user.last_signal_at = now
        await db.commit()
        return True, ""

async def update_user_status(db: AsyncSession, trader_id: str = None, click_id: str = None, event: str = "reg", amount: float = 0, country: str = None):
    """
    Called by postback server on reg/ftd/dep events.
    event: reg | ftd | dep
    """
    # find by trader_id or click_id
    q = select(User)
    if trader_id:
        q = q.where(User.trader_id == trader_id)
    elif click_id:
        q = q.where(User.click_id == click_id)
    else:
        return None
    res = await db.execute(q)
    user = res.scalar_one_or_none()
    if not user:
        # try fallback: not found by trader_id, will be linked when user later sets trader_id
        return None

    if event == "reg":
        user.is_registered = True
        if user.tier < 1:
            user.tier = 1
            user.tier_name = TIER_NAMES[1]
    elif event in ("ftd", "dep"):
        user.has_deposit = True
        user.deposit_amount = max(user.deposit_amount, amount)
        if user.tier < 2:
            user.tier = 2
            user.tier_name = TIER_NAMES[2]
        # referral reward: if this user was referred, bump referrer
        if user.referred_by:
            ref_res = await db.execute(select(User).where(User.id == user.referred_by))
            ref = ref_res.scalar_one_or_none()
            if ref:
                # count deposit referrals
                if event == "ftd":
                    ref.referrals_deposit_count += 1
                # tier upgrades for referrer
                if ref.referrals_count >= 3 or ref.referrals_deposit_count >= 1:
                    ref.tier = 4
                    ref.tier_name = TIER_NAMES[4]
                elif ref.referrals_count >= 1:
                    if ref.tier < 3:
                        ref.tier = 3
                        ref.tier_name = TIER_NAMES[3]
                await db.commit()

    user.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(user)
    return user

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

async def add_referral(db: AsyncSession, referrer_id: int, referee: User):
    res = await db.execute(select(User).where(User.id == referrer_id))
    ref = res.scalar_one_or_none()
    if ref:
        ref.referrals_count += 1
        # upgrade
        if ref.referrals_count >= 3 or ref.referrals_deposit_count >= 1:
            ref.tier = 4
            ref.tier_name = TIER_NAMES[4]
        elif ref.referrals_count >= 1 and ref.tier < 3:
            ref.tier = 3
            ref.tier_name = TIER_NAMES[3]
        await db.commit()
        return ref
    return None
