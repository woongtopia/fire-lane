"""도로·장애물 경계 추출 모듈 자리."""
"""도로 마스크에서 좌우 도로 경계를 기준 원본 픽셀 좌표로 추출한다."""

from .core import (
    BoundaryExtractionConfig,
    BoundaryExtractionError,
    BoundaryExtractionResult,
    extract_road_boundaries,
)

__all__ = [
    "BoundaryExtractionConfig",
    "BoundaryExtractionError",
    "BoundaryExtractionResult",
    "extract_road_boundaries",
]
