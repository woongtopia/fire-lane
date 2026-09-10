"""표시 크기의 드래그 좌표를 마스킹 이미지 원본 픽셀 좌표로 변환한다."""

from __future__ import annotations

from .models import PrivacyRegion, RegionKind


def region_from_drag(
    selection: dict | None,
    source_size: tuple[int, int],
    kind: RegionKind,
) -> PrivacyRegion | None:
    required = {"x1", "y1", "x2", "y2", "width", "height"}
    if not selection or not required <= selection.keys():
        return None
    display_width = float(selection["width"])
    display_height = float(selection["height"])
    if display_width <= 0 or display_height <= 0:
        return None
    x1, x2 = sorted((float(selection["x1"]), float(selection["x2"])))
    y1, y2 = sorted((float(selection["y1"]), float(selection["y2"])))
    x1, x2 = max(0.0, x1), min(display_width, x2)
    y1, y2 = max(0.0, y1), min(display_height, y2)
    region = PrivacyRegion(
        kind,
        (
            x1 * source_size[0] / display_width,
            y1 * source_size[1] / display_height,
            x2 * source_size[0] / display_width,
            y2 * source_size[1] / display_height,
        ),
        confidence=None,
    )
    return region if region.is_valid() else None
