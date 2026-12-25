"""表格导入导出 —— 老版本导出的文件要能读回来, 导出再导入不丢东西, 看不懂的那行跳过而不是整份作废。

tests/data/items-*.csv 是用当时的代码起后端、灌数据、真导出来的, 不是手写的。
"""
from __future__ import annotations

import asyncio
import csv
import io
import os
import unittest
from unittest import mock

from fastapi import HTTPException

from _fixtures import item_by, make_session, seed

from app import models
from app.routers import items as R
from app.services import backup
from app.services.inventory import location_path

HEADER = "name,aliases,category,tags,quantity,price,container_uuid,container_path,note\n"
DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
FIELDS = ("name", "aliases", "category", "tags", "quantity", "price", "note", "pos_x", "pos_z")


def old_file(name: str) -> bytes:
    with open(os.path.join(DATA, name), "rb") as f:
        return f.read()


def export(db) -> bytes:
    async def read():
        return b"".join([part.encode("utf-8") async for part in R.export_csv(db).body_iterator])
    return asyncio.run(read())


def everything(db) -> tuple[list, dict]:
    """物品 (不比 id) 和位置 (按 uuid) 的全部内容。"""
    items = [(*(getattr(it, f) for f in FIELDS), it.location.uuid if it.location else None)
             for it in db.query(models.Item).order_by(models.Item.id)]
    places = {l.uuid: (location_path(l), l.kind, l.note or "", R.serialize_location(l)["geometry"] or {}) for l in db.query(models.Location)}
    return items, places


class CsvTestCase(unittest.TestCase):
    def setUp(self):
        self.db = make_session()
        self.places, self.items = seed(self.db)
        patcher = mock.patch.object(backup, "local_snapshot", return_value="/x")
        self.snapshot = patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.db.close)

    def run_import(self, rows: str | bytes, encoding="utf-8", mode="upsert", header=HEADER, db=None, **options):
        raw = rows if isinstance(rows, bytes) else (header + rows).encode(encoding)
        return R.import_table(db or self.db, raw, mode, **options)

    def one(self, name) -> models.Item:
        return self.db.query(models.Item).filter_by(name=name).one()


