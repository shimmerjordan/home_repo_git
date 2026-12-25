"""操作复核与改判 — 撤销一条流水, 或撤销后改到正确的目标上重做。

为什么需要它: 语音"存入充电宝"时后端会模糊匹配库存, 匹配错了就把库存加到了别人头上。
改判 = 硬回滚那条流水 + 对正确目标重新执行, **必须在同一个数据库事务里完成** ——
拆成前端两次调用的话, 中间失败会留下"撤销了但没重执行"的破损状态。

撤销语义是硬回滚(当作没发生), 不是反向补偿流水: 用户是来纠错的, 错误不该留在流水里。
撤销行为本身写进审计日志, 可追溯性不丢。
"""
from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .. import models
from ..database import get_db
from ..services import audit
from ..services.inventory import (
    UNDO_ADJUST,
    UNDOABLE_ACTIONS,
    location_path,
    record_stock_change,
    serialize_item,
    taken_quantity,
)

router = APIRouter(prefix="/api/revise", tags=["revise"])


class UndoBody(BaseModel):
    transaction_id: int


class RedirectTarget(BaseModel):
    item_id: int | None = None
    new_item_name: str | None = None


class RedirectBody(BaseModel):
    transaction_id: int
    target: RedirectTarget


def _load_undoable(db: Session, transaction_id: int) -> tuple[models.Transaction, models.Item]:
    """取出可撤销的流水 + 它的物品, 不满足条件直接 400。"""
    tx = db.get(models.Transaction, transaction_id)
    if not tx:
        raise HTTPException(404, "这条操作记录不存在, 可能已经被撤销过了")
    if tx.action not in UNDOABLE_ACTIONS:
        raise HTTPException(400, UNDO_ADJUST)
    item = db.get(models.Item, tx.item_id)
    if not item:
        raise HTTPException(400, "这条记录对应的物品已被删除, 无法撤销")

    # 护栏: 只能撤销该物品的最后一条流水。
    # 不是并发检测, 而是保证回滚本身有意义 —— 若中间飞书机器人又存入过,
    # 按原数量反算会得到错误的库存。
    latest = (
        db.query(models.Transaction)
        .filter(models.Transaction.item_id == tx.item_id)
        .order_by(models.Transaction.created_at.desc(), models.Transaction.id.desc())
        .first()
    )
    if latest and latest.id != tx.id:
        raise HTTPException(
            400, f"「{item.name}」在这次操作之后又被动过, 无法安全撤销。请到物品页手工调整"
        )
    return tx, item


def _rollback_tx(db: Session, tx: models.Transaction, item: models.Item) -> str:
    """硬回滚一条流水。返回一句人话描述。不 commit。"""
    before = serialize_item(item)
    moved_back = False

    if tx.action == "put_in":
        # 物品和这条流水同一刻产生, 又是它最早的一条, 说明物品就是这次操作建出来的 —— 连物品一起删。
        # 只看"最早"不够: CSV 导入的物品没有流水, 第一次补货再撤销会把整件物品删掉。
        earliest = (
            db.query(models.Transaction)
            .filter(models.Transaction.item_id == item.id)
            .order_by(models.Transaction.created_at.asc(), models.Transaction.id.asc())
            .first()
        )
        together = abs((tx.created_at - item.created_at).total_seconds()) < 2
        if earliest and earliest.id == tx.id and together:
            name = item.name
            db.delete(item)          # cascade 会一并删掉这条流水
            db.flush()
            audit.log(db, "item", before["id"], "delete", name=name,
                      before=before, after={"reason": "撤销新建"})
            return f"已撤销新建「{name}」, 物品记录一并移除"
        item.quantity = max(0, (item.quantity or 0) - (tx.quantity or 0))
    elif tx.action != "move":  # take_out / consume —— 当初减掉的加回来
        item.quantity = (item.quantity or 0) + taken_quantity(tx.quantity, tx.from_quantity)

    # 存入时顺便挪了地方, 或者就是挪地方: 挪回去。之后又在物品页改过位置的不动。
    if (tx.action in ("put_in", "move") and tx.from_location_id is not None and tx.location_id
            and item.location_id == tx.location_id != tx.from_location_id):
        was_at = db.get(models.Location, tx.from_location_id)
        # 删掉的位置 id 会被新位置用上, 核对是不是当时那一个。
        item.location_id = was_at.id if was_at and was_at.created_at <= tx.created_at else None
        moved_back = True

    item.updated_at = datetime.now()
    db.delete(tx)
    db.flush()
    db.expire(item, ["location"])
    audit.log(db, "item", item.id, "update", name=item.name,
              before=before, after=serialize_item(item))
    place = f", 位置改回{location_path(item.location) or '未登记'}" if moved_back else ""
    return f"已撤销, 「{item.name}」现在共 {item.quantity} 件{place}"


@router.post("/undo")
def undo(body: UndoBody, db: Session = Depends(get_db)):
    tx, item = _load_undoable(db, body.transaction_id)
    message = _rollback_tx(db, tx, item)
    db.commit()
    return {"ok": True, "message": message}


@router.post("/redirect")
def redirect(body: RedirectBody, db: Session = Depends(get_db)):
    """撤销原操作, 再把同样的动作施加到正确的目标上 —— 单事务, 要么全成要么全不动。"""
    if not body.target.item_id and not (body.target.new_item_name or "").strip():
        raise HTTPException(400, "请指定改判目标: 已有物品 id 或新物品名称")

    tx, item = _load_undoable(db, body.transaction_id)
    action = tx.action
    qty = tx.quantity or 0
    # 存入时说了放哪才带过去。取出的位置是认错的那件所在的地方, 跟正确的那件没关系。
    loc_id = tx.location_id if action in ("put_in", "move") else None
    origin_name = item.name

    if body.target.item_id and body.target.item_id == item.id:
        raise HTTPException(400, "改判目标和原目标是同一个物品")

    _rollback_tx(db, tx, item)

    # 解析新目标 —— 已有物品, 或按名字新建一个。
    if body.target.item_id:
        target_item = db.get(models.Item, body.target.item_id)
        if not target_item:
            raise HTTPException(404, "改判目标物品不存在")
        created = False
    else:
        name = body.target.new_item_name.strip()
        target_item = models.Item(name=name, quantity=0)
        db.add(target_item)
        db.flush()
        audit.log(db, "item", target_item.id, "create", name=name,
                  after=serialize_item(target_item))
        created = True

    if action == "move":        # 要挪的是正确的那件, 有几件挪几件; 家里没有的, 就是有了一件
        action, qty = ("move", target_item.quantity) if target_item.quantity else ("put_in", 1)
    new_tx = record_stock_change(db, target_item, action, qty, loc_id, note=f"改判自「{origin_name}」")
    db.commit()

    loc_text = location_path(target_item.location) if target_item.location else "未指定位置"
    verb = {"take_out": "取出", "put_in": "存入", "consume": "用完", "move": "挪动"}[action]
    prefix = "已新建并" if created else "已改为"
    return {
        "ok": True,
        "message": f"{prefix}{verb}「{target_item.name}」×{qty} ({loc_text}), 共 {target_item.quantity} 件",
        "item_id": target_item.id,
        "transaction_id": new_tx.id,
        "created": created,
    }
