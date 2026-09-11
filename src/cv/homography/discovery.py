from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff", ".webp"}


def _newest_first(paths: Iterable[Path]) -> list[Path]:
    unique = {path.resolve(): path for path in paths if path.exists() and path.is_file()}
    return sorted(unique.values(), key=lambda path: path.stat().st_mtime, reverse=True)


def find_json_files(*directories: Path) -> list[Path]:
    paths: list[Path] = []
    for directory in directories:
        if directory.exists():
            paths.extend(directory.glob("*.json"))
    return _newest_first(paths)


def find_image_files(*directories: Path) -> list[Path]:
    paths: list[Path] = []
    for directory in directories:
        if directory.exists():
            paths.extend(
                path for path in directory.iterdir() if path.suffix.lower() in IMAGE_SUFFIXES
            )
    return _newest_first(paths)