class ReadingTest(CsvTestCase):
    def test_gbk_from_excel(self):
        self.run_import("雨伞,,日用,,2,,,我家/卫生间/洗漱柜,折叠的\n", encoding="gbk")
        umbrella = self.one("雨伞")
        self.assertEqual((umbrella.quantity, umbrella.note, umbrella.location.name), (2, "折叠的", "洗漱柜"))

    def test_utf8_with_and_without_bom(self):
        for n, encoding in enumerate(("utf-8", "utf-8-sig"), 5):
            self.assertEqual(self.run_import(f"充电宝,,,,{n},,,,\n", encoding=encoding)["updated"], 1)
        self.assertEqual(item_by(self.items, "充电宝").quantity, 6)

    def test_bad_files_change_nothing(self):
        cases = {
            "编码": ("雨伞,,,,1,,,,\n", "utf-16", HEADER),
            "名称": ("雨伞,1\n", "utf-8", "这是什么,数量\n"),
            "没有物品": ("", "utf-8", HEADER),
            "没有内容": ("", "utf-8", ""),
            "没有一行能导入": ("充电宝,,,,若干,,,,\n", "utf-8", HEADER),
        }
        before = everything(self.db)
        for said, (rows, encoding, header) in cases.items():
            with self.subTest(said), self.assertRaises(HTTPException) as ctx:
                self.run_import(rows, encoding, "replace", header)
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertIn(said, ctx.exception.detail)
            self.assertEqual(everything(self.db), before)
        with self.assertRaises(HTTPException) as ctx:
            self.run_import(b"PK\x03\x04 xlsx")
        self.assertIn("Excel", ctx.exception.detail)

    def test_bad_rows_are_skipped_not_the_whole_file(self):
        got = self.run_import(
            "雨伞,,,,1,,,,\n"
            "手套,,,,若干,,,,\n"
            ",,,,3,,,,没名字\n"
            "帽子,,,,-3,,,,\n"
            "围巾,,,,1,$12,,,\n"
            "口罩,一次性,医用,,2,,,,,多出来的\n"
            '耳机,"白色,,,1,,,,\n'
            "毛巾,,,,两条,,,,\n")
        self.assertEqual([(s["line"], s["name"]) for s in got["skipped"]],
                         [(3, "手套"), (4, ""), (5, "帽子"), (6, "围巾"), (7, "口罩"), (8, "")])
        self.assertEqual([r["name"] for r in got["rows"]], ["雨伞", "毛巾"])
        self.assertIn("负数", got["skipped"][2]["reason"])
        self.assertEqual(self.one("毛巾").quantity, 2)

    def test_rows_are_counted_like_a_spreadsheet_does(self):
        """一格里写了好几行字的, 在 Excel 里还是一行。"""
        got = self.run_import('雨伞,,,,1,,,,"第一行\n# 第二行\n\n第四行"\n手套,,,,几双,,,,\n')
        self.assertEqual(self.one("雨伞").note, "第一行\n# 第二行\n\n第四行")
        self.assertEqual(got["skipped"][0]["line"], 3)

    def test_quantity(self):
        reads = {"2个": 2, "约3": 3, "1,000": 1000, "两盒": 2, "十二": 12, "二十五支": 25, "三百": 300, "一打": 12, "半打": 6,
                 "２ 瓶": 2, "3.0": 3, "1E+05": 100000, "10多个": 10, "大约5包左右": 5, "没有": 0, "用完了": 0, "": None, "-": None, "未知": None}
        for said, want in reads.items():
            self.assertEqual(R._read_quantity(said), want, said)
        for said in ("若干", "3-5", "十几个", "500ml", "-2", "一百二", "1,5", "nan", "9999999999"):
            with self.subTest(said), self.assertRaises(ValueError):
                R._read_quantity(said)

    def test_price(self):
        reads = {"¥12.5": 12.5, "￥1,299": 1299, "12元": 12, "12块5": 12.5, "12元5角": 12.5, "5毛": 0.5, "约30/盒": 30, "1.2万": 12000,
                 "RMB 45": 45, "免费": 0, "无": None, "不详": None, "": None, "19.9元/个": 19.9, "0.30000000000000004": 0.30000000000000004}
        for said, want in reads.items():
            self.assertEqual(R._read_price(said), want, said)
        for said in ("$12", "12-15", "-3", "很贵"):
            with self.subTest(said), self.assertRaises(ValueError):
                R._read_price(said)

    def test_no_is_not_a_name(self):
        """别名写"无"、位置画一道杠, 都是没有, 不是有个别名叫"无"。"""
        got = self.run_import("雨伞,无,-,无,无,无,,/,无\n")
        it = self.one("雨伞")
        self.assertEqual((it.aliases, it.category, it.tags, it.quantity, it.price, it.location_id, it.note), ("", "", "", 0, 0, None, "无"))
        self.assertEqual(got["new_locations"], [])

    def test_half_a_bottle_is_not_used_up(self):
        got = self.run_import("酱油,,,,0.5,,,,\n")
        self.assertEqual(self.one("酱油").quantity, 1)
        self.assertIn("0.5", got["warnings"][0]["reason"])

    def test_chinese_header_any_order_any_separator(self):
        for sep in ",;\t":
            db = make_session()
            table = "我家的东西\n\n物品名称 | 存放位置|数量（个）|单价(元)|又叫|购买日期\n雨伞|客厅/伞架|2把|¥39|折叠伞|2024-1-1\n".replace("|", sep)
            got = self.run_import(table.encode(), db=db)
            it = db.query(models.Item).one()
            self.assertEqual((it.name, it.quantity, it.price, it.aliases, location_path(it.location)),
                             ("雨伞", 2, 39, "折叠伞", "我家 / 客厅 / 伞架"))
            self.assertEqual(got["unused_columns"], ["购买日期"])
            db.close()


