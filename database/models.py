from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy import String, Integer, Float, Boolean, DateTime, Text, BigInteger, JSON
from datetime import datetime, timezone

class Base(DeclarativeBase):
    pass

class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)  # Telegram ID
    username: Mapped[str] = mapped_column(String(64), nullable=True)
    first_name: Mapped[str] = mapped_column(String(128), nullable=True)
    trader_id: Mapped[str] = mapped_column(String(32), nullable=True)  # PocketOption trader ID
    click_id: Mapped[str] = mapped_column(String(128), nullable=True)

    # Verification flags from postback
    is_registered: Mapped[bool] = mapped_column(Boolean, default=False)
    has_deposit: Mapped[bool] = mapped_column(Boolean, default=False)
    deposit_amount: Mapped[float] = mapped_column(Float, default=0)

    # Tiers
    tier: Mapped[int] = mapped_column(Integer, default=0)  # 0=preview,1=registered,2=deposit,3=referral,4=unlimited
    tier_name: Mapped[str] = mapped_column(String(32), default="Preview")

    # Quota
    signals_used_today: Mapped[int] = mapped_column(Integer, default=0)
    signals_used_total: Mapped[int] = mapped_column(Integer, default=0)
    last_signal_at: Mapped[datetime] = mapped_column(DateTime, nullable=True)
    last_reset: Mapped[datetime] = mapped_column(DateTime, nullable=True)

    # Referrals
    referrals_count: Mapped[int] = mapped_column(Integer, default=0)
    referrals_deposit_count: Mapped[int] = mapped_column(Integer, default=0)
    referred_by: Mapped[int] = mapped_column(BigInteger, nullable=True)

    # Preferences
    preferred_assets: Mapped[str] = mapped_column(Text, default="EUR/USD,GBP/USD,BTC/USD")
    preferred_expiry: Mapped[str] = mapped_column(String(16), default="1m")
    min_confidence: Mapped[int] = mapped_column(Integer, default=68)
    alerts_enabled: Mapped[bool] = mapped_column(Boolean, default=True)

    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc), onupdate=lambda: datetime.now(timezone.utc))

class SignalLog(Base):
    __tablename__ = "signal_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=True)
    asset: Mapped[str] = mapped_column(String(32))
    direction: Mapped[str] = mapped_column(String(8))
    confidence: Mapped[float] = mapped_column(Float)
    regime: Mapped[str] = mapped_column(String(16))
    expiry: Mapped[str] = mapped_column(String(8))
    price: Mapped[float] = mapped_column(Float)
    reasons_json: Mapped[dict] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=lambda: datetime.now(timezone.utc))
