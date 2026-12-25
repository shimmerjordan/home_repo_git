import csv
import io
import json
import math
import re
import unicodedata
from collections import defaultdict
from datetime import datetime

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session, joinedload

from .. import models, schemas
from ..database import get_db
from ..services import audit, backup
from ..services.inventory import (
    annotate_undoable,
    location_path,
    locations_inside,
    record_stock_change,
    search_items,
    serialize_item,
    serialize_location,
    serialize_transaction,
    still_out,
)

router = APIRouter(prefix="/api/items", tags=["items"])

# ---- 表格 (CSV) 导出 ----

CSV_COLUMNS = [
    "name", "aliases", "category", "tags",
    "quantity", "price",
    "container_uuid", "container_path",
    "pos_x", "pos_z", "note",
]

# 参考块的标题里不能有英文逗号和引号: csv 会给这一格加引号, 旧版只认行首的 #, 就把它当成一件物品登记了
# (旧版自己导出的正是这样, 所以老文件里会混进一件叫这个名字的"物品", 见 _read_table)。
_REF_TITLE = "# === 容器参考 === 请留着下面这些行 · 换台机器导入时靠它还原位置"


def _build_csv(rows: list[list], db: Session, filename: str, *, hints: tuple[str, ...] = ()) -> StreamingResponse:
    """物品在前, 末尾附上所有位置 (# 开头)。旧版读到 # 就跳过, 新加的内容只能往 # 行里放。"""
    buf = io.StringIO()
    buf.write("\ufeff")  # UTF-8 BOM (Excel-friendly)
    writer = csv.writer(buf)
    quoted = csv.writer(buf, quoting=csv.QUOTE_ALL)
    for hint in hints:
        writer.writerow([hint])
    if hints:
        writer.writerow([])

    writer.writerow(CSV_COLUMNS)
    for r in rows:
        (quoted if r[0].lstrip().startswith("#") else writer).writerow(r)       # 名字以 # 开头的加引号, 才不会当成注释

    writer.writerow([])
    writer.writerow([_REF_TITLE])
    writer.writerow(["#uuid", "name", "path", "kind", "levels", "detail"])
    one_line = lambda text: re.sub(r"[\r\n]+", " ", text)           # 旧版按行去掉 #, 换行会把后半截漏出来
    for loc in db.query(models.Location).order_by(models.Location.id).all():
        geo = serialize_location(loc)["geometry"] or {}
        detail = {"parent": loc.parent.uuid if loc.parent else "", "note": loc.note or "", "geometry": geo}
        writer.writerow([
            "# " + (loc.uuid or ""), one_line(loc.name), one_line(location_path(loc)), loc.kind,
            int(geo.get("levels") or 0), json.dumps(detail, ensure_ascii=False, separators=(",", ":")),
        ])
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---- 表格 (CSV) 导入: 读懂 → 算出要改什么 → (预览到此为止) → 照着改 ----

def _decode_csv(raw: bytes) -> str:
    """中文 Windows 上的 Excel 存出来的 CSV 是 GBK。都解不开就退回去, 不能把乱码写进库里。"""
    if raw[:4] == b"PK\x03\x04":
        raise HTTPException(400, "这是 Excel 工作簿或者备份包, 不是 CSV。表格请另存为 CSV 再导入; 备份包到 设置 → 备份 里恢复")
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            pass
    raise HTTPException(400, "认不出这个文件的文字编码, 请另存为 UTF-8 的 CSV 再导入")


# 表头的各种叫法, 比的时候不看大小写、空格、下划线和括号里的说明。同一栏有好几列的, 取有内容的那列。
_HEADERS = {label: column for column, labels in {
    "name": "name item 名称 名字 物品 物品名 物品名称 品名 东西 商品 商品名 商品名称",
    "aliases": "aliases alias 别名 又叫 又名 别称 俗称 其他叫法 其它叫法 其他名称",
    "category": "category 分类 类别 类型 种类 品类",
    "tags": "tags tag 标签 用途",
    "quantity": "quantity qty 数量 库存 库存数量 件数 个数 现有数量 剩余 剩余数量",
    "price": "price 价格 单价 价钱 购买价格 买入价",
    "container_uuid": "containeruuid locationuuid 容器编号 位置编号 容器uuid 位置uuid",
    "container_path": "containerpath locationpath location 位置 存放位置 所在位置 收纳位置 存放地点 地点 放在哪 放在哪里 容器",
    "pos_x": "posx", "pos_z": "posz",
    "note": "note notes remark 备注 说明 描述 备注说明",
}.items() for label in labels.split()}


def _header(cell: str) -> str | None:
    label = re.sub(r"[(\[【].*|[\s_*:-]", "", unicodedata.normalize("NFKC", cell)).lower()
    return _HEADERS.get(label)