class MergingTest(CsvTestCase):
    def test_blank_cells_keep_what_is_there(self):
        power = self.one("充电宝")
        power.note, power.price = "20000mAh", 99
        self.db.commit()
        got = self.run_import("充电宝,,,,,,,,\n")
        self.assertEqual((got["updated"], got["unchanged"]), (0, 1))
        self.assertEqual((power.aliases, power.category, power.quantity, power.price, power.note, power.location.name),
                         ("移动电源", "数码", 1, 99, "20000mAh", "书桌1"))

    def test_clear_empty_only_touches_columns_in_the_file(self):
        power = self.one("充电宝")
        power.note = "20000mAh"
        self.db.commit()
        self.run_import("充电宝,,,\n", header="名称,别名,数量,位置\n", clear_empty=True)
        self.assertEqual((power.aliases, power.location_id, power.quantity), ("", None, 1))
        self.assertEqual((power.category, power.note), ("数码", "20000mAh"))

    def test_same_name_in_two_places_each_keeps_its_own(self):
        desk, bath = item_by(self.items, "电池", "书桌1"), item_by(self.items, "电池", "洗漱柜")
        self.assertEqual(self.run_import(export(self.db))["updated"], 0)
        self.run_import("电池,,,,3,,,我家/卫生间/洗漱柜,剃须刀用\n电池,,,,9,,,我家/书房/书桌1,遥控器用\n")
        self.assertEqual((desk.quantity, desk.note, bath.quantity, bath.note), (9, "遥控器用", 3, "剃须刀用"))
        self.assertEqual(self.db.query(models.Item).filter_by(name="电池").count(), 2)

    def test_same_name_same_place_goes_to_the_most_alike(self):
        where = self.places["我家/书房"]
        for alias, note in (("Type-C线", "C口"), ("苹果线", "Lightning 口")):
            self.db.add(models.Item(name="数据线", aliases=alias, note=note, quantity=1, location_id=where.id))
        self.db.commit()
        self.run_import("数据线,苹果线,,,5,,,我家/书房,Lightning 口\n")
        self.assertEqual([(i.aliases, i.quantity) for i in self.db.query(models.Item).filter_by(name="数据线")],
                         [("Type-C线", 1), ("苹果线", 5)])

    def test_same_name_twice_is_not_guessed(self):
        got = self.run_import("电池,,,,3,,,,\n")
        self.assertIn("写上位置", got["skipped"][0]["reason"])
        got = self.run_import("电池,,,,3,,,我家/书房/工具箱,\n")
        self.assertEqual((got["created"], got["updated"]), (1, 0))

    def test_moved_in_the_sheet(self):
        got = self.run_import("充电宝,,,,,,,我家/书房/工具箱,\n", dry_run=True)
        self.assertEqual(got["rows"][0]["changes"], {"location_path": ["我家 / 书房 / 书桌1", "我家 / 书房 / 工具箱"]})
        edited = export(self.db).decode().replace("我家 / 书房 / 书桌1,,,", "我家 / 书房 / 工具箱,,,", 1)      # 编号没动, 只改了路径
        self.run_import(edited.encode())
        self.assertEqual(self.one("充电宝").location.name, "工具箱")

    def test_append_and_replace(self):
        self.assertEqual(self.run_import("充电宝,,,,,,,,\n", mode="append")["created"], 1)
        self.assertEqual(self.db.query(models.Item).filter_by(name="充电宝").count(), 2)
        got = self.run_import("雨伞,,,,,,,,\n", mode="replace")
        self.assertEqual(got["removed"], {"items": len(self.items) + 1, "transactions": 0})
        self.assertEqual([(it.name, it.quantity) for it in self.db.query(models.Item)], [("雨伞", 1)])

    def test_every_change_leaves_a_copy_first(self):
        for mode in ("upsert", "append", "replace"):
            self.snapshot.reset_mock()
            self.run_import("雨伞,,,,1,,,,\n", mode=mode)
            self.snapshot.assert_called_once_with("import")
        self.snapshot.reset_mock()
        self.run_import("雨伞,,,,1,,,,\n")
        self.run_import("雨伞,,,,7,,,,\n", dry_run=True)
        self.snapshot.assert_not_called()                       # 没有要改的, 或者只是看看

    def test_no_copy_no_import(self):
        self.snapshot.side_effect = OSError("磁盘满了")
        with self.assertRaises(HTTPException):
            self.run_import("充电宝,,,,7,,,,\n")
        self.assertEqual(self.one("充电宝").quantity, 1)

    def test_preview_says_what_will_happen_and_writes_nothing(self):
        rows = "充电宝,,,,7,,,,\n雨伞,,,,1,,,阳台/伞架,\n螺丝,,,,30,,,,\n手套,,,,几双,,,,\n"
        before = everything(self.db)
        plan = self.run_import(rows, dry_run=True)
        self.db.commit()
        self.assertEqual(everything(self.db), before)
        self.assertEqual([plan[k] for k in ("created", "updated", "unchanged")], [1, 1, 1])
        self.assertEqual(plan["new_locations"], ["我家 / 阳台", "我家 / 阳台 / 伞架"])
        self.assertEqual(plan["rows"][0], {"line": 2, "name": "充电宝", "action": "update", "changes": {"quantity": [1, 7]}})
        done = self.run_import(rows)
        self.assertEqual({**done, "dry_run": True, "snapshot": ""}, plan)

    def test_leaves_a_trail(self):
        self.run_import("充电宝,,,,7,,,,\n雨伞,,,,1,,,,\n")
        log = [(a.action, a.entity_name, a.source) for a in self.db.query(models.AuditLog).order_by(models.AuditLog.id)]
        self.assertEqual(log, [("create", "雨伞", "import"), ("update", "充电宝", "import")])


