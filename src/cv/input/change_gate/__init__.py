"""마스킹된 기준 영상의 변화 여부를 보수적으로 판정한다."""

from .core import ChangeGate
from .models import (
    ComparisonMetrics,
    FrameInput,
    FrameMetadata,
    GateAction,
    GateConfig,
    GateResult,
    PoseStatus,
    ReasonCode,
    ReferenceSnapshot,
)
from .state import (
    FileReferenceStore,
    InMemoryReferenceStore,
    ReferenceStore,
    ReferenceStoreError,
)

__all__ = [
    "ChangeGate",
    "ComparisonMetrics",
    "FileReferenceStore",
    "FrameInput",
    "FrameMetadata",
    "GateAction",
    "GateConfig",
    "GateResult",
    "InMemoryReferenceStore",
    "PoseStatus",
    "ReasonCode",
    "ReferenceSnapshot",
    "ReferenceStore",
    "ReferenceStoreError",
]