# 有人会在该空着的格子里写"无"或者画一道杠
_BLANK = {"", "-", "--", "—", "/", "?", "无", "没有", "未知", "不详", "不知道", "不记得", "忘了", "未指定", "未指定位置", "n/a", "na", "null", "none"}
_ABOUT = r"(?:大约|约|大概|差不多|一共|共|还剩|还有|剩|≈|~|x|×)?"
_NUMBER = r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?(?:e\+?\d+)?|\.\d+"
_CN_DIGIT = {c: n for n, c in enumerate("一二三四五六七八九", 1)} | {"两": 2}
_QUANTITY = re.compile(
    _ABOUT + rf"(?:(?P<n>{_NUMBER})|(?P<half>半)|(?P<tens>[一二两三四五六七八九]?十)?(?P<ones>[一二两三四五六七八九])?(?P<big>[百千])?)"
    r"多?(?P<unit>打|pcs?|[个只支枝瓶盒包袋卷块条件把张片双对副套本台部根颗粒枚板罐桶箱捆组份听管盆顶床盏提串贴束杯碗筒节架辆棵])?"
    r"(?:左右|上下|多|\+)?")
_PRICE = re.compile(
    _ABOUT + rf"(?:¥|rmb|cny|人民币)*(?P<n>{_NUMBER})(?P<wan>万)?(?:(?:元|块钱|块|圆)(?P<jiao>\d)?|(?P<mao>[角毛])|rmb|cny)?[角毛]?"
    r"(?:左右|多|\+)?(?:[/每].{1,3})?")


def _plain(text: str) -> str:
    return re.sub(r"\s", "", unicodedata.normalize("NFKC", text)).lower()


def _unreadable(what: str, text: str) -> ValueError:
    return ValueError(f"{what}「{text}」" + ("不能是负数" if re.match(r"-\d", _plain(text)) else "看不懂, 写成数字就行"))


def _read_quantity(text: str) -> float | None:
    """「约3」「2 个」「1,000」「两盒」「一打」。空着是 None; 看不懂的抛 ValueError, 里面是给人看的原因。"""
    said = _plain(text)
    if said in ("无", "没有", "没了", "用完", "用完了"):
        return 0
    if said in _BLANK:
        return None
    m = _QUANTITY.fullmatch(said)
    if not m or not any(m[k] for k in ("n", "half", "tens", "ones")) or (m["big"] and (m["tens"] or not m["ones"])):
        raise _unreadable("数量", text)
    if m["n"]:
        value = float(m["n"].replace(",", ""))
    elif m["half"]:
        value = 0.5
    else:
        tens = m["tens"] and _CN_DIGIT.get(m["tens"][0], 1) * 10
        value = ((tens or 0) + _CN_DIGIT.get(m["ones"], 0)) * {"百": 100, "千": 1000}.get(m["big"], 1)
    value *= 12 if m["unit"] == "打" else 1
    if value >= 1e9:
        raise ValueError(f"数量「{text}」太大了")
    return value


def _read_price(text: str) -> float | None:
    """「¥12.5」「1,299 元」「12块5」「1.2万」「约30/盒」。规矩同 _read_quantity。"""
    said = _plain(text)
    if said in _BLANK:
        return None
    if said in ("免费", "赠品", "送的"):
        return 0.0
    m = _PRICE.fullmatch(said)
    if not m:
        raise _unreadable("价格", text)
    value = float(m["n"].replace(",", ""))
    if m["mao"]:
        value /= 10
    elif m["jiao"]:
        value += int(m["jiao"]) / 10
    value = round(value * 10000, 2) if m["wan"] else value
    if value >= 1e9:
        raise ValueError(f"价格「{text}」太大了")
    return value


def _read_position(text: str) -> float | None:
    try:
        value = float(text)
    except ValueError:
        return None
    return value if math.isfinite(value) else None


def _text(value: str | None) -> str:
    return (value or "").replace("\r\n", "\n").replace("\r", "\n").strip()


def _records(text: str, delimiter: str):
    """逐条读出 (第几行, 是不是 # 注释, 各格)。行号数的是表格里的行, 一格里写了好几行字也只算一行。
    引号没配对的那行给不出内容 (None), 从它下一行接着读, 不让它把后面的全吞进一格。"""
    lines = io.StringIO(text, newline="").readlines()
    at, row = 0, 0
    while at < len(lines):
        reader = csv.reader(lines[at:], delimiter=delimiter, strict=True)
        begin = at
        try:
            for cells in reader:
                row += 1
                yield row, lines[begin].lstrip().startswith("#"), [_text(c) for c in cells]
                begin = at + reader.line_num
            return
        except csv.Error:
            row += 1
            yield row, False, None
            at = begin + 1


