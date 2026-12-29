#!/usr/bin/env python3
"""Solis 曦 E12 MLX voice worker (Qwen3-TTS 127.0.0.1:9882).

One local process owns the model and one playback queue. It accepts text from
the app, generates E12 audio in 0.32 s chunks, applies a continuous
pitch-preserving 1.08x tempo with ffmpeg, and plays through CoreAudio.

HTTP (loopback only):
  GET  /health
  GET  /capabilities
  GET  /status
  GET  /clock
  POST /speak        {id,text,speed,wait,instruct?,generationId?,segmentId?,textStart?,textEnd?,skippedSpans?,captureWav?}
  POST /cancel       {id?,source?}
  POST /warmup       {source?}  non-blocking lazy reload from standby
  POST /standby      {delay_s?,source?}  cancellable delayed model unload
  POST /v1/audio/speech  OpenAI-compatible non-stream WAV (supports optional instruct)
  POST /shutdown

The worker never writes production memory/persona. Logs go to the path in
SOLIS_MLX_LOG (or COOPANION_MLX_LOG).
"""
from __future__ import annotations

import gc
import json
from collections import deque
import os
import queue
import re
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import zlib
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional

import mlx.core as mx
import numpy as np


def _env(primary: str, legacy: str, default: str) -> str:
    return os.environ.get(primary) or os.environ.get(legacy) or default


def _default_support_dir() -> Path:
    solis = Path.home() / "Library/Application Support/Solis"
    legacy = Path.home() / "Library/Application Support/Coopanion"
    if (solis / "tts/mlx/model").exists() or not (legacy / "tts/mlx/model").exists():
        return solis
    return legacy


SUPPORT = Path(_env("SOLIS_SUPPORT", "COOPANION_SUPPORT", str(_default_support_dir())))
MODEL = Path(_env("SOLIS_MLX_MODEL", "COOPANION_MLX_MODEL", str(SUPPORT / "tts/mlx/model")))
LOG = Path(_env("SOLIS_MLX_LOG", "COOPANION_MLX_LOG", str(SUPPORT / "tts/mlx/logs/worker.log")))
HOST = _env("SOLIS_MLX_HOST", "COOPANION_MLX_HOST", "127.0.0.1")
PORT = int(_env("SOLIS_MLX_PORT", "COOPANION_MLX_PORT", "9882"))
DEFAULT_SPEED = float(_env("SOLIS_MLX_SPEED", "COOPANION_MLX_SPEED", "1.08"))
MLX_TEMP = float(_env("SOLIS_MLX_TEMP", "COOPANION_MLX_TEMP", "0.65"))
MLX_TOP_P = float(_env("SOLIS_MLX_TOP_P", "COOPANION_MLX_TOP_P", "0.85"))
MLX_TOP_K = int(_env("SOLIS_MLX_TOP_K", "COOPANION_MLX_TOP_K", "25"))
MLX_INSTRUCT_TEMP = float(_env("SOLIS_MLX_INSTRUCT_TEMP", "COOPANION_MLX_INSTRUCT_TEMP", "0.65"))
MLX_INSTRUCT_TOP_K = int(_env("SOLIS_MLX_INSTRUCT_TOP_K", "COOPANION_MLX_INSTRUCT_TOP_K", "25"))
MLX_INSTRUCT_TOP_P = float(_env("SOLIS_MLX_INSTRUCT_TOP_P", "COOPANION_MLX_INSTRUCT_TOP_P", "0.85"))
MLX_WARM_TEMP = float(_env("SOLIS_MLX_WARM_TEMP", "COOPANION_MLX_WARM_TEMP", "0.68"))
MLX_WARM_TOP_K = int(_env("SOLIS_MLX_WARM_TOP_K", "COOPANION_MLX_WARM_TOP_K", "25"))
MLX_WARM_TOP_P = float(_env("SOLIS_MLX_WARM_TOP_P", "COOPANION_MLX_WARM_TOP_P", "0.85"))
MLX_REP_PENALTY = float(_env("SOLIS_MLX_REP_PENALTY", "COOPANION_MLX_REP_PENALTY", "1.08"))
MLX_SPEECH_TEMP = float(_env("SOLIS_MLX_SPEECH_TEMP", "COOPANION_MLX_SPEECH_TEMP", "0.65"))
MLX_SPEECH_TOP_K = int(_env("SOLIS_MLX_SPEECH_TOP_K", "COOPANION_MLX_SPEECH_TOP_K", "25"))
MLX_SPEECH_TOP_P = float(_env("SOLIS_MLX_SPEECH_TOP_P", "COOPANION_MLX_SPEECH_TOP_P", "0.85"))
MLX_SPEECH_REP_PENALTY = float(_env("SOLIS_MLX_SPEECH_REP_PENALTY", "COOPANION_MLX_SPEECH_REP_PENALTY", "1.08"))
MLX_CACHE_LIMIT_MB = max(0, int(_env("SOLIS_MLX_CACHE_LIMIT_MB", "COOPANION_MLX_CACHE_LIMIT_MB", "512")))
IDLE_UNLOAD_SECONDS = max(0, int(_env("SOLIS_MLX_IDLE_UNLOAD_S", "COOPANION_MLX_IDLE_UNLOAD_S", "3000")))
STANDBY_DELAY_SECONDS = max(0, int(_env("SOLIS_MLX_STANDBY_DELAY_S", "COOPANION_MLX_STANDBY_DELAY_S", "120")))
GC_EVERY_N = max(0, int(_env("SOLIS_MLX_GC_EVERY_N", "COOPANION_MLX_GC_EVERY_N", "400")))
PREBUFFER_CHUNKS = max(1, int(_env("SOLIS_MLX_PREBUFFER_CHUNKS", "COOPANION_MLX_PREBUFFER_CHUNKS", "3")))
MAX_SPEAK_CHARS = max(80, int(_env("SOLIS_MLX_MAX_SPEAK_CHARS", "COOPANION_MLX_MAX_SPEAK_CHARS", "260")))
SHORT_NONSTREAM_MAX_CHARS = max(0, int(_env("SOLIS_MLX_SHORT_NONSTREAM_CHARS", "COOPANION_MLX_SHORT_NONSTREAM_CHARS", "24")))
TARGET_RMS_DB = float(_env("SOLIS_MLX_TARGET_RMS_DB", "COOPANION_MLX_TARGET_RMS_DB", "-23.0"))
RMS_NORM_MAX_GAIN_DB = 5.5
RMS_NORM_MIN_GAIN_DB = -4.5
TURN_SEED_ENABLED = _env("SOLIS_MLX_TURN_SEED", "COOPANION_MLX_TURN_SEED", "1").strip().lower() not in ("0", "false", "off", "no")
SR = 24000
CHUNK_SECONDS = 0.32
FFMPEG = (
    os.environ.get("SOLIS_FFMPEG")
    or os.environ.get("COOPANION_FFMPEG")
    or shutil.which("ffmpeg")
    or "/opt/homebrew/bin/ffmpeg"
)
STARTED = time.time()


