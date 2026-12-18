"""
FastAPI Postback Server — handles Pocket Option affiliate webhooks.
Supports both /webhook/pocket and /api/postback/pocket-option (GET/POST)
with constant-time secret verification.
"""
import os
import hmac
import logging
from fastapi import FastAPI, Request, Query
from fastapi.responses import JSONResponse
from database.db import SessionLocal, init_db
from database.crud import update_user_status

app = FastAPI(title="AI Trade Forge Postback")
log = logging.getLogger("postback")

POSTBACK_SECRET = os.getenv("POSTBACK_SECRET", "change_me")

@app.get("/health")
async def health():
    return {"status": "ok", "service": "postback"}

@app.get("/webhook/pocket")
@app.post("/webhook/pocket")
@app.get("/api/postback/pocket-option")
@app.post("/api/postback/pocket-option")
async def pocket_postback(
    request: Request,
    event: str = Query(None),
    trader_id: str = Query(None, alias="trader_id"),
    click_id: str = Query(None, alias="click_id"),
    sumdep: str = Query(None, alias="sumdep"),
    country: str = Query(None),
    secret: str = Query(None),
):
    # also try body JSON
    if not event:
        try:
            body = await request.json()
            event = body.get("event") or body.get("type") or event
            trader_id = trader_id or body.get("trader_id") or body.get("traderId")
            click_id = click_id or body.get("click_id") or body.get("clickId")
            sumdep = sumdep or body.get("sumdep") or body.get("amount")
            secret = secret or body.get("secret")
            country = country or body.get("country")
        except:
            pass
    # also query fallback via request.query_params
    qp = dict(request.query_params)
    event = event or qp.get("event") or qp.get("type") or "reg"
    trader_id = trader_id or qp.get("trader_id") or qp.get("traderId")
    click_id = click_id or qp.get("click_id") or qp.get("clickId")
    sumdep = sumdep or qp.get("sumdep") or qp.get("amount") or "0"
    secret = secret or qp.get("secret")
    country = country or qp.get("country")

    # secret check constant-time
    if not secret or not hmac.compare_digest(secret, POSTBACK_SECRET):
        log.warning(f"Postback secret mismatch: {secret}")
        return JSONResponse({"error": "invalid secret"}, status_code=403)

    # normalize event
    event = event.lower().strip()
    # Accept variations: reg, registration, ftd, first_deposit, dep, deposit, repeat
    if event in ("registration", "reg", "register"):
        ev = "reg"
    elif event in ("ftd", "first_deposit", "firstdeposit", "first"):
        ev = "ftd"
    elif event in ("dep", "deposit", "repeat", "redep"):
        ev = "dep"
    else:
        ev = event

    try:
        amount = float(sumdep) if sumdep else 0
    except:
        amount = 0

    # update DB
    async with SessionLocal() as db:
        user = await update_user_status(db, trader_id=trader_id, click_id=click_id, event=ev, amount=amount, country=country)
        if user:
            log.info(f"Postback {ev} trader={trader_id} click={click_id} amount={amount} -> user {user.id} tier {user.tier_name}")
            return {"status": "updated", "user_id": user.id, "tier": user.tier_name, "event": ev}
        else:
            # No matching user yet — store pending? For now log
            # Try to find by click_id == trader_id fallback
            log.info(f"Postback {ev} pending: trader={trader_id} click={click_id} (no user yet)")
            return {"status": "pending", "message": "user not found yet, will verify when they set Trader ID", "event": ev}

# For running standalone: uvicorn bot.services.postback:app --host 0.0.0.0 --port 8080
