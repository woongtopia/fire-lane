from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .models import CalibrationData, HomographyError, MarkerLayout


def parse_json_bytes(data: bytes, label: str) -> dict[str, Any]:
    try:
        payload = json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HomographyError(f"{label} JSON을 읽을 수 없습니다.") from exc
    if not isinstance(payload, dict):
        raise HomographyError(f"{label} JSON의 최상위 값은 객체여야 합니다.")
    return payload


def load_calibration(data: bytes) -> CalibrationData:
    return CalibrationData.from_dict(parse_json_bytes(data, "캘리브레이션"))


def load_layout(data: bytes) -> MarkerLayout:
    return MarkerLayout.from_dict(parse_json_bytes(data, "마커 레이아웃"))


def save_json(payload: dict[str, object], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

