"""库存怎么变、怎么记、怎么撤 —— 撤销和改正必须把东西还回原样, 不能多不能少。"""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta

from sqlalchemy import create_engine, text

from _fixtures import item_by, make_session, seed

from app import migrations, models, schemas
from app.database import Base
from app.routers import items as items_api
from app.routers.revise import RedirectBody, UndoBody, redirect, undo
from app.services.inventory import location_path, record_stock_change, serialize_transaction


class StockChangeTest(unittest.TestCase):
    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed(self.db)
        self.desk = self.locs["我家/书房/书桌1"]
        self.bath = self.locs["我家/卫生间/洗漱柜"]
        for item in self.items:         # 早就有的东西: 刚建的物品撤销存入时会连物品一起删
            item.created_at = datetime.now() - timedelta(days=1)
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _change(self, name, action, qty, loc=None):
        tx = record_stock_change(self.db, item_by(self.items, name), action, qty, loc.id if loc else None)
        self.db.commit()
        return tx

    def _undo(self, tx):
        return undo(UndoBody(transaction_id=tx.id), self.db)["message"]

    # ---- 撤销 ----

    def test_undo_returns_only_what_was_really_taken(self):
        """只剩 2 个却说拿了 5 个: 撤销还 2 个, 不是 5 个。"""
        charger = item_by(self.items, "充电器")
        tx = self._change("充电器", "take_out", 5)
        self.assertEqual(charger.quantity, 0)
        self._undo(tx)
        self.assertEqual(charger.quantity, 2)

    def test_undo_put_in_moves_it_back(self):
        bank = item_by(self.items, "充电宝")
        tx = self._change("充电宝", "put_in", 1, self.bath)
        self.assertEqual(bank.location_id, self.bath.id)
        message = self._undo(tx)
        self.assertEqual((bank.quantity, bank.location_id), (1, self.desk.id))
        self.assertIn("位置改回我家 / 书房 / 书桌1", message)

    def test_undo_leaves_a_later_move_alone(self):
        """存入之后又在物品页改过位置, 撤销只减数量。"""
        bank = item_by(self.items, "充电宝")
        tx = self._change("充电宝", "put_in", 1, self.bath)
        bank.location_id = self.locs["我家/书房/工具箱"].id
        self.db.commit()
        self.assertNotIn("位置", self._undo(tx))
        self.assertEqual(location_path(bank.location), "我家 / 书房 / 工具箱")

    def test_undo_of_old_records_still_works(self):
        """加这两列之前的老流水没有"之前的样子", 照流水上写的数量还。"""
        bank = item_by(self.items, "充电宝")
        bank.quantity = 0
        tx = models.Transaction(item_id=bank.id, action="take_out", quantity=1, location_id=self.desk.id)
        self.db.add(tx)
        self.db.commit()
        self._undo(tx)
        self.assertEqual((bank.quantity, bank.location_id), (1, self.desk.id))

    def test_undo_a_move(self):
        bank = item_by(self.items, "充电宝")
        tx = self._change("充电宝", "move", 1, self.bath)
        self.assertEqual((bank.quantity, bank.location_id), (1, self.bath.id))
        message = self._undo(tx)
        self.assertEqual((bank.quantity, bank.location_id), (1, self.desk.id))
        self.assertIn("现在共 1 件, 位置改回我家 / 书房 / 书桌1", message)

    def test_undo_a_move_of_something_that_had_no_place(self):
        bank = item_by(self.items, "充电宝")
        bank.location_id = None
        self.db.commit()
        self._undo(self._change("充电宝", "move", 1, self.bath))
        self.assertEqual((bank.quantity, bank.location_id), (1, None))

    # ---- 改正 ----

    def test_redirect_does_not_drag_the_right_item_to_the_wrong_place(self):
        """"存入充电宝"认成了充电器, 没说放哪 —— 改正后充电宝还在它自己的地方。"""
        bank, charger = item_by(self.items, "充电宝"), item_by(self.items, "充电器")
        bank.location_id = self.bath.id
        self.db.commit()
        tx = self._change("充电器", "put_in", 1)
        redirect(RedirectBody(transaction_id=tx.id, target={"item_id": bank.id}), self.db)
        self.assertEqual((charger.quantity, charger.location_id), (2, self.desk.id))
        self.assertEqual((bank.quantity, bank.location_id), (2, self.bath.id))

    def test_redirect_keeps_the_place_that_was_said(self):
        bank, charger = item_by(self.items, "充电宝"), item_by(self.items, "充电器")
        tx = self._change("充电器", "put_in", 1, self.bath)
        redirect(RedirectBody(transaction_id=tx.id, target={"item_id": bank.id}), self.db)
        self.assertEqual((charger.quantity, charger.location_id), (2, self.desk.id))
        self.assertEqual((bank.quantity, bank.location_id), (2, self.bath.id))

    def test_redirect_to_a_new_item(self):
        tx = self._change("洗手液", "put_in", 3, self.bath)
        r = redirect(RedirectBody(transaction_id=tx.id, target={"new_item_name": "洗发水"}), self.db)
        shampoo = self.db.get(models.Item, r["item_id"])
        self.assertEqual((shampoo.quantity, shampoo.location_id), (3, self.bath.id))
        self.assertEqual(item_by(self.items, "洗手液").quantity, 1)
        # 改正出来的那条也能再撤, 连同新建的物品一起。
        undo(UndoBody(transaction_id=r["transaction_id"]), self.db)
        self.assertIsNone(self.db.query(models.Item).filter_by(name="洗发水").first())

    def test_redirect_a_move(self):
        """挪错了东西: 错的那件回原处, 对的那件挪过去, 都不加件数。"""
        bank, charger = item_by(self.items, "充电宝"), item_by(self.items, "充电器")
        tx = self._change("充电宝", "move", 1, self.bath)
        r = redirect(RedirectBody(transaction_id=tx.id, target={"item_id": charger.id}), self.db)
        self.assertEqual((bank.quantity, bank.location_id), (1, self.desk.id))
        self.assertEqual((charger.quantity, charger.location_id), (2, self.bath.id))
        self.assertIn("已改为挪动「充电器」×2", r["message"])

    def test_redirect_a_move_to_a_new_item(self):
        tx = self._change("充电宝", "move", 1, self.bath)
        r = redirect(RedirectBody(transaction_id=tx.id, target={"new_item_name": "暖手宝"}), self.db)
        warmer = self.db.get(models.Item, r["item_id"])
        self.assertEqual((warmer.quantity, warmer.location_id), (1, self.bath.id))

    # ---- 物品接口 ----

    def test_created_item_keeps_its_place_and_can_be_undone(self):
        out = items_api.create_item(schemas.ItemCreate(name="胶带", quantity=2, location_id=self.desk.id), self.db)
        self.assertEqual((out["quantity"], out["location_path"]), (2, "我家 / 书房 / 书桌1"))
        tx = self.db.query(models.Transaction).filter_by(item_id=out["id"]).one()
        self.assertEqual((tx.action, tx.quantity, tx.location_id), ("put_in", 2, self.desk.id))
        self._undo(tx)
        self.assertIsNone(self.db.query(models.Item).filter_by(name="胶带").first())

    def test_restock_without_a_place_stays_put(self):
        """物品页点"＋"不送位置: 东西不动, 流水上仍写得出在哪。"""
        bank = item_by(self.items, "充电宝")
        out = items_api.record_transaction(
            bank.id, schemas.TransactionCreate(item_id=bank.id, action="put_in", quantity=1), self.db)
        self.assertEqual((bank.quantity, bank.location_id), (2, self.desk.id))
        self.assertEqual(out["location_path"], "我家 / 书房 / 书桌1")

    def _recent(self, location_id):
        rows = items_api.recent_transactions(
            limit=50, offset=0, q=None, action=None, location_id=location_id, item_id=None,
            since=None, until=None, db=self.db)
        return sorted(r["item_name"] for r in rows)

    def test_records_of_a_room_include_what_is_inside_it(self):
        self._change("充电宝", "take_out", 1)               # 书房 / 书桌1
        self._change("螺丝", "put_in", 5)                   # 没说放哪, 还在 书房 / 工具箱
        self._change("洗手液", "put_in", 1, self.bath)      # 卫生间 / 洗漱柜
        self.assertEqual(self._recent(self.locs["我家/书房"].id), ["充电宝", "螺丝"])
        self.assertEqual(self._recent(self.locs["我家/卫生间"].id), ["洗手液"])
        self.assertEqual(self._recent(self.locs["我家"].id), ["充电宝", "洗手液", "螺丝"])

    def test_a_move_shows_up_at_both_ends(self):
        self._change("充电宝", "move", 1, self.bath)
        self.assertEqual(self._recent(self.locs["我家/书房"].id), ["充电宝"])
        self.assertEqual(self._recent(self.locs["我家/卫生间"].id), ["充电宝"])
        row = serialize_transaction(self.db.query(models.Transaction).one())
        self.assertEqual((row["from_location_path"], row["location_path"]), ("我家 / 书房 / 书桌1", "我家 / 卫生间 / 洗漱柜"))

    def test_pending_return_counts_what_was_really_taken(self):
        self._change("充电器", "take_out", 5)       # 只有 2 个
        rows = items_api.pending_returns(self.db)
        self.assertEqual([(r["item_name"], r["pending_quantity"]) for r in rows], [("充电器", 2)])

    def test_moving_is_not_returning(self):
        self._change("充电器", "take_out", 1)
        self._change("充电器", "move", 1, self.bath)
        rows = items_api.pending_returns(self.db)
        self.assertEqual([(r["pending_quantity"], r["return_location_path"]) for r in rows], [(1, "我家 / 书房 / 书桌1")])


class OldDatabaseTest(unittest.TestCase):
    def test_new_columns_are_added_to_an_old_database(self):
        engine = create_engine("sqlite://", future=True)
        Base.metadata.create_all(bind=engine)
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE transactions DROP COLUMN from_quantity"))
            conn.execute(text("ALTER TABLE transactions DROP COLUMN from_location_id"))
        migrations.run_all(engine)
        with engine.connect() as conn:
            names = {r[1] for r in conn.execute(text("PRAGMA table_info(transactions)"))}
        self.assertLessEqual({"from_quantity", "from_location_id"}, names)


if __name__ == "__main__":
    unittest.main()
