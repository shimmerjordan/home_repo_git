"""自动补全物品缺的信息: 还缺多少、现在补、补了什么、撤销。规则都在 services/enrich.py。"""
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .. import models
from ..database import get_db
from ..llm.client import LLMError
from ..services import enrich

router = APIRouter(prefix="/api/enrich", tags=["enrich"])


class UndoBody(BaseModel):
    batch: str = Field(pattern=r"^\d+$")
    item_id: int | None = None              # 不给就撤销整批


class SuggestBody(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    category: str = ""
    aliases: str = ""
    tags: str = ""
    note: str = ""
    location_id: int | None = None


@router.get("")
def status(db: Session = Depends(get_db)):
    """missing 是还缺信息又没补过的件数; running 时 done / total 是进度; error 是上次为什么没问成模型。"""
    return enrich.status(db)


@router.post("/run", status_code=202)
def run(db: Session = Depends(get_db)):
    """把缺的都补上。排上队就返回, 进度看 GET /api/enrich。"""
    enrich.enqueue_all(db)
    return enrich.status(db)


@router.get("/history")
def history(limit: int = Query(200, ge=1, le=1000), db: Session = Depends(get_db)):
    return enrich.history(db, limit)


@router.post("/undo")
def undo(body: UndoBody, db: Session = Depends(get_db)):
    """撤销一批或其中一件。后来又改过的栏目不动, 名字列在 kept 里。"""
    return enrich.undo(db, body.batch, body.item_id)


@router.post("/suggest")
async def suggest(body: SuggestBody, db: Session = Depends(get_db)):
    """给正在填的一件物品提建议, 只含空着的栏目, 不写库。"""
    body.name = body.name.strip()
    if not body.name:
        raise HTTPException(400, "还没有名字")
    location = db.get(models.Location, body.location_id) if body.location_id else None
    try:
        return await enrich.suggest(db, body, location)
    except LLMError as exc:
        raise HTTPException(502, f"模型{exc.why}") from exc
