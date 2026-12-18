"""
Dual-Regime Confluence Engine (Mirror-Symmetric)
TREND Mode (ADX >= 20)  vs  RANGE Mode (ADX < 20)

In TREND: oscillators become momentum confirmation, not reversal.
In RANGE: mean-reversion with BB + Stoch + VWAP.

Confidence = 100 * (0.7 * agreement + 0.3 * min(ADX/40,1))
"""
from dataclasses import dataclass
from typing import Optional, List, Dict, Any
import pandas as pd
import numpy as np
from .indicators import compute_indicators
from .session_manager import get_time_context, session_multiplier
from .news_filter import is_news_shield_active, filter_by_news
from datetime import datetime, timezone


@dataclass
class SignalResult:
    asset: str
    direction: str  # CALL / PUT / NONE
    expiry: str     # e.g., "1m", "3m", "5m"
    confidence: float
    price: float
    regime: str
    reasons: List[str]
    indicators: Dict[str, Any]
    blocked: bool = False
    block_reason: str = ""
    timestamp: str = ""

    def to_dict(self):
        return {
            "asset": self.asset, "direction": self.direction, "expiry": self.expiry,
            "confidence": round(self.confidence, 1), "price": round(self.price, 5),
            "regime": self.regime, "reasons": self.reasons, "indicators": self.indicators,
            "blocked": self.blocked, "block_reason": self.block_reason, "timestamp": self.timestamp
        }

@dataclass
class MarketSnapshot:
    asset: str
    df: pd.DataFrame
    expiry: str = "1m"


def pick_expiry(atr: float, price: float, bandwidth: float) -> str:
    """Volatility-adaptive expiry suggestion."""
    atr_pct = (atr / price * 100) if price else 0
    if atr_pct > 0.15 or bandwidth > 0.08:
        return "1m"  # high vol → quick expiry
    elif atr_pct > 0.08:
        return "3m"
    else:
        return "5m"

def _trend_votes(vals: dict) -> tuple[list, list]:
    """Return (bull_votes, bear_votes) reasons for TREND mode."""
    bull, bear = [], []
    # EMA alignment
    if vals["ema9"] > vals["ema20"] > vals["ema50"]:
        bull.append("EMA 9>20>50 bullish alignment")
    if vals["ema9"] < vals["ema20"] < vals["ema50"]:
        bear.append("EMA 9<20<50 bearish alignment")
    # EMA 20 vs price position
    if vals["close"] > vals["ema20"]:
        bull.append("Price above EMA20")
    else:
        bear.append("Price below EMA20")
    # RSI momentum confirmation (NOT overbought reversal in trend)
    if vals["rsi"] > 55:
        bull.append(f"RSI {vals['rsi']:.1f} bullish momentum")
    if vals["rsi"] < 45:
        bear.append(f"RSI {vals['rsi']:.1f} bearish momentum")
    # Stochastic momentum
    if vals["stoch_k"] > vals["stoch_d"] and vals["stoch_k"] < 80:
        bull.append(f"Stoch K {vals['stoch_k']:.0f} > D — bullish")
    if vals["stoch_k"] < vals["stoch_d"] and vals["stoch_k"] > 20:
        bear.append(f"Stoch K {vals['stoch_k']:.0f} < D — bearish")
    # VWAP
    if vals["close"] > vals["vwap"]:
        bull.append("Above VWAP")
    else:
        bear.append("Below VWAP")
    # Bollinger %B in trend = confirmation
    if vals["pct_b"] > 0.5:
        bull.append(f"%B {vals['pct_b']:.2f} — upper half")
    if vals["pct_b"] < 0.5:
        bear.append(f"%B {vals['pct_b']:.2f} — lower half")
    # RSI divergence overrides
    if vals["rsi_div"]["bullish_div"]:
        bull.append("Bullish RSI divergence")
    if vals["rsi_div"]["bearish_div"]:
        bear.append("Bearish RSI divergence")
    # Candlestick
    if vals["patterns"]["bullish_engulfing"]:
        bull.append("Bullish engulfing")
    if vals["patterns"]["bearish_engulfing"]:
        bear.append("Bearish engulfing")
    return bull, bear

