"""
Quick sanity tests for engine — run with python -m engine.tests
"""
import asyncio
from engine.data_provider import fetch_candles, ASSET_UNIVERSE
from engine.confluence import MarketSnapshot, generate_signal, scan_basket

async def test_single():
    for asset in ["EUR/USD OTC", "BTC/USD", "GOLD"]:
        df = await fetch_candles(asset, 120)
        sig = generate_signal(MarketSnapshot(asset=asset, df=df))
        print(f"{asset:15} {sig.direction:5} {sig.confidence:5.1f}% {sig.regime:6} exp:{sig.expiry}")

async def test_basket():
    basket=[]
    for a in ASSET_UNIVERSE[:10]:
        df = await fetch_candles(a, 80)
        basket.append(MarketSnapshot(asset=a, df=df))
    hits = scan_basket(basket, threshold=68)
    print(f"Hits: {len(hits)}")
    for h in hits:
        print(h.to_dict())

if __name__ == "__main__":
    asyncio.run(test_single())