def _read_table(text: str) -> dict:
    """表格 → {rows, skipped, warnings, unused, ref}。rows 里只有表头写了的栏, 空格子是 None。"""
    for delimiter in ",\t;":
        records = list(_records(text, delimiter))
        head = next((i for i, (_, comment, cells) in enumerate(records)
                     if cells and not comment and "name" in map(_header, cells)), None)
        if head is not None:
            break
    else:
        if not text.strip():
            raise HTTPException(400, "表格里没有内容")
        raise HTTPException(400, "没找到表头: 要有一列叫「名称」(name), 可以下载导入模板照着填")

    columns = [_header(c) for c in records[head][2]]
    table = {"rows": [], "skipped": [], "warnings": [], "ref": {},
             "unused": [c for c, known in zip(records[head][2], columns) if c and not known]}
    ref_columns = None

    def skip(name, reason):
        table["skipped"].append({"line": line, "name": name[:60], "reason": reason})

    for line, comment, cells in records[head + 1:]:
        if cells is None:
            skip("", "这一行的引号没有配对")
            continue
        if not any(cells):
            continue
        first = cells[0].lstrip("#").strip()
        if comment and first == "uuid" and "path" in cells:
            ref_columns = ["uuid", *cells[1:]]
            continue
        if cells[0].startswith("#") and "容器参考" in cells[0]:
            continue                                                # 参考块的标题, 或者旧版把它当物品登记过的那件
        if comment:
            if ref_columns:
                _read_ref(table["ref"], dict(zip(ref_columns, [first, *cells[1:]])))
            elif sum(map(bool, cells)) > 1:
                skip(cells[0], "以 # 开头, 当成注释跳过了。要导入的话把 # 去掉")
            continue

        said: dict[str, str] = {}
        for column, cell in zip(columns, cells + [""] * len(columns)):
            if column and not said.get(column):
                said[column] = cell
        name = said["name"]
        if not name:
            skip("", "没有写名称")
            continue
        if any(cells[len(columns):]):
            skip(name, "格子比表头多, 像是内容里的逗号没有加引号")
            continue
        row = {"line": line, **{k: None if not v or (v.lower() in _BLANK and k not in ("name", "quantity", "note")) else v
                                for k, v in said.items()}}
        try:
            if "quantity" in row:
                count = _read_quantity(row["quantity"] or "")
                row["quantity"] = None if count is None else math.ceil(count)
                if count is not None and count != row["quantity"]:
                    table["warnings"].append({"line": line, "name": name, "reason": f"数量只能是整数, 「{said['quantity']}」记成 {row['quantity']}"})
            if "price" in row:
                row["price"] = _read_price(row["price"] or "")
        except ValueError as why:
            skip(name, str(why))
            continue
        for axis in ("pos_x", "pos_z"):
            if axis in row:
                row[axis] = _read_position(row[axis] or "")
        table["rows"].append(row)
    return table


def _read_ref(ref: dict, cells: dict) -> None:
    """参考块里的一个位置。旧版只有前五列: 上级从路径里推, 尺寸只剩层数。"""
    if not cells.get("path"):
        return
    try:
        detail = json.loads(cells.get("detail") or "{}")
    except ValueError:
        detail = {}
    detail = detail if isinstance(detail, dict) else {}
    geometry = detail.get("geometry")
    if not isinstance(geometry, dict):
        levels = cells.get("levels") or ""
        geometry = {"levels": int(levels)} if levels.isdigit() and int(levels) else {}
    ref[cells["uuid"]] = {
        "uuid": cells["uuid"], "name": cells.get("name") or cells["path"], "path": cells["path"],
        "kind": cells.get("kind") or "", "parent": detail.get("parent"), "note": detail.get("note") or "",
        "geometry": json.dumps(geometry, ensure_ascii=False) if geometry else "",
    }


_PATH_SEP = re.compile(r"[/／>＞→\\]")


def _path_key(path: str) -> str:
    return "/".join(p.strip() for p in _PATH_SEP.split(path) if p.strip()).casefold()


class _Place:
    """家里的一个位置, 或者打算新建的一个 (id 是 None)。"""

    def __init__(self, name: str, kind: str, path: str, *, id=None, parent=None, uuid="", note="", geometry=""):
        self.name, self.kind, self.path, self.key = name, kind, path, _path_key(path)
        self.id, self.parent, self.uuid, self.note, self.geometry = id, parent, uuid, note, geometry


