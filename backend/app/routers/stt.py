"""听写: 把一段录音变成文字, 再按库里的名字把听错的字改回来。"""
import logging
import time

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..config import VoiceConfig, store
from ..database import get_db
from ..services import heard, stt

log = logging.getLogger("storage.voice")
router = APIRouter(prefix="/api/voice", tags=["voice"])

MAX_BYTES = 12_000_000


def _has_whisper(voice: VoiceConfig) -> bool:
    return voice.whisper_enabled or voice.stt == "whisper"


def engine_of(voice: VoiceConfig) -> str:
    """实际会用谁。自动、或者点名要的那个用不了时, 按 本机 → Whisper → 浏览器 的顺序。"""
    can = {"local": not stt.why_not(), "whisper": _has_whisper(voice), "browser": True}
    return voice.stt if can.get(voice.stt) else next(e for e, ok in can.items() if ok)


@router.get("/stt")
def stt_status(warm: bool = False):
    voice = store.get().voice
    engine, reason = engine_of(voice), stt.why_not()
    if warm and engine == "local":
        stt.warm()
    return {"choice": voice.stt, "engine": engine,
            "local": {"ready": not reason, "reason": reason},
            "whisper": {"enabled": _has_whisper(voice)}}


def _whisper(voice: VoiceConfig, raw: bytes, name: str, kind: str) -> str:
    try:
        resp = httpx.post(
            voice.whisper_url.rstrip("/") + "/asr", timeout=120,
            # vad_filter: 没人说话的那段先去掉, 不然它会编出"谢谢观看"之类的话 (faster_whisper 才认)。
            # initial_prompt: 不给这句, 它有一半的时候写繁体。
            params={"task": "transcribe", "language": "zh", "output": "json", "vad_filter": "true",
                    "initial_prompt": "以下是普通话的句子, 用简体中文。"},
            files={"audio_file": (name or "rec.wav", raw, kind or "audio/wav")})
        resp.raise_for_status()
        return (resp.json().get("text") or "").strip()
    except (httpx.HTTPError, ValueError) as exc:
        log.error("whisper 失败: %s %s", type(exc).__name__, exc)
        raise HTTPException(502, "连不上 Whisper 服务, 去「设置 → 语音」看看地址") from exc


@router.post("/transcribe")
def transcribe(audio: UploadFile = File(...), partial: bool = False, db: Session = Depends(get_db)):
    """partial = 话还没说完, 只为了先显示出来, 日志里不记。"""
    raw = audio.file.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise HTTPException(413, "这段录音太长了")
    voice, started = store.get().voice, time.monotonic()
    engine = engine_of(voice)
    if engine == "local":
        try:
            said = stt.transcribe(raw)
        except stt.NotWav as exc:       # 没刷新过的旧页面还在传 webm / mp4
            if not _has_whisper(voice):
                raise HTTPException(415, "认不出这种录音, 刷新一下页面再说") from exc
            engine = "whisper"
    if engine == "whisper":
        said = _whisper(voice, raw, audio.filename, audio.content_type)
    elif engine == "browser":
        raise HTTPException(400, "没有可用的听写服务, 用浏览器自带的识别")
    text = heard.fix(said, db)
    ms = round((time.monotonic() - started) * 1000)
    if not partial:
        log.info("stt %s %dms %r%s", engine, ms, text[:80], f" (原话 {said[:80]!r})" if text != said else "")
    return {"text": text, "heard": said, "engine": engine, "ms": ms}


class Said(BaseModel):
    text: str


@router.post("/heard")
def correct(body: Said, db: Session = Depends(get_db)):
    """浏览器自带的识别没经过 /transcribe, 听错的名字从这里改。"""
    return {"text": heard.fix(body.text, db)}
