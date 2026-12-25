import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..config import store
from ..database import get_db
from ..llm.client import LLMError
from ..llm.intent import apply_operations, execute_intent, parse_intent
from ..schemas import IntentApply, IntentResult, VoiceQuery
from ..services.logbuffer import app_log

log = logging.getLogger("storage.voice")
router = APIRouter(prefix="/api/voice", tags=["voice"])


@router.post("/intent", response_model=IntentResult)
async def voice_intent(payload: VoiceQuery, db: Session = Depends(get_db)):
    cfg = store.get()
    text = (payload.text or "").strip()
    if not text:
        raise HTTPException(400, "empty text")

    # Confirmation flow: client echoes pending_action with confirmed=true.
    ctx = payload.context or {}
    if ctx.get("confirmed") and ctx.get("pending_action"):
        return execute_intent(db, text, {**ctx["pending_action"], "confidence": 1.0, "speech": ""}, cfg)

    # plan_only: 改数据的一律只出"待确认方案", 一个字都不落库。网页端总是传 true,
    # voice.confirm_before_apply 关着就不理它: 说得清楚的直接做, 说不清楚的仍然回方案。
    plan_only = bool(ctx.get("plan_only")) and cfg.voice.confirm_before_apply

    # 人看过本地的答案, 点了"让 AI 再想想"
    more = {"force_ai": True} if ctx.get("force_ai") else {}

    log.info("intent.parse text=%r plan_only=%s %s", text, plan_only, more)
    try:
        out = await parse_intent(text, db, cfg, **more)
    except LLMError as exc:
        app_log.error("LLM error for %r: %s", text, exc)
        raise HTTPException(502, f"模型{exc.why}。" + (
            "过会儿再试, 或者去「设置」检查 AI 模型" if more else
            "这句话要靠它才能听懂。简单点说不用模型也行, 比如「剪刀在哪」「拿了两节电池」"))

    parsed = out["parsed"]
    log.debug("intent.parsed %s", parsed)
    result = execute_intent(db, text, parsed, cfg, plan_only=plan_only)
    app_log.info("intent.done text=%r by=%s intent=%s stage=%s conf=%.2f executed=%s tx=%s ops=%d",
                 text, result.get("source"), result.get("intent"), result.get("stage"),
                 result.get("confidence", 0), result.get("executed"),
                 result.get("transaction_id"), len(result.get("operations") or []))
    return result


@router.post("/apply", response_model=IntentResult)
def voice_apply(payload: IntentApply, db: Session = Depends(get_db)):
    """执行用户在方案界面上确认过的操作。单事务, 不再调 LLM。

    这里不重新解析语句 —— 用户已经逐条挑好目标了, 再问一次 AI 只会引入新的猜错机会。
    """
    decisions = [d.model_dump() for d in payload.decisions]
    if not decisions:
        raise HTTPException(400, "没有要执行的操作")
    base = {
        "intent": "batch", "confidence": 1.0, "speech": "",
        "needs_confirmation": False, "pending_action": None,
        "candidates": [], "recommendations": [], "executed": False,
        "transaction_id": None, "operations": [], "stage": "applied",
        "plan_id": payload.plan_id, "raw": {"decisions": decisions},
    }
    result = apply_operations(db, payload.text or "", decisions, base)
    app_log.info("intent.apply plan=%s ops=%d executed=%s",
                 payload.plan_id, len(decisions), result.get("executed"))
    return result
