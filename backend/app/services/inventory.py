"""Inventory CRUD + lookup helpers."""
from __future__ import annotations

import json
import re
import unicodedata
from collections import defaultdict
from datetime import datetime
from functools import lru_cache
from typing import Iterable

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from .. import knowledge, models


def location_path(loc: models.Location | None) -> str:
    if not loc:
        return ""
    parts: list[str] = []
    cur: models.Location | None = loc
    seen: set[int] = set()
    while cur and cur.id not in seen:
        parts.append(cur.name)
        seen.add(cur.id)
        cur = cur.parent
    return " / ".join(reversed(parts))


def alias_set(aliases: str | None) -> set[str]:
    return {a.strip().lower()
            for a in re.split(r"[,/，、;；]", aliases or "")
            if a.strip()}


# ---- 名字怎么算一样 -----------------------------------------------------------

_DIGIT = {c: i for i, cs in enumerate(("零〇", "一", "二两", "三", "四", "五", "六", "七", "八", "九")) for c in cs}
_CN_NUMBER = re.compile("[零〇一二两三四五六七八九十][零〇一二两三四五六七八九十百千]*")
_CN_PLACES = re.compile("(?:(.)千)?(?:零?(.)百)?(?:零?([^零〇]?)十)?(零?)(.)?")
# "两三个""三五个"是约数, 换成 23、35 就错了。
_ABOUT = {"一两", "两三", "二三", "三四", "四五", "五六", "六七", "七八", "八九", "三五", "三两"}


def _to_digits(s: str) -> str:
    """中文数字 → 阿拉伯数字, 说不清是几的原样留着。没有单位的一个字一个字念: 八四 → 84。"""
    if s in _ABOUT or s in "零〇":           # "零食"的零不是数
        return s
    if not re.search("[十百千]", s):
        return "".join(str(_DIGIT[c]) for c in s)
    m = _CN_PLACES.fullmatch(s)
    if not m or any(c and c not in _DIGIT for c in (m[1], m[2], m[3], m[5])):
        return s
    qian, bai, shi, ling, ge = m.groups()
    n = 1000 * _DIGIT.get(qian, 0) + 100 * _DIGIT.get(bai, 0)
    if shi is not None:
        n += 10 * _DIGIT.get(shi, 1)
    last = _DIGIT.get(ge, 0)
    if shi is None and last and not ling:   # 一百二 = 120
        last *= 10 if bai else 100
    return str(n + last)


def keyed(text: str | None) -> tuple[str, list[int]]:
    """name_key 的结果, 外加它的每个字在原文里的位置 (用来取回用户的原话)。"""
    chars = [(c, i) for i, raw in enumerate(text or "")
             for c in unicodedata.normalize("NFKC", raw).lower() if not c.isspace()]
    flat = "".join(c for c, _ in chars)
    out: list[tuple[str, int]] = []
    pos = 0
    for m in _CN_NUMBER.finditer(flat):
        out += chars[pos:m.start()]
        out += [(c, chars[m.start()][1]) for c in _to_digits(m.group())]
        pos = m.end()
    out += chars[pos:]
    key = "".join(c for c, _ in out)
    ordinal = {m.start() for m in re.finditer(r"第(?=\d+[层格排列号])", key)}
    out = [x for i, x in enumerate(out) if i not in ordinal]
    return "".join(c for c, _ in out), [i for _, i in out]


@lru_cache(maxsize=16384)
def name_key(s: str | None) -> str:
    """比名字用。登记的和说的常常不是同一种写法, 换成同一种再比:
    空格、大小写、全半角, 五号电池 / 5号电池, 第二层 / 第2层 / 二层。"""
    return keyed(s)[0]


def key_at(text: str, key: str, start: int) -> bool:
    """text (换过写法的) 从 start 起是不是 key。数字要整个对上: "书桌10"里没有"书桌1"。"""
    end = start + len(key)
    return (text.startswith(key, start)
            and not (key[:1].isdigit() and text[start - 1:start].isdigit())
            and not (key[-1:].isdigit() and text[end:end + 1].isdigit()))


def mentions(text: str, key: str) -> bool:
    return any(key_at(text, key, m.start()) for m in re.finditer(re.escape(key), text)) if key else False


