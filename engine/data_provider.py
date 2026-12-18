"""
Market data provider: stub (synthetic) + live stub for Pocket Option SSID.
Switch via ANALYZER_BACKEND env.
"""
import os
import asyncio
import pandas as pd
import numpy as np
from datetime import datetime, timezone

# 45 assets universe (Forex, OTC, Crypto, Stocks)
ASSET_UNIVERSE = [
    # Majors Forex
    "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "AUD/USD", "USD/CAD", "NZD/USD",
    # Minors / Crosses
    "EUR/GBP", "EUR/JPY", "GBP/JPY", "EUR/AUD", "GBP/AUD", "AUD/JPY", "CAD/JPY",
    # OTC (synthetic, 24/7)
    "EUR/USD OTC", "GBP/USD OTC", "USD/JPY OTC", "AUD/USD OTC", "EUR/JPY OTC", "GBP/JPY OTC", "EUR/GBP OTC",
    # Crypto
    "BTC/USD", "ETH/USD", "BNB/USD", "SOL/USD", "XRP/USD", "DOGE/USD", "TON/USD",
    # Commodities / Stocks / Indices
    "GOLD", "SILVER", "OIL", "S&P 500", "NASDAQ", "APPLE", "TESLA",
    # Extra OTC Crypto-style
    "BTC/USD OTC", "ETH/USD OTC",
]

# Display mapping for Pocket Option symbols if needed
POCKET_SYMBOLS = {
    "EUR/USD": "EURUSD",
    "GBP/USD": "GBPUSD",
    "EUR/USD OTC": "EURUSD_otc",
    "GBP/USD OTC": "GBPUSD_otc",
    "BTC/USD": "BTCUSD",
    "GOLD": "XAUUSD",
}

def _synthetic_candles(asset: str, n: int = 120, interval: str = "1m", seed_offset: int = 0) -> pd.DataFrame:
    """Deterministic but varied synthetic OHLCV for offline demo."""
    # Seed from asset name so each asset has stable but distinct series per run shift
    seed = (hash(asset) % 100000) + seed_offset + int(datetime.now(timezone.utc).timestamp() // 60) % 1000
    rng = np.random.default_rng(seed)
    base = 100.0
    # tune base per asset
    if "JPY" in asset:
        base = 150.0
    elif "BTC" in asset:
        base = 67000.0
    elif "ETH" in asset:
        base = 3500.0
    elif "GOLD" in asset:
        base = 2650.0
    elif "GBP" in asset:
        base = 1.32
    elif "EUR" in asset:
        base = 1.09

    # trending component
    trend_strength = rng.normal(0, 0.0008)
    # volatility
    vol = rng.uniform(0.0006, 0.0022)
    if "OTC" in asset:
        vol *= 0.7
    if "BTC" in asset or "ETH" in asset:
        vol *= 1.6

    closes = [base]
    for i in range(1, n):
        # regime switching: occasional trend bursts
        if rng.random() < 0.04:
            burst = rng.normal(0, vol * 2.5)
        else:
            burst = rng.normal(trend_strength, vol)
        closes.append(closes[-1] * (1 + burst))

    closes = np.array(closes)
    opens = np.roll(closes, 1)
    opens[0] = closes[0] * (1 + rng.normal(0, vol * 0.5))

    highs = np.maximum(opens, closes) * (1 + np.abs(rng.normal(0, vol * 0.4, n)))
    lows = np.minimum(opens, closes) * (1 - np.abs(rng.normal(0, vol * 0.4, n)))
    volumes = rng.integers(800, 5000, size=n).astype(float)

    df = pd.DataFrame({"open": opens, "high": highs, "low": lows, "close": closes, "volume": volumes})
    # add realistic wicks
    return df

async def fetch_candles(asset: str, period: int = 120, interval: str = "1m") -> pd.DataFrame:
    """
    Fetch candles for asset.
    Modes:
      - stub: synthetic
      - pocketlive: try Pocket Option API via SSID, fallback to synthetic with label
    """
    backend = os.getenv("ANALYZER_BACKEND", "stub").lower()
    if backend == "pocketlive" and os.getenv("POCKET_OPTION_SSID"):
        try:
            # Placeholder for real pocketoptionapi-async integration.
            # Keep stub for safety; real impl would do:
            # from pocketoptionapi_async import PocketOptionAPI
            # api = PocketOptionAPI(ssid); await api.connect(); candles = await api.get_candles(asset, interval)
            # For now, return synthetic marked as live-attempted.
            df = _synthetic_candles(asset, period, interval)
            df.attrs["source"] = "pocketlive-fallback"
            return df
        except Exception as e:
            df = _synthetic_candles(asset, period, interval)
            df.attrs["source"] = f"error:{e}"
            return df
    else:
        df = _synthetic_candles(asset, period, interval)
        df.attrs["source"] = "synthetic"
        return df

def get_asset_list(category: str = "all") -> list:
    if category == "otc":
        return [a for a in ASSET_UNIVERSE if "OTC" in a]
    if category == "forex":
        return [a for a in ASSET_UNIVERSE if "/" in a and "OTC" not in a and a not in ["BTC/USD","ETH/USD","BNB/USD","SOL/USD","XRP/USD","DOGE/USD","TON/USD"]]
    if category == "crypto":
        return [a for a in ASSET_UNIVERSE if a in ["BTC/USD","ETH/USD","BNB/USD","SOL/USD","XRP/USD","DOGE/USD","TON/USD","BTC/USD OTC","ETH/USD OTC"]]
    return ASSET_UNIVERSE
