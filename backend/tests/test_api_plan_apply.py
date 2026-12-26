"""端到端走一遍真实的 FastAPI 路由 —— 单元测试碰不到 response_model 的校验。

不联网: parse_intent 被替换成固定的假解析结果, 只测 "路由 + plan/apply + 序列化"
这一段。DB 用临时文件 sqlite, config 用临时 json。
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest

os.environ.setdefault("CONFIG_PATH", os.path.join(tempfile.mkdtemp(), "config.json"))
_DB = os.path.join(tempfile.mkdtemp(), "t.db")
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ["AUTH_DISABLED"] = "1"                 # 这里测的不是登录

import sys                                                        # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import httpx                                                      # noqa: E402
from _fixtures import ITEMS, LOCATIONS                            # noqa: E402


class ApiPlanApplyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from app import models                                     # noqa: F401
        from app.main import app
        from app.database import SessionLocal
        from app.llm import intent as I

        cls.app = app
        cls.I = I
        # 造库存 (直接用真实 session, 建在临时 db 上)
        db = SessionLocal()
        by_path = {}
        for path in LOCATIONS:
            parts = path.split("/")
            parent = by_path.get("/".join(parts[:-1])) if len(parts) > 1 else None
            loc = models.Location(name=parts[-1], kind="room",
                                  parent_id=parent.id if parent else None)
            db.add(loc); db.flush(); by_path[path] = loc
        for name, aliases, cat, qty, path in ITEMS:
            db.add(models.Item(name=name, aliases=aliases, category=cat,
                               quantity=qty, location_id=by_path[path].id))
        db.commit()
        # commit 会 expire 所有实例, 关掉 session 后再读 .id 就 DetachedInstance ——
        # 趁 session 还开着把 id 取出来。
        cls.by_path = {k: v.id for k, v in by_path.items()}
        db.close()

    def _client(self):
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
                                 base_url="http://t")

    def _fake_parse(self, parsed):
        """替换掉 **路由模块里的** parse_intent。

        routers/voice.py 是 `from ..llm.intent import parse_intent` 按值导入的,
        只改 app.llm.intent.parse_intent 打不到它 —— 这个坑值得留个注释。
        """
        async def fake(text, db, cfg):
            return {"parsed": parsed, "summary": {"text": ""}}
        from app.routers import voice as vr
        vr.parse_intent = fake

    def _run(self, coro):
        import asyncio
        return asyncio.new_event_loop().run_until_complete(coro)

    def test_health(self):
        async def go():
            async with self._client() as c:
                r = await c.get("/api/health")
                self.assertEqual(r.status_code, 200)
        self._run(go())

    def test_plan_then_apply_creates_new_item(self):
        """完整走一遍: plan → 用户选"新建" → apply → 物品真的建出来了。"""
        self._fake_parse({
            "intent": "put_in", "confidence": 0.7, "speech": "",
            "candidates": [], "recommendations": [], "quantity": 1,
            "operations": [{"intent": "put_in", "item_name": "洗发水",
                            "location_id": self.by_path["我家/卫生间/洗漱柜"],
                            "quantity": 1}],
        })

        async def go():
            async with self._client() as c:
                r = await c.post("/api/voice/intent", json={
                    "text": "把洗发水放进洗漱柜",
                    "context": {"plan_only": True}})
                self.assertEqual(r.status_code, 200, r.text)
                d = r.json()
                self.assertEqual(d["stage"], "plan")
                self.assertTrue(d["plan_id"])
                op = d["operations"][0]
                self.assertEqual(op["selected"], "new")
                self.assertTrue(op["allow_new"])
                self.assertTrue(op["options"], "options 必须序列化出来")
                self.assertEqual(op["new_name_default"], "洗发水")

                # 库里还没有洗发水
                items = (await c.get("/api/items?q=洗发水")).json()
                self.assertEqual([i for i in items if i["name"] == "洗发水"], [])

                r2 = await c.post("/api/voice/apply", json={
                    "text": "把洗发水放进洗漱柜", "plan_id": d["plan_id"],
                    "decisions": [{"intent": "put_in", "option_key": "new",
                                   "new_item_name": "洗发水",
                                   "location_id": op["location_id"], "quantity": 2}]})
                self.assertEqual(r2.status_code, 200, r2.text)
                d2 = r2.json()
                self.assertEqual(d2["stage"], "applied")
                self.assertTrue(d2["executed"])
                self.assertTrue(d2["operations"][0]["transaction_id"])

                items = (await c.get("/api/items?q=洗发水")).json()
                made = [i for i in items if i["name"] == "洗发水"]
                self.assertEqual(len(made), 1)
                self.assertEqual(made[0]["quantity"], 2)
                # 洗手液没被动
                soap = [i for i in (await c.get("/api/items?q=洗手液")).json()
                        if i["name"] == "洗手液"]
                self.assertEqual(soap[0]["quantity"], 1)
        self._run(go())

    def test_apply_empty_decisions_is_400(self):
        async def go():
            async with self._client() as c:
                r = await c.post("/api/voice/apply", json={"text": "x", "decisions": []})
                self.assertEqual(r.status_code, 400)
        self._run(go())

    def test_transactions_expose_undoable(self):
        """流水接口必须带 undoable/undo_note, 前端的回撤按钮全靠它。"""
        async def go():
            async with self._client() as c:
                # 自己造一条流水, 不依赖别的测试方法的执行顺序。
                # include_depleted=true: 前面的测试可能已经把卷尺取到 0,
                # 而 /api/items 默认隐藏库存为 0 的记录。
                items = (await c.get("/api/items?q=卷尺&include_depleted=true")).json()
                tape = next(i for i in items if i["name"] == "卷尺")
                r0 = await c.post(f"/api/items/{tape['id']}/transactions", json={
                    "item_id": tape["id"], "action": "take_out", "quantity": 1,
                    "location_id": tape["location_id"], "note": "测试"})
                self.assertEqual(r0.status_code, 200, r0.text)
                txs = (await c.get("/api/transactions?limit=50")).json()
                self.assertTrue(txs, "刚建的流水应该查得到")
                self.assertIn("undoable", txs[0])
                self.assertIn("undo_note", txs[0])
                undoable = [t for t in txs if t["undoable"]]
                self.assertTrue(undoable, "最新那条应该可以回撤")
                # 真的撤一次
                r = await c.post("/api/revise/undo",
                                 json={"transaction_id": undoable[0]["id"]})
                self.assertEqual(r.status_code, 200, r.text)
                self.assertIn("message", r.json())
        self._run(go())

    def test_undo_restock_keeps_imported_item(self):
        """CSV 导入的物品没有流水。给它补一次货再撤销, 只该减回去, 不能把物品删掉。"""
        async def go():
            from datetime import datetime, timedelta
            from app import models
            from app.database import SessionLocal
            db = SessionLocal()
            old = models.Item(name="导入的胶带", quantity=2, created_at=datetime.now() - timedelta(days=3))
            db.add(old); db.commit()
            item_id = old.id
            db.close()
            async with self._client() as c:
                tx = (await c.post(f"/api/items/{item_id}/transactions", json={
                    "item_id": item_id, "action": "put_in", "quantity": 1})).json()
                r = await c.post("/api/revise/undo", json={"transaction_id": tx["id"]})
                self.assertEqual(r.status_code, 200, r.text)
                kept = await c.get(f"/api/items/{item_id}")
                self.assertEqual(kept.status_code, 200, "物品被一起删掉了")
                self.assertEqual(kept.json()["quantity"], 2)

                # 手动新建的那条仍然连物品一起撤
                made = (await c.post("/api/items", json={"name": "刚建的胶带", "quantity": 1})).json()
                txs = (await c.get(f"/api/items/{made['id']}/transactions")).json()
                await c.post("/api/revise/undo", json={"transaction_id": txs[0]["id"]})
                self.assertEqual((await c.get(f"/api/items/{made['id']}")).status_code, 404)
        self._run(go())

    def test_consume_action_decrements_quantity(self):
        """T4 修复 1: 收敛到 apply_quantity_delta 之前, record_transaction 的
        take_out/put_in/adjust 三个 if/elif 都不认 consume, 会插入一条流水但
        item.quantity 一点不变 —— 静默失效。收敛后 consume 和 take_out 一视同仁,
        这里钉住: 真的扣了库存, 且会 clamp 到 0 而不是负数。"""
        async def go():
            async with self._client() as c:
                # include_depleted=true: 前面的测试可能已经把卷尺取到 0,
                # 而 /api/items 默认隐藏库存为 0 的记录。
                items = (await c.get("/api/items?q=卷尺&include_depleted=true")).json()
                tape = next(i for i in items if i["name"] == "卷尺")
                before_qty = tape["quantity"]

                consume_qty = 1
                r = await c.post(f"/api/items/{tape['id']}/transactions", json={
                    "item_id": tape["id"], "action": "consume", "quantity": consume_qty,
                    "location_id": tape["location_id"], "note": "测试-consume"})
                self.assertEqual(r.status_code, 200, r.text)

                items = (await c.get("/api/items?q=卷尺&include_depleted=true")).json()
                tape = next(i for i in items if i["name"] == "卷尺")
                self.assertEqual(before_qty - tape["quantity"], consume_qty,
                                 "consume 必须真的扣库存, 不能只是插一条流水")

                # 顺带覆盖 clamp: 消耗量大于剩余库存, 结果必须是 0 而不是负数。
                over_qty = tape["quantity"] + 5
                r2 = await c.post(f"/api/items/{tape['id']}/transactions", json={
                    "item_id": tape["id"], "action": "consume", "quantity": over_qty,
                    "location_id": tape["location_id"], "note": "测试-超量consume"})
                self.assertEqual(r2.status_code, 200, r2.text)
                items = (await c.get("/api/items?q=卷尺&include_depleted=true")).json()
                tape = next(i for i in items if i["name"] == "卷尺")
                self.assertEqual(tape["quantity"], 0)

                # 复原: 这个类里的测试共用同一个 sqlite 文件, 后面
                # test_plan_only_ignored_when_setting_off 靠默认搜索 (不传
                # include_depleted) 找卷尺, 不能让它被这条测试永久清空。
                r3 = await c.post(f"/api/items/{tape['id']}/transactions", json={
                    "item_id": tape["id"], "action": "put_in", "quantity": before_qty,
                    "location_id": tape["location_id"], "note": "测试-复原"})
                self.assertEqual(r3.status_code, 200, r3.text)
        self._run(go())

    def test_plan_only_ignored_when_setting_off(self):
        """confirm_before_apply 关掉时, 即使前端传 plan_only 也直接执行 —— 开关的
        最终裁决权在服务端。"""
        from app.config import store
        self._fake_parse({
            "intent": "take_out", "confidence": 0.95, "speech": "",
            "candidates": [], "recommendations": [], "quantity": 1,
            "operations": [{"intent": "take_out", "item_name": "卷尺", "quantity": 1}],
        })
        store.update({"voice": {"confirm_before_apply": False}})
        try:
            async def go():
                async with self._client() as c:
                    d = (await c.post("/api/voice/intent", json={
                        "text": "拿了卷尺", "context": {"plan_only": True}})).json()
                    self.assertNotEqual(d["stage"], "plan")
                    self.assertTrue(d["executed"])
            self._run(go())
        finally:
            store.update({"voice": {"confirm_before_apply": True}})

    def test_missing_condition_falls_back_to_plan(self):
        """关了逐条确认, 但库里没有这件: 传没传 plan_only 都拿到能挑的方案, 都没写库。"""
        from app.config import store
        store.update({"voice": {"confirm_before_apply": False}})
        parsed = {"intent": "put_in", "item_name": "量子计算机", "quantity": 1,
                  "confidence": 0.95, "speech": "已存入", "candidates": [], "operations": []}
        try:
            async def go():
                async with self._client() as c:
                    body = {"text": "放一台量子计算机"}
                    self._fake_parse(dict(parsed))
                    web = (await c.post("/api/voice/intent", json={**body, "context": {"plan_only": True}})).json()
                    self._fake_parse(dict(parsed))
                    bare = (await c.post("/api/voice/intent", json=body)).json()
                    return web, bare
            answers = self._run(go())
        finally:
            store.update({"voice": {"confirm_before_apply": True}})
        for r in answers:
            self.assertEqual((r["stage"], r["executed"]), ("plan", False))
            self.assertEqual(r["operations"][0]["selected"], "new")

    def test_search_can_include_depleted_items(self):
        """按名字搜一个库存为 0 的物品, 传了 include_depleted 就必须搜得到。

        回归: search_items 内部默认过滤 quantity=0, 以前没把这个开关传进去,
        物品页搜"抽纸"(夹具里库存 0) 会搜不到, only_depleted+q 恒空。
        """
        async def go():
            async with self._client() as c:
                hidden = (await c.get("/api/items?q=抽纸")).json()
                self.assertEqual([i for i in hidden if i["name"] == "抽纸"], [],
                                 "默认应当隐藏库存为 0 的")
                shown = (await c.get("/api/items?q=抽纸&include_depleted=true")).json()
                self.assertTrue([i for i in shown if i["name"] == "抽纸"],
                                "传了 include_depleted 就该搜得到")
                only = (await c.get("/api/items?q=抽纸&only_depleted=true")).json()
                self.assertTrue([i for i in only if i["name"] == "抽纸"],
                                "only_depleted + q 不该恒空")
        self._run(go())

    def test_config_migration_raises_low_max_tokens(self):
        from app.config import store
        cfg = store.update({"llm": {"max_tokens": 512}})
        self.assertGreaterEqual(cfg.llm.max_tokens, 2048,
                                "改回 512 必须被自动抬高, 否则多物品又会静默丢失")

    def test_pending_returns_constant_queries(self):
        """5 个物品各借出一次, 接口不能对每个物品再各查一次 Item/Location (N+1)。"""
        from sqlalchemy import event
        from app import models
        from app.database import SessionLocal, engine

        db = SessionLocal()
        items = db.query(models.Item).filter(models.Item.quantity > 0).limit(5).all()
        self.assertGreaterEqual(len(items), 5)
        # commit 会 expire 所有实例, 关掉 session 后再读 .name 就 DetachedInstance ——
        # 趁 session 还开着把名字取出来 (同 setUpClass 里的坑)。
        expected_names = [it.name for it in items]
        for it in items:
            db.add(models.Transaction(item_id=it.id, action="take_out", quantity=1,
                                      location_id=it.location_id))
        db.commit()
        db.close()

        count = {"n": 0}

        def _count(conn, cursor, statement, parameters, context, executemany):
            if statement.lstrip().upper().startswith("SELECT"):
                count["n"] += 1
        event.listen(engine, "before_cursor_execute", _count)
        try:
            async def go():
                async with self._client() as c:
                    return await c.get("/api/transactions/pending-returns")
            r = self._run(go())
        finally:
            event.remove(engine, "before_cursor_execute", _count)

        self.assertEqual(r.status_code, 200)
        names = {row["item_name"] for row in r.json()}
        for name in expected_names:
            self.assertIn(name, names)
        # 1 次 taken_ids + 1 次 transactions 主查询 + 1 次 items + 1 次 locations = 4,
        # 再加 location_path 沿 parent 链的 lazy load —— 夹具位置最深 3 层, 但同一
        # session 内 identity map 会去重已加载的父节点 (SQLAlchemy 对多对一关系走
        # get() 捷径), 不是每个物品都要重新走一遍链路。实测 6 次; 阈值放宽到
        # 4 + 位置深度(3) = 7, 而不是简报原定的 4, 原因就是这层 lazy load。
        self.assertLessEqual(count["n"], 7, f"pending-returns 用了 {count['n']} 次 SELECT")

    def test_dingtalk_webhook_passes_conversation_and_sender(self):
        """conversationId 是 T7 新提取的字段 —— 以前完全没被读过。
        它就是待确认方案的会话归属, 取错了会把方案记到别的群。"""
        from app.config import store
        from app.services import botflow
        seen = {}

        async def fake(channel, chat_id, sender_id, text, db, cfg):
            seen.update(channel=channel, chat_id=chat_id,
                        sender_id=sender_id, text=text)
            return "ok"
        store.update({"dingtalk": {"enabled": True}})
        orig = botflow.handle_bot_message
        botflow.handle_bot_message = fake
        try:
            async def go():
                async with self._client() as c:
                    r = await c.post("/api/dingtalk/webhook", json={
                        "text": {"content": "螺丝刀在哪"},
                        "conversationId": "cid_abc",
                        "senderStaffId": "staff_1",
                    })
                    self.assertEqual(r.status_code, 200, r.text)
                    # 修复 1 之后钉钉发的是 text 消息
                    self.assertEqual(r.json()["msgtype"], "text")
            self._run(go())
        finally:
            botflow.handle_bot_message = orig
            store.update({"dingtalk": {"enabled": False}})
        self.assertEqual(seen["channel"], "dingtalk")
        self.assertEqual(seen["chat_id"], "cid_abc")
        self.assertEqual(seen["sender_id"], "staff_1")

    def test_dingtalk_webhook_nickname_alone_does_not_become_identity(self):
        """senderNick 是可改、可重名的展示名 —— 同群两人取一样昵称就共用
        一把确认钥匙。缺失 senderStaffId/senderId 时必须交空串, 让 botflow
        的空身份守卫去拒绝高风险操作, 而不是把昵称当成身份。"""
        from app.config import store
        from app.services import botflow
        seen = {}

        async def fake(channel, chat_id, sender_id, text, db, cfg):
            seen.update(channel=channel, chat_id=chat_id,
                        sender_id=sender_id, text=text)
            return "ok"
        store.update({"dingtalk": {"enabled": True}})
        orig = botflow.handle_bot_message
        botflow.handle_bot_message = fake
        try:
            async def go():
                async with self._client() as c:
                    r = await c.post("/api/dingtalk/webhook", json={
                        "text": {"content": "螺丝刀在哪"},
                        "conversationId": "cid_nick_only",
                        "senderNick": "张三",
                    })
                    self.assertEqual(r.status_code, 200, r.text)
            self._run(go())
        finally:
            botflow.handle_bot_message = orig
            store.update({"dingtalk": {"enabled": False}})
        self.assertEqual(seen["sender_id"], "",
                         "只有展示名时不能把昵称当成稳定身份")


if __name__ == "__main__":
    unittest.main(verbosity=2)