@lru_cache(maxsize=1)
def _things() -> dict[str, knowledge.Thing]:
    out: dict[str, knowledge.Thing] = {}
    for t in knowledge.THINGS:
        for n in (t.name, *t.aliases):
            out.setdefault(name_key(n), t)
    return out


def thing_named(key: str) -> knowledge.Thing | None:
    """词典里就叫这个名字 (或别名) 的那一样。key 是 name_key 换过写法的。"""
    return _things().get(key)


def synonyms(key: str) -> set[str]:
    """跟它是同一样东西的其他叫法。两边总得有一个是通用叫法: 说"螺丝刀"或"改锥"都能找到
    "螺丝刀", 但两个别名之间不互相顶替 —— 词典的别名写得再仔细, 也难免有"单反""微单"这样的。

    "雨衣"和"一次性雨衣"不算: 多几个字的那个是其中一种, 不是另一个叫法。
    """
    thing = thing_named(key)
    if not thing:
        return set()
    name = name_key(thing.name)
    also = {name_key(a) for a in thing.aliases} if key == name else {name}
    return {n for n in also if not (n.endswith(key) or key.endswith(n))}


def item_keys(item: models.Item) -> set[str]:
    """一件东西的全部叫法: 名称、别名、名称去掉括号里的说明 ("口罩（50只）")。"""
    name = name_key(item.name)
    return {name, re.sub(r"\(.*?\)", "", name) or name, *map(name_key, alias_set(item.aliases))}


def same_name_items(items: list[models.Item], name: str | None) -> list[models.Item]:
    """就叫这个名字 (或别名) 的全部物品, 同名的可能分布在多个位置。

    一件都没有时再看词典里的同义词: 登记的是"螺丝刀", 说"改锥"也算。
    """
    want = name_key(name)
    if not want:
        return []
    own = [it for it in items if want in item_keys(it)]
    also = synonyms(want)
    if own or not also:
        return own
    return [it for it in items if also & item_keys(it)]


class Places:
    """认位置: 就是那个名字, 或者一层层说 ("书架第三层""客厅的柜子")。"""

    _JOIN = re.compile(r"(?:的|里面|里边|里头|上面|上边|上头|里|上|中|/|>|-)*")
    # 说的是一类家具, 不是登记的名字。只在说清了是哪间屋时才拿它去对。
    _KIND = {"柜子": "柜", "架子": "架", "箱子": "箱", "盒子": "盒", "桌子": "桌", "抽屉": "抽屉"}

    def __init__(self, locations: list[models.Location]):
        self.by_name: dict[str, list[models.Location]] = defaultdict(list)
        for loc in locations:
            if name_key(loc.name):
                self.by_name[name_key(loc.name)].append(loc)
        # 登记的是"书桌1", 平时只说"书桌"。有书桌1、书桌2 时两个都算, 让人挑。
        for short in {re.sub(r"\d+号?$", "", n) for n in self.by_name} - set(self.by_name):
            if len(short) > 1:
                self.by_name[short] = [loc for loc in locations if short in name_key(loc.name)]
        self._names = sorted(self.by_name, key=len, reverse=True)

    @staticmethod
    def _within(loc: models.Location, outer: list[models.Location]) -> bool:
        seen, cur = set(), loc.parent
        while cur and cur.id not in seen:
            if cur in outer:
                return True
            seen.add(cur.id)
            cur = cur.parent
        return False

    def read(self, text: str, start: int = 0) -> tuple[int, list[models.Location]]:
        """从 start 起读一个位置, 返回 (读到哪, 对得上的位置)。读不出来就是 (start, [])。"""
        end, found, pos = start, [], start
        while True:
            name = next((n for n in self._names if key_at(text, n, pos)), "")
            here = self.by_name.get(name, [])
            if found:
                here = [loc for loc in here if self._within(loc, found)]
                if not here:
                    name = next((k for k in self._KIND if text.startswith(k, pos)), "")
                    tail = self._KIND.get(name)
                    here = list(dict.fromkeys(
                        loc for n, locs in self.by_name.items() if tail and n.rstrip("0123456789").endswith(tail)
                        for loc in locs if self._within(loc, found)))
            if not here:
                return end, found
            end, found = pos + len(name), here
            pos = self._JOIN.match(text, end).end()

    def resolve(self, said: str | None) -> list[models.Location]:
        """说的是哪个位置。恰好一个就是它; 有好几个说明没说清, 要让人挑。

        有精确名就只看精确名, 其次是一层层说的, 都不是才收集**全部**名字沾边的 ——
        取第一个沾边的会让"书桌1"静默落到"书桌10"上。
        """
        key = name_key(said)
        if not key:
            return []
        if key in self.by_name:
            return self.by_name[key]
        end, found = self.read(key)
        if found and self._JOIN.fullmatch(key, end):
            return found
        return list(dict.fromkeys(
            loc for name, locs in self.by_name.items() for loc in locs
            if key in name or mentions(key, name) or key in name_key(location_path(loc))))


