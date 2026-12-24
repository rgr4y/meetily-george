#!/usr/bin/env python3
"""Test Gemma 4 E4B ASR via LM Studio OpenAI-compatible API.

Gemma 4 audio: E2B/E4B only, max 30s per clip.
Any input is ffmpeg-converted to 16kHz mono WAV and trimmed to --duration seconds.
"""

import argparse
import base64
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import requests

BASE_URL = "http://localhost:1234/v1"
MODEL = "gemma-4-e4b-it"
MAX_DURATION = 30  # Gemma 4 audio hard limit

ASR_PROMPT = (
    "Transcribe the following speech segment in English into English text.\n\n"
    "Follow these specific instructions for formatting the answer:\n"
    "- Only output the transcription, with no newlines.\n"
    "- When transcribing numbers, write the digits, i.e. write 1.7 and not "
    "one point seven, and write 3 instead of three."
)


def to_wav(src: Path, duration: int, start: float) -> Path:
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg not found on PATH")
    out = Path(tempfile.mkstemp(suffix=".wav")[1])
    cmd = [
        "ffmpeg", "-y", "-loglevel", "error",
        "-ss", str(start),
        "-i", str(src),
        "-t", str(duration),
        "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le",
        str(out),
    ]
    subprocess.run(cmd, check=True)
    return out


def transcribe(wav_path: Path) -> str:
    b64 = base64.b64encode(wav_path.read_bytes()).decode()

    # Audio before text per Gemma 4 best practices
    user_content = [
        {"type": "input_audio", "input_audio": {"data": b64, "format": "wav"}},
        {"type": "text", "text": ASR_PROMPT},
    ]

    payload = {
        "model": MODEL,
        "messages": [{"role": "user", "content": user_content}],
        "temperature": 1.0,
        "top_p": 0.95,
        "max_tokens": 2048,
        "stream": False,
    }

    size_kb = wav_path.stat().st_size / 1024
    print(f"POST {wav_path.name} ({size_kb:.1f} KB) → {MODEL}", file=sys.stderr)

    resp = requests.post(f"{BASE_URL}/chat/completions", json=payload, timeout=300)
    if not resp.ok:
        print(f"HTTP {resp.status_code}: {resp.text}", file=sys.stderr)
        resp.raise_for_status()

    return resp.json()["choices"][0]["message"]["content"].strip()


def main():
    p = argparse.ArgumentParser(description="Gemma 4 E4B ASR via LM Studio")
    p.add_argument("audio", type=Path, help="Audio/video file (any ffmpeg-readable format)")
    p.add_argument("--start", type=float, default=0.0, help="Start offset seconds (default 0)")
    p.add_argument("--duration", type=int, default=MAX_DURATION,
                   help=f"Clip length seconds (max {MAX_DURATION}, default {MAX_DURATION})")
    p.add_argument("--keep", action="store_true", help="Keep temp wav file")
    args = p.parse_args()

    if not args.audio.exists():
        sys.exit(f"Not found: {args.audio}")
    if args.duration > MAX_DURATION:
        sys.exit(f"Gemma 4 audio capped at {MAX_DURATION}s")

    wav = to_wav(args.audio, args.duration, args.start)
    try:
        print(transcribe(wav))
    finally:
        if args.keep:
            print(f"kept {wav}", file=sys.stderr)
        else:
            wav.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
