"""프레임 파일 하나의 정체성 — 번호 · 크기 · 해시. 그리고 묶음의 지문.

S3 도 개인정보 규약도 모른다. **로컬 파일에서 결정론적인 지문을 뽑는 것**만
한다. 이 지문이 privacy report 와 게시물을 서로 묶는 유일한 끈이다.

★ 프레임 번호는 연속이어야 한다. 중간이 빠진 채로 통과하면 마스킹이
  누락된 프레임을 "없는 프레임" 으로 넘길 수 있다.
"""

from __future__ import annotations

import hashlib
import json
import math
import subprocess
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

from api.obs.keys import FRAME_PAD
from api.obs.log import get_logger

FRAME_EXTS = {".jpg", ".jpeg"}

_log = get_logger("frames")


@dataclass(frozen=True)
class FrameEntry:
    index: int
    path: Path
    size_bytes: int
    sha256: str

    def manifest_item(self) -> dict[str, Any]:
        item = asdict(self)
        item.pop("path")
        return item


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def collect_frames(source: Path) -> list[Path]:
    """폴더에서 프레임을 번호순으로. 중복·비숫자·불연속을 거부한다."""
    paths = [path for path in source.iterdir() if path.suffix.lower() in FRAME_EXTS]
    if not paths:
        raise ValueError(f"{source}에 JPG 프레임이 없다.")

    seen: dict[int, Path] = {}
    for path in paths:
        try:
            number = int(path.stem)
        except ValueError as exc:
            raise ValueError(f"프레임 파일명은 숫자여야 한다: {path.name!r}") from exc
        if number in seen:
            raise ValueError(f"프레임 번호가 중복됐다: {seen[number].name} / {path.name}")
        seen[number] = path

    numbers = sorted(seen)
    if numbers[-1] - numbers[0] + 1 != len(numbers):
        missing = sorted(set(range(numbers[0], numbers[-1] + 1)) - set(numbers))
        preview = ", ".join(map(str, missing[:5])) + (" …" if len(missing) > 5 else "")
        raise ValueError(f"프레임 번호가 연속이 아니다. 빠진 번호: {preview}")
    return [seen[number] for number in numbers]


def inspect_frames(paths: Iterable[Path]) -> list[FrameEntry]:
    entries = [
        FrameEntry(index=index, path=path, size_bytes=path.stat().st_size,
                   sha256=file_sha256(path))
        for index, path in enumerate(paths)
    ]
    _log.debug("프레임 %d장 해시 완료 (%d바이트)",
               len(entries), sum(entry.size_bytes for entry in entries))
    return entries


def manifest_sha256(frames: Iterable[FrameEntry]) -> str:
    """묶음의 지문. 순서·크기·내용이 하나라도 다르면 값이 달라진다."""
    payload = [frame.manifest_item() for frame in frames]
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def digest_of(value: dict[str, Any]) -> str:
    """dict 하나의 지문. manifest · privacy report 양쪽에 쓴다."""
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


# ── 동영상 입력 ────────────────────────────────────────────────
# ★ ffmpeg/ffprobe 는 **동영상을 줬을 때만** 필요하다. 프레임 폴더를 주면
#   부르지 않으므로 설치가 필수 의존성이 아니다.
def fps_ok(value: float, origin: str) -> float:
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"fps는 유한한 양수여야 한다: {value!r} ({origin})")
    return value


def probe_fps(video: Path) -> float:
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=avg_frame_rate",
             "-of", "default=nw=1:nk=1", str(video)],
            capture_output=True, text=True, check=True,
        )
    except (FileNotFoundError, subprocess.CalledProcessError) as exc:
        raise ValueError(f"ffprobe로 FPS를 읽지 못했다: {video}") from exc
    return fps_ok(float(Fraction(result.stdout.strip())), f"ffprobe:{video.name}")


def extract_frames(video: Path, out_dir: Path, fps: float | None) -> list[Path]:
    """★ fps 가 None 이면 필터를 걸지 않는다 — 원본 프레임률 그대로다.
    probe 로 읽은 값을 다시 `-vf fps=` 로 넣으면 재샘플링이 일어난다.
    """
    vf = ["-vf", f"fps={fps}"] if fps else []
    _log.info("프레임 추출: %s (fps=%s)", video.name, fps or "원본")
    try:
        subprocess.run(
            ["ffmpeg", "-v", "error", "-i", str(video), *vf, "-q:v", "3",
             "-start_number", "0", str(out_dir / f"%0{FRAME_PAD}d.jpg")],
            check=True,
        )
    except (FileNotFoundError, subprocess.CalledProcessError) as exc:
        raise ValueError(f"ffmpeg로 프레임을 추출하지 못했다: {video}") from exc
    return collect_frames(out_dir)
