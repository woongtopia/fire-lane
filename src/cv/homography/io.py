from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from cv.calibration import UndistortionError, calibration_from_payload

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
    """캘리브레이션 JSON을 파싱한다. 운영 승인 여부는 별도로 검증한다."""
    return CalibrationData.from_dict(parse_json_bytes(data, "캘리브레이션"))


def validate_calibration_for_homography(calibration: CalibrationData) -> None:
    """실제 H 생성·적용에 사용할 캘리브레이션의 운영 품질을 승인한다."""
    if calibration.source_payload is None:
        raise HomographyError(
            "운영용 캘리브레이션은 원본 JSON에서 load_calibration()으로 불러와야 합니다."
        )
    try:
        calibration_from_payload(
            calibration.source_payload,
            expected_capture_mode=None,
            require_quality_pass=True,
        )
    except UndistortionError as exc:
        raise HomographyError(f"운영용 캘리브레이션 품질 검증 실패: {exc}") from exc


def load_layout(data: bytes) -> MarkerLayout:
    return MarkerLayout.from_dict(parse_json_bytes(data, "마커 레이아웃"))


def save_json(payload: dict[str, object], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
