from fastapi import HTTPException


def get_member(token: str):
    if not token:
        raise HTTPException(401, "Sign in")
    return token


def get_admin(token: str):
    if token != "admin":
        raise HTTPException(403, "Admins only")
    return token
