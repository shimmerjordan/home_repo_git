"""听写接口: 该用哪个引擎、认不出的录音怎么说、模型闲置时放掉。真模型在的时候再真的认几句。"""
import array
import io
import os
import tempfile
import unittest
import wave
from unittest import mock

os.environ.setdefault("CONFIG_PATH", os.path.join(tempfile.mkdtemp(), "config.json"))
os.environ.setdefault("DATABASE_URL", "sqlite://")

import _fixtures  # noqa: F401,E402

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app import config  # noqa: E402
from app.config import VoiceConfig  # noqa: E402
from app.database import Base, get_db  # noqa: E402
from app.routers import stt as route  # noqa: E402
from app.services import stt  # noqa: E402


def wav(samples, rate=16000, channels=1) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(array.array("h", samples).tobytes())
    return out.getvalue()


class EngineTest(unittest.TestCase):
    def pick(self, local: bool, **voice) -> str:
        with mock.patch.object(stt, "why_not", return_value="" if local else "没有语音模型文件"):
            return route.engine_of(VoiceConfig(**voice))

    def test_auto_prefers_the_fast_one(self):
        self.assertEqual(self.pick(True), "local")
        self.assertEqual(self.pick(True, whisper_enabled=True), "local")
        self.assertEqual(self.pick(False, whisper_enabled=True), "whisper")
        self.assertEqual(self.pick(False), "browser")

    def test_a_named_engine_is_respected_while_it_works(self):
        self.assertEqual(self.pick(True, stt="browser"), "browser")
        self.assertEqual(self.pick(True, stt="whisper"), "whisper")
        self.assertEqual(self.pick(False, stt="local", whisper_enabled=True), "whisper")
        self.assertEqual(self.pick(False, stt="local"), "browser")


class WavTest(unittest.TestCase):
    def test_takes_the_first_channel(self):
        rate, got = stt._samples(wav([16384, -16384] * 100, rate=44100, channels=2))
        self.assertEqual((rate, len(got), got[0]), (44100, 100, 0.5))

    def test_long_recordings_are_cut(self):
        self.assertEqual(len(stt._samples(wav([0] * 8000 * (stt.MAX_SECONDS + 5), rate=8000))[1]), 8000 * stt.MAX_SECONDS)

    def test_other_formats_are_refused(self):
        for raw in (b"", b"\x1aE\xdf\xa3webm", wav([0] * 100)[:20]):
            with self.assertRaises(stt.NotWav):
                stt._samples(raw)


class IdleTest(unittest.TestCase):
    def tearDown(self):
        stt._model = None

    def test_released_only_when_idle(self):
        with mock.patch.object(stt, "_watch") as watch:
            stt._model, stt._used = object(), stt.time.monotonic()
            stt._release_if_idle()
            self.assertIsNotNone(stt._model)
            watch.assert_called_once()          # 还有人在用, 过会儿再看
            stt._used -= stt.IDLE_SECONDS + 1
            stt._release_if_idle()
            self.assertIsNone(stt._model)


class ApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from app.main import app
        # 用自己的库。接口跑在别的线程, 得是文件: 内存库换个线程就看不到表。
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        engine = create_engine(f"sqlite:///{tmp.name}/t.db", connect_args={"check_same_thread": False})
        cls.addClassCleanup(engine.dispose)
        Base.metadata.create_all(engine)

        def session():
            with Session(engine) as db:
                yield db
        app.dependency_overrides[get_db] = session
        cls.addClassCleanup(app.dependency_overrides.pop, get_db)
        cls.api = TestClient(app)

    def tearDown(self):
        config.store.update({"voice": {"stt": "auto", "whisper_enabled": False}})

    def send(self, raw: bytes, **params):
        return self.api.post("/api/voice/transcribe", files={"audio": ("a.wav", raw, "audio/wav")}, params=params)

    def test_no_service_says_so(self):
        with mock.patch.object(stt, "why_not", return_value="没有语音模型文件"):
            self.assertEqual(self.api.get("/api/voice/stt").json()["local"], {"ready": False, "reason": "没有语音模型文件"})
            self.assertEqual(self.send(wav([0] * 100)).status_code, 400)

    def test_names_are_corrected_and_the_original_is_kept(self):
        with mock.patch.object(stt, "why_not", return_value=""), \
                mock.patch.object(stt, "transcribe", return_value="剑刀在哪"), \
                mock.patch.object(route.heard, "fix", return_value="剪刀在哪"):
            got = self.send(wav([0] * 100), partial=True).json()
        self.assertEqual((got["text"], got["heard"], got["engine"]), ("剪刀在哪", "剑刀在哪", "local"))

    def test_old_pages_sending_webm(self):
        with mock.patch.object(stt, "why_not", return_value=""):
            self.assertEqual(self.send(b"\x1aE\xdf\xa3webm").status_code, 415)
            config.store.update({"voice": {"whisper_enabled": True}})
            with mock.patch.object(route, "_whisper", return_value="卷尺在哪"):
                self.assertEqual(self.send(b"\x1aE\xdf\xa3webm").json()["engine"], "whisper")

    def test_too_long(self):
        self.assertEqual(self.send(b"0" * (route.MAX_BYTES + 1)).status_code, 413)


@unittest.skipIf(stt.why_not(), "没有真模型")
class RealModelTest(unittest.TestCase):
    def test_silence_says_nothing(self):
        self.assertEqual(stt.transcribe(wav([0] * 32000)), "")
        self.assertEqual(stt.transcribe(wav([0] * 100)), "")


if __name__ == "__main__":
    unittest.main()
