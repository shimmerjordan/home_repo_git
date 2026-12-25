"""Telegram bot — long-polling worker.

Why long-polling? It is the canonical way to run a Telegram bot WITHOUT a public
IP / port-forwarding / reverse tunnel: the NAS makes an outbound HTTPS GET to
`api.telegram.org/bot<token>/getUpdates?timeout=25` which blocks server-side for
up to 25s waiting for new messages. As soon as a message arrives Telegram returns
it; we ack by sending the next offset.

The same architectural pattern (background asyncio task in the FastAPI process
making outbound HTTPS / WebSocket calls) is what Lark Stream Mode, QQ Bot
WebSocket, and Slack Socket Mode all do — only the protocol differs.
"""
from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

import httpx

from ..config import store
from ..database import SessionLocal
from ..services import botflow
from ..services.logbuffer import app_log

log = logging.getLogger("storage.telegram")

_task: asyncio.Task | None = None
_reload_event: asyncio.Event | None = None
_last_offset: int = 0
_loop_iterations = 0
_bot_username: str | None = None


def _api_url(token: str, method: str) -> str:
    return f"https://api.telegram.org/bot{token}/{method}"


async def _get_bot_username(token: str) -> str:
    """缓存 bot 自己的 @用户名 —— 剥前缀只能剥自己的。
    剥任意 @xxx 会把一句说给别人听的「@张三 确认」当成对机器人的确认,
    直接执行发言者挂起的高风险操作 (删档)。"""
    global _bot_username
    if _bot_username is None:
        try:
            async with httpx.AsyncClient(timeout=10) as c:
                r = await c.get(_api_url(token, "getMe"))
            _bot_username = ((r.json().get("result") or {}).get("username") or "")
        except Exception as exc:
            log.warning("telegram getMe 失败, 暂不剥 @前缀: %s", exc)
            return ""
    return _bot_username


async def _send_message(token: str, chat_id: int, text: str) -> None:
    if not token:
        return
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            await client.post(
                _api_url(token, "sendMessage"),
                json={"chat_id": chat_id, "text": text[:4000]},
            )
    except Exception as exc:
        log.warning("telegram send failed: %s", exc)


async def _handle_update(update: dict[str, Any], cfg) -> None:
    message = update.get("message") or update.get("channel_post") or update.get("edited_message")
    if not message:
        return
    text = (message.get("text") or "").strip()
    if not text:
        return
    chat = message.get("chat") or {}
    chat_id = chat.get("id")
    from_user = message.get("from") or {}
    user_id = from_user.get("id")
    # 频道消息 / 超级群匿名管理员按 Telegram Bot API 都没有 from 字段
    # ("may be empty for messages sent to channels"), 于是 user_id 是 None。
    # str(None) 是非空字符串 "None", 会骗过 botflow 的空身份守卫, 让整个
    # 群/频道共用同一个 pending 槽位 —— 必须显式落到 "" 才能被守卫挡住。
    sender_id = "" if user_id is None else str(user_id)

    # SELF-ECHO GUARD: Telegram normally doesn't deliver the bot's own messages
    # back via getUpdates, but `from.is_bot` is a cheap defensive check —
    # ignore any bot-authored message (including our own) so we never reply to
    # a reply. The getUpdates offset is already a dedup mechanism so we don't
    # need a separate message_id cache.
    if from_user.get("is_bot"):
        log.info("telegram: skipping bot-authored message from %s", user_id)
        return

    tg_cfg = cfg.telegram
    allowed_chats = [str(x) for x in (tg_cfg.allowed_chat_ids or [])]
    allowed_users = [str(x) for x in (tg_cfg.allowed_user_ids or [])]
    if allowed_chats and str(chat_id) not in allowed_chats:
        log.info("telegram: chat %s not in whitelist", chat_id)
        return
    if allowed_users and str(user_id) not in allowed_users:
        log.info("telegram: user %s not in whitelist", user_id)
        return

    # Strip leading bot command like "/find" or "/find@my_bot".
    if text.startswith("/"):
        space = text.find(" ")
        text = text[space + 1:].strip() if space != -1 else ""
    # 群聊 privacy mode 默认开启, 用户唤起机器人的常规做法就是 "@mybot 确认"。
    # 不剥掉这个前缀, classify_reply 的整句锚定会判成 "other", botflow 会把
    # 刚存的待确认方案丢掉 —— 用户确认了一次反而要从头再来。
    # 但只能剥机器人自己的用户名: privacy mode 关闭时机器人能看到群里所有
    # 消息, 剥任意 @xxx 会把一句说给别人听的「@张三 确认」当成对机器人的
    # 确认, 直接执行发言者挂起的高风险操作。拿不到用户名时索性不剥 ——
    # 代价只是「@mybot 确认」这一种说法不灵 (可以直接说「确认」或回复机器人
    # 那条消息), 而错剥的代价是执行别人没打算触发的删档, 两者不对等。
    uname = await _get_bot_username(tg_cfg.bot_token)
    if uname:
        text = re.sub(rf"^@{re.escape(uname)}\s*", "", text, flags=re.IGNORECASE).strip()
    if not text:
        await _send_message(tg_cfg.bot_token, chat_id,
                            "怎么帮你? 试试 充电宝在哪 / 我刚拿了卷尺 / 我发烧了")
        return

    app_log.info("telegram chat=%s from=%s text=%r", chat_id, user_id, text[:120])

    db = SessionLocal()
    try:
        reply = await botflow.handle_bot_message(
            "telegram", str(chat_id), sender_id, text, db, cfg)
    finally:
        db.close()
    await _send_message(tg_cfg.bot_token, chat_id, reply)


