import os
from dotenv import load_dotenv
load_dotenv()

BOT_TOKEN = os.getenv("BOT_TOKEN", "")
BOT_USERNAME = os.getenv("BOT_USERNAME", "your_bot_username")
SUPPORT_USERNAME = os.getenv("SUPPORT_USERNAME", "SuppTFAI_bot")
ADMIN_IDS = [int(x.strip()) for x in os.getenv("ADMIN_IDS", "").split(",") if x.strip().isdigit()]

POSTBACK_SECRET = os.getenv("POSTBACK_SECRET", "change_me")
POSTBACK_PORT = int(os.getenv("POSTBACK_PORT", "8080"))

CONFIDENCE_THRESHOLD = int(os.getenv("CONFIDENCE_THRESHOLD", "68"))
COOLDOWN_SEC = int(os.getenv("COOLDOWN_SEC", "300"))
SCAN_INTERVAL_SEC = int(os.getenv("SCAN_INTERVAL_SEC", "30"))
ANALYZER_BACKEND = os.getenv("ANALYZER_BACKEND", "stub")

# Single open-access tier — no referral gating
TIER_LABELS = {
    0: "Free • Unlimited",
    1: "Free • Unlimited",
    2: "Free • Unlimited",
    3: "Free • Unlimited",
    4: "Free • Unlimited",
}
