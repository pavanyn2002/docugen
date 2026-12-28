from fastapi import Depends, FastAPI, HTTPException

from auth import get_admin, get_member
from policy import PREMIUM_WINDOW_DAYS, STANDARD_WINDOW_DAYS
from pricing import refund

app = FastAPI()


@app.post("/refund")
def submit_refund(total_cents: int, days: int, premium: bool, final_sale: bool, user=Depends(get_member)):
    if total_cents <= 0 or days < 0:
        raise HTTPException(422, "Invalid input")
    if final_sale or days > (PREMIUM_WINDOW_DAYS if premium else STANDARD_WINDOW_DAYS):
        raise HTTPException(409, "Not eligible")
    return {"refund_cents": refund(total_cents, premium)}


@app.get("/audit")
def audit(user=Depends(get_admin)):
    return {"entries": []}


@app.get("/health")
def health():
    return {"status": "ok"}
