"""自动补全 (services/enrich.py): 只填空着的, 拿不准就空着, 每次都能撤销。"""
from __future__ import annotations

import asyncio
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

os.environ.setdefault("CONFIG_PATH", os.path.join(tempfile.mkdtemp(), "config.json"))
os.environ.setdefault("DATABASE_URL", "sqlite://")
os.environ["AUTH_DISABLED"] = "1"                 # 这里测的不是登录
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient                         # noqa: E402
from sqlalchemy import create_engine                              # noqa: E402
from sqlalchemy.orm import sessionmaker                           # noqa: E402

from app import models                                            # noqa: E402
from app.config import AppConfig, LLMConfig                       # noqa: E402
from app.database import Base, get_db                             # noqa: E402
from app.llm.client import LLMError, LLMTruncated                 # noqa: E402
from app.services import enrich                                   # noqa: E402
from eval.enrich_names import NAMES, UNSEEN, cases                # noqa: E402


class DictionaryTest(unittest.TestCase):
    def test_a_known_thing_gets_everything(self):
        fill = enrich.known("创可贴")
        self.assertEqual((fill.category, set(fill.tags)), ("药品", {"止血", "伤口"}))
        self.assertIn("邦迪", fill.aliases)
        self.assertIn("创可贴", enrich.known("邦迪").aliases)

    def test_a_modified_name_gets_no_aliases(self):
        """儿童退烧药是退烧药, 但不叫"退热药"。"""
        fill = enrich.known("儿童退烧药")
        self.assertEqual((fill.category, fill.aliases, fill.tags), ("药品", (), ("退烧",)))

    def test_sizes_and_packaging_are_ignored(self):
        for name, category in {"口罩（50只）": "药品", "牛奶 250ml*12盒": "食品", "布洛芬缓释胶囊 0.3g*24粒": "药品",
                               "南孚5号电池4粒装": "数码", "数据线1.5米": "数码", "金龙鱼花生油 5L": "调料"}.items():
            self.assertEqual(enrich.known(name).category, category, name)

    def test_a_modifier_that_moves_it_elsewhere(self):
        """宠物梳子不是洗漱用品, 拳击手套不是冬天戴的: 词典说不准, 留给模型。"""
        for name in ("宠物梳子", "厨房剪刀", "汽车香水", "生日蜡烛", "固体酒精", "拳击手套", "联想笔记本", "夹子"):
            self.assertIsNone(enrich.known(name), name)
        self.assertEqual(enrich.known("儿童剪刀").category, "文具")

    def test_a_kind_of_it_is_not_another_name_for_it(self):
        self.assertNotIn("84消毒液", enrich.known("消毒液").aliases)
        self.assertNotIn("单反", enrich.known("相机").aliases)
        self.assertEqual(enrich.known("单反").aliases, ())
        self.assertEqual(enrich.known("手套"), enrich.Fill("衣物"))

    def test_a_name_that_says_nothing(self):
        for name in ("旧的", "那堆东西", "一包东西", "妈妈给的", "黑色的那个", "袋子里的东西", "新买的", "小零件", "线"):
            self.assertEqual(enrich.known(name), enrich.Fill(), name)
        for name in ("老婆饼", "红包", "朋友送的酒", "白大褂", "小推车", "给猫用的", "宝宝的东西"):
            self.assertNotEqual(enrich.known(name), enrich.Fill(), name)

    def test_never_wrong_on_real_names(self):
        """两份真实叫法的名单 (eval/enrich_names.py), 只用词典: 可以留空, 不能归错。"""
        right = 0
        for _, name, ok in cases(NAMES) + cases(UNSEEN):
            category = (enrich.known(name) or enrich.Fill()).category
            self.assertTrue(not category or category in ok, f"{name} 归成了 {category}")
            right += bool(category)
        self.assertGreaterEqual(right, 85)


class FakeLLM:
    """按名字回答的模型。answers: {名字: 回答}; wrong: 核对时会被判错的 (名字, 词)。"""
    answers: dict = {}
    wrong: set = set()
    fail: list = []                       # 前几次调用依次抛什么, None = 正常答
    asked: list = []

    def __init__(self, cfg):
        self.cfg = cfg

    async def chat_json(self, messages, *, schema_hint="", max_tokens=None):
        lines = messages[-1]["content"].splitlines()
        FakeLLM.asked.append(lines)
        if FakeLLM.fail:
            exc = FakeLLM.fail.pop(0)
            if exc:
                raise exc
        if "checks" in schema_hint:
            return {"checks": [{"no": i, "why": "", "ok": not any(n in line and v in line for n, v in FakeLLM.wrong)}
                               for i, line in enumerate(lines, 1)]}
        names = [line.split(". ", 1)[1].split(" (")[0] for line in lines]
        return {"items": [{"no": i, "name": n, **FakeLLM.answers[n]} for i, n in enumerate(names, 1) if n in FakeLLM.answers]}


