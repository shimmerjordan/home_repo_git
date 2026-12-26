"""登录 / 改口令 / 退出。逻辑见 app/auth.py。"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .. import auth
from ..services.logbuffer import app_log

router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginIn(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=256)


class PasswordIn(BaseModel):
    old_password: str = Field(default="", max_length=256)
    new_password: str = Field(max_length=256)


def _check(request: Request, ok: bool, status_code: int, message: str) -> None:
    """限流 + 记一次对错。ok 是口令比对结果, 对不上时抛 status_code。"""
    key = auth.client_key(request)
    wait = auth.throttle.wait(key)
    if wait:
        raise HTTPException(429, f"试错次数太多了, {wait} 秒后再试", headers={"Retry-After": str(wait)})
    if not ok:
        auth.throttle.fail(key)
        app_log.warning("%s, 来自 %s", message, key)
        raise HTTPException(status_code, message)
    auth.throttle.clear(key)


@router.get("/status")
def status(request: Request):
    if not auth.enabled():
        return {"enabled": False, "ok": True, "must_change": False}
    ok = auth.age(request.cookies.get(auth.COOKIE, "")) is not None
    return {"enabled": True, "ok": ok, "must_change": ok and auth.is_default()}


@router.post("/login")
def login(body: LoginIn, request: Request, response: Response):
    if not auth.enabled():
        return {"ok": True, "must_change": False}
    ok = auth.check_password(body.password) and body.username.strip() == auth.USERNAME
    _check(request, ok, 401, "账号或口令不对")
    auth.set_cookie(response, request)
    return {"ok": True, "must_change": auth.is_default()}


@router.post("/password")
def change_password(body: PasswordIn, request: Request, response: Response):
    # 走到这里已经带着有效会话 (auth.guard); 还是初始口令时不用再报一遍旧的
    if not auth.is_default():
        _check(request, auth.check_password(body.old_password), 400, "当前口令不对")
    if len(body.new_password) < auth.MIN_LENGTH:
        raise HTTPException(400, f"新口令至少 {auth.MIN_LENGTH} 位")
    auth.set_password(body.new_password)
    app_log.info("登录口令已修改, 来自 %s", auth.client_key(request))
    auth.set_cookie(response, request)
    return {"ok": True}


@router.post("/logout")
def logout(response: Response):
    response.delete_cookie(auth.COOKIE, path="/")
    return {"ok": True}