def serialize_item(item: models.Item) -> dict:
    return {
        "id": item.id,
        "name": item.name,
        "aliases": item.aliases or "",
        "category": item.category or "",
        "tags": item.tags or "",
        "quantity": item.quantity,
        "price": item.price,
        "note": item.note or "",
        "location_id": item.location_id,
        "pos_x": item.pos_x,
        "pos_z": item.pos_z,
        "location_path": location_path(item.location) if item.location else None,
        "created_at": item.created_at,
        "updated_at": item.updated_at,
    }


def _parse_geometry(raw: str | None) -> dict | None:
    if not raw:
        return None
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else None
    except (ValueError, TypeError):
        return None


def locations_inside(locations: list[models.Location], roots: list[int]) -> set[int]:
    """这几个位置和它们里面的所有位置。"客厅"包括客厅里的药箱。"""
    children: dict[int | None, list[int]] = defaultdict(list)
    for loc in locations:
        children[loc.parent_id].append(loc.id)
    inside, stack = set(), list(roots)
    while stack:
        cur = stack.pop()
        if cur not in inside:
            inside.add(cur)
            stack.extend(children[cur])
    return inside


def serialize_location(loc: models.Location) -> dict:
    return {
        "id": loc.id,
        "uuid": loc.uuid or "",
        "name": loc.name,
        "kind": loc.kind,
        "parent_id": loc.parent_id,
        "note": loc.note or "",
        "geometry": _parse_geometry(loc.geometry),
        "full_path": location_path(loc),
        "created_at": loc.created_at,
    }


# 能撤销的流水 (与 routers/revise.py 保持一致)。盘点 (adjust) 是直接写一个数, 写错了再写一次就行。
UNDOABLE_ACTIONS = {"take_out", "put_in", "consume", "move"}
UNDO_ADJUST = "盘点的记录不能撤销, 直接改数量就行"


def apply_quantity_delta(item, action: str, qty: int, loc_id: int | None) -> None:
    """按动作改物品的数量与位置。只动 item, 要连流水一起记用 record_stock_change。

    adjust 是绝对赋值 (手动盘点"现在还剩 N 个"), move 只换位置, 其余是增减。
    """
    if action in ("take_out", "consume"):
        item.quantity = max(0, (item.quantity or 0) - qty)
    elif action == "put_in":
        item.quantity = (item.quantity or 0) + qty
        if loc_id:
            item.location_id = loc_id
    elif action == "adjust":
        item.quantity = qty
    elif action == "move" and loc_id:
        item.location_id = loc_id
    item.updated_at = datetime.now()


def record_stock_change(db: Session, item: models.Item, action: str, qty: int,
                        loc_id: int | None = None, note: str = "") -> models.Transaction:
    """改物品的数量和位置, 同时记一条流水。flush, 不 commit。

    流水里存下改之前的样子, 撤销时照着还: 只剩 2 件却取出 5 件, 撤销只能还 2 件。
    存入时没说放哪就不写 location_id, 不能拿物品原来的位置顶上 —— 改判时会把它当成
    "这次说了放哪", 把正确的那件搬到认错的那件的位置去。
    """
    had, was_at = item.quantity or 0, item.location_id
    apply_quantity_delta(item, action, qty, loc_id)
    tx = models.Transaction(
        item_id=item.id, action=action, quantity=qty, note=note,
        location_id=loc_id if action == "put_in" else loc_id or was_at,
        from_quantity=had, from_location_id=was_at or 0,
    )
    db.add(tx)
    db.flush()
    db.expire(item, ["location"])       # 关系还缓存着旧位置, 后面拼话术会说错地方
    return tx