class _Places:
    """表格里写的位置, 对到家里的哪一个。没有的先在内存里建, 预览就不用碰库; 真导入时才 create()。"""

    def __init__(self, db: Session, ref: dict[str, dict]):
        self.db, self.ref, self.new = db, ref, []
        self.all = [_Place(l.name, l.kind, location_path(l), id=l.id, uuid=l.uuid)
                    for l in db.query(models.Location).order_by(models.Location.id)]
        self.by_uuid = {p.uuid: p for p in self.all if p.uuid}
        self.ref_by_key = {}
        for entry in ref.values():
            self.ref_by_key.setdefault(_path_key(entry["path"]), entry)
        self.taken = {p.id for p in self.all if p.uuid in ref}

    def of(self, uuid: str | None, path: str | None) -> _Place | None:
        """先认编号, 再认路径。编号没变、路径却改了, 是在表格里搬了家, 照路径来。"""
        entry = self.ref.get(uuid or "")
        if entry and path and _path_key(path) != _path_key(entry["path"]):
            return self.at(path)
        if uuid in self.by_uuid:
            return self.by_uuid[uuid]
        if entry:
            return self.restore(entry)
        return self.at(path) if path else None

    def home(self) -> _Place:
        home = next((p for p in self.all if p.kind == "home"), None)
        if not home:
            entry = next((e for e in self.ref.values() if e["kind"] == "home"), None)
            home = self.restore(entry) if entry else self.add("我家", "home", None)
        return home

    def add(self, name: str, kind: str, parent: _Place | None, **more) -> _Place:
        place = _Place(name, kind, f"{parent.path} / {name}" if parent else name, parent=parent, **more)
        self.all.append(place)
        self.new.append(place)
        return place

    def restore(self, entry: dict) -> _Place:
        """参考块里有、库里没有这个编号的位置: 同一条路径已经有了就是它, 没有就照原样建。"""
        if entry["uuid"] in self.by_uuid:
            return self.by_uuid[entry["uuid"]]
        up = self.ref.get(entry["parent"] or "")
        if entry["parent"] is None:                                  # 旧版没写上级是谁
            up = self.ref_by_key.get(_path_key(entry["path"][:-len(entry["name"])]))
        parent = None
        if up and not entry.get("busy"):
            entry["busy"] = True                                    # 上级绕成了圈的话, 到这里打住
            parent = self.restore(up)
            if entry["uuid"] in self.by_uuid:
                return self.by_uuid[entry["uuid"]]
        if not parent and entry["kind"] != "home":
            parent = self.home()                                    # v0.5 还没有"家", 房间直接在最上层
        key = _path_key(f"{parent.path}/{entry['name']}" if parent else entry["name"])
        place = next((p for p in self.all if p.key == key and p.id and p.id not in self.taken), None)
        if place:
            self.taken.add(place.id)                                # 两个同名同路径的箱子, 各对各的
        else:
            place = self.add(entry["name"], entry["kind"] or ("room" if parent and parent.kind == "home" else "box"), parent,
                             uuid=entry["uuid"], note=entry["note"], geometry=entry["geometry"])
        self.by_uuid[entry["uuid"]] = place
        return place

    def find(self, path: str) -> _Place | None:
        """整条对得上的, 省了"我家"的, 只写了后半截而且只有一处对得上的。"""
        key = _path_key(path)
        homes = [p for p in self.all if p.kind == "home"]
        for want in (key, *(f"{h.key}/{key}" for h in homes)):
            hit = next((p for p in self.all if p.key == want), None)
            if hit:
                return hit
        tails = [p for p in self.all if p.key.endswith("/" + key)]
        if len(tails) > 1:
            raise ValueError(f"「{path}」家里有 {len(tails)} 处, 位置写全一点, 比如 {tails[0].path}")
        if not tails and key in ("我家", "家", "家里") and homes:
            return homes[0]                                         # 家改过名字
        return tails[0] if tails else None

    def at(self, path: str) -> _Place:
        """手写的路径。对得上的部分用现成的, 剩下的往里建。"""
        entry = self.ref_by_key.get(_path_key(path))
        if entry:
            return self.restore(entry)
        # 导出的路径用 " / " 隔开, 名字里自己带的斜杠 ("杂物/工具箱") 两边没有空格
        parts = [p.strip() for p in (path.split(" / ") if " / " in path else _PATH_SEP.split(path)) if p.strip()]
        if not parts:
            raise ValueError(f"位置「{path}」看不懂")
        place, known = None, 0
        for known in range(len(parts), 0, -1):
            place = self.find(" / ".join(parts[:known]))
            if place:
                break
        else:
            known = 0
            if not re.search(r"(家|宿舍|公寓|公司)$", parts[0]):
                place = self.home()
        for name in parts[known:]:
            place = self.add(name, "home" if not place else "room" if place.kind == "home" else "box", place)
        return place

    def create(self) -> None:
        for p in self.new:
            loc = models.Location(name=p.name, kind=p.kind, parent_id=p.parent.id if p.parent else None,
                                  note=p.note, geometry=p.geometry)
            if re.fullmatch(r"[0-9a-fA-F-]{36}", p.uuid):
                loc.uuid = p.uuid
            self.db.add(loc)
            self.db.flush()
            p.id = loc.id
            audit.log(self.db, "location", loc.id, "create", name=loc.name, after=serialize_location(loc), source="import")


_TEXT_FIELDS = ("aliases", "category", "tags", "note")