class PlaceTest(CsvTestCase):
    def where(self, path, uuid=""):
        return self.run_import(f"雨伞,,,,1,,{uuid},{path},\n", mode="append", dry_run=True)

    def test_finds_the_place_people_mean(self):
        self.db.add(models.Location(name="杂物/工具", kind="box", parent_id=self.places["我家/书房"].id))
        self.db.commit()
        for said, want in {"我家 / 书房 / 书桌1": "我家 / 书房 / 书桌1", "书房/书桌1": "我家 / 书房 / 书桌1", "书桌1": "我家 / 书房 / 书桌1",
                           "书房 > 书桌1": "我家 / 书房 / 书桌1", "我家／卫生间": "我家 / 卫生间", "书房 / 杂物/工具": "我家 / 书房 / 杂物/工具"}.items():
            got = self.where(said)
            self.assertEqual((got["rows"][0]["location_path"], got["new_locations"]), (want, []), said)

    def test_new_places_go_inside_the_home(self):
        self.assertEqual(self.where("阳台/伞架")["new_locations"], ["我家 / 阳台", "我家 / 阳台 / 伞架"])
        self.assertEqual(self.where("书桌1/新抽屉")["new_locations"], ["我家 / 书房 / 书桌1 / 新抽屉"])
        self.assertEqual(self.where("奶奶家/客厅")["new_locations"], ["奶奶家", "奶奶家 / 客厅"])
        self.run_import("雨伞,,,,1,,,阳台/伞架,\n")
        self.assertEqual([l.kind for l in self.db.query(models.Location).order_by(models.Location.id)][-2:], ["room", "box"])

    def test_ambiguous_place_is_not_guessed(self):
        for room in ("我家/书房", "我家/卫生间"):
            self.db.add(models.Location(name="抽屉", kind="drawer", parent_id=self.places[room].id))
        self.db.commit()
        self.assertIn("2 处", self.where("抽屉")["skipped"][0]["reason"])
        self.assertEqual(self.where("书房/抽屉")["new_locations"], [])

    def test_unknown_uuid_leaves_the_item_where_it_is(self):
        got = self.run_import("充电宝,,,,7,,00000000-0000-0000-0000-000000000000,,\n")
        power = self.one("充电宝")
        self.assertEqual((power.quantity, power.location.name, len(got["warnings"])), (7, "书桌1", 1))


