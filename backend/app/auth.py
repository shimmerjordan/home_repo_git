"""整站登录: 默认开启, 账号 admin, 初始口令 admin, 第一次登录后必须改掉。

改过的口令只存 PBKDF2 摘要, 在数据目录的 auth.json 里; 删掉这个文件就回到 admin/admin (忘了口令时用)。
会话是一个签名 cookie "<签发时间>.<HMAC>", 不落库。密钥也在数据目录里 (重启不掉线),
签名里带着口令摘要, 所以改口令会让所有旧会话失效。

默认拒绝: 除了下面 OPEN 里列出的几个, 后端的每个请求都要带有效会话;
口令还是初始值时, 带着会话也只能去改口令。
只在家里局域网用、不想要登录: 设环境变量 AUTH_DISABLED=1。
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import secrets
import threading
import time
from collections import deque
from pathlib import Path

from fastapi import Request
from fastapi.responses import JSONResponse, Response

COOKIE = "storage_session"
MAX_AGE = 90 * 86400        # 闲置 90 天过期; 一直在用就一直续
RENEW_AFTER = 86400         # 超过一天的会话, 顺手换一张新的
USERNAME = "admin"
DEFAULT_PASSWORD = "admin"
MIN_LENGTH = 8              # 新口令至少几位 (也就不可能改回 admin)
ITERATIONS = 600_000        # PBKDF2-SHA256; 只在登录和改口令时算

CHANGE_PATH = "/api/auth/password"
# 不带会话也能访问: 健康检查、登录本身、钉钉回调 (它用自己的加签校验)。
OPEN = frozenset({
    "/api/health",
    "/api/auth/status",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/dingtalk/webhook",
})


def enabled() -> bool:
    return os.getenv("AUTH_DISABLED") != "1"


_lock = threading.Lock()


def _data_file(name: str) -> Path:
    return Path(os.getenv("CONFIG_PATH", "/app/data/config.json")).with_name(name)


def _write_private(path: Path, data: bytes) -> None:
    """只有本用户可读, 整个文件一次换上, 不会读到写了一半的。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _record() -> dict | None:
    """改过的口令摘要; 还是初始口令时返回 None。文件坏了就报错, 绝不退回初始口令。"""
    try:
        return json.loads(_data_file("auth.json").read_bytes())
    except FileNotFoundError:
        return None


def is_default() -> bool:
    return _record() is None


def _digest(password: str, salt: str, iterations: int) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), iterations).hex()


def check_password(password: str) -> bool:
    record = _record()
    if record is None:
        return hmac.compare_digest(password.encode(), DEFAULT_PASSWORD.encode())
    return hmac.compare_digest(_digest(password, record["salt"], record["iterations"]), record["hash"])


def set_password(password: str) -> None:
    salt = secrets.token_hex(16)
    record = {"salt": salt, "iterations": ITERATIONS, "hash": _digest(password, salt, ITERATIONS)}
    with _lock:
        _write_private(_data_file("auth.json"), json.dumps(record).encode())
        # 换掉签名密钥: 以后就算删 auth.json 回到初始口令, 改口令之前的会话也不会复活
        _data_file("session.key").unlink(missing_ok=True)


def _secret() -> bytes:
    path = _data_file("session.key")
    with _lock:
        try:
            key = path.read_bytes()
        except FileNotFoundError:
            key = b""
        if len(key) < 32:
            key = secrets.token_bytes(32)
            _write_private(path, key)
        return key


def _sign(issued: int) -> str:
    record = _record()
    fingerprint = record["hash"] if record else "default"
    return hmac.new(_secret(), f"{issued}.{fingerprint}".encode(), hashlib.sha256).hexdigest()


def issue(now: float | None = None) -> str:
    issued = int(time.time() if now is None else now)
    return f"{issued}.{_sign(issued)}"


