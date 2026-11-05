"""Run the existing SegFormer and automatic ROI width pipeline for one saved photo.

This adapter takes the photo bytes and GIS reference width supplied by the feature
API. It does not read a 3D experiment manifest or decide vehicle passability.
The optional AI image contains the tools and model; the plain API image can still
import this module without loading either one.
"""
from __future__ import annotations

import hashlib
import importlib
import inspect
import json
import os
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Literal


def _resolve_tools_dir() -> Path:
    """Find sibling workers in both the editable tree and the installed AI image."""
    candidates = []
    health_check = os.environ.get("FIRELANE_MODEL_HEALTH_CHECK")
    if health_check:
        configured = Path(health_check)
        if configured.is_absolute():
            candidates.append(configured.parent)
    candidates.extend((Path(__file__).resolve().parents[2] / "tools", Path.cwd() / "tools"))
    required = ("serve.py", "segment_photo.py", "road_width_service.py",
                "estimate_photo_width.mjs")
    for candidate in candidates:
        if all((candidate / name).is_file() for name in required):
            return candidate.resolve()
    return candidates[0]


TOOLS_DIR = _resolve_tools_dir()
WIDTH_TOOL = TOOLS_DIR / "estimate_photo_width.mjs"
SEGMENTATION_TIMEOUT_SECONDS = 75
WIDTH_TIMEOUT_SECONDS = 20

# 사진마다 Python·torch를 새로 띄우지 않도록 모델 폴더마다 SegFormer 서비스 하나를 계속 쓴다(DECISIONS §404).
_SEGMENTATION_SERVICES: dict = {}
_SEGMENTATION_LOCK = threading.Lock()


@dataclass(frozen=True)
class WidthEstimate:
    status: Literal["estimated", "unavailable"]
    width_m: float | None
    ratio: float | None
    reason: str
    # The checked firelane.segmentation-preview.v1 record the width came from (DECISIONS §382).
    preview: dict | None = None
    # The checked firelane.photo-width.v2 record (ROI·scan·bottleneck) behind width_m (§395).
    measurement: dict | None = None
    # The DaCUP firelane.obstacle-mask.v1 record removed from the corridor; None without DaCUP (§396).
    obstacles: dict | None = None


class AnalysisRuntimeError(RuntimeError):
    """A fixed, client safe execution reason; never include a photo or model path."""

    def __init__(self, reason_code: Literal["dependency_unavailable", "internal_error"]):
        super().__init__(reason_code)
        self.reason_code = reason_code


def _load_pipeline():
    """Load tools lazily so the ordinary API image remains importable."""
    if not WIDTH_TOOL.is_file():
        raise AnalysisRuntimeError("dependency_unavailable")
    tools_path = str(TOOLS_DIR)
    if tools_path not in sys.path:
        sys.path.insert(0, tools_path)
    try:
        segment_photo = importlib.import_module("segment_photo")
        road_width_service = importlib.import_module("road_width_service")
        serve = importlib.import_module("serve")
    except Exception:
        raise AnalysisRuntimeError("dependency_unavailable") from None
    return segment_photo, road_width_service, serve


def _dacup_ready(dacup_photo) -> bool:
    """DaCUP code, both pinned weights and its Python must exist before any model runs."""
    root = dacup_photo.runtime_root()
    python = Path(os.environ.get("FIRE_LANE_DACUP_PYTHON", root / ".venv/Scripts/python.exe"))
    return python.is_file() and all(size is not None for _path, _mtime, size in dacup_photo.signature())


def _shared_segmentation_service(serve, model_dir: Path | None):
    """Return this model folder's open service, creating it on first use."""
    with _SEGMENTATION_LOCK:
        service = _SEGMENTATION_SERVICES.get(model_dir)
        if service is None:
            service = serve.LocalSegmentationService(model_dir=model_dir)
            _SEGMENTATION_SERVICES[model_dir] = service
        return service


def _retire_segmentation_service(model_dir: Path | None, service, reason: str) -> None:
    """Drop a service that cannot be trusted so the next photo starts a fresh one."""
    from firelane_api import audit  # 독립 실행 검사에서도 이 모듈만 import되게 실패할 때만 읽는다

    with _SEGMENTATION_LOCK:
        if _SEGMENTATION_SERVICES.get(model_dir) is service:
            del _SEGMENTATION_SERVICES[model_dir]
    try:
        service.close()
    except Exception:
        # 작업은 원래 실패 사유로 끝낸다. 정리하지 못한 사실은 감사 사건으로 남긴다.
        audit.emit("segmentation_worker", outcome="cleanup_failed", reason=reason)
        return
    audit.emit("segmentation_worker", outcome="retired", reason=reason)