async def _polling_loop() -> None:
    """Main worker. Restartable via `reload()`."""
    global _last_offset, _loop_iterations
    while True:
        _loop_iterations += 1
        cfg = store.get()
        tg_cfg = cfg.telegram
        if not tg_cfg.enabled or not tg_cfg.bot_token:
            # 关闭态: 无 timeout 挂起, 只有 settings PATCH → reload() 才唤醒。
            # 以前是 wait_for(..., 10) 每 10s 空醒一次, 在 NAS 上是纯功耗底噪。
            await _reload_event.wait()
            _reload_event.clear()
            continue
        try:
            async with httpx.AsyncClient(timeout=35) as client:
                resp = await client.get(
                    _api_url(tg_cfg.bot_token, "getUpdates"),
                    params={"offset": _last_offset, "timeout": 25,
                            "allowed_updates": '["message","channel_post"]'},
                )
            if resp.status_code == 401:
                log.error("telegram: 401 unauthorized — token is wrong, pausing 60s")
                await asyncio.sleep(60)
                continue
            data = resp.json()
            if not data.get("ok"):
                log.warning("telegram getUpdates not ok: %s", data)
                await asyncio.sleep(10)
                continue
            for upd in data.get("result", []):
                _last_offset = max(_last_offset, int(upd["update_id"]) + 1)
                try:
                    await _handle_update(upd, cfg)
                except Exception as exc:
                    log.exception("telegram handle update: %s", exc)
        except asyncio.CancelledError:
            raise
        except httpx.HTTPError as exc:
            log.warning("telegram http: %s", exc)
            await asyncio.sleep(5)
        except Exception as exc:
            log.exception("telegram loop: %s", exc)
            await asyncio.sleep(5)


def start() -> None:
    """Called once at FastAPI startup. Safe to call again — re-uses existing task."""
    global _task, _reload_event
    if _task is None or _task.done():
        # 每次真正起新任务都建新 Event —— 若沿用旧对象, 它可能绑在上一个
        # (已关闭的) event loop 上, 下次 wait() 会抛 "attached to a different loop"
        # (测试里每个用例都是独立的 asyncio.run(), 生产里 start() 通常只调一次)。
        _reload_event = asyncio.Event()
        _task = asyncio.create_task(_polling_loop(), name="telegram-poller")
        app_log.info("telegram poller started")


def reload() -> None:
    """Bump the loop so a fresh config (new token / enabled flip) takes effect."""
    global _bot_username
    _bot_username = None  # 换了 token 就是换了机器人, 缓存的用户名跟着作废。
    if _reload_event is not None:
        try:
            _reload_event.set()
        except RuntimeError:
            pass  # Event loop not yet running


def stop() -> None:
    global _task
    if _task and not _task.done():
        _task.cancel()
    _task = None
