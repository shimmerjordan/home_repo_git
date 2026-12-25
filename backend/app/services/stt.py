"""听写引擎: 进程内的 SenseVoice (sherpa-onnx), CPU 上一句话几十毫秒。

模型在镜像里 (/opt/stt, 见 Dockerfile)。用到才加载 (不到 1 秒, 占 300 MB 左右), 半小时没人说话
就放掉 —— NAS 内存小。没有模型或装不上 sherpa_onnx 时后端照常工作, why_not() 说明原因。
"""
from __future__ import annotations

import array
import ctypes
import gc
import io
import logging
import os
import re
import threading
import time
import wave
from pathlib import Path

log = logging.getLogger("storage.voice")

MODEL_DIR = Path(os.getenv("STT_MODEL_DIR", "/opt/stt"))
THREADS = max(1, min(4, (os.cpu_count() or 2) // 2))
IDLE_SECONDS = 30 * 60
MAX_SECONDS = 60

_lock = threading.Lock()        # 加载、识别、释放都拿着它
_model = None
_used = 0.0


class NotWav(ValueError):
    """不是能直接喂给模型的录音。"""


def why_not() -> str:
    """用不了的原因, 空串 = 能用。"""
    if not (MODEL_DIR / "model.int8.onnx").is_file() or not (MODEL_DIR / "tokens.txt").is_file():
        return "没有语音模型文件"
    try:
        import sherpa_onnx  # noqa: F401
    except ImportError:
        return "没有安装语音识别组件"
    return ""


def _load():
    """拿着锁调用。"""
    global _model, _used
    if _model is None:
        import sherpa_onnx
        started = time.monotonic()
        _model = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(MODEL_DIR / "model.int8.onnx"), tokens=str(MODEL_DIR / "tokens.txt"),
            num_threads=THREADS, use_itn=True, language="zh")
        log.info("stt 模型加载 %.0fms, %d 线程", (time.monotonic() - started) * 1000, THREADS)
        _watch(IDLE_SECONDS)
    _used = time.monotonic()
    return _model


def _watch(after: float) -> None:
    timer = threading.Timer(after, _release_if_idle)
    timer.daemon = True
    timer.start()


def _release_if_idle() -> None:
    global _model
    with _lock:
        left = _used + IDLE_SECONDS - time.monotonic()
        if left > 0:
            _watch(left + 1)
            return
        _model = None
        gc.collect()
        try:        # 不主动还, glibc 会一直留着那 300 MB
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except OSError:
            pass
    log.info("stt 模型闲置, 已释放")


def warm() -> None:
    """页面打开时先在后台加载好, 第一句话就不用等。"""
    def load() -> None:
        with _lock:
            _load()
    if _model is None and not why_not():
        threading.Thread(target=load, daemon=True).start()


def _samples(raw: bytes) -> tuple[int, array.array]:
    try:
        with wave.open(io.BytesIO(raw)) as w:
            rate, channels = w.getframerate(), w.getnchannels()
            if w.getsampwidth() != 2:
                raise NotWav("要 16 位的 WAV")
            pcm = array.array("h", w.readframes(MAX_SECONDS * rate))
    except (wave.Error, EOFError) as exc:
        raise NotWav(str(exc)) from exc
    return rate, array.array("f", [x / 32768 for x in pcm[::channels]])


def transcribe(raw: bytes) -> str:
    """一段 WAV (PCM16) → 文字。没听到话返回空串。"""
    rate, samples = _samples(raw)
    if len(samples) < rate // 5:        # 不到 0.2 秒说不成话
        return ""
    with _lock:
        model = _load()
        stream = model.create_stream()
        stream.accept_waveform(rate, samples)
        model.decode_stream(stream)
        text = stream.result.text.strip()
    # 没人说话时它也会凑一个字或一个标点出来。
    return text if len(re.sub(r"\W", "", text)) > 1 else ""
