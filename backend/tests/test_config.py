"""配置文件: 旧文件读得进来、只迁移一次、读不懂时不丢原文件。"""
import json
import os
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("CONFIG_PATH", os.path.join(tempfile.mkdtemp(), "config.json"))
os.environ.setdefault("DATABASE_URL", "sqlite://")
os.environ["AUTH_DISABLED"] = "1"                 # 这里测的不是登录

import _fixtures  # noqa: F401,E402

from fastapi.testclient import TestClient

from app import config
from app.config import ConfigStore


class ConfigFileTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "config.json"

    def tearDown(self):
        self.tmp.cleanup()

    def _open(self, data) -> ConfigStore:
        self.path.write_text(json.dumps(data), encoding="utf-8")
        return ConfigStore(self.path)

    def test_old_file_stops_asking_before_sending_once(self):
        old = {"llm": {"model": "m", "api_key": "k"}, "voice": {"confirm_before_llm": True, "whisper_enabled": True}}
        store = self._open(old)
        cfg = store.get()
        self.assertFalse(cfg.voice.confirm_before_llm)
        self.assertEqual(cfg.voice.stt, "auto")
        self.assertTrue(cfg.voice.whisper_enabled)
        self.assertEqual(cfg.llm.api_key, "k")
        self.assertTrue(cfg.enrich.auto)

        # 用户自己又开回来: 重启后必须还是开着
        store.update({"voice": {"confirm_before_llm": True}})
        self.assertTrue(ConfigStore(self.path).get().voice.confirm_before_llm)

    def test_unknown_engine_does_not_void_the_file(self):
        cfg = self._open({"llm": {"api_key": "keep"}, "voice": {"stt": "vosk"}}).get()
        self.assertEqual(cfg.voice.stt, "auto")
        self.assertEqual(cfg.llm.api_key, "keep")

    def test_unreadable_file_is_kept_aside(self):
        self.path.write_text('{"llm": {"api_key": "secret"', encoding="utf-8")
        ConfigStore(self.path)
        self.assertIn("secret", self.path.with_suffix(".bad.json").read_text(encoding="utf-8"))


class SettingsApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from app.main import app
        cls.api = TestClient(app)

    def tearDown(self):
        config.store.update({"voice": {"phrases": [], "stt": "auto"}, "enrich": {"auto": True}})

    def test_phrases_are_tidied(self):
        got = self.api.patch("/api/settings", json={"voice": {"phrases": [" 剪刀在哪 ", "", "剪刀在哪", "我要  出差"]}})
        self.assertEqual(got.json()["voice"]["phrases"], ["剪刀在哪", "我要 出差"])
        got = self.api.patch("/api/settings", json={"voice": {"tts_enabled": True}})
        self.assertEqual(got.json()["voice"]["phrases"], ["剪刀在哪", "我要 出差"])      # 改别的不会丢

    def test_sections_and_bad_values(self):
        self.assertFalse(self.api.patch("/api/settings", json={"enrich": {"auto": False}}).json()["enrich"]["auto"])
        self.assertEqual(self.api.patch("/api/settings", json={"voice": {"stt": "nope"}}).status_code, 422)


if __name__ == "__main__":
    unittest.main()
