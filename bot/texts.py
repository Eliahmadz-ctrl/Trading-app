WELCOME = """⚡ <b>AI Trade Forge — Pocket Option Edition</b> ⚡

Your Telegram copilot for <b>binary OTC & live signals</b>.
Dual-regime engine • session killzones • news shield • no repaint.

<b>How to unlock signals:</b>
1️⃣ Register via partner link (mandatory for quota)
2️⃣ Verify Trader ID
3️⃣ Get <b>CALL / PUT</b> with confidence, expiry & chart

<i>⚠️ Binary options are high-risk. No signal guarantees profit. Use demo first. Never share your Pocket Option password in Telegram.</i>
"""

REG_GUIDE = """🔐 <b>Registration — 3 steps</b>

<b>Step 1</b> — Tap <i>Register on Pocket Option</i> below.
You’ll be redirected to the official partner page. Complete sign-up.

<b>Step 2</b> — Return here and tap <b>I Registered</b> to verify.
No password needed — we check via postback + Trader ID.

<b>Step 3</b> — After first deposit (${min_dep}+), quota auto-upgrades to <b>25/day</b>.

Promo code (optional): <code>{promo}</code>

Already have an account? Create a new one via the link — duplicate accounts from other refs can’t be tracked.

Support: @{support}
"""

NOT_REGISTERED = """⛔ <b>Not yet verified</b>

We couldn’t confirm registration for your Trader ID.
• Make sure you used the partner link above
• Enter your Trader ID: click Pocket Option profile → ID (7-8 digits)
• Deposits need to settle (a few minutes)

Tap <b>Re-check Status</b> after fixing."""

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

QUOTA_HIT = """⛔ <b>Quota hit</b>

{reason}

<b>Tier {tier_name}</b> — {limit_label}
Invite 1 friend → <b>50/day</b> • 3 friends or 1 depositing referral → <b>∞ unlimited</b>

Use /referral to get your link."""

PROFILE_TMPL = """👤 <b>Profile</b>

ID: <code>{uid}</code>
Tier: <b>{tier_name}</b> ({limit_label})
Signals today: <b>{today}</b> / {limit}  •  Total: {total}

Registered: {reg}  •  Deposit: {dep} ({amount})
Trader ID: <code>{trader_id}</code>
Referrals: <b>{refs}</b> (depositing: {dep_refs})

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

REFERRAL_TMPL = """🎁 <b>Invite & Upgrade</b>

Your link:
<code>{link}</code>

<b>Rewards:</b>
• 1 registered referral → <b>50/day</b>
• 3 referrals <i>or</i> 1 depositing referral → <b>∞ unlimited</b>

They must register via <i>your</i> link for postback to track.
Share and watch tier auto-upgrade.

Your referrals: <b>{count}</b> (depositing: {dep_count})
"""