def _match_rows(rows: list[dict], items: list[models.Item], skip) -> None:
    """同名的行和库里同名的物品对上号, 对上的写进 row["item"]。

    同一个位置的先配: "电池"在书桌和洗漱柜各有一份, 各改各的。同一个位置还不止一件的, 挑内容最像的。
    剩下的数目正好一样, 是在表格里搬了家; 不一样就当成新的一处。没写位置又有好几处的, 不猜。"""
    left = list(items)

    def pair(row, item):
        row["item"] = item
        left.remove(item)

    def alike(row, item):
        return sum(1 for f in (*_TEXT_FIELDS, "quantity", "price") if (row.get(f) or None) == (getattr(item, f) or None))

    same_place = [(r, it) for r in rows for it in items if (r["place"].id if r["place"] else None) == it.location_id
                  and (r["place"] is None or r["place"].id)]
    for row, item in sorted(same_place, key=lambda p: -alike(*p)):
        if "item" not in row and item in left:
            pair(row, item)
    rest = [r for r in rows if "item" not in r]
    if len(rest) == len(left) and (len(left) == 1 or all(r["place"] for r in rest)):
        for row, item in zip(rest, list(left)):
            pair(row, item)
    elif left:
        for row in rest:
            if not row["place"]:
                skip(row, f"家里有 {len(items)} 处「{row['name']}」, 看不出说的是哪一处, 写上位置再导入")


def _changes(row: dict, item: models.Item, clear_empty: bool) -> dict:
    """这一行会把物品改成什么样。空格子不动原来的; 表里没有的栏永远不动。"""
    out: dict = {}
    for field in _TEXT_FIELDS:
        if field in row and (row[field] or clear_empty) and (row[field] or "") != _text(getattr(item, field)):
            out[field] = row[field] or ""
    if row.get("quantity") is not None and row["quantity"] != (item.quantity or 0):
        out["quantity"] = row["quantity"]
    for field, empty in (("price", 0.0), ("pos_x", None), ("pos_z", None)):
        if field in row and (row[field] is not None or clear_empty):
            value, now = (empty if v is None else v for v in (row[field], getattr(item, field)))
            if value != now:
                out[field] = value
    if row["place"]:
        if row["place"].id is None or row["place"].id != item.location_id:
            out["location_id"] = row["place"]
    elif clear_empty and item.location_id and not row.get("container_uuid") and {"container_path", "container_uuid"} & row.keys():
        out["location_id"] = None
    return out