def taken_quantity(quantity: int | None, from_quantity: int | None) -> int:
    """取出 / 用完时真正减掉了几件: 只剩 2 件却说拿了 5 件, 就是 2 件。老流水没记当时剩几件, 照说的算。"""
    return quantity or 0 if from_quantity is None else min(quantity or 0, from_quantity)


def still_out(db: Session, item_ids: Iterable[int] | None = None) -> dict[int, dict]:
    """拿走了还没放回来的: {物品 id: {qty, last_take, last_take_loc}}。不给 item_ids 就算全部。

    按时间走一遍流水: 取出加, 放回和用掉减, 减到 0 为止 —— 多放进去的是新买的, 不是还回来的。
    盘点和挪动跟借还没关系, 不算。
    """
    tx = models.Transaction
    taken = db.query(tx.item_id).filter(tx.action == "take_out")
    if item_ids is not None:
        taken = taken.filter(tx.item_id.in_(list(item_ids)))
    ids = [i for (i,) in taken.distinct()]
    if not ids:
        return {}
    rows = (
        db.query(tx.item_id, tx.action, tx.quantity, tx.from_quantity, tx.created_at, tx.location_id)
        .filter(tx.item_id.in_(ids), tx.action.in_(("take_out", "put_in", "consume")))
        .order_by(tx.created_at.asc(), tx.id.asc())
    )
    out: dict[int, dict] = {}
    for item_id, action, quantity, from_quantity, created_at, location_id in rows:
        slot = out.setdefault(item_id, {"qty": 0, "last_take": None, "last_take_loc": None})
        if action == "take_out":
            slot["qty"] += taken_quantity(quantity, from_quantity)
            slot.update(last_take=created_at, last_take_loc=location_id)
        else:
            slot["qty"] = max(0, slot["qty"] - quantity)
            if not slot["qty"]:
                slot.update(last_take=None, last_take_loc=None)
    return {i: slot for i, slot in out.items() if slot["qty"] > 0}


def serialize_transaction(tx: models.Transaction) -> dict:
    # 存入时没说放哪, 就是放回了原来的地方。
    place = tx.location if tx.location_id or tx.action != "put_in" else tx.from_location
    return {
        "id": tx.id,
        "item_id": tx.item_id,
        "item_name": tx.item.name if tx.item else "",
        "action": tx.action,
        "quantity": tx.quantity,
        "location_id": place.id if place else None,
        "location_path": location_path(place) if place else None,
        "from_location_path": location_path(tx.from_location) or None if tx.action == "move" else None,
        "note": tx.note or "",
        "created_at": tx.created_at,
        # 先给个保守默认。列表接口会用 annotate_undoable 批量覆盖成真实值。
        "undoable": False,
        "undo_note": "",
    }


def annotate_undoable(db: Session, rows: list[dict]) -> list[dict]:
    """给一批已序列化的流水标上"能不能撤销"。

    判据与 /api/revise/undo 的护栏完全一致:
      1. action 必须是 take_out / put_in / consume / move;
      2. 必须是该物品**最后一条**流水 —— 否则按原数量反算会得到错误库存
         (中间可能有飞书机器人又存入过);
      3. 物品还在。

    第 2 条前端算不出来: 它只拿到最近 N 条, 看不到窗口外的更晚流水。
    这里用一条 GROUP BY 拿到每个物品的最后一条 id, 不做 N+1。
    """
    if not rows:
        return rows
    item_ids = {r["item_id"] for r in rows if r.get("item_id")}
    if not item_ids:
        return rows
    latest: dict[int, int] = dict(
        db.query(models.Transaction.item_id, func.max(models.Transaction.id))
        .filter(models.Transaction.item_id.in_(item_ids))
        .group_by(models.Transaction.item_id)
        .all()
    )
    alive = {
        i for (i,) in db.query(models.Item.id).filter(models.Item.id.in_(item_ids)).all()
    }
    for r in rows:
        if r["action"] not in UNDOABLE_ACTIONS:
            r["undoable"] = False
            r["undo_note"] = UNDO_ADJUST
        elif r["item_id"] not in alive:
            r["undoable"] = False
            r["undo_note"] = "物品已经删掉了, 不能撤销"
        elif latest.get(r["item_id"]) != r["id"]:
            r["undoable"] = False
            r["undo_note"] = f"「{r['item_name']}」在这之后又被动过, 要先撤销后面那次"
        else:
            r["undoable"] = True
            r["undo_note"] = ""
    return rows