def analyze_photo(
    data: bytes, reference_width_m: float | None, *, model_dir: Path | None = None,
    with_obstacles: bool = False,
) -> WidthEstimate:
    """Return an estimated ROI width or a genuine width-unavailable result.

    A segmentation or Node failure raises AnalysisRuntimeError instead of being
    mistaken for an ROI measurement failure. One SegFormer worker per model folder
    stays open between photos so a job does not start Python and torch again (§404).
    It is replaced only when it is closed or not ready, returns evidence for another
    photo, or fails unexpectedly; a width or DaCUP failure leaves it open.
    with_obstacles (the SegFormer + DaCUP config, DECISIONS §396) also runs the existing
    DaCUP adapter and hands its mask to the same width tool, as the local demo does.
    A missing DaCUP runtime is dependency_unavailable; it never falls back to SegFormer only.
    """
    segment_photo, road_width_service, serve = _load_pipeline()
    if not isinstance(data, bytes) or not 0 < len(data) <= segment_photo.MAX_PHOTO_BYTES:
        raise AnalysisRuntimeError("internal_error")
    if reference_width_m is not None and not road_width_service.positive_number(reference_width_m):
        return WidthEstimate("unavailable", None, None, "invalid_reference_width")
    dacup_photo = importlib.import_module("dacup_photo") if with_obstacles else None
    if dacup_photo is not None and not _dacup_ready(dacup_photo):
        raise AnalysisRuntimeError("dependency_unavailable")

    try:
        service = _shared_segmentation_service(serve, model_dir)
    except Exception:
        raise AnalysisRuntimeError("dependency_unavailable") from None
    try:
        # dev의 tools/serve.py(진욱 공동 소유)에는 analyze의 timeout 인자가 없다. 그 인자는 가연의
        # 후속 PR로 들어오고, 그 전에는 serve의 기본 한도(WORKER_TIMEOUT_SECONDS)로 묶인다.
        if "timeout" in inspect.signature(service.analyze).parameters:
            preview = service.analyze(data, timeout=SEGMENTATION_TIMEOUT_SECONDS)
        else:
            preview = service.analyze(data)
        if preview.get("source", {}).get("sha256") != hashlib.sha256(data).hexdigest():
            raise ValueError("segmentation evidence belongs to another photo")
    except serve.LocalAnalysisError as exc:
        # 시간 초과·응답 오류는 작업자가 이미 그 프로세스를 버렸고, 사진 형식 오류 뒤에는 프로세스가 정상이다.
        # 503(서비스가 닫혔거나 실행 준비 확인 실패)만 서비스를 바꿔 다음 사진이 새로 시작하게 한다.
        if exc.status == 503:
            _retire_segmentation_service(model_dir, service, "not_ready")
            raise AnalysisRuntimeError("dependency_unavailable") from None
        raise AnalysisRuntimeError("internal_error") from None
    except Exception:
        # 다른 사진의 근거나 예상 밖 오류 뒤에는 작업자 상태를 믿을 수 없다.
        _retire_segmentation_service(model_dir, service, "unexpected_failure")
        raise AnalysisRuntimeError("internal_error") from None
    try:
        payload = {"preview": preview, "reference_width_m": reference_width_m}
        if dacup_photo is not None:
            payload["obstacles"] = dacup_photo.analyze(data, preview, serve.run_worker)
        request = json.dumps(payload, ensure_ascii=True, allow_nan=False).encode("utf-8")
        code, encoded = serve.run_worker(
            [os.environ.get("FIRE_LANE_NODE", "node"), str(WIDTH_TOOL)],
            request, timeout=WIDTH_TIMEOUT_SECONDS, max_output=65536,
        )
        if code:
            raise AnalysisRuntimeError("internal_error")
        result = json.loads(encoded)
        road_width_service.validate_minimum_result(result, preview, reference_width_m)
        estimate = WidthEstimate(
            result["status"], result["width_m"], result["ratio"], result["reason"], preview,
            result, payload.get("obstacles"),
        )
        json.dumps(estimate.__dict__, allow_nan=False)
        return estimate
    except serve.LocalAnalysisError as exc:
        raise AnalysisRuntimeError(
            "dependency_unavailable" if exc.status == 503 else "internal_error",
        ) from None
    except OSError:
        raise AnalysisRuntimeError("dependency_unavailable") from None
    except AnalysisRuntimeError:
        raise
    except Exception:
        raise AnalysisRuntimeError("internal_error") from None


def compare_frames(reference: bytes, current: bytes) -> dict[str, str]:
    """Compare a camera's last successful photo with the new one (tools/frame_change.py).

    Returns only the action ("reuse" or "measure") and a fixed code. Anything that
    cannot be compared is measured again; it is never treated as "unchanged".
    """
    tools_path = str(TOOLS_DIR)
    if tools_path not in sys.path:
        sys.path.insert(0, tools_path)
    try:
        frame_change = importlib.import_module("frame_change")
    except Exception:
        return {"action": "measure", "code": "comparison_unavailable"}
    try:
        result = frame_change.compare_frames(reference, current)
    except Exception:
        return {"action": "measure", "code": "comparison_failed"}
    if result.get("action") == "reuse" and result.get("status") in {"unchanged", "identical"}:
        return {"action": "reuse", "code": result["code"]}
    return {"action": "measure", "code": str(result.get("code") or "comparison_failed")}