class RoundTripTest(CsvTestCase):
    def test_into_an_empty_house_and_back(self):
        home = self.places["我家"]
        shelf = models.Location(name="架子, \"旧\"", kind="shelf", parent_id=home.id, note="第一行\n第二行",
                                geometry='{"x": 1.5, "w": 1.0, "levels": 5, "polygon": [[0, 0], [1, 2]], "faced": 90, "tiers": [{"h": 0.4, "cols": 3, "front": "glass"}]}')
        twin = [models.Location(name="收纳箱", kind="box", parent_id=home.id, note=n) for n in ("红的", "蓝的")]
        self.db.add_all([shelf, *twin])
        self.db.flush()
        self.db.add_all([
            models.Item(name="#3 扳手, 内六角", aliases='移动电源,power bank,"大号"\n备用', category="工具", tags="维修", quantity=0,
                        price=0.1 + 0.2, note='第一行\n# 第二行\n\n"引号"', location_id=shelf.id, pos_x=0.35, pos_z=-0.2),
            models.Item(name="没有位置的", quantity=100000, price=1234.56),
            *(models.Item(name="毛衣", quantity=1, location_id=t.id, pos_x=0.0) for t in twin),
        ])
        self.db.commit()
        said = export(self.db)
        again = self.run_import(said)
        self.assertEqual((again["created"], again["updated"], again["skipped"], again["warnings"]), (0, 0, [], []))

        db = make_session()
        self.addCleanup(db.close)
        self.run_import(said, db=db)
        self.assertEqual(everything(db), everything(self.db))

    def test_a_broken_reference_block_does_not_loop(self):
        """两个位置互为上级 (库坏了, 或者文件被改过): 能停下来, 各建一个。"""
        uuids = ["1" * 36, "2" * 36]
        block = "\n#uuid,name,path,kind,levels,detail\n" + "".join(
            f'# {me},箱{i},箱{i},box,0,"{{""parent"":""{up}""}}"\n' for i, (me, up) in enumerate(zip(uuids, uuids[::-1])))
        got = self.run_import("雨伞,,,,1,," + uuids[0] + ",,\n" + block, mode="replace")
        self.assertEqual(len(got["new_locations"]), 2)

    def test_survives_a_trip_through_excel(self):
        """Excel 存出来的: GBK、每行补齐逗号、只在必要时加引号。"""
        rows = list(csv.reader(io.StringIO(export(self.db).decode("utf-8-sig"))))
        out = io.StringIO()
        csv.writer(out).writerows([r + [""] * (11 - len(r)) for r in rows])
        db = make_session()
        self.addCleanup(db.close)
        self.run_import(out.getvalue().encode("gbk"), db=db)
        self.assertEqual(everything(db), everything(self.db))

    def test_older_versions_can_still_read_it(self):
        """老版本的读法: 按行去掉 # 开头的和空行, 剩下的按 name 认列。"""
        self.db.add(models.Location(name="两行\n名字, 带逗号", kind="box", note="第一行\n第二行", parent_id=self.places["我家"].id))
        self.db.add(models.Item(name="#3 扳手", quantity=1))
        self.db.commit()
        lines = [ln for ln in export(self.db).decode("utf-8-sig").splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
        rows = list(csv.DictReader(lines))
        self.assertEqual([r["name"] for r in rows], [it.name for it in self.db.query(models.Item).order_by(models.Item.id)])
        self.assertEqual(list(rows[0])[:11], ["name", "aliases", "category", "tags", "quantity", "price",
                                              "container_uuid", "container_path", "pos_x", "pos_z", "note"])

    def test_files_from_older_versions(self):
        """v0.5 还没有"家", 房间直接在最上层; 之后的版本格式没再变过。"""
        want = [
            ("电池", "干电池,5号电池", "数码", "供电", 7, 12.5, "书桌备用", None, None, "客厅 / 书桌"),
            ("电池", "7号电池", "电子", "剃须刀", 4, 3.0, "剃须刀用", None, None, "洗手间 / 洗漱柜"),
            ("数据线", "Type-C线", "数码", "", 3, 19.9, "C口", None, None, "客厅 / 书桌 / 抽屉"),
            ("数据线", "苹果线", "数码", "", 1, 39.0, "Lightning 口", None, None, "客厅 / 书桌 / 抽屉"),
            ("充电宝", '移动电源,power bank,"大号"充电器\n备用电源', "数码", "充电,便携", 1, 99.0, "20000mAh", None, None, "客厅 / 书桌"),
            ("说明书", "", "文具", "", 5, 0.0, '第一行\n# 第二行以井号开头\n\n第四行, 带逗号和"引号"', None, None, "卧室 / 衣柜 / 抽屉"),
            ("创可贴", "止血贴", "药品", "止血", 0, 0.5, "用完了, 要买", None, None, "洗手间 / 洗漱柜"),
            ("台灯", "", "家电", "", 1, 199.0, "", 0.35, -0.2, "客厅 / 书桌"),
            ("备用钥匙", "", "", "", 2, 0.0, "没登记放哪", None, None, ""),
            ("螺丝, 平头 M3", "", "五金", "", 100000, 0.1 + 0.2, "", None, None, '储物间 / 大箱子, "红色"'),
            ("旧相机", "", "数码", "", 1, 1234.56, "镜头有划痕", None, None, "卧室 / 衣柜"),
        ]
        for name in ("items-v0.5.csv", "items-v0.10.1.csv"):
            with self.subTest(name):
                db = make_session()
                self.addCleanup(db.close)
                raw = old_file(name)
                got = self.run_import(raw, db=db)
                rows = [(*(getattr(i, f) for f in FIELDS), location_path(i.location).removeprefix("我家 / "))
                        for i in db.query(models.Item).order_by(models.Item.id)]
                self.assertEqual(rows, want)
                self.assertEqual([s["name"] for s in got["skipped"]], ["#3 内六角扳手"])      # 老文件里它和注释长得一样
                places = {l.uuid: l for l in db.query(models.Location)}
                self.assertEqual(len(places), 13)
                self.assertEqual([l.name for l in places.values() if l.kind == "home"], ["我家"])
                for line in raw.decode().split("#uuid")[1].splitlines()[1:]:
                    uuid, title, path, kind, levels = next(csv.reader([line]))
                    loc = places[uuid[2:]]
                    self.assertEqual((loc.name, loc.kind, location_path(loc).removeprefix("我家 / ")), (title, kind, path.removeprefix("我家 / ")))
                    self.assertEqual(R.serialize_location(loc)["geometry"], {"levels": int(levels)} if levels != "0" else None)
                self.assertEqual(self.run_import(raw, db=db)["unchanged"], 11)

    def test_junk_row_left_by_older_versions(self):
        """老版本导入自己导出的文件时, 会把参考块的标题登记成一件物品, 再导出就混在物品里。"""
        got = self.run_import('"# === 容器参考 (导入忽略, 仅供复制 UUID) ===",,,,0,0,,,\n雨伞,,,,1,,,,\n')
        self.assertEqual(([r["name"] for r in got["rows"]], got["skipped"]), (["雨伞"], []))


if __name__ == "__main__":
    unittest.main()