# --- Search helpers (keyword-based pre-filter for LLM intent) ---

CN_PUNCT = "，。、；：！？“”‘’（）【】《》"


def _tokenize(text: str) -> list[str]:
    """Cheap tokenizer that works for mixed CN/EN: collapses whitespace, drops punctuation,
    and emits 2/3-char rolling shingles for CJK plus whole tokens for ASCII words."""
    text = (text or "").strip()
    for ch in CN_PUNCT:
        text = text.replace(ch, " ")
    tokens: list[str] = []
    buf_cjk: list[str] = []
    word: list[str] = []

    def flush_cjk():
        if buf_cjk:
            seg = "".join(buf_cjk)
            tokens.append(seg)
            for n in (2, 3):
                if len(seg) > n:
                    for i in range(len(seg) - n + 1):
                        tokens.append(seg[i : i + n])
            buf_cjk.clear()

    def flush_word():
        if word:
            tokens.append("".join(word).lower())
            word.clear()

    for ch in text:
        if "一" <= ch <= "鿿":
            flush_word()
            buf_cjk.append(ch)
        elif ch.isalnum():
            flush_cjk()
            word.append(ch)
        else:
            flush_cjk()
            flush_word()
    flush_cjk()
    flush_word()
    # Dedup, keep order.
    seen: set[str] = set()
    out: list[str] = []
    for t in tokens:
        if len(t) >= 1 and t not in seen:
            seen.add(t)
            out.append(t)
    return out


def search_items(db: Session, query: str, limit: int = 20,
                 include_depleted: bool = False) -> list[models.Item]:
    """Score items by token overlap against name/aliases/category/tags.

    `include_depleted=False` (default) hides items whose quantity has dropped to
    0 (i.e. "用完了"). The voice/intent path uses this default so "充电宝在哪"
    after the user said "我用完了充电宝" won't surface the depleted record.
    The "待补充" UI passes include_depleted=True via the dedicated endpoint.
    """
    tokens = _tokenize(query)
    if not tokens:
        q = db.query(models.Item)
        if not include_depleted:
            q = q.filter(models.Item.quantity > 0)
        return q.limit(limit).all()

    # Build OR-of-LIKE for each token so the DB pre-filters.
    conds = []
    for t in tokens:
        like = f"%{t}%"
        conds.append(models.Item.name.ilike(like))
        conds.append(models.Item.aliases.ilike(like))
        conds.append(models.Item.category.ilike(like))
        conds.append(models.Item.tags.ilike(like))
    base_query = db.query(models.Item).filter(or_(*conds))
    if not include_depleted:
        base_query = base_query.filter(models.Item.quantity > 0)
    rows: Iterable[models.Item] = base_query.all()

    def score(item: models.Item) -> float:
        haystack = " ".join([
            item.name or "",
            item.aliases or "",
            item.category or "",
            item.tags or "",
            item.note or "",
        ]).lower()
        s = 0.0
        for t in tokens:
            if not t:
                continue
            tl = t.lower()
            if tl in (item.name or "").lower():
                s += 3.0
            if tl in (item.aliases or "").lower():
                s += 2.5
            if tl in (item.category or "").lower():
                s += 1.2
            if tl in (item.tags or "").lower():
                s += 1.0
            if tl in haystack:
                s += 0.3
            # Length bonus to favor matches of longer tokens.
            s += min(len(t), 4) * 0.1
        return s

    scored = sorted(((score(i), i) for i in rows), key=lambda x: x[0], reverse=True)
    return [i for s, i in scored if s > 0][:limit]
