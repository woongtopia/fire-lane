from __future__ import annotations

import json
import re
from collections.abc import Iterable
from pathlib import Path

from .charuco import CalibrationError, ImageInput

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}


def _natural_key(path: Path) -> list[object]:
    return [int(part) if part.isdigit() else part.casefold() for part in re.split(r"(\d+)", path.name)]


def list_capture_folders(directory: Path) -> list[Path]:
    """List sessions for explicit selection; never merge legacy and new sessions."""
    if not directory.is_dir():
        return []
    nested = [
        path
        for path in directory.rglob("*")
        if path.is_dir()
        and not any(part.startswith(".") for part in path.relative_to(directory).parts)
    ]
    return [directory] + sorted(
        nested,
        key=lambda path: path.relative_to(directory).as_posix().casefold(),
    )


def collect_image_paths(directory: Path, max_images: int = 30) -> list[Path]:
    if not directory.exists() or not directory.is_dir():
        raise CalibrationError(f"Image directory does not exist: {directory}")

    paths = sorted(
        (path for path in directory.iterdir() if path.is_file() and path.suffix.lower() in IMAGE_SUFFIXES),
        key=_natural_key,
    )
    if not paths:
        raise CalibrationError(
            f"선택한 폴더에 지원되는 사진이 없습니다: {directory}. "
            "사진이 들어 있는 하위 촬영 묶음을 선택하세요. "
            "JPG/PNG 등만 지원하며 HEIC·MOV는 사진 입력으로 읽지 않습니다."
        )
    if len(paths) > max_images:
        raise CalibrationError(
            f"At most {max_images} images are accepted; the directory contains {len(paths)}."
        )
    return paths


def load_image_inputs(paths: Iterable[Path]) -> list[ImageInput]:
    return [ImageInput(name=path.name, data=path.read_bytes()) for path in paths]


def save_json(payload: dict[str, object], output_path: Path) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
