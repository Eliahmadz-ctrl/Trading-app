WELCOME = """⚡ <b>AI Trade Forge — Pocket Option Edition</b> ⚡

Your Telegram copilot for <b>binary OTC & live signals</b>.
Dual-regime engine • session killzones • news shield • no repaint.

<b>Tap Get Signal to start — no registration required.</b>
Pick asset → get <b>CALL / PUT</b> with confidence, expiry & chart instantly.

<i>⚠️ Binary options are high-risk. No signal guarantees profit. Use demo first. Never share your Pocket Option password in Telegram.</i>
"""

SIGNAL_CARD_TEMPLATE = """{direction_emoji} <b>{asset} — {direction}</b>  •  <b>{expiry}</b>
Confidence: <b>{confidence:.1f}%</b>  |  Regime: <b>{regime}</b>  |  Price: <code>{price:.5f}</code>

<b>Why:</b>
{reasons}

<b>Indicators:</b> RSI {rsi:.1f} • ADX {adx:.1f} • Stoch K/D {sk:.0f}/{sd:.0f} • %B {pb:.2f}
Session: {session} • {dow_note}

<i>⚡ Anti-repaint — closed candles only. Verify payout & expiry on your ticket before confirming.</i>
"""

NO_SIGNAL = """🔎 <b>No confluence yet for {asset}</b>

Engine scanned {scanned} pairs. No asset cleared {threshold}% confidence.

• Lower threshold in Settings
• Try OTC pairs on weekends
• Avoid news shield windows (±12 min around high-impact events)

Tap <i>New Signal</i> in a minute — markets rotate."""

PROFILE_TMPL = """👤 <b>Profile</b>

ID: <code>{uid}</code>
Tier: <b>Open Access</b> — Unlimited signals

Signals today: <b>{today}</b>  •  Total: {total}

Preferred: {assets} • {expiry} • ≥{conf}%
Alerts: {alerts}
"""

SETTINGS_TMPL = """⚙️ <b>Settings</b>

Adjust where you trade:
• Choose assets you actually trade (OTC on weekends)
• 1m = scalp • 3m/5m = filter noise
• Min confidence ≥63% recommended — lower = more signals, more noise

Current: <b>{assets}</b> | {expiry} | ≥{conf}% | alerts {alerts}
"""
