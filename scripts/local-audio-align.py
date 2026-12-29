#!/usr/bin/env python3
"""Optional local word-level audio aligner and CER verifier for Douyin voiceover tracks.

Exits with code 42 when no local ASR/alignment backend (mlx_whisper, faster_whisper,
whisper) is installed so callers degrade smoothly to FFmpeg silence-snap alignment.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from pathlib import Path

EXIT_NO_BACKEND = 42


def normalize_cjk_text(text: str) -> str:
    return re.sub(r"[\s，,。！？!?;；：:、\"'“”‘’（）()《》【】\[\]—\-…·]+", "", text or "").lower()


def char_error_rate(expected: str, actual: str) -> float:
    ref = list(normalize_cjk_text(expected))
    hyp = list(normalize_cjk_text(actual))
    if not ref:
        return 0.0 if not hyp else 1.0
    m, n = len(ref), len(hyp)
    prev = list(range(n + 1))
    for i in range(1, m + 1):
        curr = [i] + [0] * n
        rc = ref[i - 1]
        for j in range(1, n + 1):
            cost = 0 if rc == hyp[j - 1] else 1
            curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        prev = curr
    return round(prev[n] / max(1, m), 4)


def run_mlx_whisper(audio_path: str) -> dict:
    import mlx_whisper  # type: ignore[import-not-found]

    result = mlx_whisper.transcribe(audio_path, language="zh", word_timestamps=True)
    words = []
    for seg in result.get("segments", []):
        for w in seg.get("words", []) or []:
            token = str(w.get("word") or "").strip()
            if not token:
                continue
            words.append({
                "word": token,
                "start": round(float(w.get("start", 0.0)), 3),
                "end": round(float(w.get("end", 0.0)), 3),
            })
    return {
        "backend": "mlx_whisper",
        "transcript": str(result.get("text") or "").strip(),
        "words": words,
    }


def run_faster_whisper(audio_path: str) -> dict:
    from faster_whisper import WhisperModel  # type: ignore[import-not-found]

    model = WhisperModel("small", device="auto", compute_type="int8")
    segments, _ = model.transcribe(audio_path, language="zh", word_timestamps=True)
    texts = []
    words = []
    for seg in segments:
        texts.append(seg.text.strip())
        for w in getattr(seg, "words", None) or []:
            token = str(getattr(w, "word", "") or "").strip()
            if not token:
                continue
            words.append({
                "word": token,
                "start": round(float(getattr(w, "start", 0.0)), 3),
                "end": round(float(getattr(w, "end", 0.0)), 3),
            })
    return {
        "backend": "faster_whisper",
        "transcript": "".join(texts).strip(),
        "words": words,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Local word-level aligner for Douyin voiceover WAV")
    parser.add_argument("--audio", required=True, help="Path to WAV audio file")
    parser.add_argument("--text", default="", help="Expected spoken script text")
    args = parser.parse_args()

    audio = Path(args.audio)
    if not audio.exists():
        print(json.dumps({"ok": False, "error": f"audio not found: {audio}"}, ensure_ascii=False))
        return 2

    has_mlx = importlib.util.find_spec("mlx_whisper") is not None
    has_faster = importlib.util.find_spec("faster_whisper") is not None
    if not has_mlx and not has_faster:
        print(json.dumps({"ok": False, "reason": "no_local_aligner_installed"}, ensure_ascii=False))
        return EXIT_NO_BACKEND

    try:
        out = run_mlx_whisper(str(audio)) if has_mlx else run_faster_whisper(str(audio))
        cer = char_error_rate(args.text, out["transcript"]) if args.text else None
        print(json.dumps({
            "ok": True,
            "backend": out["backend"],
            "transcript": out["transcript"],
            "words": out["words"],
            "cer": cer,
        }, ensure_ascii=False))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