DOWN = LLMError("connect refused", unreachable="地址连不上")


class Base_(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.engine = create_engine(f"sqlite:///{Path(tmp.name) / 'storage.db'}", connect_args={"check_same_thread": False})
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.cfg = AppConfig()
        for name, value in (("SessionLocal", self.Session), ("LLMClient", FakeLLM), ("store", mock.Mock(get=lambda: self.cfg)),
                            ("_queue", {}), ("_later", {}), ("_state", dict(enrich._state))):
            patcher = mock.patch.object(enrich, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        FakeLLM.answers, FakeLLM.wrong, FakeLLM.fail, FakeLLM.asked = {}, set(), [], []
        self.db = self.Session()
        self.addCleanup(self.db.close)

    def add(self, name, **fields):
        item = models.Item(name=name, quantity=1, **fields)
        self.db.add(item)
        self.db.commit()
        return item.id

    def run_all(self):
        """跟 POST /api/enrich/run 一样, 只是当场做完。"""
        rows = dict(self.db.query(models.Item.id, models.Item.name).filter(enrich._untried()).all())
        self.db.rollback()
        enrich.run(rows)
        self.db.expire_all()

    def item(self, item_id):
        self.db.expire_all()
        return self.db.get(models.Item, item_id)

    def info(self, item_id):
        item = self.item(item_id)
        return item.category or "", item.aliases or "", item.tags or ""

    def missing(self):
        return enrich.status(self.db)["missing"]

    def undo(self, item_id=None, batch=None):
        batch = batch or enrich.history(self.db)[0]["batch"]
        return enrich.undo(self.db, batch, item_id)


class FillTest(Base_):
    def test_only_blank_fields_change(self):
        place = models.Location(name="药箱", kind="box")
        self.db.add(place)
        self.db.flush()
        long_ago = datetime(2026, 1, 2, 3, 4, 5)
        i = self.add("创可贴", category="急救", price=9.9, note="在第二层", location_id=place.id, pos_x=0.1, updated_at=long_ago)
        self.run_all()
        item = self.item(i)
        self.assertEqual((item.category, item.aliases, item.tags), ("急救", "止血贴、邦迪", "止血、伤口"))
        self.assertEqual((item.quantity, item.price, item.note, item.location_id, item.pos_x), (1, 9.9, "在第二层", place.id, 0.1))
        self.assertEqual(item.updated_at, long_ago)         # 自动补全不算"最近动过"
        self.assertEqual(self.missing(), 0)

    def test_category_follows_what_the_house_calls_it(self):
        for name, category in (("耳机", "电子"), ("充电宝", "电子"), ("布洛芬", "药"), ("洗衣液", "日用品"), ("牙膏", "日用品"),
                               ("毛巾", "日用品"), ("螺丝刀", "阳台")):
            self.add(name, category=category)
        ids = [self.add(n) for n in ("数据线", "创可贴", "洗发水", "锤子")]
        self.run_all()
        # 电子和药是换了个说法; 洗漱的东西这家都归日用品; 只有一把螺丝刀归在阳台, 不能当规矩
        self.assertEqual([self.info(i)[0] for i in ids], ["电子", "药", "日用品", "工具"])

    def test_aliases_never_collide_with_other_things(self):
        self.db.add(models.Location(name="电筒", kind="box"))
        charger, head, torch = self.add("充电器"), self.add("充电头"), self.add("手电筒")
        self.run_all()
        self.assertNotIn("充电头", self.info(charger)[1])
        self.assertNotIn("充电器", self.info(head)[1])
        self.assertEqual(self.info(torch)[1], "手电")        # 有个位置就叫"电筒"

    def test_two_of_the_same_thing_share_aliases(self):
        a, b = self.add("五号电池"), self.add("五号电池")
        self.run_all()
        self.assertEqual(self.info(a), self.info(b))
        self.assertIn("AA电池", self.info(a)[1])

    def test_a_name_already_filed_under_something_else(self):
        """归在"数码"里的苹果不是水果 (词典里的面包也不会是工具), 词典不作数。"""
        i = self.add("面包", category="数码")
        self.run_all()
        self.assertEqual(self.info(i), ("数码", "", ""))
        self.assertEqual(FakeLLM.asked[0], ["1. 面包 (分类: 数码)"])


class ModelTest(Base_):
    def test_answers_are_checked_before_they_are_written(self):
        self.add("充电宝")
        i = self.add("GoPro")
        FakeLLM.answers = {"GoPro": {"what": "运动相机", "category": "数码", "tags": ["拍照", "止血", "帅气"],
                                     "aliases": ["运动相机", "充电宝", "GoPro相机", "数码", "狗婆", "手机支架"]}}
        FakeLLM.wrong = {("GoPro", "狗婆")}
        self.run_all()
        # 止血跟数码搭不上, 帅气不是用途词; 充电宝有主了, GoPro相机搜得到, 数码是分类, 手机支架另有其物, 狗婆核对没过
        self.assertEqual(self.info(i), ("数码", "运动相机", "拍照"))

    def test_medicine_only_trusts_the_dictionary(self):
        a, b = self.add("二甲双胍"), self.add("阿司匹林")
        FakeLLM.answers = {"二甲双胍": {"what": "降糖药", "category": "药品", "tags": ["肠胃"], "aliases": ["格华止"]},
                           "阿司匹林": {"what": "止痛药", "category": "药品", "tags": ["感冒"], "aliases": []}}
        self.run_all()
        self.assertEqual(self.info(a), ("药品", "", ""))
        self.assertEqual(self.info(b), ("药品", "", "止痛"))

    def test_a_made_up_category_is_dropped(self):
        i, j = self.add("猫抓板"), self.add("PS5")
        FakeLLM.answers = {"猫抓板": {"what": "猫抓板", "category": "宠物用品", "tags": [], "aliases": []},
                           "PS5": {"what": "游戏机", "category": "娱乐设备", "tags": [], "aliases": []}}
        self.run_all()
        self.assertEqual((self.info(i)[0], self.info(j)[0]), ("宠物", ""))

    def test_vague_names_are_asked_only_once(self):
        i = self.add("那个盒子")
        FakeLLM.answers = {"那个盒子": {"what": "", "category": "收纳", "tags": ["整理"], "aliases": ["盒子"]}}
        self.run_all()
        self.assertEqual((self.info(i), self.missing(), enrich.history(self.db)), (("", "", ""), 0, []))

    def test_names_that_say_nothing_are_not_guessed(self):
        """小模型会把"旧的"猜成旧衣服。写了备注的才问; 模型说它是"备用物品", 等于没说。"""
        vague = [self.add(n) for n in ("旧的", "一包东西", "妈妈给的")]
        told, odd = self.add("配件", note="相机上的"), self.add("XJ-2")
        FakeLLM.answers = {"配件": {"what": "相机配件", "category": "数码", "tags": [], "aliases": []},
                           "XJ-2": {"what": "备用物品", "category": "应急", "tags": ["应急"], "aliases": []}}
        self.run_all()
        self.assertEqual(FakeLLM.asked, [["1. 配件 (备注: 相机上的)", "2. XJ-2"]])
        self.assertEqual([self.info(i) for i in (*vague, odd)], [("", "", "")] * 4)
        self.assertEqual((self.info(told)[0], self.missing()), ("数码", 0))

    def test_same_name_is_asked_once_and_filled_everywhere(self):
        ids = [self.add("GoPro"), self.add("GoPro")]
        FakeLLM.answers = {"GoPro": {"what": "运动相机", "category": "数码", "tags": [], "aliases": ["运动相机"]}}
        self.run_all()
        self.assertEqual(len(FakeLLM.asked[0]), 1)
        self.assertEqual([self.info(i) for i in ids], [("数码", "运动相机", "拍照")] * 2)

    def test_cut_off_answers_are_split_and_asked_again(self):
        names = [f"机器{c}" for c in "甲乙丙丁戊己"]
        ids = [self.add(n) for n in names]
        FakeLLM.answers = {n: {"what": "机器", "category": "工具", "tags": [], "aliases": []} for n in names}
        FakeLLM.fail = [LLMTruncated("断了")]
        self.run_all()
        self.assertEqual([len(lines) for lines in FakeLLM.asked], [6, 3, 3])
        self.assertEqual({self.info(i)[0] for i in ids}, {"工具"})

    def test_model_down_still_uses_the_dictionary(self):
        known, unknown = self.add("创可贴"), self.add("GoPro")
        FakeLLM.fail = [DOWN]
        self.run_all()
        self.assertEqual((self.info(known)[0], self.info(unknown)[0]), ("药品", ""))
        self.assertEqual((self.missing(), enrich.status(self.db)["error"]), (1, "模型连不上: 地址连不上"))
        # 模型好了, 有别的东西要补时顺带把它补上
        self.assertEqual(enrich._later, {unknown: "GoPro"})
        FakeLLM.answers = {"GoPro": {"what": "运动相机", "category": "数码", "tags": [], "aliases": []}}
        self.run_all()
        self.assertEqual((self.info(unknown)[0], self.missing()), ("数码", 0))

    def test_changes_made_while_the_model_was_thinking_win(self):
        renamed, gone, typed = self.add("GoPro"), self.add("PS5"), self.add("AirTag")
        test = self

        class Slow(FakeLLM):
            async def chat_json(self, messages, **kw):
                with test.Session() as db:                       # 另一个人这时候在网页上改
                    if db.get(models.Item, gone):
                        db.get(models.Item, renamed).name = "旧相机"
                        db.get(models.Item, typed).category = "钥匙"
                        db.delete(db.get(models.Item, gone))
                        db.commit()
                return await super().chat_json(messages, **kw)

        FakeLLM.answers = {n: {"what": "机器", "category": "数码", "tags": [], "aliases": [f"别的{n[0]}叫法"]} for n in ("GoPro", "PS5", "AirTag")}
        with mock.patch.object(enrich, "LLMClient", Slow):
            self.run_all()
        self.assertEqual(self.info(renamed), ("", "", ""))
        self.assertEqual(self.info(typed)[:2], ("钥匙", "别的A叫法"))
        self.assertIsNone(self.item(gone))


class UndoTest(Base_):
    def test_a_whole_batch(self):
        ids = [self.add(n) for n in ("创可贴", "充电宝", "剪刀")]
        self.run_all()
        rows = enrich.history(self.db)
        self.assertEqual(({r["name"] for r in rows}, {r["state"] for r in rows}, len({r["batch"] for r in rows})),
                         ({"创可贴", "充电宝", "剪刀"}, {"on"}, 1))
        self.assertEqual(self.undo(), {"undone": 3, "kept": []})
        self.assertEqual({self.info(i) for i in ids}, {("", "", "")})
        self.assertEqual({r["state"] for r in enrich.history(self.db)}, {"undone"})
        # 撤销过的不再自动补, 再点一次撤销也不会出别的事
        self.assertEqual(self.missing(), 0)
        self.assertEqual(self.undo(), {"undone": 0, "kept": []})
        # 改了名就是另一样东西了
        self.item(ids[0]).name = "碘伏"
        self.db.commit()
        self.assertEqual(self.missing(), 1)

    def test_just_one(self):
        a, b = self.add("创可贴"), self.add("充电宝")
        self.run_all()
        self.assertEqual(self.undo(a)["undone"], 1)
        self.assertEqual((self.info(a)[0], self.info(b)[0]), ("", "数码"))

    def test_fields_edited_since_are_left_alone(self):
        a, b = self.add("创可贴"), self.add("充电宝")
        self.run_all()
        api = self.api()
        self.assertEqual(api.patch(f"/api/items/{a}", json={"category": "急救"}).status_code, 200)
        # 改过又改回来, 也是他自己定的
        api.patch(f"/api/items/{b}", json={"category": "出行", "aliases": "", "tags": "旅行"})
        api.patch(f"/api/items/{b}", json={"category": "数码", "aliases": "移动电源", "tags": "充电"})
        self.assertEqual(self.undo(), {"undone": 1, "kept": ["创可贴", "充电宝"]})
        self.assertEqual(self.info(a), ("急救", "", ""))
        self.assertEqual(self.info(b), ("数码", "移动电源", "充电"))
        self.assertEqual({r["name"]: r["state"] for r in enrich.history(self.db)}, {"创可贴": "undone", "充电宝": "changed"})

    def test_a_reused_id_is_a_different_thing(self):
        i = self.add("创可贴")
        self.run_all()
        self.db.delete(self.item(i))
        self.db.commit()
        again = self.add("创可贴", category="药品", aliases="止血贴、邦迪", tags="止血、伤口", created_at=datetime.now() + timedelta(seconds=1))
        self.assertEqual(again, i)                               # SQLite 把编号发给了后来的
        self.assertEqual(self.undo(), {"undone": 0, "kept": []})
        self.assertEqual(self.info(again)[0], "药品")
        self.assertEqual(enrich.history(self.db)[0]["state"], "gone")

    def api(self):
        from app.main import app

        def session():
            with self.Session() as db:
                yield db
        app.dependency_overrides[get_db] = session
        self.addCleanup(app.dependency_overrides.pop, get_db)
        return TestClient(app)

    def test_over_http(self):
        self.add("创可贴")
        self.add("GoPro")
        FakeLLM.fail = [DOWN]
        api = self.api()
        self.assertEqual(api.get("/api/enrich").json()["missing"], 2)
        with mock.patch.object(enrich.threading, "Thread") as thread:         # 后台那一段当场做完
            self.assertTrue(api.post("/api/enrich/run").json()["running"])
            with mock.patch.object(enrich.time, "sleep"):
                thread.call_args.kwargs["target"]()
        now = api.get("/api/enrich").json()
        self.assertEqual((now["running"], now["done"], now["total"], now["filled"], now["missing"]), (False, 1, 2, 1, 1))
        self.assertIn("地址连不上", now["error"])
        row = api.get("/api/enrich/history").json()[0]
        self.assertEqual((row["name"], row["filled"]["category"], row["state"]), ("创可贴", "药品", "on"))
        self.assertEqual(api.post("/api/enrich/undo", json={"batch": row["batch"], "item_id": row["item_id"]}).json()["undone"], 1)
        self.assertEqual(api.post("/api/enrich/undo", json={"batch": '%"'}).status_code, 422)
        audit = api.get("/api/audit", params={"q": "自动补全"}).json()
        self.assertEqual((audit[0]["source"], audit[0]["changes"]["category"]), ("enrich", ["", "药品"]))

    def test_suggestions_for_the_form(self):
        self.add("止血贴")
        api = self.api()
        got = api.post("/api/enrich/suggest", json={"name": "创可贴", "tags": "已经写了"}).json()
        self.assertEqual(got, {"category": "药品", "aliases": "邦迪"})     # 止血贴是另一件的名字
        FakeLLM.fail = [DOWN]
        bad = api.post("/api/enrich/suggest", json={"name": "GoPro"})
        self.assertEqual((bad.status_code, bad.json()["detail"]), (502, "模型连不上: 地址连不上"))
        self.assertEqual(self.missing(), 1)                              # 只是建议, 什么都没写


class TriggerTest(Base_):
    def setUp(self):
        super().setUp()
        enrich.start()
        self.queued = []
        patcher = mock.patch.object(enrich, "enqueue", lambda new: self.queued.append(new))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_new_things_queue_up_after_the_commit(self):
        with self.Session() as db:
            db.add(models.Item(name="创可贴", quantity=1))
            db.flush()
            self.assertEqual(self.queued, [])
            db.commit()
            self.assertEqual(self.queued, [{1: "创可贴"}])
            db.get(models.Item, 1).quantity = 5                      # 改库存不算新登记
            db.commit()
        self.assertEqual(len(self.queued), 1)

    def test_not_when_rolled_back_or_switched_off(self):
        with self.Session() as db:
            db.add(models.Item(name="创可贴", quantity=1))
            db.flush()
            db.rollback()
            db.commit()
            self.cfg.enrich.auto = False
            db.add(models.Item(name="剪刀", quantity=1))
            db.commit()
        self.assertEqual(self.queued, [])

    def test_other_sessions_are_not_watched(self):
        with sessionmaker(bind=self.engine)() as db:
            db.add(models.Item(name="创可贴", quantity=1))
            db.commit()
        self.assertEqual(self.queued, [])


class QueueTest(Base_):
    def test_one_worker_at_a_time_and_none_when_idle(self):
        a, b = self.add("创可贴"), self.add("剪刀")
        with mock.patch.object(enrich.threading, "Thread") as thread, mock.patch.object(enrich.time, "sleep"):
            enrich.enqueue({})
            thread.assert_not_called()
            enrich.enqueue({a: "创可贴"})
            enrich.enqueue({b: "剪刀"})
            thread.assert_called_once()
            thread.call_args.kwargs["target"]()
        self.assertEqual((self.info(a)[0], self.info(b)[0], enrich._state["running"], enrich._state["filled"]), ("药品", "文具", False, 2))


if __name__ == "__main__":
    unittest.main()
