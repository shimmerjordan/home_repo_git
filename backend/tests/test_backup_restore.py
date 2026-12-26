"""老备份包恢复到现在的版本: 物品、位置、流水、设置都要对; 恢复不了的包一样都不能动。

tests/data/backup-*.zip 是当时的程序真的备份出来的 (2026-06 是有备份功能的第一版; 小程序那份是用它自己的代码打的包)。
包里另有一份给人看的 JSON, 正好拿来当标准答案。
"""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import _fixtures  # noqa: F401  (sys.path 注入)

from app import auth, database, migrations, models
from app.config import ConfigStore
from app.services import backup, feishu, telegram
from app.services.inventory import serialize_item, serialize_location, serialize_transaction

DATA = Path(os.path.dirname(os.path.abspath(__file__))) / "data"
OLD_PASS = "old-pass"


class RestoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.engine = create_engine(f"sqlite:///{self.dir / 'storage.db'}", connect_args={"check_same_thread": False})
        self.addCleanup(self.engine.dispose)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.store = ConfigStore(self.dir / "config.json")
        for target, name, value in ((backup, "engine", self.engine), (backup, "CONFIG_PATH", self.dir / "config.json"),
                                    (backup, "store", self.store), (backup, "LOG_DIR", self.dir),
                                    (database, "SessionLocal", self.Session), (telegram, "reload", mock.Mock()), (feishu, "reload", mock.Mock())):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        database.Base.metadata.create_all(self.engine)
        migrations.run_all(self.engine)
        with self.Session() as db:
            db.add(models.Item(name="恢复前就有的", quantity=1))
            db.commit()
        self.store.update({"llm": {"model": "现在的模型"}, "telegram": {"bot_token": "现在的令牌"}})

    def old(self, name):
        raw = (DATA / name).read_bytes()
        plain = backup.decrypt_bytes(raw, OLD_PASS) if ".enc." in name else raw
        return raw, zipfile.ZipFile(io.BytesIO(plain))

    def names(self):
        with self.Session() as db:
            return [i.name for i in db.query(models.Item).order_by(models.Item.id)]

    def assert_same_as_json(self, zf):
        """库里的每一件和包里的 JSON 对得上。时间单独比: 小程序存的是 UTC。"""
        with self.Session() as db:
            for name, model, serialize in (("items", models.Item, serialize_item), ("locations", models.Location, serialize_location),
                                           ("transactions", models.Transaction, serialize_transaction)):
                want = json.loads(zf.read(f"data/{name}.json"))
                got = [serialize(row) for row in db.query(model).order_by(model.id)]
                self.assertEqual(len(got), len(want), name)
                for a, b in zip(got, want):
                    for key in b.keys() & a.keys() - {"undoable", "undo_note"}:
                        self.assertEqual(backup._parse_dt(b[key]) if key.endswith("_at") else b[key], a[key], (name, key))

    def test_backups_from_older_versions(self):
        for name in ("backup-2026-06.zip", "backup-v0.10.1.enc.zip"):
            with self.subTest(name):
                raw, zf = self.old(name)
                got = backup.restore(raw, OLD_PASS)
                self.assertEqual(got["restored"], ["settings", "database", "logs"])
                self.assertEqual(got["counts"], {"items": 12, "locations": 13, "transactions": 16})
                self.assert_same_as_json(zf)
                cfg, was = self.store.get(), json.loads(zf.read("config.json"))
                self.assertEqual((cfg.llm.model, cfg.llm.api_key, cfg.llm.temperature), ("old-model", "sk-old-key", 0.33))
                self.assertEqual((cfg.voice.wake_words, cfg.voice.tts_rate), (["小库", "阿库"], 1.2))
                self.assertEqual(cfg.webdav.model_dump(), was["webdav"])
                self.assertGreaterEqual(cfg.llm.max_tokens, 2048)       # 老配置里的 512 会把话截断

    def test_backup_made_by_the_mini_program(self):
        """它没有整库快照, 只有 JSON; 设置也只有几项, 其余的要保留现在的。"""
        raw, zf = self.old("backup-miniprogram.zip")
        got = backup.restore(raw)
        self.assertEqual(got["restored"], ["settings", "database"])
        self.assert_same_as_json(zf)
        cfg = self.store.get()
        self.assertEqual((cfg.llm.model, cfg.webdav.remote_dir, cfg.telegram.bot_token), ("mini-model", "x", "现在的令牌"))

    def test_look_before_restoring(self):
        got = backup.restore(self.old("backup-miniprogram.zip")[0], dry_run=True)
        self.assertEqual((got["available"], got["counts"]["items"]), (["settings", "database"], 5))
        self.assertEqual((self.names(), self.store.get().llm.model), (["恢复前就有的"], "现在的模型"))
        self.assertEqual(list(self.dir.glob("_pre_*")), [])

    def test_a_bad_package_changes_nothing(self):
        raw, zf = self.old("backup-2026-06.zip")

        def repack(skip=(), **replace):
            out = io.BytesIO()
            with zipfile.ZipFile(out, "w") as new:
                for name in zf.namelist():
                    if name not in skip:
                        new.writestr(name, replace.get(Path(name).name.replace(".", "_"), zf.read(name)))
            return out.getvalue()

        cases = {
            "口令": ((DATA / "backup-v0.10.1.enc.zip").read_bytes(), "写错了"),
            "不是备份包": (raw[:9000], ""),
            "没有物品": (repack(skip=("db/storage.db", "data/items.json")), ""),
            "库打不开": (repack(storage_db=b"garbage" * 999), ""),
            "设置读不懂": (repack(config_json=b'{"llm": 3}'), ""),
        }
        for said, (package, passphrase) in cases.items():
            with self.subTest(said), self.assertRaisesRegex(ValueError, said):
                backup.restore(package, passphrase)
            self.assertEqual((self.names(), self.store.get().llm.model), (["恢复前就有的"], "现在的模型"))

    def server(self, password: str, fill: bytes) -> None:
        """数据目录里放上一台服务器的登录和证书。"""
        (self.dir / "certs").mkdir(exist_ok=True)
        record = {"salt": "ab" * 16, "iterations": 1000, "hash": auth._digest(password, "ab" * 16, 1000)}
        (self.dir / "auth.json").write_text(json.dumps(record))
        (self.dir / "session.key").write_bytes(fill * 32)
        for name in ("ca.crt", "ca.key", "ca.srl", "server.key", "server.crt"):
            (self.dir / "certs" / name).write_bytes(fill + b" " + name.encode())

    def test_full_export_moves_login_and_certificates(self):
        self.server("old server password", b"A")
        (self.dir / "app.log").write_text("旧服务器的日志")
        with mock.patch.dict(os.environ, {"AUTH_DISABLED": ""}):
            package = backup.build_full_export()
        with zipfile.ZipFile(io.BytesIO(package)) as zf:
            self.assertEqual(json.loads(zf.read("manifest.json"))["kind"], "full")
            self.assertEqual(sorted(n for n in zf.namelist() if n.startswith("access/")),
                             ["access/auth.json", "access/certs/ca.crt", "access/certs/ca.key",
                              "access/certs/ca.srl", "access/session.key"])

        self.server("new server password", b"B")
        with self.Session() as db:
            db.add(models.Item(name="搬家后会被换掉的", quantity=1))
            db.commit()
        seen = backup.restore(package, dry_run=True)
        self.assertIn("access", seen["available"])
        self.assertEqual((self.dir / "session.key").read_bytes(), b"B" * 32)

        got = backup.restore(package)
        self.assertEqual(got["restored"], ["settings", "database", "logs", "access"])
        self.assertEqual(self.names(), ["恢复前就有的"])
        record = json.loads((self.dir / "auth.json").read_text())
        self.assertEqual(record["hash"], auth._digest("old server password", "ab" * 16, 1000))
        self.assertEqual((self.dir / "session.key").read_bytes(), b"A" * 32)
        self.assertEqual((self.dir / "certs" / "ca.key").read_bytes(), b"A ca.key")
        self.assertEqual((self.dir / "certs" / "server.key").read_bytes(), b"B server.key")   # 启动时用根证书重签
        for name in ("auth.json", "session.key", "certs/ca.key"):
            self.assertEqual((self.dir / name).stat().st_mode & 0o777, 0o600, name)
        # 换之前的那一套留了底
        self.assertEqual((Path(got["snapshot"]) / "session.key").read_bytes(), b"B" * 32)
        self.assertEqual((Path(got["snapshot"]) / "certs" / "ca.key").read_bytes(), b"B ca.key")

    def test_login_is_only_touched_when_asked_and_readable(self):
        self.server("old server password", b"A")
        with mock.patch.dict(os.environ, {"AUTH_DISABLED": ""}):
            package = backup.build_full_export()
        self.server("new server password", b"B")

        got = backup.restore(package, targets=["database"])
        self.assertEqual(((self.dir / "session.key").read_bytes(), got["restored"]), (b"B" * 32, ["database"]))
        self.assertFalse((Path(got["snapshot"]) / "auth.json").exists())

        broken = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(package)) as old, zipfile.ZipFile(broken, "w") as new:
            for name in old.namelist():
                new.writestr(name, b"{}" if name == "access/auth.json" else old.read(name))
        with self.assertRaisesRegex(ValueError, "登录信息读不懂"):
            backup.restore(broken.getvalue())
        self.assertEqual((self.dir / "session.key").read_bytes(), b"B" * 32)

    def test_full_export_leaves_login_out_when_login_is_off(self):
        self.server("old server password", b"A")
        with mock.patch.dict(os.environ, {"AUTH_DISABLED": "1"}):
            package = backup.build_full_export()
        with zipfile.ZipFile(io.BytesIO(package)) as zf:
            self.assertEqual([n for n in zf.namelist() if n.startswith("access/")], [])
        self.assertEqual(backup.restore(package, dry_run=True)["available"], ["settings", "database"])

    def test_only_what_was_asked_for_and_a_copy_first(self):
        got = backup.restore(self.old("backup-2026-06.zip")[0], targets=["database"])
        self.assertEqual((got["restored"], self.store.get().llm.model), (["database"], "现在的模型"))
        copy = create_engine(f"sqlite:///{got['snapshot']}/storage.db")
        self.addCleanup(copy.dispose)
        with sessionmaker(bind=copy)() as db:
            self.assertEqual([i.name for i in db.query(models.Item)], ["恢复前就有的"])

    def test_todays_backup_comes_back_the_same(self):
        with self.Session() as db:
            home = models.Location(name="我家", kind="home", geometry='{"x": 1}', note="备注")
            db.add(home)
            db.flush()
            db.add(models.Item(name="电池", aliases="干电池", quantity=0, price=1.5, location_id=home.id))
            db.commit()
        package, _ = backup._build_zip(["settings", "inventory", "transactions"])
        backup.restore(self.old("backup-2026-06.zip")[0])
        backup.restore(package)
        self.assert_same_as_json(zipfile.ZipFile(io.BytesIO(package)))
        self.assertEqual(self.store.get().telegram.bot_token, "现在的令牌")


if __name__ == "__main__":
    unittest.main()
