import os
from dotenv import load_dotenv
load_dotenv()

BOT_TOKEN = os.getenv("BOT_TOKEN", "")
BOT_USERNAME = os.getenv("BOT_USERNAME", "your_bot_username")
SUPPORT_USERNAME = os.getenv("SUPPORT_USERNAME", "SuppTFAI_bot")
ADMIN_IDS = [int(x.strip()) for x in os.getenv("ADMIN_IDS", "").split(",") if x.strip().isdigit()]

REFERRAL_BASE_URL = os.getenv("REFERRAL_BASE_URL", "https://pocket-option.partners/click?campaign=demo")
REFERRAL_RU_URL = os.getenv("REFERRAL_RU_URL", REFERRAL_BASE_URL)
PO_REFERRAL_CODE = os.getenv("PO_REFERRAL_CODE", "WELCOME50")
MIN_DEPOSIT_USD = float(os.getenv("MIN_DEPOSIT_USD", "10"))
POSTBACK_SECRET = os.getenv("POSTBACK_SECRET", "change_me")
POSTBACK_PORT = int(os.getenv("POSTBACK_PORT", "8080"))

CONFIDENCE_THRESHOLD = int(os.getenv("CONFIDENCE_THRESHOLD", "68"))
COOLDOWN_SEC = int(os.getenv("COOLDOWN_SEC", "300"))
SCAN_INTERVAL_SEC = int(os.getenv("SCAN_INTERVAL_SEC", "30"))
ANALYZER_BACKEND = os.getenv("ANALYZER_BACKEND", "stub")

# Tiers
TIER_LABELS = {
    0: "Preview • 3 total",
    1: "Starter • 15/day",
    2: "Pro • 25/day",
    3: "Elite • 50/day",
    4: "VIP∞ • Unlimited"
}