def _range_votes(vals: dict) -> tuple[list, list]:
    """Mean-reversion votes for RANGE mode."""
    bull, bear = [], []
    # Oversold → bounce long
    if vals["rsi"] < 35:
        bull.append(f"RSI oversold {vals['rsi']:.1f}")
    if vals["rsi"] > 65:
        bear.append(f"RSI overbought {vals['rsi']:.1f}")
    if vals["stoch_k"] < 20 and vals["stoch_k"] > vals["stoch_d"]:
        bull.append(f"Stoch oversold reversal K={vals['stoch_k']:.0f}")
    if vals["stoch_k"] > 80 and vals["stoch_k"] < vals["stoch_d"]:
        bear.append(f"Stoch overbought reversal K={vals['stoch_k']:.0f}")
    # Bollinger extremes
    if vals["pct_b"] < 0.1:
        bull.append(f"%B {vals['pct_b']:.2f} at lower band — bounce")
    if vals["pct_b"] > 0.9:
        bear.append(f"%B {vals['pct_b']:.2f} at upper band — fade")
    # Squeeze = no trade ideally, but if squeeze + break, follow
    if vals["squeeze"]:
        # in squeeze, reduce votes
        pass
    # VWAP reversion
    if vals["close"] < vals["vwap"] - vals["atr"] * 0.5:
        bull.append("Far below VWAP — reversion")
    if vals["close"] > vals["vwap"] + vals["atr"] * 0.5:
        bear.append("Far above VWAP — reversion")
    # Hammer patterns matter more in range
    if vals["patterns"]["hammer"]:
        bull.append("Hammer — potential reversal")
    if vals["patterns"]["shooting_star"]:
        bear.append("Shooting star — potential reversal")
    return bull, bear

def generate_signal(snapshot: MarketSnapshot, now: datetime = None) -> SignalResult:
    now = now or datetime.now(timezone.utc)
    ts_iso = now.isoformat()
    df = snapshot.df
    asset = snapshot.asset

    # News shield
    if filter_by_news(asset, now):
        info = is_news_shield_active(now)
        return SignalResult(asset=asset, direction="NONE", expiry=snapshot.expiry, confidence=0,
                            price=df["close"].iloc[-1] if len(df) else 0, regime="BLOCKED",
                            reasons=[], indicators={}, blocked=True,
                            block_reason=f"News shield: {info['event']} ({info['currency']})", timestamp=ts_iso)

    vals = compute_indicators(df)
    adx = vals["adx"]
    regime = "TREND" if adx >= 20 else "RANGE"

    if regime == "TREND":
        bull_reasons, bear_reasons = _trend_votes(vals)
    else:
        bull_reasons, bear_reasons = _range_votes(vals)

    # Session calibration
    ctx = get_time_context(now)
    sess_mult = session_multiplier(ctx["session"], asset)

    # Tally
    total = max(len(bull_reasons) + len(bear_reasons), 1)
    bull_score = len(bull_reasons) / total if total else 0
    bear_score = len(bear_reasons) / total if total else 0

    # Decide direction
    if len(bull_reasons) >= 3 and len(bull_reasons) > len(bear_reasons) + 1:
        direction = "CALL"
        agreement = len(bull_reasons) / (len(bull_reasons) + len(bear_reasons) + 1e-9)
        reasons = bull_reasons
    elif len(bear_reasons) >= 3 and len(bear_reasons) > len(bull_reasons) + 1:
        direction = "PUT"
        agreement = len(bear_reasons) / (len(bull_reasons) + len(bear_reasons) + 1e-9)
        reasons = bear_reasons
    else:
        direction = "NONE"
        agreement = 0
        reasons = [f"No confluence — {regime} {adx:.1f} ADX, bull:{len(bull_reasons)} bear:{len(bear_reasons)}"]

    # Confidence formula
    if direction != "NONE":
        adx_norm = min(adx / 40, 1.0)
        confidence = 100 * (0.7 * agreement + 0.3 * adx_norm)
        # session/day boost
        confidence *= ctx["trend_bias"]
        confidence *= sess_mult
        confidence = max(0, min(99.2, confidence))
    else:
        confidence = 0

    expiry = pick_expiry(vals["atr"], vals["close"], vals["bandwidth"])

    return SignalResult(
        asset=asset, direction=direction, expiry=expiry, confidence=confidence,
        price=float(vals["close"]), regime=regime, reasons=reasons,
        indicators={k: (float(v) if isinstance(v, (np.floating, float)) else v)
                    for k, v in vals.items() if not k.startswith("_")},
        timestamp=ts_iso
    )

def scan_basket(basket: List[MarketSnapshot], threshold: float = 68, now: datetime = None) -> List[SignalResult]:
    results = []
    for snap in basket:
        sig = generate_signal(snap, now)
        if sig.direction != "NONE" and sig.confidence >= threshold and not sig.blocked:
            results.append(sig)
    # sort by confidence desc
    results.sort(key=lambda x: x.confidence, reverse=True)
    return results
