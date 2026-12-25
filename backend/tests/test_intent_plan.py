"""待确认方案 (plan) / 执行 (apply) 的行为测试 —— 不联网, 不调 LLM。

覆盖的是用户实际抱怨的几件事:
  * 存入新物品时被错误合并到名字相近的已有物品上
  * "新增 X 到 Y" 应该是全新物品, 不做匹配
  * 多物品语句一条都不能丢
  * 回撤按钮该亮不该亮
"""
from __future__ import annotations

import unittest

from _fixtures import item_by, make_session, seed

from app import models
from app.config import AppConfig
from app.llm import intent as I
from app.schemas import IntentOperationResult, IntentOption
from app.services.inventory import annotate_undoable, record_stock_change, serialize_transaction
from app.services.summary import split_segments


def parsed_with(ops, **top):
    p = {"intent": ops[0]["intent"] if ops else "unknown", "confidence": 0.9,
         "speech": "", "candidates": [], "recommendations": [],
         "operations": ops, "quantity": 1}
    p.update(top)
    return p


def plan(db, text, ops, **top):
    cfg = AppConfig()
    return I.execute_intent(db, text, parsed_with(ops, **top), cfg, plan_only=True)


class PlanTest(unittest.TestCase):
    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed(self.db)

    def tearDown(self):
        self.db.close()

    # ---- 核心: 模糊命中绝不预选已有物品 ----

    def test_new_item_defaults_to_new_row(self):
        """"把洗发水放进洗漱柜" —— 库里只有洗手液, 必须默认新建, 一个字不落库。"""
        r = plan(self.db, "把洗发水放进洗漱柜", [{
            "intent": "put_in", "item_id": None, "item_name": "洗发水",
            "location_id": self.locs["我家/卫生间/洗漱柜"].id,
            "location_name": None, "quantity": 1, "force_new": False,
        }])
        self.assertEqual(r["stage"], "plan")
        op = r["operations"][0]
        self.assertEqual(op["selected"], "new", "不能挂到洗手液上")
        self.assertTrue(op["allow_new"])
        self.assertIn("new", [o["key"] for o in op["options"]])
        self.assertFalse(op["executed"])
        self.assertEqual(item_by(self.items, "洗手液").quantity, 1)

    def test_fuzzy_candidates_are_listed_but_never_preselected(self):
        """"充电线" 会模糊命中充电宝/充电器 —— 列出来但绝不预选。

        这是本功能最核心的一条取舍: 名字相近就自动加库存是误操作的根源。
        """
        r = plan(self.db, "把充电线放进书桌1", [{
            "intent": "put_in", "item_id": None, "item_name": "充电线",
            "location_id": self.locs["我家/书房/书桌1"].id,
            "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        fuzzy = [o for o in op["options"] if o["kind"] == "fuzzy"]
        self.assertTrue(fuzzy, f"应当列出名字相近的候选, 实际 options={op['options']}")
        self.assertEqual(op["selected"], "new", "模糊命中一律不预选")
        self.assertIn("相近", op["reason"])

    def test_llm_guessed_item_id_is_not_auto_selected_when_name_differs(self):
        """LLM 猜了个 item_id 但名字对不上 —— 仍然默认新建。"""
        soap = item_by(self.items, "洗手液")
        r = plan(self.db, "存入洗发水", [{
            "intent": "put_in", "item_id": soap.id, "item_name": "洗发水",
            "location_id": None, "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["selected"], "new")
        # 但 LLM 的猜测要出现在候选里, 方便一键采纳
        self.assertIn(f"i:{soap.id}", [o["key"] for o in op["options"]])

    def test_exact_name_is_preselected(self):
        """名字完全一致时正常预选它。"""
        driver = item_by(self.items, "螺丝刀")
        r = plan(self.db, "拿了螺丝刀", [{
            "intent": "take_out", "item_id": None, "item_name": "螺丝刀",
            "location_id": None, "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["selected"], f"i:{driver.id}")
        self.assertEqual(op["matched_by"], "exact")
        self.assertFalse(op["allow_new"], "take_out 不该提供'新建'选项")

    def test_same_name_two_places_is_ambiguous(self):
        """电池在两处都有 —— 标 ambiguous 并让用户选。"""
        r = plan(self.db, "拿两个电池", [{
            "intent": "take_out", "item_id": None, "item_name": "电池",
            "location_id": None, "location_name": None, "quantity": 2, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["matched_by"], "ambiguous")
        self.assertEqual(len([o for o in op["options"] if o["kind"] == "exact"]), 2)

    def test_take_out_missing_item_is_skipped(self):
        """取一个库里没有的东西 —— 没有'新建'可选, 预选 skip。"""
        r = plan(self.db, "拿了吹风机", [{
            "intent": "take_out", "item_id": None, "item_name": "吹风机",
            "location_id": None, "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["selected"], "skip")
        self.assertEqual(op["matched_by"], "none")

    def test_item_id_without_name_falls_back_to_that_item(self):
        """模型只给 item_id 不给 item_name —— 不能预选一个空名字的"新建"。"""
        pb = item_by(self.items, "充电宝")
        record_stock_change(self.db, pb, "take_out", 1)
        r = plan(self.db, "把它放回书桌1", [{
            "intent": "put_in", "item_id": pb.id, "item_name": None,
            "location_id": self.locs["我家/书房/书桌1"].id,
            "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["item_name"], "充电宝", "应当从 item_id 反查出名字")
        self.assertEqual(op["selected"], f"i:{pb.id}")
        self.assertNotEqual(op["selected"], "new")

    def test_no_name_no_id_is_skipped(self):
        r = plan(self.db, "放进去", [{
            "intent": "put_in", "item_id": None, "item_name": None,
            "location_id": None, "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["selected"], "skip")
        self.assertIn("没听出是哪件东西", op["reason"])

    def test_take_out_with_only_guessed_id_is_flagged_fuzzy(self):
        """取出/用完不能新建, 只有 id 时用它但标成"猜的"。"""
        soap = item_by(self.items, "洗手液")
        r = plan(self.db, "用完了那个洗手的", [{
            "intent": "consume", "item_id": soap.id, "item_name": "洗手的",
            "location_id": None, "location_name": None, "quantity": 1, "force_new": False,
        }])
        op = r["operations"][0]
        self.assertEqual(op["selected"], f"i:{soap.id}")
        # 断言机器可读的信号, 不断言具体话术 —— 文案会改, matched_by 不会。
        # 前端就是靠 matched_by=fuzzy 把这条标黄并提示复核的。
        self.assertEqual(op["matched_by"], "fuzzy")
        self.assertTrue(op["reason"], "必须给出一句理由让用户知道这是猜的")

    # ---- force_new ----

    def test_force_new_ignores_exact_same_name(self):
        """"新增充电宝到书桌1" —— 库里已有充电宝, 但仍默认新建。"""
        r = plan(self.db, "新增充电宝到书桌1", [{
            "intent": "create_item", "item_id": None, "item_name": "充电宝",
            "location_id": self.locs["我家/书房/书桌1"].id,
            "location_name": None, "quantity": 1, "force_new": True,
        }])
        op = r["operations"][0]
        self.assertEqual(op["selected"], "new")
        self.assertTrue(op["force_new"])
        self.assertEqual(op["options"][0]["key"], "new", "force_new 时新建项排第一")
        # 已有的充电宝仍列出来, 允许改成合并
        self.assertIn(f"i:{item_by(self.items, '充电宝').id}",
                      [o["key"] for o in op["options"]])

    def test_create_item_implies_force_new(self):
        """模型没给 force_new, 但 intent 是 create_item —— 也当新建。"""
        ops = I._normalize_operations(parsed_with([{
            "intent": "create_item", "item_name": "台灯", "quantity": 1,
        }]), "创建一个台灯")
        self.assertTrue(ops[0]["force_new"])

    def test_backend_upgrades_put_in_to_create_when_user_said_xinzeng(self):
        """模型把"新增X到Y"解析成 put_in —— 后端兜底升级成 create_item + force_new。"""
        ops = I._normalize_operations(parsed_with([{
            "intent": "put_in", "item_name": "香薰", "quantity": 1,
        }]), "新增香薰到洗漱柜")
        self.assertEqual(ops[0]["intent"], "create_item")
        self.assertTrue(ops[0]["force_new"])

    def test_restock_phrasing_is_not_force_new(self):
        """"又买了两瓶水" 是补货, 不能当成全新物品。"""
        self.assertFalse(I._looks_force_new("又买了两瓶水"))
        self.assertFalse(I._looks_force_new("给抽纸补货"))
        self.assertTrue(I._looks_force_new("新增一个香薰"))

    def test_force_new_fallback_limited_to_its_own_clause(self):
        """(Task 8 修复轮) 整句兜底只作用于含"新增"的那个分句。
        "新增香薰, 把毛巾放进洗漱柜" 里毛巾是已有的东西被收纳 —— 把它也升级成
        新建会静默建一条重复档案; 留 put_in 的话最坏是回"库里没有X, 要新建吗"。
        问比乱写安全。"""
        ops = I._normalize_operations(parsed_with([
            {"intent": "put_in", "item_name": "香薰", "quantity": 1},
            {"intent": "put_in", "item_name": "毛巾", "quantity": 1},
        ]), "新增香薰, 把毛巾放进洗漱柜")
        self.assertEqual([o["intent"] for o in ops], ["create_item", "put_in"])
        self.assertTrue(ops[0]["force_new"])
        self.assertFalse(ops[1]["force_new"])

    def test_fallback_skips_item_in_later_clause(self):
        """"再"起的新动作是另一件事, 不受"新增"管。"""
        ops = I._normalize_operations(parsed_with([
            {"intent": "put_in", "item_name": "跑步机", "quantity": 1},
            {"intent": "put_in", "item_name": "螺丝", "quantity": 2},
        ]), "新增跑步机到书房, 再放两个螺丝到工具箱")
        self.assertEqual([o["intent"] for o in ops], ["create_item", "put_in"])

    def test_fallback_still_fires_when_location_follows_comma(self):
        """"录入体温计, 放卫生间" 里逗号后面是位置不是另一个物品 ——
        体温计仍然该升级 (这是现有 eval case new-record 的行为)。"""
        ops = I._normalize_operations(parsed_with([
            {"intent": "put_in", "item_name": "体温计", "quantity": 1,
             "location_name": "卫生间"},
        ]), "帮我录入一个体温计, 放卫生间")
        self.assertEqual(ops[0]["intent"], "create_item")
        self.assertTrue(ops[0]["force_new"])

    # ---- 多物品一条不丢 ----

    def test_multi_op_plan_keeps_every_item(self):
        record_stock_change(self.db, item_by(self.items, "充电器"), "take_out", 2)
        r = plan(self.db, "我用完了洗手液, 拿了螺丝刀和卷尺, 把两个充电器放回书桌1", [
            {"intent": "consume", "item_name": "洗手液", "quantity": 1},
            {"intent": "take_out", "item_name": "螺丝刀", "quantity": 1},
            {"intent": "take_out", "item_name": "卷尺", "quantity": 1},
            {"intent": "put_in", "item_name": "充电器", "quantity": 2,
             "location_id": None, "location_name": "书桌1"},
        ])
        self.assertEqual(len(r["operations"]), 4)
        self.assertEqual([o["quantity"] for o in r["operations"]], [1, 1, 1, 2])
        self.assertTrue(all(o["pending"] for o in r["operations"]))

    def test_duplicate_ops_are_deduped(self):
        ops = I._normalize_operations(parsed_with([
            {"intent": "take_out", "item_id": 4, "item_name": "螺丝刀", "quantity": 1},
            {"intent": "take_out", "item_id": 4, "item_name": "螺丝刀", "quantity": 1},
        ]), "拿了螺丝刀")
        self.assertEqual(len(ops), 1)

    def test_unknown_intent_is_recorded_not_silently_dropped(self):
        p = parsed_with([{"intent": "teleport", "item_name": "螺丝刀"}])
        ops = I._normalize_operations(p, "把螺丝刀传送走")
        self.assertEqual(ops, [])
        self.assertEqual(len(p["_dropped_ops"]), 1)

    def test_intent_alias_is_mapped(self):
        ops = I._normalize_operations(parsed_with([
            {"intent": "borrow", "item_name": "卷尺"}]), "借走卷尺")
        self.assertEqual(ops[0]["intent"], "take_out")

    def test_find_is_answered_inline_not_planned(self):
        """查询是只读的, 不该逼用户点确认。"""
        record_stock_change(self.db, item_by(self.items, "卷尺"), "take_out", 1)
        r = plan(self.db, "螺丝刀在哪, 顺便把卷尺放回书房", [
            {"intent": "find", "item_name": "螺丝刀", "quantity": 1},
            {"intent": "put_in", "item_name": "卷尺", "quantity": 1,
             "location_name": "书房"},
        ])
        find_op, put_op = r["operations"]
        self.assertFalse(find_op["pending"])
        self.assertTrue(find_op["executed"])
        self.assertTrue(put_op["pending"])
        self.assertIn("螺丝刀", r["speech"])


class ApplyTest(unittest.TestCase):
    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed(self.db)

    def tearDown(self):
        self.db.close()

    def _apply(self, decisions):
        base = {"intent": "batch", "confidence": 1.0, "speech": "",
                "needs_confirmation": False, "pending_action": None,
                "candidates": [], "recommendations": [], "executed": False,
                "transaction_id": None, "operations": [], "stage": "applied",
                "plan_id": "t", "raw": {}}
        return I.apply_operations(self.db, "", decisions, base)

    def test_apply_new_creates_fresh_row_even_if_name_exists(self):
        before = self.db.query(I.models.Item).filter_by(name="充电宝").count()
        r = self._apply([{"intent": "create_item", "option_key": "new",
                          "new_item_name": "充电宝", "quantity": 1,
                          "location_id": self.locs["我家/书房/书桌1"].id}])
        self.assertTrue(r["operations"][0]["executed"])
        after = self.db.query(I.models.Item).filter_by(name="充电宝").count()
        self.assertEqual(after, before + 1, "force_new 必须建新行, 不能合并")

    def test_apply_existing_item_merges(self):
        pb = item_by(self.items, "充电宝")
        self._apply([{"intent": "create_item", "option_key": f"i:{pb.id}",
                      "new_item_name": "充电宝", "quantity": 3}])
        self.db.refresh(pb)
        self.assertEqual(pb.quantity, 4, "挑了已有物品就等于合并进去")

    def test_apply_skip_does_nothing(self):
        driver = item_by(self.items, "螺丝刀")
        r = self._apply([{"intent": "take_out", "option_key": "skip",
                          "new_item_name": "螺丝刀", "quantity": 1}])
        self.db.refresh(driver)
        self.assertEqual(driver.quantity, 1)
        self.assertFalse(r["operations"][0]["executed"])
        self.assertFalse(r["executed"])

    def test_apply_consume_decrements(self):
        soap = item_by(self.items, "洗手液")
        self._apply([{"intent": "consume", "option_key": f"i:{soap.id}", "quantity": 1}])
        self.db.refresh(soap)
        self.assertEqual(soap.quantity, 0)

    def test_apply_is_atomic_across_ops(self):
        """多条一起提交, 只 commit 一次。"""
        driver = item_by(self.items, "螺丝刀")
        tape = item_by(self.items, "卷尺")
        r = self._apply([
            {"intent": "take_out", "option_key": f"i:{driver.id}", "quantity": 1},
            {"intent": "take_out", "option_key": f"i:{tape.id}", "quantity": 1},
        ])
        self.assertEqual(len([o for o in r["operations"] if o["executed"]]), 2)
        self.db.refresh(driver); self.db.refresh(tape)
        self.assertEqual((driver.quantity, tape.quantity), (0, 0))

    def test_apply_delete_item_removes_row(self):
        tape = item_by(self.items, "卷尺")
        tid = tape.id
        self._apply([{"intent": "delete_item", "option_key": f"i:{tid}", "quantity": 1}])
        self.assertIsNone(self.db.query(I.models.Item).get(tid))

    def test_apply_missing_target_reports_instead_of_crashing(self):
        r = self._apply([{"intent": "put_in", "option_key": "i:99999", "quantity": 1}])
        self.assertFalse(r["operations"][0]["executed"])
        self.assertIn("不存在", r["operations"][0]["speech"])

    def test_apply_new_without_name_reports(self):
        r = self._apply([{"intent": "put_in", "option_key": "new",
                          "new_item_name": "  ", "quantity": 1}])
        self.assertFalse(r["operations"][0]["executed"])


class UndoableTest(unittest.TestCase):
    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed(self.db)

    def tearDown(self):
        self.db.close()

    def _tx(self, item, action, qty=1):
        tx = I.models.Transaction(item_id=item.id, action=action, quantity=qty,
                                  location_id=item.location_id)
        self.db.add(tx)
        self.db.commit()
        return tx

    def test_last_tx_is_undoable(self):
        driver = item_by(self.items, "螺丝刀")
        tx = self._tx(driver, "take_out")
        rows = annotate_undoable(self.db, [serialize_transaction(tx)])
        self.assertTrue(rows[0]["undoable"])
        self.assertEqual(rows[0]["undo_note"], "")

    def test_superseded_tx_is_not_undoable(self):
        driver = item_by(self.items, "螺丝刀")
        first = self._tx(driver, "take_out")
        self._tx(driver, "put_in")
        rows = annotate_undoable(self.db, [serialize_transaction(first)])
        self.assertFalse(rows[0]["undoable"])
        self.assertIn("又被动过", rows[0]["undo_note"])

    def test_adjust_is_not_undoable(self):
        driver = item_by(self.items, "螺丝刀")
        tx = self._tx(driver, "adjust")
        rows = annotate_undoable(self.db, [serialize_transaction(tx)])
        self.assertFalse(rows[0]["undoable"])
        self.assertIn("盘点", rows[0]["undo_note"])

    def test_annotate_is_constant_queries_not_n_plus_1(self):
        """标注本身对 N 条流水只发常数条 SQL —— 近期记录每 30s 轮询一次, 不能退化成 N+1。

        只量 annotate_undoable: 序列化时 tx.item / location_path(parent 链) 的懒加载
        是另一码事 (列表接口用 joinedload 缓解, 见 routers/items.py)。
        """
        txs = [self._tx(it, "take_out") for it in self.items]
        rows = [serialize_transaction(t) for t in txs]   # 先序列化完, 不计入
        seen = []
        from sqlalchemy import event
        event.listen(self.db.get_bind(), "before_cursor_execute",
                     lambda *a, **k: seen.append(1))
        annotate_undoable(self.db, rows)
        self.assertLessEqual(len(seen), 3,
                             f"annotate_undoable 发了 {len(seen)} 条 SQL, 退化成 N+1 了")


class SegmentTest(unittest.TestCase):
    def test_split_multi_item_utterance(self):
        segs = split_segments("我用完了洗手液, 拿了螺丝刀和卷尺, 把两个充电器放回书桌1")
        self.assertEqual(segs[0], "我用完了洗手液, 拿了螺丝刀和卷尺, 把两个充电器放回书桌1")
        joined = " ".join(segs)
        for w in ("洗手液", "螺丝刀", "卷尺", "充电器"):
            self.assertIn(w, joined)
        self.assertGreaterEqual(len(segs), 4, f"切得太粗: {segs}")

    def test_split_keeps_de_le_words_intact(self):
        """"和" 出现在"和的/和了"里不该切。"""
        segs = split_segments("充电宝在哪")
        self.assertEqual(segs, ["充电宝在哪"])


class LookupCacheTest(unittest.TestCase):
    """_find_exact_item 走 per-session 缓存, 但新建物品 flush 之后必须立刻能被找到 ——
    apply 一批里第二条 "新建 X" 得合并到第一条刚建的 X 上, 这是现有行为。"""

    def test_cache_invalidated_after_flush(self):
        from app.llm import intent as I
        db = make_session()
        seed(db)
        self.assertIsNone(I._find_exact_item(db, "新物品Z"))
        db.add(models.Item(name="新物品Z", quantity=1))
        db.flush()
        found = I._find_exact_item(db, "新物品Z")
        self.assertIsNotNone(found)
        self.assertEqual(found.name, "新物品Z")

    def test_cache_hit_avoids_requery(self):
        from sqlalchemy import event
        from app.llm import intent as I
        db = make_session()
        seed(db)
        I._find_exact_item(db, "充电宝")          # 预热
        n = {"c": 0}
        def _count(conn, cursor, statement, parameters, context, executemany):
            if "FROM items" in statement:
                n["c"] += 1
        event.listen(db.get_bind(), "before_cursor_execute", _count)
        try:
            I._find_exact_item(db, "充电器")
            I._same_name_items(db, "电池")
        finally:
            event.remove(db.get_bind(), "before_cursor_execute", _count)
        self.assertEqual(n["c"], 0)


class UnifiedPathTest(unittest.TestCase):
    """非 plan 路径 (群机器人走的那条) 以前 put_in 找不到物品就静默新建,
    而 plan 路径会问用户。两条路径必须一致: 除非明确 force_new, 否则不许自动建档。"""

    def test_batch_putin_unknown_item_does_not_autocreate(self):
        db = make_session()
        seed(db)
        before = db.query(models.Item).count()
        parsed = {"intent": "put_in", "confidence": 1.0, "speech": "",
                  "operations": [{"intent": "put_in", "item_name": "跑步机",
                                  "quantity": 1, "location_name": "书房",
                                  "item_id": None, "location_id": None,
                                  "force_new": False}]}
        from app.config import store
        r = I.execute_intent(db, "把跑步机放进书房", parsed, store.get())
        self.assertEqual(db.query(models.Item).count(), before,
                         "不该静默新建物品档案")
        op = r["operations"][0]
        self.assertTrue(op["pending"])
        self.assertFalse(op["executed"])

    def test_batch_putin_with_force_new_still_creates(self):
        """明确说了是新东西, 照建不误 —— 收紧的是"没说"的情况。"""
        db = make_session()
        seed(db)
        parsed = {"intent": "put_in", "confidence": 1.0, "speech": "",
                  "operations": [{"intent": "put_in", "item_name": "跑步机",
                                  "quantity": 1, "location_name": "书房",
                                  "item_id": None, "location_id": None,
                                  "force_new": True}]}
        from app.config import store
        I.execute_intent(db, "新增跑步机到书房", parsed, store.get())
        self.assertEqual(
            db.query(models.Item).filter(models.Item.name == "跑步机").count(), 1)

    def test_unknown_item_among_several_holds_everything(self):
        """一句两件, 有一件库里没有: 整句先问, 认得出的那件也不先做。
        以前是先做一半, 群里再回"确认"就把做过的那半又做一遍。"""
        db = make_session()
        seed(db)
        before = db.query(models.Item).count()
        parsed = {"intent": "put_in", "confidence": 1.0, "speech": "",
                  "operations": [
                      {"intent": "put_in", "item_name": "跑步机", "quantity": 1,
                       "location_name": "书房", "item_id": None,
                       "location_id": None, "force_new": False},
                      {"intent": "put_in", "item_name": "螺丝", "quantity": 2,
                       "location_name": "工具箱", "item_id": None,
                       "location_id": None, "force_new": False},
                  ]}
        from app.config import store
        r = I.execute_intent(db, "把跑步机和螺丝放进书房和工具箱", parsed, store.get())
        self.assertEqual(db.query(models.Item).count(), before,
                         "不该静默新建物品档案")
        new_op = next(o for o in r["operations"] if o["item_name"] == "跑步机")
        self.assertTrue(new_op["pending"])
        self.assertFalse(new_op["executed"])
        known_op = next(o for o in r["operations"] if o["item_name"] == "螺丝")
        self.assertFalse(known_op["executed"])
        self.assertEqual(known_op["selected"], f"i:{known_op['item_id']}", "认得出的已经选好了")

    def test_several_putins_with_force_new_still_create(self):
        db = make_session()
        seed(db)
        parsed = {"intent": "put_in", "confidence": 1.0, "speech": "",
                  "operations": [
                      {"intent": "put_in", "item_name": "跑步机", "quantity": 1,
                       "location_name": "书房", "item_id": None,
                       "location_id": None, "force_new": True},
                      {"intent": "put_in", "item_name": "螺丝", "quantity": 2,
                       "location_name": "工具箱", "item_id": None,
                       "location_id": None, "force_new": False},
                  ]}
        from app.config import store
        I.execute_intent(db, "新增跑步机到书房, 再放两个螺丝到工具箱", parsed, store.get())
        self.assertEqual(
            db.query(models.Item).filter(models.Item.name == "跑步机").count(), 1)

    def test_negated_single_item_is_not_resurrected_from_top_level(self):
        """(A2) 模型把单条操作放在顶层字段时, 否定过滤过的结果不能被顶层字段
        覆盖回来 —— 用户说"别拿螺丝刀", 螺丝刀就不该少。"""
        from app.config import store
        db = make_session(); by, items = seed(db)
        it = item_by(items, "螺丝刀"); before = it.quantity
        parsed = {"intent": "take_out", "item_name": "螺丝刀", "quantity": 1,
                  "confidence": 0.95, "speech": "", "candidates": [],
                  "recommendations": [],
                  "operations": [{"intent": "take_out", "item_name": "螺丝刀",
                                  "quantity": 1}]}
        r = I.execute_intent(db, "别拿螺丝刀", parsed, store.get())
        db.refresh(it)
        self.assertEqual(it.quantity, before, "说了别拿, 库存不该动")
        self.assertFalse(r.get("executed"))

    def test_top_level_single_op_gets_quantifier_fallback(self):
        """(A2) 顶层字段那条路也要过 _normalize_operations, 否则 T8 的量词兜底
        对最常见的单物品句全部不生效 (SYSTEM_PROMPT 要求单条操作留空 operations)。

        不直接断言库存差值: fixture 里"电池"第一处只有 8 个, take_out 12 会被
        apply_quantity_delta 的 max(0, q-12) 钳到 0, 库存差值只剩 8 —— 那是
        "库存不够"的钳制, 跟这里要测的"数量到底算没算成 12"是两件事。改断言
        execute_intent 返回的 operations[0]["quantity"] (简报里预留的换法),
        那是执行前算出的意图数量, 不受库存钳制影响。

        parsed 里**不给** quantity: 量词兜底是"模型没算数量"时的安全网。实测
        (eval cassette f08a3cf…) 真实模型对"拿一打电池"顶层直接给了 quantity=12,
        自己就把量词算好了 —— 所以兜底只在模型漏算时才该介入。曾经为了让这条
        测试过而改判 `given > 1`(把模型给的 1 也当成"没给"), 那会让"拿一打铅笔
        和一个电池"里明说的一个电池被算成 12。"""
        from app.config import store
        db = make_session(); seed(db)
        parsed = {"intent": "take_out", "item_name": "电池",
                  "confidence": 0.95, "speech": "", "candidates": [],
                  "recommendations": [], "operations": []}
        r = I.execute_intent(db, "拿一打电池", parsed, store.get())
        self.assertEqual(r["operations"][0]["quantity"], 12,
                         "一打=12, 顶层字段那条路也得认")

    def test_explicit_quantity_survives_a_quantifier_elsewhere(self):
        """模型明确给出的数量不许被同句里别的量词覆盖。
        "拿一打铅笔和一个电池" —— 电池就是一个。"""
        self.assertEqual(
            I._quantity_from_text("拿一打铅笔和一个电池", "电池", 1), 1)
        self.assertEqual(
            I._quantity_from_text("拿一打铅笔和一个电池", "铅笔", None), 12)

    def test_putin_not_found_asks_for_confirmation(self):
        """(A7, critical) 机器人问了"要新建吗"就必须让这个问题可被回答 ——
        设 needs_confirmation, botflow 才会存待确认。否则用户回"确认"只得到
        "没有待确认的操作"。"""
        from app.config import store
        db = make_session(); seed(db)
        parsed = {"intent": "put_in", "item_name": "跑步机", "quantity": 1,
                  "location_name": "书房", "confidence": 0.95,
                  "speech": "好嘞, 跑步机放到书房啦", "candidates": [],
                  "recommendations": [], "operations": [], "force_new": False}
        r = I.execute_intent(db, "把跑步机放进书房", parsed, store.get())
        self.assertTrue(r.get("needs_confirmation"), "问了就得能被回答")
        self.assertIn("要新建吗", r.get("speech") or "")
        self.assertNotIn("放到书房啦", r.get("speech") or "",
                         "不能复用模型那句'已存入' —— 什么都没写库")
        self.assertEqual(
            db.query(I.models.Item).filter(I.models.Item.name == "跑步机").count(), 0)


class PutDownTest(unittest.TestCase):
    """"把 X 放到 Y": 是家里那件换个地方, 还是又多了几件。

    曾经没说几件也一律加一件: 家里就一个充电宝, 挪了次地方变成两个。
    """

    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed(self.db)
        self.box = self.locs["我家/书房/工具箱"]
        self.bath = self.locs["我家/卫生间/洗漱柜"]

    def tearDown(self):
        self.db.close()

    def _say(self, text, *ops, plan_only=False):
        """ops: (名字, 位置[, 模型给的数量]) 或写全的 dict。"""
        rows = [o if isinstance(o, dict) else {
            "intent": "put_in", "item_name": o[0], "location_name": o[1], "quantity": (o[2:] or (1,))[0]} for o in ops]
        return I.execute_intent(self.db, text, parsed_with(rows, confidence=0.95), AppConfig(), plan_only=plan_only)

    def _now(self, name):
        it = item_by(self.items, name)
        return it.quantity, it.location.name

    def test_it_moves_and_the_count_stays(self):
        r = self._say("把充电宝放到洗漱柜", ("充电宝", "洗漱柜"))
        self.assertEqual(self._now("充电宝"), (1, "洗漱柜"))
        self.assertEqual(r["speech"], "已把充电宝挪到我家 / 卫生间 / 洗漱柜(共1)")
        op = r["operations"][0]
        self.assertEqual((op["intent"], op["keep_quantity"], op["quantity"], op["remaining"]), ("put_in", True, 1, 1))
        tx = self.db.get(models.Transaction, op["transaction_id"])
        self.assertEqual((tx.action, tx.location_id), ("move", self.bath.id))

    def test_all_of_them_move_together(self):
        r = self._say("把螺丝放到洗漱柜", ("螺丝", "洗漱柜"))
        self.assertEqual(self._now("螺丝"), (30, "洗漱柜"))
        self.assertEqual(r["operations"][0]["quantity"], 30)

    def test_the_plan_says_it_is_a_move(self):
        r = self._say("把充电宝放到洗漱柜", ("充电宝", "洗漱柜"), plan_only=True)
        op = r["operations"][0]
        self.assertEqual((r["stage"], op["pending"], op["keep_quantity"]), ("plan", True, True))
        self.assertEqual({o["key"]: o["quantity"] for o in op["options"] if o["kind"] != "fuzzy"},
                         {op["selected"]: 0, "new": 1})
        self.assertEqual(r["speech"], "要把充电宝挪到我家 / 卫生间 / 洗漱柜 吗? 请确认")
        self.assertTrue(I.decisions_from_plan(r)[0]["keep_quantity"])

    def test_taken_things_come_back(self):
        """拿走过两节没还, "放回去"就是那两节。"""
        batteries = item_by(self.items, "电池", "书桌1")
        self._say("从书桌1拿了两节电池", {"intent": "take_out", "item_id": batteries.id, "item_name": "电池", "quantity": 2})
        self.assertEqual(batteries.quantity, 6)
        r = self._say("把电池放回书桌1", {"intent": "put_in", "item_id": batteries.id, "item_name": "电池",
                                     "location_name": "书桌1", "quantity": 1})
        self.assertEqual((batteries.quantity, r["operations"][0]["quantity"]), (8, 2))

    def test_the_plan_says_it_counts_as_returned(self):
        """盒里还有, 又记着拿走没还: 件数会加上。不说清为什么, 就像凭空多了几件。"""
        self._say("拿了两个螺丝", {"intent": "take_out", "item_name": "螺丝", "quantity": 2})
        r = self._say("把螺丝放到洗漱柜", ("螺丝", "洗漱柜"), plan_only=True)
        op = r["operations"][0]
        chosen = next(o for o in op["options"] if o["key"] == op["selected"])
        self.assertEqual((chosen["quantity"], chosen["still_out"], chosen["stock"]), (2, 2, 28))
        self.assertEqual(r["speech"], "要放回螺丝×2到我家 / 卫生间 / 洗漱柜 吗? 请确认")
        bought = self._say("又买了三个螺丝放到洗漱柜", ("螺丝", "洗漱柜", 3), plan_only=True)
        self.assertEqual({o["still_out"] for o in bought["operations"][0]["options"] if o["item_id"]}, {0})
        # 响应模型会悄悄丢掉没声明的字段
        self.assertEqual((set(op) - set(IntentOperationResult.model_fields), set(chosen) - set(IntentOption.model_fields)),
                         (set(), set()))
        self.assertEqual(bought["speech"], "要存入螺丝×3到我家 / 卫生间 / 洗漱柜 吗? 请确认")

    def test_the_only_one_taken_and_put_elsewhere(self):
        self._say("拿了充电宝", {"intent": "take_out", "item_name": "充电宝", "quantity": 1})
        self._say("充电宝放洗漱柜了", ("充电宝", "洗漱柜"))
        self.assertEqual(self._now("充电宝"), (1, "洗漱柜"))

    def test_taken_and_put_down_in_one_breath(self):
        self._say("把充电宝拿出来放到洗漱柜",
                  {"intent": "take_out", "item_name": "充电宝", "quantity": 1}, ("充电宝", "洗漱柜"))
        self.assertEqual(self._now("充电宝"), (1, "洗漱柜"))

    def test_already_there_needs_no_confirmation(self):
        for text, place in (("把充电宝放回书桌1", "书桌1"), ("充电宝放回去了", None), ("把充电宝放到书房", "书房")):
            r = self._say(text, ("充电宝", place), plan_only=True)
            self.assertEqual((r["stage"], r["needs_confirmation"], r["executed"]), ("direct", False, False), text)
            self.assertEqual(r["speech"], "充电宝本来就在我家 / 书房 / 书桌1, 还是 1 件", text)
            self.assertEqual([c["item_name"] for c in r["candidates"]], ["充电宝"], text)
        self.assertEqual(self._now("充电宝"), (1, "书桌1"))
        self.assertEqual(self.db.query(models.Transaction).count(), 0)

    def test_a_room_is_not_more_exact_than_the_desk_in_it(self):
        """记在书桌1 的东西, 说放在书房: 还是书桌1, 别把位置改粗了。加件数、拿走再放回来也一样。"""
        self._say("又买了一个充电宝放书房", ("充电宝", "书房"))
        self.assertEqual(self._now("充电宝"), (2, "书桌1"))
        self._say("拿了充电宝", {"intent": "take_out", "item_name": "充电宝", "quantity": 1})
        self._say("充电宝放书房了", ("充电宝", "书房"))
        self.assertEqual(self._now("充电宝"), (2, "书桌1"))

    def test_out_of_the_box_into_the_cabinet(self):
        """它在柜子里的盒子里。"放到柜子"是拿出来放, "放回柜子"说的就是盒子那儿。"""
        case = models.Location(name="盒子", kind="box", parent_id=self.bath.id)
        self.db.add(case)
        self.db.flush()
        bank = item_by(self.items, "充电宝")
        for text, place in (("把充电宝放回洗漱柜", "盒子"), ("把充电宝放到洗漱柜", "洗漱柜"), ("把充电宝挪到洗漱柜", "洗漱柜")):
            bank.location_id = case.id
            self.db.commit()
            self._say(text, ("充电宝", "洗漱柜"))
            self.assertEqual(self._now("充电宝"), (1, place), text)
        bank.location_id = case.id
        self.db.commit()
        self._say("把充电宝从盒子里拿出来放到洗漱柜",
                  {"intent": "take_out", "item_name": "充电宝", "quantity": 1}, ("充电宝", "洗漱柜"))
        self.assertEqual(self._now("充电宝"), (1, "洗漱柜"))

    def test_already_there_does_not_hold_up_the_rest(self):
        r = self._say("充电宝放回书桌1, 卷尺放工具箱", ("充电宝", "书桌1"), ("卷尺", "工具箱"), plan_only=True)
        self.assertEqual([o["pending"] for o in r["operations"]], [False, True])
        done = I.apply_operations(self.db, "", I.decisions_from_plan(r), {})
        self.assertEqual([o["item_name"] for o in done["operations"]], ["卷尺"])
        self.assertEqual((self._now("充电宝"), self._now("卷尺")), ((1, "书桌1"), (1, "工具箱")))

    def test_new_ones_are_counted(self):
        for text, name, n in (("又买了一瓶洗手液放洗漱柜", "洗手液", 1), ("买的洗手液放洗漱柜了", "洗手液", 1),
                              ("超市买的, 洗手液放洗漱柜", "洗手液", 1), ("老王送的充电宝放书桌1", "充电宝", 1),
                              ("往书桌1放了个充电宝", "充电宝", 1), ("往书桌1放了五个充电器", "充电器", 5)):
            before, place = self._now(name)
            self._say(text, (name, place, n))
            self.assertEqual(self._now(name), (before + n, place), text)

    def test_things_that_run_out_are_restocked_where_they_live(self):
        """"把洗手液放进洗漱柜", 那儿本来就有一瓶: 多半是新买的。放回去的不是。"""
        self._say("把洗手液放进洗漱柜", ("洗手液", "洗漱柜"))
        self.assertEqual(self._now("洗手液"), (2, "洗漱柜"))
        self._say("把洗手液放回洗漱柜", ("洗手液", "洗漱柜"))
        self.assertEqual(self._now("洗手液"), (2, "洗漱柜"))

    def test_used_up_ones_are_back_in_stock(self):
        self._say("把抽纸放进洗漱柜", ("抽纸", "洗漱柜"))
        self.assertEqual(self._now("抽纸"), (1, "洗漱柜"))

    def test_saying_how_many_there_are_is_not_adding(self):
        """家里就两个充电器, "把两个充电器放到工具箱"说的是它们。说三个, 就是另外三个。"""
        self._say("把两个充电器放到工具箱", ("充电器", "工具箱", 2))
        self.assertEqual(self._now("充电器"), (2, "工具箱"))
        self._say("把三个充电器放到工具箱", ("充电器", "工具箱", 3))
        self.assertEqual(self._now("充电器"), (5, "工具箱"))

    def test_said_to_move_never_adds(self):
        self._say("把螺丝挪到洗漱柜", ("螺丝", "洗漱柜"))
        self._say("把十个螺丝搬到工具箱", ("螺丝", "工具箱", 10))
        self.assertEqual(self._now("螺丝"), (30, "工具箱"))

    def test_words_inside_names_mean_nothing(self):
        """"移动电源"不是挪地方, "补胎包"不是补货, "3个抽屉柜"不是三件。"""
        for name in ("补胎包", "移动硬盘"):
            self.db.add(models.Item(name=name, category="工具", quantity=1, location_id=self.box.id))
        self.db.add(models.Location(name="3个抽屉柜", kind="cabinet", parent_id=self.locs["我家/书房"].id))
        self.db.commit()
        for name in ("补胎包", "移动硬盘"):
            self.assertEqual(I._told_about(f"把{name}放到3个抽屉柜", name, [name, "3个抽屉柜"]), {"counted": False, "how": ""})
            self._say(f"把{name}放到3个抽屉柜", (name, "3个抽屉柜"))
            it = self.db.query(models.Item).filter_by(name=name).one()
            self.assertEqual((it.quantity, it.location.name), (1, "3个抽屉柜"))
        self.assertEqual(I._told_about("把两个移动电源放到工具箱", "移动电源", ["移动电源", "工具箱"]),
                         {"counted": True, "how": ""})

    def test_each_clause_speaks_for_itself(self):
        text = "买了牛奶放冰箱, 再把剪刀放到书桌1"
        names = ["牛奶", "冰箱", "剪刀", "书桌1"]
        self.assertEqual(I._told_about(text, "牛奶", names)["how"], "new")
        self.assertEqual(I._told_about(text, "剪刀", names)["how"], "")

    def test_same_name_elsewhere_is_the_one_to_move(self):
        """书桌1 和洗漱柜都有剪刀。"把剪刀放到书桌1", 多半是洗漱柜那把要过来 —— 但得问。"""
        for place in (self.locs["我家/书房/书桌1"], self.bath):
            self.db.add(models.Item(name="剪刀", category="工具", quantity=1, location_id=place.id))
        self.db.commit()
        r = self._say("把剪刀放到书桌1", ("剪刀", "书桌1"))
        op = r["operations"][0]
        self.assertEqual((r["stage"], op["matched_by"], op["keep_quantity"]), ("plan", "ambiguous", True))
        self.assertEqual(self.db.get(models.Item, op["item_id"]).location_id, self.bath.id)

    def test_picking_a_used_up_one_in_the_plan_makes_it_one(self):
        """方案里改记到另一件上, 那件已经用完了: 放下一件, 就是有了一件。"""
        paper = item_by(self.items, "抽纸")
        r = I.apply_operations(self.db, "", [{"intent": "put_in", "option_key": f"i:{paper.id}", "keep_quantity": True,
                                              "location_id": self.box.id}], {})
        self.assertEqual(self._now("抽纸"), (1, "工具箱"))
        self.assertIn("已存入抽纸×1", r["speech"])

    def test_no_place_picked_changes_nothing(self):
        bank = item_by(self.items, "充电宝")
        for loc_id in (None, bank.location_id):
            r = I.apply_operations(self.db, "", [{"intent": "put_in", "option_key": f"i:{bank.id}",
                                                  "keep_quantity": True, "location_id": loc_id}], {})
            self.assertFalse(r["executed"])
            self.assertEqual(r["speech"], "充电宝本来就在我家 / 书房 / 书桌1, 没有要改的")
        self.assertEqual(self.db.query(models.Transaction).count(), 0)

    def test_older_clients_still_add(self):
        """不认识 keep_quantity 的调用方照旧: 说几件加几件。"""
        bank = item_by(self.items, "充电宝")
        I.apply_operations(self.db, "", [{"intent": "put_in", "option_key": f"i:{bank.id}", "quantity": 2,
                                          "location_id": self.bath.id}], {})
        self.assertEqual(self._now("充电宝"), (3, "洗漱柜"))


class DirectPathTest(unittest.TestCase):
    """关了逐条确认 / 在群里说: 走的是同一份方案, 说得清楚的直接做。"""

    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed(self.db)

    def tearDown(self):
        self.db.close()

    def _say(self, text, *ops, confidence=0.95):
        ops = [{"item_id": None, "location_id": None, "location_name": None,
                "quantity": 1, "force_new": False, **o} for o in ops]
        return I.execute_intent(self.db, text, parsed_with(ops, confidence=confidence), AppConfig())

    def test_a_similar_name_is_never_used_instead(self):
        """"把7号电池放进洗漱柜", 库里只有五号电池 —— 曾经直接给五号电池加一件, 还把它搬了家。"""
        r = self._say("把7号电池放进洗漱柜", {"intent": "put_in", "item_name": "7号电池", "location_name": "洗漱柜"})
        self.assertFalse(r["executed"])
        self.assertEqual((r["stage"], r["operations"][0]["selected"]), ("plan", "new"))
        self.assertEqual([it.quantity for it in self.items if it.name == "电池"], [8, 4])

    def test_the_place_in_the_sentence_picks_the_right_one(self):
        """"电池"有两处, 但说了是洗漱柜那份。"""
        r = self._say("把洗漱柜里的电池拿走两个", {"intent": "take_out", "item_name": "电池", "quantity": 2})
        self.assertTrue(r["executed"])
        self.assertEqual(item_by(self.items, "电池", "洗漱柜").quantity, 2)
        self.assertEqual(item_by(self.items, "电池", "书桌1").quantity, 8)

    def test_same_name_in_two_places_asks_which(self):
        r = self._say("拿两个电池", {"intent": "take_out", "item_name": "电池", "quantity": 2})
        self.assertEqual((r["stage"], r["executed"]), ("plan", False))
        self.assertEqual(r["operations"][0]["matched_by"], "ambiguous")

    def test_only_the_place_with_stock_counts(self):
        item_by(self.items, "电池", "书桌1").quantity = 0
        self.db.commit()
        r = self._say("拿两个电池", {"intent": "take_out", "item_name": "电池", "quantity": 2})
        self.assertTrue(r["executed"])
        self.assertEqual(item_by(self.items, "电池", "洗漱柜").quantity, 2)

    def test_unregistered_place_is_said_out_loud(self):
        """说了放哪但没登记过那个位置: 不能悄悄丢掉。"""
        op = {"intent": "put_in", "item_name": "卷尺", "location_name": "阳台"}
        r = self._say("把卷尺放到阳台", op)
        self.assertFalse(r["executed"])
        self.assertIn("没有登记过「阳台」", r["operations"][0]["reason"])
        self.assertIn("没有登记过「阳台」, 卷尺放哪", r["speech"])
        done = I.apply_operations(self.db, "把卷尺放到阳台", I.decisions_from_plan(r), {})
        self.assertFalse(done["executed"])
        self.assertIn("没有登记过「阳台」, 卷尺的位置没改", done["speech"])
        self.assertEqual(item_by(self.items, "卷尺").quantity, 1)

    def test_unregistered_place_still_counts_new_ones(self):
        op = {"intent": "put_in", "item_name": "卷尺", "location_name": "阳台", "quantity": 2}
        r = self._say("买了两把卷尺放到阳台", op)
        done = I.apply_operations(self.db, "买了两把卷尺放到阳台", I.decisions_from_plan(r), {})
        self.assertTrue(done["executed"])
        self.assertIn("没有登记过「阳台」, 位置没改", done["speech"])
        self.assertEqual(item_by(self.items, "卷尺").quantity, 3)

    def test_missing_item_does_not_block_the_rest(self):
        """要拿的两件里有一件库里没有, 没什么可问的: 另一件照拿, 没有的说一声。"""
        r = self._say("拿卷尺和跑步机", {"intent": "take_out", "item_name": "卷尺"},
                      {"intent": "take_out", "item_name": "跑步机"})
        self.assertTrue(r["executed"])
        self.assertEqual(item_by(self.items, "卷尺").quantity, 0)
        self.assertIn("库里没有「跑步机」", r["speech"])

    def test_not_sure_asks_first_and_names_the_real_item(self):
        r = self._say("拿五号电池", {"intent": "take_out", "item_name": "移动电源"}, confidence=0.2)
        self.assertEqual((r["stage"], r["executed"], r["needs_confirmation"]), ("direct", False, True))
        self.assertIn("取出充电宝×1", r["speech"])
        again = I.execute_intent(self.db, "拿五号电池",
                                 {**r["pending_action"], "confidence": 1.0, "speech": ""}, AppConfig())
        self.assertTrue(again["executed"])
        self.assertEqual(item_by(self.items, "充电宝").quantity, 0)

    def test_not_sure_and_unclear_place_shows_the_plan(self):
        self.db.add(models.Location(name="书桌10", kind="box", parent_id=self.locs["我家/书房"].id))
        self.db.commit()
        r = self._say("把卷尺放书桌", {"intent": "put_in", "item_name": "卷尺", "location_name": "书桌"}, confidence=0.2)
        self.assertEqual(r["stage"], "plan")
        self.assertEqual(len(r["operations"][0]["location_options"]), 2)

    def test_two_places_with_the_same_name_are_both_offered(self):
        for room in ("我家/书房", "我家/卫生间"):
            self.db.add(models.Location(name="柜子", kind="box", parent_id=self.locs[room].id))
        self.db.commit()
        r = self._say("把卷尺放柜子里", {"intent": "put_in", "item_name": "卷尺", "location_name": "柜子"})
        self.assertFalse(r["executed"])
        self.assertEqual(sorted(o["path"] for o in r["operations"][0]["location_options"]),
                         ["我家 / 书房 / 柜子", "我家 / 卫生间 / 柜子"])

    def test_spaces_in_names_do_not_matter(self):
        self.locs["我家/书房/工具箱"].name = "工具箱 2"
        self.db.commit()
        r = self._say("把卷尺放进工具箱2", {"intent": "put_in", "item_name": "卷 尺", "location_name": "工具箱2"})
        self.assertTrue(r["executed"])
        self.assertEqual(item_by(self.items, "卷尺").location_id, self.locs["我家/书房/工具箱"].id)

    def test_change_made_while_the_model_was_thinking_is_kept(self):
        """等模型回话的几秒里, 别处又存了 10 颗螺丝 —— 这里再拿 1 颗, 是 39 不是 29。"""
        from sqlalchemy import text as sql
        screws = item_by(self.items, "螺丝")
        self.assertEqual(screws.quantity, 30)
        self.db.execute(sql("UPDATE items SET quantity = 40 WHERE id = :i"), {"i": screws.id})
        self._say("拿一颗螺丝", {"intent": "take_out", "item_name": "螺丝"})
        self.assertEqual(screws.quantity, 39)

    def test_several_questions_at_once(self):
        r = self._say("充电宝和电池在哪", {"intent": "find", "item_name": "充电宝"},
                      {"intent": "find", "item_name": "电池"})
        self.assertEqual((r["intent"], r["stage"], r["needs_confirmation"]), ("find", "direct", False))
        self.assertIn("充电宝在我家 / 书房 / 书桌1", r["speech"])
        self.assertIn("电池在 2 个地方都有", r["speech"])
        self.assertEqual(len(r["candidates"]), 3)


class QuantityDeltaTest(unittest.TestCase):
    def test_adjust_is_absolute_not_delta(self):
        from app.services.inventory import apply_quantity_delta
        db = make_session()
        _, items = seed(db)
        it = next(i for i in items if i.name == "螺丝" )
        apply_quantity_delta(it, "adjust", 5, None)
        self.assertEqual(it.quantity, 5)

    def test_take_out_clamps_at_zero(self):
        from app.services.inventory import apply_quantity_delta
        db = make_session()
        _, items = seed(db)
        it = next(i for i in items if i.name == "洗手液")
        apply_quantity_delta(it, "take_out", 99, None)
        self.assertEqual(it.quantity, 0)


class ForceNewAttributionTest(unittest.TestCase):
    """句子明确是"新增"时, 多物品句里每一条都该 force_new ——
    以前的兜底只在单条操作时生效, "新增 A 和 B 到 C" 里 B 会去匹配已有档案。"""

    def _norm(self, utterance, ops):
        return I._normalize_operations({"operations": ops}, utterance)

    def test_sentence_force_new_applies_to_all_ops(self):
        ops = [
            {"intent": "put_in", "item_name": "手表", "quantity": 1,
             "location_name": "书桌1", "item_id": None, "location_id": None},
            {"intent": "put_in", "item_name": "铅笔", "quantity": 1,
             "location_name": "书桌1", "item_id": None, "location_id": None},
        ]
        out = self._norm("新增手表和铅笔到书桌1", ops)
        self.assertTrue(all(o["force_new"] for o in out), out)

    def test_llm_own_judgement_is_not_overridden(self):
        """只要 LLM 自己给任何一条设了 force_new, 就说明它判断过了, 不覆盖。"""
        ops = [
            {"intent": "put_in", "item_name": "手表", "quantity": 1,
             "force_new": True, "item_id": None, "location_id": None,
             "location_name": None},
            {"intent": "put_in", "item_name": "铅笔", "quantity": 1,
             "force_new": False, "item_id": None, "location_id": None,
             "location_name": None},
        ]
        out = self._norm("新增手表和铅笔", ops)
        self.assertTrue(out[0]["force_new"])
        self.assertFalse(out[1]["force_new"])

    def test_restock_wording_never_force_new(self):
        ops = [{"intent": "put_in", "item_name": "电池", "quantity": 2,
                "item_id": None, "location_id": None, "location_name": None}]
        out = self._norm("又买了两个电池", ops)
        self.assertFalse(out[0]["force_new"])

    def test_force_new_clause_respects_word_position_not_substring(self):
        """(A4) "螺丝"是"螺丝刀"的子串 —— 子串判断会把已有的螺丝也升级成建新档,
        于是库里出现两条"螺丝", 之后的存取在两条之间随机命中。"""
        ops = I._normalize_operations(parsed_with([
            {"intent": "put_in", "item_name": "螺丝", "quantity": 1},
            {"intent": "put_in", "item_name": "螺丝刀", "quantity": 1},
        ]), "把螺丝放进工具箱, 再新增一把螺丝刀")
        by_name = {o["item_name"]: o for o in ops}
        self.assertEqual(by_name["螺丝"]["intent"], "put_in", "已有的螺丝不该被建新档")
        self.assertEqual(by_name["螺丝刀"]["intent"], "create_item")


class QuantifierTest(unittest.TestCase):
    def test_dozen(self):
        self.assertEqual(I._quantity_from_text("拿一打铅笔", "铅笔", None), 12)

    def test_pair(self):
        """"两双袜子"记 2 —— 双/对/副 的计数单位就是"双"本身, 用户说几就是几。
        跟"打"不一样: 没人会记"1 打铅笔", 一打就该展开成 12。"""
        self.assertEqual(I._quantity_from_text("拿两双袜子", "袜子", None), 2)

    def test_explicit_quantity_wins(self):
        """LLM 已经给了数量就用它, 量词只在没给时兜底。"""
        self.assertEqual(I._quantity_from_text("拿一打铅笔", "铅笔", 3), 3)

    def test_quantifier_is_matched_to_its_own_item(self):
        """一句话里多个物品各带量词时, 每个物品要拿离自己最近的那个 ——
        只取整句第一个匹配的话, 袜子会跟着铅笔变成 12。"""
        u = "拿一打铅笔和两双袜子"
        self.assertEqual(I._quantity_from_text(u, "铅笔", None), 12)
        self.assertEqual(I._quantity_from_text(u, "袜子", None), 2)

    def test_half_stays_one(self):
        """数量是整数列, "半瓶"记 1 —— 这是刻意的取舍, 不做分数。"""
        self.assertEqual(I._quantity_from_text("用了半瓶洗手液", "洗手液", None), 1)

    def test_quantity_from_text_never_below_one(self):
        """(A1) 模型偶尔给负数/零 (把"少了两个"解析成 -2)。负数进库存加减是
        数据损坏: take_out 走 max(0, q-(-2)) 会让"取出"变成加库存。"""
        self.assertEqual(I._quantity_from_text("拿螺丝刀", "螺丝刀", -5), 1)
        self.assertEqual(I._quantity_from_text("拿螺丝刀", "螺丝刀", 0), 1)
        self.assertEqual(I._quantity_from_text("拿螺丝刀", "螺丝刀", 3), 3)

    def test_negative_quantity_is_clamped(self):
        """(A1) 模型偶尔会给负数 (把"少了两个"解析成 -2)。负数进库存加减是数据损坏:
        take_out 走 max(0, q-(-2)) 会让"取出"变成加库存。"""
        for bad in (-2, 0, None):
            ops = I._normalize_operations(parsed_with([
                {"intent": "take_out", "item_name": "螺丝刀", "quantity": bad}]), "拿螺丝刀")
            self.assertEqual(ops[0]["quantity"], 1, f"quantity={bad}")

    def test_quantifier_does_not_bleed_across_clauses(self):
        """(A5) "拿一打铅笔, 再把牙膏放进抽屉" —— 牙膏没带量词, 不该跟着变成 12。"""
        u = "拿一打铅笔, 再把牙膏放进抽屉"
        self.assertEqual(I._quantity_from_text(u, "铅笔", None), 12)
        self.assertEqual(I._quantity_from_text(u, "牙膏", None), 1)

    def test_quantifier_not_matched_inside_item_name(self):
        """(A6) "三打印纸"里的"打"是物品名的一部分, 不是量词。"""
        self.assertEqual(I._quantity_from_text("拿三打印纸", "打印纸", None), 1)
        self.assertEqual(I._quantity_from_text("拿一打铅笔", "铅笔", None), 12)


class NegationTest(unittest.TestCase):
    def test_negated_item_is_dropped(self):
        ops = [
            {"intent": "take_out", "item_name": "螺丝刀", "quantity": 1,
             "item_id": None, "location_id": None, "location_name": None},
            {"intent": "take_out", "item_name": "卷尺", "quantity": 1,
             "item_id": None, "location_id": None, "location_name": None},
        ]
        parsed = {"operations": ops}
        out = I._normalize_operations(parsed, "拿卷尺, 别拿螺丝刀")
        names = [o["item_name"] for o in out]
        self.assertIn("卷尺", names)
        self.assertNotIn("螺丝刀", names)
        self.assertTrue(parsed.get("_dropped_ops"))

    def test_no_negation_keeps_everything(self):
        ops = [{"intent": "take_out", "item_name": "螺丝刀", "quantity": 1,
                "item_id": None, "location_id": None, "location_name": None}]
        out = I._normalize_operations({"operations": ops}, "拿螺丝刀")
        self.assertEqual(len(out), 1)

    def test_negation_ignores_idioms_and_attributives(self):
        """(A3) "别忘了拿X"是提醒不是否定; "不用的X"是定语不是否定。
        误判的代价是静默丢掉用户真正要做的操作。"""
        ops = I._normalize_operations(parsed_with([
            {"intent": "take_out", "item_name": "螺丝刀", "quantity": 1},
            {"intent": "take_out", "item_name": "卷尺", "quantity": 1},
        ]), "别忘了拿螺丝刀和卷尺")
        self.assertEqual(sorted(o["item_name"] for o in ops), ["卷尺", "螺丝刀"])

        ops2 = I._normalize_operations(parsed_with([
            {"intent": "put_in", "item_name": "充电器", "quantity": 1}]),
            "把不用的充电器放进抽屉")
        self.assertEqual(len(ops2), 1, "定语'不用的'不是否定")

    def test_real_negation_still_works(self):
        ops = I._normalize_operations(parsed_with([
            {"intent": "take_out", "item_name": "螺丝刀", "quantity": 1},
            {"intent": "take_out", "item_name": "卷尺", "quantity": 1},
        ]), "拿卷尺, 别拿螺丝刀")
        self.assertEqual([o["item_name"] for o in ops], ["卷尺"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
