from fastapi import APIRouter, HTTPException

from ..config import AppConfig, store
from ..llm.client import LLMClient, LLMError
from ..schemas import ConfigPatch
from ..services import secrets

router = APIRouter(prefix="/api/settings", tags=["settings"])


def _redact(cfg: AppConfig) -> dict:
    """脱敏后的完整配置 (密钥打码 + `<field>_set` 标记)。逻辑见 services/secrets.py。"""
    return secrets.redact(cfg.model_dump())


def _clean_phrases(phrases: list[str]) -> list[str]:
    """去掉空的和重复的, 顺序照旧。界面上是一行一句, 最多留 30 句、每句 60 字。"""
    seen = dict.fromkeys(" ".join(p.split())[:60] for p in phrases)
    return [p for p in seen if p][:30]


@router.get("")
def get_settings():
    return _redact(store.get())


@router.patch("")
def update_settings(patch: ConfigPatch):
    # 只收这次真的改了的键; WebDAV 不在这里改 (见 routers/backup.py)。
    body = patch.model_dump(exclude_unset=True, exclude_none=True)
    if "phrases" in body.get("voice", {}):
        body["voice"]["phrases"] = _clean_phrases(body["voice"]["phrases"])
    store.update(body)
    # 机器人是长连接, 只有动了它自己的设置才重连: 改一句"可以这样说"不该让飞书掉一次线。
    if "telegram" in body:
        try:
            from ..services import telegram as _tg
            _tg.reload()
        except Exception:
            pass
    if "feishu" in body:
        try:
            from ..services import feishu as _fs
            _fs.reload()
        except Exception:
            pass
    return _redact(store.get())


@router.post("/test-llm")
async def test_llm():
    cfg = store.get()
    client = LLMClient(cfg.llm)
    try:
        result = await client.chat(
            [
                {"role": "system", "content": "Reply with the single word: pong."},
                {"role": "user", "content": "ping"},
            ]
        )
    except LLMError as exc:
        raise HTTPException(502, str(exc))
    return {"ok": True, "content": result["content"][:200]}
