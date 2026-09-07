"""장애물 탐지 모듈 자리."""
"""마스킹된 기준 원본에서 장애물과 픽셀 접지점을 추출한다."""

from .core import (
    DetectionConfig,
    ObstacleDetection,
    ObstacleDetectionError,
    ObstacleDetectionResult,
    detect_obstacles,
)
from .ultralytics_adapter import UltralyticsObstaclePredictor

__all__ = [
    "DetectionConfig",
    "ObstacleDetection",
    "ObstacleDetectionError",
    "ObstacleDetectionResult",
    "detect_obstacles",
    "UltralyticsObstaclePredictor",
]