def long_text_gate_reason(text: str) -> Optional[str]:
    """Defense-in-depth gate: skip synthesizing ultra-long walls of text or dense code/bullet reports."""
    t = text.strip()
    if len(t) > MAX_SPEAK_CHARS:
        return f"too_long({len(t)}>{MAX_SPEAK_CHARS})"
    if "```" in t:
        return "code_block"
    backticks = t.count("`") // 2
    bullets = sum(1 for ln in t.splitlines() if ln.lstrip().startswith(("- ", "* ", "• ")))
    if backticks >= 5 or bullets >= 4:
        return f"dense_report(code={backticks},bullets={bullets})"
    return None


def log(line: str) -> None:
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    text = f"{stamp} {line}"
    print(text, flush=True)
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(text + "\n")
    except OSError:
        pass


def clamp_speed(value: object, fallback: float = DEFAULT_SPEED) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        n = fallback
    if not (0.9 <= n <= 1.2):
        n = fallback
    return round(n, 3)


def sanitize_instruct(value: object) -> Optional[str]:
    """Accept non-empty str, strip control chars/newlines, collapse spaces, cap at 120 chars."""
    if not isinstance(value, str):
        return None
    cleaned = "".join(" " if (ord(ch) < 32 or ord(ch) == 127) else ch for ch in value)
    cleaned = " ".join(cleaned.split()).strip()
    if not cleaned:
        return None
    if len(cleaned) > 120:
        cleaned = cleaned[:120].rstrip()
    return cleaned or None