def import_table(db: Session, raw: bytes, mode: str = "upsert", *, clear_empty: bool = False, dry_run: bool = False) -> dict:
    """导入一份表格。先整份算好要改什么, dry_run 就停在这里, 库里什么都没碰。"""
    table = _read_table(_decode_csv(raw))
    places = _Places(db, table["ref"])
    skipped, warnings = table["skipped"], table["warnings"]

    def skip(row, reason):
        row["skip"] = True
        skipped.append({"line": row["line"], "name": row["name"], "reason": reason})

    def usable():
        return [r for r in table["rows"] if "skip" not in r]

    count, moves = db.query(models.Item).count(), db.query(models.Transaction).count()
    if mode == "replace" or not count:                              # 换机器、重来一遍: 空着的位置也一起还原
        for entry in table["ref"].values():
            places.restore(entry)
    for row in table["rows"]:
        try:
            row["place"] = places.of(row.get("container_uuid"), row.get("container_path"))
        except ValueError as why:
            skip(row, str(why))
            continue
        if row.get("container_uuid") and not row["place"]:
            warnings.append({"line": row["line"], "name": row["name"], "reason": "位置编号在家里对不上, 位置没有动"})

    if mode == "upsert":
        existing, incoming = defaultdict(list), defaultdict(list)
        for item in db.query(models.Item).order_by(models.Item.id):
            existing[item.name.strip()].append(item)
        for row in usable():
            incoming[row["name"]].append(row)
        for name, rows in incoming.items():
            _match_rows(rows, existing[name], skip)

    creates = [r for r in usable() if "item" not in r]
    updates = [(r, _changes(r, r["item"], clear_empty)) for r in usable() if "item" in r]
    unchanged = sum(1 for _, changes in updates if not changes)
    updates = [(r, changes) for r, changes in updates if changes]
    if not (table["rows"] or skipped or places.new):
        raise HTTPException(400, "表格里没有物品")

    for row in creates:
        row["quantity"] = 1 if row.get("quantity") is None else row["quantity"]
    where = lambda place: place.path if place else ""
    shown = [{"line": r["line"], "name": r["name"], "action": "create", "quantity": r["quantity"],
              "location_path": where(r["place"])} for r in creates]
    for r, changes in updates:
        item = r["item"]
        diff = {k: [getattr(item, k), v] for k, v in changes.items() if k != "location_id"}
        if "location_id" in changes:
            diff["location_path"] = [location_path(item.location), where(changes["location_id"])]
        shown.append({"line": r["line"], "name": r["name"], "action": "update", "changes": diff})
    result = {
        "dry_run": dry_run, "mode": mode,
        "created": len(creates), "updated": len(updates), "unchanged": unchanged,
        "rows": sorted(shown, key=lambda r: r["line"]),
        "skipped": sorted(skipped, key=lambda r: r["line"]), "warnings": sorted(warnings, key=lambda r: r["line"]),
        "new_locations": [p.path for p in places.new], "unused_columns": table["unused"],
        "removed": {"items": count, "transactions": moves} if mode == "replace" else None,
        "snapshot": "",
    }
    if dry_run:
        return result
    if mode == "replace" and not creates:
        raise HTTPException(400, "表格里没有一行能导入, 原来的东西没有动")
    if not (creates or updates or places.new):
        return result

    try:
        result["snapshot"] = backup.local_snapshot("import")
    except OSError as exc:
        raise HTTPException(500, f"导入前没能留下原来的数据, 所以没有导入: {exc}")
    tried: set[str] = set()
    if mode == "replace":
        # 补过、又被撤销的, 换成新的一行之后也别再自动补回来 (services/enrich.py)
        tried = {name for (name,) in db.query(models.Item.enriched_for).distinct()}
        db.query(models.Transaction).delete()
        db.query(models.Item).delete()
        db.expunge_all()
        audit.log(db, "item", None, "delete", name=f"原有的 {count} 种物品", before={}, source="import")
    places.create()
    for row in creates:
        item = models.Item(
            name=row["name"], quantity=row["quantity"], price=row.get("price") or 0.0,
            location_id=row["place"].id if row["place"] else None, pos_x=row.get("pos_x"), pos_z=row.get("pos_z"),
            enriched_for=row["name"] if row["name"] in tried else "",
            **{f: row.get(f) or "" for f in _TEXT_FIELDS})
        db.add(item)
        db.flush()
        audit.log(db, "item", item.id, "create", name=item.name, after=serialize_item(item), source="import")
    for row, changes in updates:
        item = row["item"]
        before = serialize_item(item)
        if changes.get("location_id"):
            changes["location_id"] = changes["location_id"].id
        for field, value in changes.items():
            setattr(item, field, value)
        item.updated_at = datetime.now()
        db.flush()
        db.expire(item, ["location"])
        audit.log(db, "item", item.id, "update", name=item.name, before=before, after=serialize_item(item), source="import")
    db.commit()
    return result


# ---- IMPORTANT: All non-numeric paths MUST be declared BEFORE /{item_id:int}.
# FastAPI doesn't fall through on path-param validation; the first match returns 422.

@router.get("/export.csv")
def export_csv(db: Session = Depends(get_db)):
    items = db.query(models.Item).order_by(models.Item.id).all()
    rows = []
    for it in items:
        rows.append([
            it.name, it.aliases or "", it.category or "", it.tags or "",
            it.quantity or 0, it.price or 0,
            (it.location.uuid if it.location else ""),
            location_path(it.location) if it.location else "",
            "" if it.pos_x is None else it.pos_x,
            "" if it.pos_z is None else it.pos_z,
            it.note or "",
        ])
    return _build_csv(rows, db, "items.csv")


@router.get("/import-template.csv")
def import_template(db: Session = Depends(get_db)):
    # Pick first available container as a sample reference; otherwise use a placeholder.
    sample_uuid = ""
    sample_path = "客厅 / 柜子1"
    first = db.query(models.Location).first()
    if first:
        sample_uuid = first.uuid or ""
        sample_path = location_path(first)
    rows = [
        ["充电宝", "移动电源,power bank", "电子", "便携", 2, 99.0, sample_uuid, sample_path, "", "", "20000mAh"],
        ["螺丝刀套装", "改锥", "工具", "维修", 1, 45.0, "", sample_path, "", "", "含 6 个批头"],
    ]
    return _build_csv(rows, db, "items_template.csv", hints=(
        "# 物品导入模板 · 照着下面两行往下填。只有 name (名称) 必填。表头写中文也认得: 名称 别名 分类 标签 数量 价格 位置 备注",
        "# 位置写成 客厅/柜子1 这样 (container_path)。家里没有的位置会自动新建",
        "# 已有的物品再导一次就是修改。空着的格子不会动原来的内容",
        "# 以 # 开头的行会在导入时被忽略",
    ))


@router.post("/import")
def import_csv(
    file: UploadFile = File(...),
    mode: str = Query("upsert", pattern="^(upsert|replace|append)$"),
    dry_run: bool = Query(False, description="只看会改什么, 不写库"),
    clear_empty: bool = Query(False, description="空格子也照着清空 (默认空格子不动原来的内容)"),
    db: Session = Depends(get_db),
):
    return import_table(db, file.file.read(), mode, clear_empty=clear_empty, dry_run=dry_run)


