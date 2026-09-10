"""폭 계산 결과를 CV→GIS 공용 계약으로 변환한다."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from contracts.vision import ObsSpec, VisionResult


class VisionAdapterError(ValueError):
    """공용 결과 계약으로 안전하게 변환할 수 없을 때 발생한다."""


def build_vision_result(
    *,
    obs_spec: ObsSpec,
    measurement: dict[str, Any],
    observed_at: datetime,
    confidence: float,
    masked: bool,
    calib_id: str,
    h_id: str,
    params_version: str,
    n_ref: int,
    h_rms_px: float,
    quality_status: str,
    quality_reason_codes: list[str],
) -> VisionResult:
    """판정값을 제외하고 측정값만 ``VisionResult``로 만든다."""

    if not masked:
        raise VisionAdapterError("마스킹되지 않은 입력은 GIS 전달 결과를 만들 수 없습니다.")
    if observed_at.tzinfo is None or observed_at.utcoffset() is None:
        raise VisionAdapterError("observed_at에는 시간대 오프셋이 필요합니다.")
    try:
        soft_width = float(measurement["minimum_passable_width_m"])
        hard_width = float(measurement["minimum_passable_width_hard_m"])
        offset = float(measurement["minimum_section_station_m"])
    except (KeyError, TypeError, ValueError) as exc:
        raise VisionAdapterError("폭 계산 결과에 공용 계약 필수값이 없습니다.") from exc
    if offset < 0:
        raise VisionAdapterError("최소 폭 위치는 구간 시작점 이후여야 합니다.")

    return VisionResult(
        obs_id=obs_spec.obs_id,
        seg_uid=obs_spec.seg_uid,
        passable_width_m=soft_width,
        passable_width_hard_m=hard_width,
        at_offset_m=offset,
        observed_at=observed_at.isoformat(),
        n_frames=1,
        confidence=confidence,
        masked=True,
        calib_id=calib_id,
        h_id=h_id,
        params_ver=params_version,
        n_ref=n_ref,
        h_rms_px=h_rms_px,
        quality_status=quality_status,
        quality_reason_codes=quality_reason_codes,
        confidence_method="minimum_component_confidence_v0",
    )
