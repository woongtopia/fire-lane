"""Ground-coordinate passage-width calculation for the FireLane project."""

from .core import judge_width
from .models import (
    DetectedObstacle,
    JudgmentConfig,
    WidthJudgmentError,
    WidthJudgmentInput,
)

__all__ = [
    "DetectedObstacle",
    "JudgmentConfig",
    "WidthJudgmentError",
    "WidthJudgmentInput",
    "judge_width",
]