# ---- Generic CRUD ----

@router.get("", response_model=list[schemas.ItemOut])
def list_items(
    q: str | None = Query(None),
    location_id: int | None = Query(None),
    category: str | None = Query(None),
    limit: int = Query(200, ge=1, le=1000),
    # quantity == 0 = 用完/缺货, 默认对搜索和列表都隐藏(它们在 "待补充" 页面单独显示)。
    # 物品页 / CSV 导出等需要看全部的场景显式传 include_depleted=true。
    include_depleted: bool = Query(False),
    only_depleted: bool = Query(False),
    db: Session = Depends(get_db),
):
    if q:
        # include_depleted 必须传进去: search_items 内部**默认就把 quantity=0 过滤掉**,
        # 不传的话下面那两个后置过滤根本没机会生效 —— 结果是 "物品页按名字搜一个用完的
        # 东西搜不到"(它明明传了 include_depleted=true), 而 only_depleted + q 恒返回空。
        rows = search_items(db, q, limit=limit,
                            include_depleted=include_depleted or only_depleted)
    else:
        query = db.query(models.Item)
        if location_id is not None:
            query = query.filter(models.Item.location_id == location_id)
        if category:
            query = query.filter(models.Item.category == category)
        rows = query.order_by(models.Item.updated_at.desc()).limit(limit).all()
    if only_depleted:
        rows = [r for r in rows if (r.quantity or 0) <= 0]
    elif not include_depleted:
        rows = [r for r in rows if (r.quantity or 0) > 0]
    return [serialize_item(r) for r in rows]


@router.get("/depleted")
def list_depleted(db: Session = Depends(get_db)):
    """物品消耗完(quantity ≤ 0)的 "待补充" 列表。

    与 pending-returns 是两类提醒:
      - 待补充: 用完了, 库存=0, 需要重新购入或决定弃用
      - 待归位: 借出未归位, 物理上还在外面
    UI 在待补充列表里把"已弃用 → 从数据库清除"的删除操作做掉。删除走标准
    DELETE /api/items/{id}, audit 会记录。
    """
    rows = (
        db.query(models.Item)
        .filter((models.Item.quantity == 0) | (models.Item.quantity.is_(None)))
        .order_by(models.Item.updated_at.desc())
        .all()
    )
    return [serialize_item(r) for r in rows]


@router.post("", response_model=schemas.ItemOut)
def create_item(payload: schemas.ItemCreate, db: Session = Depends(get_db)):
    data = payload.model_dump()
    qty, loc_id = data.pop("quantity"), data.pop("location_id")
    item = models.Item(**data, quantity=0)
    db.add(item)
    db.flush()
    record_stock_change(db, item, "put_in", qty, loc_id, note="手动创建")
    audit.log(db, "item", item.id, "create", name=item.name,
              after=serialize_item(item))
    db.commit()
    db.refresh(item)
    return serialize_item(item)


@router.get("/{item_id}", response_model=schemas.ItemOut)
def get_item(item_id: int, db: Session = Depends(get_db)):
    item = db.get(models.Item, item_id)
    if not item:
        raise HTTPException(404, "item not found")
    return serialize_item(item)


@router.patch("/{item_id}", response_model=schemas.ItemOut)
def update_item(item_id: int, payload: schemas.ItemUpdate, db: Session = Depends(get_db)):
    item = db.get(models.Item, item_id)
    if not item:
        raise HTTPException(404, "item not found")
    before = serialize_item(item)
    for k, v in payload.model_dump(exclude_unset=True).items():
        setattr(item, k, v)
    item.updated_at = datetime.now()
    db.flush()
    audit.log(db, "item", item.id, "update", name=item.name,
              before=before, after=serialize_item(item))
    db.commit()
    db.refresh(item)
    return serialize_item(item)


@router.delete("/{item_id}")
def delete_item(item_id: int, db: Session = Depends(get_db)):
    item = db.get(models.Item, item_id)
    if not item:
        raise HTTPException(404, "item not found")
    before = serialize_item(item)
    name = item.name
    db.delete(item)
    db.flush()
    audit.log(db, "item", item_id, "delete", name=name, before=before)
    db.commit()
    return {"ok": True}


@router.post("/{item_id}/transactions", response_model=schemas.TransactionOut)
def record_transaction(
    item_id: int,
    payload: schemas.TransactionCreate,
    db: Session = Depends(get_db),
):
    item = db.get(models.Item, item_id)
    if not item:
        raise HTTPException(404, "item not found")
    if payload.item_id != item_id:
        raise HTTPException(400, "item_id mismatch")
    tx = record_stock_change(db, item, payload.action, payload.quantity, payload.location_id, payload.note or "")
    audit.log(db, "transaction", tx.id, payload.action,
              name=item.name,
              after={"action": payload.action, "qty": payload.quantity,
                     "remaining": item.quantity, "note": payload.note or ""})
    db.commit()
    db.refresh(tx)
    return serialize_transaction(tx)


