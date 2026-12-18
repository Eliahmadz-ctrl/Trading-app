"""
Pure NumPy/Pandas Technical Engine — zero TA-Lib dependency.
Anti-repaint: all signals evaluate ONLY on closed candles.
"""
from dataclasses import dataclass
from typing import List, Dict, Any
import numpy as np
import pandas as pd


@dataclass
class CandleFrame:
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray = None
    timestamp: np.ndarray = None

    def to_df(self) -> pd.DataFrame:
        return pd.DataFrame({
            "open": self.open, "high": self.high,
            "low": self.low, "close": self.close,
            "volume": self.volume if self.volume is not None else np.ones(len(self.close))
        })


def ema(series: pd.Series, period: int) -> pd.Series:
    return series.ewm(span=period, adjust=False).mean()

def rsi_wilder(close: pd.Series, period: int = 14) -> pd.Series:
    delta = close.diff()
    gain = delta.where(delta > 0, 0)
    loss = -delta.where(delta < 0, 0)
    # Wilder's smoothing
    avg_gain = gain.ewm(alpha=1/period, min_periods=period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1/period, min_periods=period, adjust=False).mean()
    rs = avg_gain / avg_loss.replace(0, 1e-9)
    return 100 - (100 / (1 + rs))

def stochastic(high: pd.Series, low: pd.Series, close: pd.Series, k=14, d=3) -> tuple:
    lowest_low = low.rolling(k).min()
    highest_high = high.rolling(k).max()
    denom = (highest_high - lowest_low).replace(0, 1e-9)
    k_line = 100 * (close - lowest_low) / denom
    d_line = k_line.rolling(d).mean()
    return k_line, d_line

def adx(high: pd.Series, low: pd.Series, close: pd.Series, period: int = 14) -> pd.Series:
    plus_dm = high.diff()
    minus_dm = -low.diff()
    plus_dm = np.where((plus_dm > minus_dm) & (plus_dm > 0), plus_dm, 0)
    minus_dm = np.where((minus_dm > plus_dm) & (minus_dm > 0), minus_dm, 0)
    plus_dm = pd.Series(plus_dm, index=close.index)
    minus_dm = pd.Series(minus_dm, index=close.index)
    tr1 = high - low
    tr2 = (high - close.shift()).abs()
    tr3 = (low - close.shift()).abs()
    tr = pd.concat([tr1, tr2, tr3], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1/period, min_periods=period, adjust=False).mean()
    plus_di = 100 * plus_dm.ewm(alpha=1/period, min_periods=period, adjust=False).mean() / atr.replace(0, 1e-9)
    minus_di = 100 * minus_dm.ewm(alpha=1/period, min_periods=period, adjust=False).mean() / atr.replace(0, 1e-9)
    dx = 100 * (plus_di - minus_di).abs() / (plus_di + minus_di).replace(0, 1e-9)
    return dx.ewm(alpha=1/period, min_periods=period, adjust=False).mean()

def atr(high: pd.Series, low: pd.Series, close: pd.Series, period: int = 14) -> pd.Series:
    tr1 = high - low
    tr2 = (high - close.shift()).abs()
    tr3 = (low - close.shift()).abs()
    tr = pd.concat([tr1, tr2, tr3], axis=1).max(axis=1)
    return tr.ewm(alpha=1/period, min_periods=period, adjust=False).mean()

def bollinger_bands(close: pd.Series, period: int = 20, std: float = 2.0):
    ma = close.rolling(period).mean()
    sd = close.rolling(period).std()
    upper = ma + std * sd
    lower = ma - std * sd
    pct_b = (close - lower) / (upper - lower).replace(0, 1e-9)
    bandwidth = (upper - lower) / ma.replace(0, 1e-9)
    return ma, upper, lower, pct_b, bandwidth

def keltner_channels(high: pd.Series, low: pd.Series, close: pd.Series, period: int = 20, atr_mult: float = 1.5):
    ma = close.ewm(span=period, adjust=False).mean()
    a = atr(high, low, close, period)
    return ma + atr_mult * a, ma - atr_mult * a, ma

def vwap(high: pd.Series, low: pd.Series, close: pd.Series, volume: pd.Series) -> pd.Series:
    typical = (high + low + close) / 3
    return (typical * volume).cumsum() / volume.cumsum().replace(0, 1e-9)

