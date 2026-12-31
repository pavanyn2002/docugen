from fastapi import FastAPI, HTTPException

app = FastAPI()


def refund(total_cents: int, premium: bool) -> int:
    if premium:
        return total_cents
    return max(0, total_cents - 500)


@app.post("/refund")
def submit_refund(total_cents: int, days: int, premium: bool, final_sale: bool):
    if total_cents <= 0 or days < 0:
        raise HTTPException(422, "Invalid input")
    if final_sale or days > (60 if premium else 30):
        raise HTTPException(409, "Not eligible")
    return {"refund_cents": refund(total_cents, premium)}


@app.get("/health")
def health():
    return {"status": "ok"}