def pcm16(audio: np.ndarray) -> bytes:
    a = np.asarray(audio, dtype=np.float32).reshape(-1)
    return (np.clip(a, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


def rms_db(audio: np.ndarray) -> float:
    a = np.asarray(audio, dtype=np.float32).reshape(-1)
    if not len(a):
        return -240.0
    return float(20 * np.log10(float(np.sqrt(np.mean(a * a))) + 1e-12))


_READABLE_CHAR_RE = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]")


def readable_char_count(text: str) -> int:
    return len(_READABLE_CHAR_RE.findall(text))


def normalize_rms(audio: np.ndarray, target_db: float = TARGET_RMS_DB) -> np.ndarray:
    """Gentle target-RMS leveling with bounded gain and peak safety limit."""
    a = np.asarray(audio, dtype=np.float32).reshape(-1)
    if not len(a):
        return a
    cur_db = rms_db(a)
    if cur_db < -60.0:
        return a
    gain_db = max(RMS_NORM_MIN_GAIN_DB, min(RMS_NORM_MAX_GAIN_DB, target_db - cur_db))
    gain = float(10.0 ** (gain_db / 20.0))
    scaled = a * gain
    peak = float(np.max(np.abs(scaled)))
    if peak > 0.92:
        scaled = scaled * (0.92 / peak)
    return scaled


def rss_mb() -> float:
    usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports ru_maxrss in bytes; Linux in KiB.
    divisor = (1024.0 * 1024.0) if sys.platform == "darwin" else 1024.0
    return round(usage / divisor, 1)


def _mlx_call(name: str, *args) -> bool:
    fn = getattr(mx, name, None)
    if fn is None:
        metal = getattr(mx, "metal", None)
        fn = getattr(metal, name, None) if metal is not None else None
    if not callable(fn):
        return False
    try:
        fn(*args)
        return True
    except Exception:
        return False


def mlx_clear_cache() -> None:
    _mlx_call("clear_cache")


def mlx_configure_cache_limit() -> bool:
    if MLX_CACHE_LIMIT_MB <= 0:
        return False
    applied = _mlx_call("set_cache_limit", MLX_CACHE_LIMIT_MB * 1024 * 1024)
    log(f"mlx cache_limit_mb={MLX_CACHE_LIMIT_MB} applied={applied}")
    return applied


@dataclass
class SpeakItem:
    id: str
    text: str
    speed: float
    epoch: int
    instruct: Optional[str] = None
    emotion_intensity: Optional[str] = None
    generation_id: Optional[str] = None
    segment_id: Optional[str] = None
    text_start: Optional[int] = None
    text_end: Optional[int] = None
    skipped_spans: list = field(default_factory=list)
    capture_wav: Optional[str] = None
    prebuffer_chunks: Optional[int] = None
    enqueued_at: float = field(default_factory=time.time)
    started_at: Optional[float] = None
    finished_at: Optional[float] = None
    cancel_source: Optional[str] = None
    pcm: "queue.Queue[Optional[bytes]]" = field(default_factory=lambda: queue.Queue(maxsize=32))
    done: threading.Event = field(default_factory=threading.Event)
    proc: Optional[subprocess.Popen] = None
    error: Optional[str] = None
    cancelled: bool = False
    first_chunk_at: Optional[float] = None
    first_audio_at: Optional[float] = None
    play_started_at: Optional[float] = None
    generation_done: bool = False
    chunks: int = 0
    audio_bytes: int = 0

    def identity_fields(self) -> dict:
        out: dict = {}
        if self.generation_id is not None:
            out["generationId"] = self.generation_id
        if self.segment_id is not None:
            out["segmentId"] = self.segment_id
        if self.text_start is not None:
            out["textStart"] = self.text_start
        if self.text_end is not None:
            out["textEnd"] = self.text_end
        if self.skipped_spans:
            out["skippedSpans"] = self.skipped_spans
        return out


class Worker:
    def __init__(self) -> None:
        self.model = None
        self.model_lock = threading.Lock()
        self.state_lock = threading.Lock()
        self.requests: "queue.Queue[SpeakItem]" = queue.Queue()
        self.play: "queue.Queue[SpeakItem]" = queue.Queue()
        self.epoch = 0
        self.current: Optional[SpeakItem] = None
        self.last_error: Optional[str] = None
        self.last_finished: Optional[dict] = None
        self.recent_finished = deque(maxlen=64)
        self.last_cancel: Optional[dict] = None
        self.cps = 4.7
        self.standby: bool = False
        self.loading: bool = False
        self.last_activity_at: float = time.monotonic()
        self.standby_deadline: Optional[float] = None
        self.synth_count: int = 0
        self.gc_pending: bool = False
        self.stop_event = threading.Event()
        self.gen_thread = threading.Thread(target=self._generate_loop, name="mlx-generate", daemon=True)
        self.play_thread = threading.Thread(target=self._play_loop, name="mlx-play", daemon=True)
        self.idle_thread = threading.Thread(target=self._idle_watchdog_loop, name="mlx-idle", daemon=True)

    # -- lifecycle / standby / warmup ----------------------------------
    def touch_activity(self) -> None:
        with self.state_lock:
            self.last_activity_at = time.monotonic()
            if self.standby_deadline is not None:
                self.standby_deadline = None
                log("standby cancelled by incoming activity")

    def _note_synth_done(self) -> None:
        with self.state_lock:
            self.last_activity_at = time.monotonic()
            self.synth_count += 1
            if GC_EVERY_N > 0 and self.synth_count % GC_EVERY_N == 0:
                self.gc_pending = True

    def _is_idle(self) -> bool:
        return self.requests.empty() and self.play.empty() and self.current is None

    def ensure_loaded_locked(self, reason: str = "request") -> None:
        """Reload model weights while `self.model_lock` is already held."""
        if self.model is not None:
            self.standby = False
            return
        self.loading = True
        try:
            log(f"lazy-loading model reason={reason}")
            self.load()
            self.standby = False
            self.last_error = None
        finally:
            self.loading = False

    def schedule_standby(self, delay_s: Optional[float] = None, source: str = "http") -> float:
        delay = float(STANDBY_DELAY_SECONDS) if delay_s is None else max(0.0, float(delay_s))
        with self.state_lock:
            self.standby_deadline = time.monotonic() + delay
        log(f"standby scheduled delay={delay:.1f}s source={source}")
        return delay

    def warmup_async(self, source: str = "http") -> dict:
        self.touch_activity()
        if self.model is not None:
            return {"ok": True, "loaded": True, "warming": False, "standby": False}
        if self.loading:
            return {"ok": True, "loaded": False, "warming": True, "standby": self.standby}

        def _run() -> None:
            with self.model_lock:
                if self.model is not None:
                    self.standby = False
                    return
                try:
                    self.ensure_loaded_locked(reason=f"warmup:{source}")
                    mlx_clear_cache()
                except Exception as e:  # noqa: BLE001
                    self.last_error = f"{type(e).__name__}: {e}"
                    log(f"warmup failed source={source}: {self.last_error}")

        threading.Thread(target=_run, name="mlx-warmup", daemon=True).start()
        return {"ok": True, "loaded": False, "warming": True, "standby": self.standby}

    def unload_if_idle(self, reason: str = "idle") -> bool:
        if not self._is_idle():
            return False
        if not self.model_lock.acquire(blocking=False):
            return False
        try:
            if self.model is None or not self._is_idle():
                return False
            now = time.monotonic()
            with self.state_lock:
                deadline = self.standby_deadline
                idle_for = now - self.last_activity_at
                if reason == "standby":
                    if deadline is None or now < deadline:
                        return False
                    self.standby_deadline = None
                elif IDLE_UNLOAD_SECONDS <= 0 or idle_for < IDLE_UNLOAD_SECONDS:
                    return False
                self.gc_pending = False
            self.model = None
            self.standby = True
            gc.collect()
            mlx_clear_cache()
            log(f"unloaded model reason={reason} idle_s={idle_for:.1f} rss_mb={rss_mb()}")
            return True
        finally:
            self.model_lock.release()

    def _idle_watchdog_loop(self) -> None:
        while not self.stop_event.wait(5.0):
            if not self._is_idle():
                continue
            with self.state_lock:
                deadline = self.standby_deadline
                idle_for = time.monotonic() - self.last_activity_at
                gc_due = self.gc_pending
            if gc_due and self.model is not None and self.model_lock.acquire(blocking=False):
                try:
                    if self._is_idle():
                        gc.collect()
                        mlx_clear_cache()
                        with self.state_lock:
                            self.gc_pending = False
                        log(f"periodic idle gc synth_count={self.synth_count} rss_mb={rss_mb()}")
                finally:
                    self.model_lock.release()
            if deadline is not None and time.monotonic() >= deadline and self.model is not None:
                self.unload_if_idle("standby")
            elif IDLE_UNLOAD_SECONDS > 0 and self.model is not None and idle_for >= IDLE_UNLOAD_SECONDS:
                self.unload_if_idle("idle")

    # -- model ---------------------------------------------------------
    def load(self) -> None:
        from mlx_audio.tts.utils import load_model

        mlx_configure_cache_limit()
        prov_path = MODEL / "E12_PROVENANCE.json"
        prov = {}
        if prov_path.exists():
            prov = json.loads(prov_path.read_text(encoding="utf-8"))
        log(
            f"model={MODEL} source_sha={prov.get('source_weights_sha256', 'unknown')} "
            f"quant={prov.get('quantization')} ffmpeg={FFMPEG}"
        )
        t = time.perf_counter()
        self.model = load_model(MODEL, strict=True)
        mx.eval(self.model.parameters())
        speakers = list(self.model.get_supported_speakers())
        if "n1t2" not in speakers:
            raise RuntimeError(f"n1t2 speaker missing: {speakers}")
        log(
            f"loaded in {time.perf_counter() - t:.3f}s speakers={speakers} sample_rate={self.model.sample_rate} "
            f"temp={MLX_TEMP} top_p={MLX_TOP_P} top_k={MLX_TOP_K} rep={MLX_REP_PENALTY} "
            f"prebuffer={PREBUFFER_CHUNKS} max_chars={MAX_SPEAK_CHARS}"
        )

    # -- queue ---------------------------------------------------------
    def submit(
        self,
        text: str,
        speed: float,
        ident: str | None = None,
        *,
        instruct: str | None = None,
        emotion_intensity: str | None = None,
        generation_id: str | None = None,
        segment_id: str | None = None,
        text_start: int | None = None,
        text_end: int | None = None,
        skipped_spans: list | None = None,
        capture_wav: str | None = None,
        prebuffer_chunks: int | None = None,
    ) -> SpeakItem:
        text = text.strip()
        if not text:
            raise ValueError("empty text")
        if len(text) > 2000:
            text = text[:2000]
        ident = ident or f"t{int(time.time() * 1000)}-{id(text) & 0xffff:x}"
        clamped_prebuffer = max(1, min(6, int(prebuffer_chunks))) if isinstance(prebuffer_chunks, int) else None
        item = SpeakItem(
            id=ident,
            text=text,
            speed=clamp_speed(speed),
            epoch=self.epoch,
            instruct=sanitize_instruct(instruct),
            emotion_intensity=emotion_intensity if emotion_intensity in ("warm", "high", "expressive") else None,
            generation_id=generation_id,
            segment_id=segment_id,
            text_start=text_start,
            text_end=text_end,
            skipped_spans=list(skipped_spans) if isinstance(skipped_spans, list) else [],
            capture_wav=capture_wav,
            prebuffer_chunks=clamped_prebuffer,
        )
        self.touch_activity()
        self.requests.put(item)
        return item

    def _drop_queued(self, source: str = "global:*") -> int:
        dropped = 0
        for q in (self.requests, self.play):
            while True:
                try:
                    item = q.get_nowait()
                except queue.Empty:
                    break
                item.cancelled = True
                item.cancel_source = source
                item.finished_at = time.time()
                item.done.set()
                dropped += 1
                try:
                    while True:
                        item.pcm.get_nowait()
                except queue.Empty:
                    pass
        return dropped

    def cancel(self, ident: str | None = None, source: str | None = None) -> int:
        if ident:
            src = source or f"targeted:{ident}"
            dropped = 0
            for q in (self.requests, self.play):
                with q.mutex:
                    kept = deque()
                    for item in q.queue:
                        if item.id == ident:
                            item.cancelled = True
                            item.cancel_source = src
                            item.finished_at = time.time()
                            item.done.set()
                            dropped += 1
                        else:
                            kept.append(item)
                    q.queue.clear()
                    q.queue.extend(kept)
            cur = self.current
            if cur is not None and cur.id == ident and not cur.done.is_set():
                duration = (cur.audio_bytes / 2 / SR) / cur.speed if cur.audio_bytes else 0.0
                remaining = (
                    duration - (time.perf_counter() - cur.play_started_at)
                    if cur.play_started_at is not None
                    else 999.0
                )
                if cur.generation_done and not cur.error and duration > 0 and remaining <= 0.45:
                    log(f"cancel targeted grace-tail kept={cur.id} remaining={remaining:.2f}s source={src}")
                else:
                    cur.cancelled = True
                    cur.cancel_source = src
                    if cur.proc is not None and cur.proc.poll() is None:
                        try:
                            cur.proc.kill()
                        except OSError:
                            pass
                    dropped += 1
            self.last_cancel = {"id": ident, "targeted": True, "dropped": dropped, "source": src, "at": time.time()}
            log(f"cancel targeted id={ident} dropped={dropped} epoch={self.epoch} source={src}")
            return dropped
        src = source or "global:*"
        cur = self.current
        if (
            not ident
            and cur is not None
            and not cur.done.is_set()
            and cur.generation_done
            and not cur.error
            and cur.play_started_at is not None
        ):
            duration = (cur.audio_bytes / 2 / SR) / cur.speed if cur.audio_bytes else 0.0
            remaining = duration - (time.perf_counter() - cur.play_started_at)
            if duration > 0 and remaining <= 0.45:
                dropped = self._drop_queued(src)
                self.last_cancel = {
                    "id": None,
                    "targeted": False,
                    "dropped": dropped,
                    "kept": cur.id,
                    "source": src,
                    "at": time.time(),
                }
                log(f"cancel epoch={self.epoch} dropped={dropped} kept={cur.id} remaining={remaining:.2f}s source={src}")
                return dropped
        self.epoch += 1
        dropped = self._drop_queued(src)
        cur = self.current
        if cur is not None:
            cur.cancelled = True
            cur.cancel_source = src
            cur.finished_at = time.time()
            if cur.proc is not None and cur.proc.poll() is None:
                try:
                    cur.proc.kill()
                except OSError:
                    pass
            cur.done.set()
            dropped += 1
            try:
                while True:
                    cur.pcm.get_nowait()
            except queue.Empty:
                pass
        self.last_cancel = {"id": None, "targeted": False, "dropped": dropped, "source": src, "at": time.time()}
        log(f"cancel epoch={self.epoch} dropped={dropped} id={ident or '*'} source={src}")
        return dropped

    # -- generation ----------------------------------------------------
    def _chunks(
        self,
        text: str,
        instruct: Optional[str] = None,
        emotion_intensity: Optional[str] = None,
        *,
        stream: bool = True,
    ):
        kwargs = {
            "text": text,
            "speaker": "n1t2",
            "language": "Chinese",
            "stream": stream,
            "repetition_penalty": MLX_REP_PENALTY,
        }
        if stream:
            kwargs["streaming_interval"] = CHUNK_SECONDS
        if instruct:
            kwargs["instruct"] = instruct
            if emotion_intensity in ("warm", "high"):
                kwargs["temperature"] = MLX_WARM_TEMP
                kwargs["top_k"] = MLX_WARM_TOP_K
                kwargs["top_p"] = MLX_WARM_TOP_P
            else:
                kwargs["temperature"] = MLX_INSTRUCT_TEMP
                kwargs["top_k"] = MLX_INSTRUCT_TOP_K
                kwargs["top_p"] = MLX_INSTRUCT_TOP_P
        else:
            kwargs["temperature"] = MLX_TEMP
            kwargs["top_k"] = MLX_TOP_K
            kwargs["top_p"] = MLX_TOP_P
        return self.model.generate_custom_voice(**kwargs)

    def _generate_loop(self) -> None:
        while not self.stop_event.is_set():
            item = self.requests.get()
            if item.cancelled or item.epoch != self.epoch:
                item.done.set()
                continue
            self.touch_activity()
            t0 = time.perf_counter()
            seen_audio = False
            primer = 0
            use_stream = readable_char_count(item.text) > SHORT_NONSTREAM_MAX_CHARS
            mode = "stream" if use_stream else "nonstream"
            rms_tag = ""
            enqueued_play = False
            try:
                with self.model_lock:
                    self.ensure_loaded_locked(reason="speak")
                    if item.cancelled or item.epoch != self.epoch:
                        item.finished_at = item.finished_at or time.time()
                        item.done.set()
                        continue
                    self.play.put(item)
                    enqueued_play = True
                    t0 = time.perf_counter()
                    if TURN_SEED_ENABLED and item.generation_id:
                        seed = zlib.crc32(item.generation_id.encode("utf-8")) & 0x7FFFFFFF
                        mx.random.seed(seed)
                    if not use_stream:
                        full_parts = []
                        for res in self._chunks(item.text, item.instruct, item.emotion_intensity, stream=False):
                            if item.cancelled or item.epoch != self.epoch:
                                break
                            full_parts.append(np.asarray(res.audio, dtype=np.float32).reshape(-1))
                        if full_parts and not (item.cancelled or item.epoch != self.epoch):
                            raw_audio = np.concatenate(full_parts)
                            raw_db = rms_db(raw_audio)
                            norm_audio = normalize_rms(raw_audio)
                            norm_db = rms_db(norm_audio)
                            rms_tag = f" rms={raw_db:.1f}->{norm_db:.1f}dB"
                            item.first_chunk_at = time.perf_counter() - t0
                            item.chunks = 1
                            item.audio_bytes = len(norm_audio) * 2
                            pcm_bytes = pcm16(norm_audio)
                            while not (item.cancelled or item.epoch != self.epoch or self.stop_event.is_set()):
                                try:
                                    item.pcm.put(pcm_bytes, timeout=0.5)
                                    break
                                except queue.Full:
                                    continue
                    else:
                        for res in self._chunks(item.text, item.instruct, item.emotion_intensity, stream=True):
                            if item.cancelled or item.epoch != self.epoch:
                                break
                            audio = np.asarray(res.audio, dtype=np.float32).reshape(-1)
                            db = rms_db(audio)
                            if not seen_audio and db < -72.0:
                                primer += 1
                                continue
                            seen_audio = True
                            if item.first_chunk_at is None:
                                item.first_chunk_at = time.perf_counter() - t0
                            item.chunks += 1
                            item.audio_bytes += len(audio) * 2
                            pcm_bytes = pcm16(audio)
                            while not (item.cancelled or item.epoch != self.epoch or self.stop_event.is_set()):
                                try:
                                    item.pcm.put(pcm_bytes, timeout=0.5)
                                    break
                                except queue.Full:
                                    continue
                            if item.cancelled or item.epoch != self.epoch or self.stop_event.is_set():
                                break
                if primer:
                    log(f"id={item.id} discarded_primer={primer}")
            except Exception as e:  # noqa: BLE001
                item.error = f"{type(e).__name__}: {e}"
                self.last_error = item.error
                log(f"generate error id={item.id}: {item.error}\n{traceback.format_exc()}")
            finally:
                item.generation_done = True
                if enqueued_play:
                    if not item.cancelled and not item.error:
                        try:
                            item.pcm.put(b"\x00\x00" * int(SR * 0.10), timeout=2.0)
                        except queue.Full:
                            pass
                    try:
                        item.pcm.put(None, timeout=2.0)
                    except queue.Full:
                        pass
                else:
                    item.finished_at = item.finished_at or time.time()
                    item.done.set()
                mlx_clear_cache()
                if enqueued_play:
                    self._note_synth_done()
                if item.first_chunk_at is not None:
                    inst_tag = f" instruct={item.instruct[:24]!r}" if item.instruct else ""
                    log(
                        f"id={item.id} generated mode={mode} first_chunk={item.first_chunk_at:.3f}s "
                        f"total={time.perf_counter() - t0:.3f}s chunks={item.chunks}{rms_tag}{inst_tag}"
                    )
        log("generation loop stopped")

    def _write_captured_wav(self, wav_path: str, raw_pcm: bytes, speed: float) -> None:
        target = Path(wav_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
            "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
            "-filter:a", f"atempo={clamp_speed(speed):.3f}",
            "-acodec", "pcm_s16le", "-f", "wav", str(target),
        ]
        proc = subprocess.run(cmd, input=raw_pcm, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        if proc.returncode != 0:
            log(f"capture_wav error path={wav_path}: {proc.stderr.decode('utf-8', 'replace')[:200]}")

    # -- playback ------------------------------------------------------
    def _play_loop(self) -> None:
        prebuffer_chunks = PREBUFFER_CHUNKS
        onset_pad = b"\x00\x00" * int(SR * 0.04)
        while not self.stop_event.is_set():
            try:
                item = self.play.get(timeout=0.5)
            except queue.Empty:
                continue
            self.current = item
            if item.cancelled or item.epoch != self.epoch:
                item.finished_at = item.finished_at or time.time()
                item.done.set()
                self.current = None
                continue
            t0 = time.perf_counter()
            proc = None
            captured_pcm = bytearray() if item.capture_wav else None
            try:
                cmd = [
                    FFMPEG, "-hide_banner", "-loglevel", "error",
                    "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
                    "-filter:a", f"atempo={item.speed:.3f}",
                    "-f", "audiotoolbox", "-",
                ]
                proc = subprocess.Popen(
                    cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, bufsize=0
                )
                item.proc = proc
                first_write = True
                prebuf: list[bytes] = []
                eof = False
                last_chunk_at = time.perf_counter()
                while True:
                    if item.cancelled or item.epoch != self.epoch:
                        break
                    try:
                        chunk = item.pcm.get(timeout=0.5)
                        last_chunk_at = time.perf_counter()
                    except queue.Empty:
                        if time.perf_counter() - last_chunk_at > 45.0:
                            item.error = "generation stalled (>45s without audio chunk)"
                            self.last_error = item.error
                            log(f"watchdog id={item.id} stalled >45s, aborting playback")
                            break
                        continue
                    if chunk is None:
                        eof = True
                    else:
                        if first_write:
                            prebuf.append(chunk)
                            item_prebuffer = item.prebuffer_chunks if item.prebuffer_chunks is not None else prebuffer_chunks
                            if len(prebuf) < item_prebuffer:
                                continue
                            chunk = onset_pad + b"".join(prebuf)
                            prebuf.clear()
                    if eof:
                        if first_write and prebuf:
                            chunk = onset_pad + b"".join(prebuf)
                            prebuf.clear()
                        else:
                            break
                    if proc.stdin is None:
                        break
                    if first_write:
                        item.first_audio_at = time.perf_counter() - t0
                        item.play_started_at = time.perf_counter()
                        item.started_at = time.time()
                        first_write = False
                    if captured_pcm is not None:
                        captured_pcm.extend(chunk)
                    try:
                        proc.stdin.write(chunk)
                        proc.stdin.flush()
                    except (BrokenPipeError, OSError):
                        break
                    if eof:
                        break
                if proc.stdin:
                    try:
                        proc.stdin.close()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=120)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
                if proc.returncode not in (0, None) and not item.cancelled and not item.error:
                    item.error = f"ffmpeg playback exit {proc.returncode}"
                    self.last_error = item.error
                if item.error:
                    log(f"id={item.id} playback ended with generate error: {item.error}")
                else:
                    fw = f"{item.first_audio_at:.3f}s" if item.first_audio_at is not None else "None"
                    log(
                        f"id={item.id} played audio={item.audio_bytes / 2 / SR:.3f}s "
                        f"first_chunk={item.first_chunk_at} first_write={fw} "
                        f"wall={time.perf_counter() - t0:.3f}s speed={item.speed}"
                    )
            except Exception as e:  # noqa: BLE001
                item.error = f"{type(e).__name__}: {e}"
                self.last_error = item.error
                log(f"play error id={item.id}: {item.error}\n{traceback.format_exc()}")
            finally:
                if proc and proc.poll() is None:
                    proc.kill()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        pass
                if captured_pcm and item.capture_wav and not item.cancelled and not item.error:
                    self._write_captured_wav(item.capture_wav, bytes(captured_pcm), item.speed)
                if proc and not item.cancelled and not item.error:
                    time.sleep(0.06)
                item.finished_at = time.time()
                dur = (item.audio_bytes / 2 / SR) / item.speed if item.audio_bytes else 0.0
                if dur > 1.0 and len(item.text) >= 30:
                    rate = len(item.text) / dur
                    self.cps = min(5.0, max(4.2, 0.8 * self.cps + 0.2 * rate))
                self.last_finished = {
                    "id": item.id,
                    "text": item.text[:80],
                    "speed": item.speed,
                    "epoch": item.epoch,
                    "audio_seconds": round(item.audio_bytes / 2 / SR, 3),
                    "first_chunk_seconds": round(item.first_chunk_at, 3) if item.first_chunk_at else None,
                    "first_write_seconds": round(item.first_audio_at, 3) if item.first_audio_at else None,
                    "chunks": item.chunks,
                    "error": item.error,
                    "cancelled": item.cancelled,
                    "cancelSource": item.cancel_source,
                    "enqueuedAt": round(item.enqueued_at, 3),
                    "startedAt": round(item.started_at, 3) if item.started_at else None,
                    "finishedAt": round(item.finished_at, 3) if item.finished_at else None,
                    "ok": not item.cancelled and not item.error and item.audio_bytes > 0,
                    **item.identity_fields(),
                }
                self.recent_finished.append(dict(self.last_finished))
                item.done.set()
                self.current = None
        log("playback loop stopped")

    # -- display clock --------------------------------------------------
    @staticmethod
    def _queued(q: "queue.Queue[SpeakItem]") -> list:
        with q.mutex:
            return list(q.queue)

    def clock(self) -> dict:
        now = time.perf_counter()
        cur = self.current
        current = None
        if cur is not None:
            dur = (cur.audio_bytes / 2 / SR) / cur.speed if cur.audio_bytes else None
            elapsed = 0.0
            if cur.play_started_at is not None:
                elapsed = max(0.0, now - cur.play_started_at)
                if dur:
                    elapsed = min(elapsed, dur)
            current = {
                "id": cur.id,
                "text": cur.text,
                "elapsed": round(elapsed, 3),
                "duration": round(dur, 3) if dur else None,
                "done": cur.done.is_set(),
                "generation_done": cur.generation_done,
                "cancelled": cur.cancelled,
                **cur.identity_fields(),
            }
        upcoming = [
            {"id": item.id, "text": item.text, **item.identity_fields()}
            for item in (self._queued(self.play) + self._queued(self.requests))[:16]
        ]
        return {
            "ok": True,
            "epoch": self.epoch,
            "playing": cur is not None,
            "current": current,
            "queue": upcoming,
            "cps": round(self.cps, 3),
            "recent_finished": list(self.recent_finished),
            "last_cancel": self.last_cancel,
        }

    # -- non-stream ----------------------------------------------------
    def synthesize_wav(
        self,
        text: str,
        speed: float,
        instruct: Optional[str] = None,
        *,
        temperature: Optional[float] = None,
        top_k: Optional[int] = None,
        top_p: Optional[float] = None,
        repetition_penalty: Optional[float] = None,
    ) -> bytes:
        chunks = []
        clean_instruct = sanitize_instruct(instruct)
        temp = MLX_SPEECH_TEMP if temperature is None else max(0.1, min(1.2, float(temperature)))
        tk = MLX_SPEECH_TOP_K if top_k is None else max(1, min(100, int(top_k)))
        tp = MLX_SPEECH_TOP_P if top_p is None else max(0.1, min(1.0, float(top_p)))
        rp = MLX_SPEECH_REP_PENALTY if repetition_penalty is None else max(1.0, min(1.5, float(repetition_penalty)))
        kwargs = {
            "text": text,
            "speaker": "n1t2",
            "language": "Chinese",
            "stream": False,
            "temperature": round(temp, 3),
            "top_k": tk,
            "top_p": round(tp, 3),
            "repetition_penalty": round(rp, 3),
        }
        if clean_instruct:
            kwargs["instruct"] = clean_instruct
        self.touch_activity()
        with self.model_lock:
            try:
                self.ensure_loaded_locked(reason="speech")
                for res in self.model.generate_custom_voice(**kwargs):
                    chunks.append(np.asarray(res.audio, dtype=np.float32).reshape(-1))
            finally:
                mlx_clear_cache()
                self._note_synth_done()
        audio = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
        if not len(audio):
            raise RuntimeError("empty audio")
        raw = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
        # Write to a seekable temp WAV so FFmpeg finalizes RIFF/data chunk sizes instead of 0xFFFFFFFF.
        tmp_fd, tmp_path = tempfile.mkstemp(prefix="solis_mlx_speech_", suffix=".wav")
        os.close(tmp_fd)
        try:
            cmd = [
                FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
                "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
                "-filter:a", f"atempo={clamp_speed(speed):.3f}",
                "-acodec", "pcm_s16le", "-f", "wav", tmp_path,
            ]
            proc = subprocess.run(cmd, input=raw, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
            if proc.returncode != 0:
                raise RuntimeError(proc.stderr.decode("utf-8", "replace")[:300])
            return Path(tmp_path).read_bytes()
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    def _prewarm(self) -> None:
        t = time.perf_counter()
        try:
            for _ in self._chunks("嗯。"):
                pass
            log(f"prewarm in {time.perf_counter() - t:.3f}s")
        except Exception as e:  # noqa: BLE001
            log(f"prewarm failed (non-fatal): {type(e).__name__}: {e}")
        finally:
            mlx_clear_cache()

    def start(self) -> None:
        self.load()
        self._prewarm()
        self.touch_activity()
        self.gen_thread.start()
        self.play_thread.start()
        self.idle_thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        self.cancel(source="shutdown")
        self.requests.put(SpeakItem(id="__stop__", text="", speed=1.0, epoch=-1))
        self.play.put(SpeakItem(id="__stop__", text="", speed=1.0, epoch=-1))
        time.sleep(0.2)


WORKER = Worker()


class Handler(BaseHTTPRequestHandler):
    server_version = "SolisMLX/1.1"

    def log_message(self, fmt: str, *args) -> None:  # noqa: N802
        return

    def _json(self, code: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> dict:
        n = int(self.headers.get("content-length", "0") or "0")
        if n <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self) -> None:  # noqa: N802
        if self.path.startswith("/health"):
            loaded = WORKER.model is not None
            self._json(200, {
                "ok": loaded or WORKER.standby or WORKER.loading,
                "model": str(MODEL),
                "loaded": loaded,
                "standby": WORKER.standby,
                "loading": WORKER.loading,
                "standby_pending": WORKER.standby_deadline is not None,
                "cache_limit_mb": MLX_CACHE_LIMIT_MB,
                "idle_unload_s": IDLE_UNLOAD_SECONDS,
                "synth_count": WORKER.synth_count,
                "speaker": "n1t2",
                "sample_rate": SR,
                "speed": DEFAULT_SPEED,
                "pid": os.getpid(),
                "uptime_s": round(time.time() - STARTED, 1),
                "rss_mb": rss_mb(),
                "queue": WORKER.requests.qsize() + WORKER.play.qsize(),
                "playing": WORKER.current is not None,
                "last_error": WORKER.last_error,
                "last_cancel": WORKER.last_cancel,
            })
            return
        if self.path.startswith("/capabilities"):
            self._json(200, {
                "fingerprint": "mlx-e12-8bit-g64",
                "default": "n1t2",
                "references": ["n1t2"],
                "aliases": {},
                "speed": DEFAULT_SPEED,
                "features": ["scoped-cancel", "recent-finished", "identity-chain", "capture-wav", "instruct", "warmup", "standby"],
            })
            return
        if self.path.startswith("/clock"):
            self._json(200, WORKER.clock())
            return
        if self.path.startswith("/status"):
            self._json(200, {
                "epoch": WORKER.epoch,
                "queue": WORKER.requests.qsize() + WORKER.play.qsize(),
                "playing": WORKER.current is not None,
                "current": WORKER.current.id if WORKER.current else None,
                "last": WORKER.last_finished,
                "last_error": WORKER.last_error,
                "last_cancel": WORKER.last_cancel,
                "rss_mb": rss_mb(),
            })
            return
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.startswith("/v1/audio/speech"):
            body = self._body()
            text = str(body.get("input") or body.get("text") or "").strip()
            if not text:
                self._json(400, {"error": "input required"})
                return
            instruct = sanitize_instruct(body.get("instruct"))
            def _opt_float(key: str) -> Optional[float]:
                val = body.get(key)
                if val is None:
                    return None
                try:
                    return float(val)
                except (TypeError, ValueError):
                    return None
            def _opt_int(key: str) -> Optional[int]:
                val = body.get(key)
                if val is None:
                    return None
                try:
                    return int(val)
                except (TypeError, ValueError):
                    return None
            try:
                wav = WORKER.synthesize_wav(
                    text,
                    clamp_speed(body.get("speed")),
                    instruct=instruct,
                    temperature=_opt_float("temperature"),
                    top_k=_opt_int("top_k"),
                    top_p=_opt_float("top_p"),
                    repetition_penalty=_opt_float("repetition_penalty"),
                )
            except Exception as e:  # noqa: BLE001
                log(f"synth error: {e}")
                self._json(500, {"error": str(e)})
                return
            self.send_response(200)
            self.send_header("content-type", "audio/wav")
            self.send_header("content-length", str(len(wav)))
            self.send_header("x-solis-model", "mlx-e12-8bit")
            self.send_header("x-solis-speed", str(clamp_speed(body.get("speed"))))
            self.end_headers()
            self.wfile.write(wav)
            return
        if self.path.startswith("/speak"):
            body = self._body()
            text = str(body.get("text") or "").strip()
            if not text:
                self._json(400, {"error": "text required"})
                return
            gate = long_text_gate_reason(text)
            if gate:
                log(f"speak skipped by long_text_gate reason={gate} chars={len(text)}")
                self._json(200, {
                    "ok": True,
                    "skipped": True,
                    "reason": gate,
                    "epoch": WORKER.epoch,
                })
                return
            ident = body.get("id")
            instruct = sanitize_instruct(body.get("instruct"))
            emotion_intensity = body.get("emotionIntensity") or body.get("emotion_intensity")
            gen_id = body.get("generationId") or body.get("generation_id")
            seg_id = body.get("segmentId") or body.get("segment_id")
            text_start = body.get("textStart") if body.get("textStart") is not None else body.get("text_start")
            text_end = body.get("textEnd") if body.get("textEnd") is not None else body.get("text_end")
            skipped = body.get("skippedSpans") or body.get("skipped_spans")
            capture_wav = body.get("captureWav") or body.get("capture_wav")
            raw_prebuf = body.get("prebufferChunks") if body.get("prebufferChunks") is not None else body.get("prebuffer_chunks")
            prebuf_override = int(raw_prebuf) if isinstance(raw_prebuf, (int, float)) and not isinstance(raw_prebuf, bool) else None
            item = WORKER.submit(
                text,
                clamp_speed(body.get("speed")),
                str(ident) if ident else None,
                instruct=instruct,
                emotion_intensity=str(emotion_intensity) if isinstance(emotion_intensity, str) else None,
                generation_id=str(gen_id) if gen_id is not None else None,
                segment_id=str(seg_id) if seg_id is not None else None,
                text_start=int(text_start) if isinstance(text_start, (int, float)) else None,
                text_end=int(text_end) if isinstance(text_end, (int, float)) else None,
                skipped_spans=skipped if isinstance(skipped, list) else None,
                capture_wav=str(capture_wav) if isinstance(capture_wav, str) and capture_wav.strip() else None,
                prebuffer_chunks=prebuf_override,
            )
            if body.get("wait"):
                ok = item.done.wait(timeout=300)
                self._json(200 if ok else 504, {
                    "ok": ok and not item.error and not item.cancelled,
                    "id": item.id,
                    "epoch": item.epoch,
                    "error": item.error,
                    "cancelled": item.cancelled,
                    "cancelSource": item.cancel_source,
                    "enqueuedAt": round(item.enqueued_at, 3),
                    "startedAt": round(item.started_at, 3) if item.started_at else None,
                    "finishedAt": round(item.finished_at, 3) if item.finished_at else None,
                    "first_chunk_s": round(item.first_chunk_at, 3) if item.first_chunk_at else None,
                    "first_write_s": round(item.first_audio_at, 3) if item.first_audio_at else None,
                    "audio_seconds": round(item.audio_bytes / 2 / SR, 3),
                    **item.identity_fields(),
                })
                return
            self._json(202, {
                "ok": True,
                "id": item.id,
                "epoch": item.epoch,
                "queued": WORKER.requests.qsize() + WORKER.play.qsize(),
                **item.identity_fields(),
            })
            return
        if self.path.startswith("/cancel"):
            body = self._body()
            ident = body.get("id")
            source = body.get("source")
            log(f"cancel-request id={ident or '*'} source={source or '-'}")
            dropped = WORKER.cancel(
                str(ident) if ident else None,
                str(source) if source else None,
            )
            self._json(200, {"ok": True, "dropped": dropped, "epoch": WORKER.epoch, "last_cancel": WORKER.last_cancel})
            return
        if self.path.startswith("/warmup"):
            body = self._body()
            source = str(body.get("source") or "http")
            self._json(200, WORKER.warmup_async(source=source))
            return
        if self.path.startswith("/standby"):
            body = self._body()
            raw_delay = body.get("delay_s") if body.get("delay_s") is not None else body.get("delaySeconds")
            try:
                delay_val = float(raw_delay) if raw_delay is not None else None
            except (TypeError, ValueError):
                delay_val = None
            source = str(body.get("source") or "http")
            delay = WORKER.schedule_standby(delay_s=delay_val, source=source)
            self._json(200, {
                "ok": True,
                "scheduled": True,
                "delay_s": round(delay, 1),
                "loaded": WORKER.model is not None,
                "standby": WORKER.standby,
            })
            return
        if self.path.startswith("/shutdown"):
            self._json(200, {"ok": True})
            threading.Thread(target=lambda: (time.sleep(0.2), os.kill(os.getpid(), signal.SIGTERM)), daemon=True).start()
            return
        self._json(404, {"error": "not found"})


def main() -> int:
    if not MODEL.exists():
        log(f"MODEL_NOT_FOUND {MODEL}")
        return 2
    if not Path(FFMPEG).exists():
        log(f"FFMPEG_NOT_FOUND {FFMPEG}")
        return 2
    WORKER.start()
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log(f"listening http://{HOST}:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        WORKER.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