@router.get("/{item_id}/transactions", response_model=list[schemas.TransactionOut])
def list_transactions(item_id: int, db: Session = Depends(get_db)):
    rows = (
        db.query(models.Transaction)
        .filter(models.Transaction.item_id == item_id)
        .order_by(models.Transaction.created_at.desc())
        .all()
    )
    return annotate_undoable(db, [serialize_transaction(r) for r in rows])


# Global recent transactions feed.
recent_router = APIRouter(prefix="/api/transactions", tags=["transactions"])


@recent_router.get("", response_model=list[schemas.TransactionOut])
def recent_transactions(
    limit: int = Query(50, ge=1, le=2000),
    # 前端「近期取放记录」按页取数, 每页只拉 limit 条 —— 每 30s 轮询一次,
    # 让载荷跟着页码涨是白付的开销。有没有下一页由前端多要 1 条前瞻判断,
    # 所以这里不需要再算 total。
    offset: int = Query(0, ge=0),
    q: str | None = Query(None, description="按物品名搜索"),
    action: str | None = Query(None, pattern="^(take_out|put_in|adjust|consume|move)$"),
    location_id: int | None = Query(None),
    item_id: int | None = Query(None),
    since: str | None = Query(None, description="ISO 时间, 含此时刻之后"),
    until: str | None = Query(None, description="ISO 时间, 截止此时刻"),
    db: Session = Depends(get_db),
):
    query = db.query(models.Transaction).join(
        models.Item, models.Transaction.item_id == models.Item.id, isouter=True
    ).options(
        # 序列化每行都要读 tx.item.name 和 tx.location —— 不预加载就是 2N 条查询。
        # 近期记录列表每 30s 轮询一次, 这个开销是白付的。
        joinedload(models.Transaction.item),
        joinedload(models.Transaction.location),
        joinedload(models.Transaction.from_location),
    )
    if action:
        query = query.filter(models.Transaction.action == action)
    if item_id:
        query = query.filter(models.Transaction.item_id == item_id)
    if location_id:
        inside = locations_inside(db.query(models.Location).all(), [location_id])   # 选"客厅"要看到客厅里药箱的
        tx = models.Transaction
        query = query.filter(or_(
            tx.location_id.in_(inside),
            and_(tx.action == "put_in", tx.location_id.is_(None), tx.from_location_id.in_(inside)),     # 存入没说放哪, 就是放回原处
            and_(tx.action == "move", tx.from_location_id.in_(inside))))      # 从这儿挪走的也算
    if q:
        like = f"%{q}%"
        query = query.filter(models.Item.name.ilike(like))
    if since:
        try:
            dt = datetime.fromisoformat(since.replace("Z", "+00:00"))
            query = query.filter(models.Transaction.created_at >= dt)
        except ValueError:
            pass
    if until:
        try:
            dt = datetime.fromisoformat(until.replace("Z", "+00:00"))
            query = query.filter(models.Transaction.created_at <= dt)
        except ValueError:
            pass
    rows = (query.order_by(models.Transaction.created_at.desc(),
                          models.Transaction.id.desc())
            .offset(offset).limit(limit).all())
    return annotate_undoable(db, [serialize_transaction(r) for r in rows])


@recent_router.get("/pending-returns")
def pending_returns(db: Session = Depends(get_db)):
    """List items currently checked out and awaiting return (借出未归位).

    Counted by inventory.still_out — the same number the voice path uses when
    someone says "放回去" without saying how many.
    """
    live = still_out(db)
    if not live:
        return []
    items_by_id = {
        it.id: it for it in db.query(models.Item).filter(models.Item.id.in_(list(live))).all()
    }
    loc_ids = {s["last_take_loc"] for s in live.values() if s["last_take_loc"]}
    locs_by_id = {
        l.id: l for l in db.query(models.Location).filter(models.Location.id.in_(list(loc_ids))).all()
    } if loc_ids else {}

    out = []
    for item_id, slot in live.items():
        item = items_by_id.get(item_id)
        if not item:
            continue
        # location to RETURN to (where it was when taken out).
        ret_loc = locs_by_id.get(slot["last_take_loc"]) if slot["last_take_loc"] else None
        out.append({
            "item_id": item.id,
            "item_name": item.name,
            "pending_quantity": slot["qty"],
            "last_take_at": slot["last_take"].isoformat() if slot["last_take"] else None,
            "return_location_id": ret_loc.id if ret_loc else None,
            "return_location_path": location_path(ret_loc) if ret_loc else None,
        })
    out.sort(key=lambda r: (r["last_take_at"] or "", r["item_id"]), reverse=True)
    return out