def age(token: str) -> float | None:
    """有效的会话返回它签发了多少秒, 否则 None。"""
    issued, _, sig = token.partition(".")
    if not (issued.isascii() and issued.isdigit()):
        return None
    if not hmac.compare_digest(sig.encode(), _sign(int(issued)).encode()):
        return None
    seconds = time.time() - int(issued)
    return seconds if seconds <= MAX_AGE else None


def set_cookie(response: Response, request: Request) -> None:
    https = request.headers.get("x-forwarded-proto", request.url.scheme) == "https"
    response.set_cookie(COOKIE, issue(), max_age=MAX_AGE, httponly=True,
                        samesite="lax", secure=https, path="/")


def client_key(request: Request) -> str:
    """限流按来源分。TRUST_PROXY=1 表示外面还有一层自己的反代, 取它写在
    X-Forwarded-For 末尾的那个地址; 否则取容器里 nginx 写的 X-Real-IP。"""
    if os.getenv("TRUST_PROXY") == "1":
        last = request.headers.get("x-forwarded-for", "").split(",")[-1].strip()
        if last:
            return last
    peer = request.client.host if request.client else "?"
    return request.headers.get("x-real-ip") or peer


class Throttle:
    """登录试错限制: 单个来源和所有来源合计各有一个上限。

    合计上限挡的是换着来源猜; 被挡住的只是新登录, 已经登录的设备不受影响。
    """

    def __init__(self, per_key: tuple[int, int] = (5, 300), total: tuple[int, int] = (50, 600)):
        self.per_key, self.total = per_key, total
        self.reset()

    def reset(self) -> None:
        self._keys: dict[str, deque[float]] = {}
        self._all: deque[float] = deque()

    def wait(self, key: str) -> int:
        """还要等多少秒才能再试; 0 = 现在就能试。"""
        now = time.monotonic()
        for q, window in ((self._all, self.total[1]), (self._keys.get(key), self.per_key[1])):
            while q and now - q[0] >= window:
                q.popleft()
        waits = [0]
        if len(self._all) >= self.total[0]:
            waits.append(math.ceil(self._all[0] + self.total[1] - now))
        mine = self._keys.get(key)
        if mine and len(mine) >= self.per_key[0]:
            waits.append(math.ceil(mine[0] + self.per_key[1] - now))
        return max(waits)

    def fail(self, key: str) -> None:
        now = time.monotonic()
        # 顺手扔掉早过期的来源, 被人长期乱试时这张表也不会一直长
        for k in [k for k, q in self._keys.items() if not q or now - q[-1] >= self.per_key[1]]:
            del self._keys[k]
        self._all.append(now)
        self._keys.setdefault(key, deque()).append(now)

    def clear(self, key: str) -> None:
        self._keys.pop(key, None)


throttle = Throttle()


async def guard(request: Request, call_next):
    response = await _gate(request, call_next)
    # 接口一律不许缓存: 放在 Cloudflare 后面时它按扩展名缓存 (.csv .zip 都算),
    # 登录后下载过一次的导出和备份, 不登录也能从边缘节点拿到
    response.headers.setdefault("Cache-Control", "no-store")
    return response


async def _gate(request: Request, call_next):
    path = request.url.path
    if not enabled() or request.method == "OPTIONS" or path in OPEN:
        return await call_next(request)
    seconds = age(request.cookies.get(COOKIE, ""))
    if seconds is None:
        # 前端认这个头来弹登录页 (别处转来的 401 不算)
        return JSONResponse({"detail": "需要登录"}, status_code=401, headers={"X-Login-Required": "1"})
    if path != CHANGE_PATH and is_default():
        return JSONResponse({"detail": "请先改掉初始口令"}, status_code=403, headers={"X-Password-Change": "1"})
    response = await call_next(request)
    # 这个请求可能换掉了口令或会话密钥 (改口令、导入整机数据): 旧会话已经作废, 就不能再续
    if seconds > RENEW_AFTER and age(request.cookies.get(COOKIE, "")) is not None:
        set_cookie(response, request)
    return response