def detect_candlestick_patterns(open_: pd.Series, high: pd.Series, low: pd.Series, close: pd.Series) -> Dict[str, Any]:
    """Simple price-action pattern detection on last closed candle."""
    o, h, l, c = open_.iloc[-1], high.iloc[-1], low.iloc[-1], close.iloc[-1]
    body = abs(c - o)
    upper_wick = h - max(o, c)
    lower_wick = min(o, c) - l
    total_range = h - l if h != l else 1e-9
    patterns = {}
    # Doji
    patterns["doji"] = body / total_range < 0.1
    # Hammer / Shooting star
    patterns["hammer"] = lower_wick > 2 * body and upper_wick < 0.3 * body
    patterns["shooting_star"] = upper_wick > 2 * body and lower_wick < 0.3 * body
    # Bullish / Bearish engulfing (needs prev candle)
    if len(close) >= 2:
        po, pc = open_.iloc[-2], close.iloc[-2]
        patterns["bullish_engulfing"] = (pc < po) and (c > o) and (c > po) and (o < pc)
        patterns["bearish_engulfing"] = (pc > po) and (c < o) and (c < po) and (o > pc)
    else:
        patterns["bullish_engulfing"] = False
        patterns["bearish_engulfing"] = False
    patterns["body_ratio"] = body / total_range
    return patterns


def compute_indicators(df: pd.DataFrame) -> Dict[str, Any]:
    """
    Compute all indicators on a OHLCV DataFrame.
    Returns last closed candle values (anti-repaint).
    """
    close = df["close"]
    high = df["high"]
    low = df["low"]
    open_ = df["open"]
    volume = df["volume"] if "volume" in df.columns else pd.Series(np.ones(len(df)), index=df.index)

    ema9 = ema(close, 9)
    ema20 = ema(close, 20)
    ema21 = ema(close, 21)
    ema50 = ema(close, 50)

    rsi = rsi_wilder(close, 14)
    stoch_k, stoch_d = stochastic(high, low, close, 14, 3)
    adx_val = adx(high, low, close, 14)
    atr_val = atr(high, low, close, 14)

    bb_ma, bb_up, bb_low, pct_b, bw = bollinger_bands(close, 20, 2.0)
    kc_up, kc_low, kc_ma = keltner_channels(high, low, close, 20, 1.5)

    # Squeeze: BB inside KC = low volatility coiling
    squeeze = (bb_up < kc_up) & (bb_low > kc_low)

    # VWAP (session)
    vwap_val = vwap(high, low, close, volume)

    patterns = detect_candlestick_patterns(open_, high, low, close)

    # RSI divergence (simplified: check last 10 candles for price vs RSI divergence)
    rsi_div = {"bullish_div": False, "bearish_div": False}
    if len(close) >= 10:
        recent_close = close.iloc[-10:]
        recent_rsi = rsi.iloc[-10:]
        # bullish div: price makes lower low but RSI makes higher low
        if recent_close.iloc[-1] < recent_close.iloc[-5] and recent_rsi.iloc[-1] > recent_rsi.iloc[-5]:
            rsi_div["bullish_div"] = True
        if recent_close.iloc[-1] > recent_close.iloc[-5] and recent_rsi.iloc[-1] < recent_rsi.iloc[-5]:
            rsi_div["bearish_div"] = True

    last_idx = -1
    return {
        "close": close.iloc[last_idx],
        "open": open_.iloc[last_idx],
        "high": high.iloc[last_idx],
        "low": low.iloc[last_idx],
        "ema9": ema9.iloc[last_idx],
        "ema20": ema20.iloc[last_idx],
        "ema21": ema21.iloc[last_idx],
        "ema50": ema50.iloc[last_idx],
        "rsi": rsi.iloc[last_idx],
        "stoch_k": stoch_k.iloc[last_idx],
        "stoch_d": stoch_d.iloc[last_idx],
        "adx": adx_val.iloc[last_idx],
        "atr": atr_val.iloc[last_idx],
        "bb_ma": bb_ma.iloc[last_idx],
        "bb_up": bb_up.iloc[last_idx],
        "bb_low": bb_low.iloc[last_idx],
        "pct_b": pct_b.iloc[last_idx],
        "bandwidth": bw.iloc[last_idx],
        "kc_up": kc_up.iloc[last_idx],
        "kc_low": kc_low.iloc[last_idx],
        "squeeze": bool(squeeze.iloc[last_idx]) if not pd.isna(squeeze.iloc[last_idx]) else False,
        "vwap": vwap_val.iloc[last_idx],
        "patterns": patterns,
        "rsi_div": rsi_div,
        # raw series for chart
        "_df": df,
        "_ema20_series": ema20,
        "_rsi_series": rsi,
    }
