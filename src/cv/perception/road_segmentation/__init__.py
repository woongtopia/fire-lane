"""도로 영역 분할 모듈 자리."""
"""마스킹된 기준 원본에서 도로 영역을 분할한다.

이 패키지의 ``road_mask``는 개인정보 비식별화 결과가 아니라, 기준 원본과
같은 크기의 도로 영역 분석 결과다. 좌표는 기준 원본 이미지의 픽셀 좌표를
유지하며 호모그래피는 적용하지 않는다.
"""

from .core import (
    RoadSegmentationConfig,
    RoadSegmentationError,
    RoadSegmentationResult,
    largest_connected_component,
    segment_road,
)
from .ultralytics_adapter import UltralyticsRoadPredictor

__all__ = [
    "RoadSegmentationConfig",
    "RoadSegmentationError",
    "RoadSegmentationResult",
    "largest_connected_component",
    "segment_road",
    "UltralyticsRoadPredictor",
]
