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
import io
import json
import os
import sys
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from contracts.analysis_models import is_b2_preview

# Local Python dependencies imported by the ordinary SegFormer pipeline.
_WORKER_MODULES = ("segment_photo", "dacup_photo", "road_width_service", "photo_api_proxy",
                   "prepare_scene3d", "scene3d_capture", "serve")


def workers_available(tools_dir: Path) -> bool:
    try:
        _load_pipeline(tools_dir)
    except AnalysisRuntimeError:
        return False
    return True


def _worker_files_available(tools_dir: Path) -> bool:
    for name in _WORKER_MODULES:
        expected = tools_dir / f"{name}.py"
        loaded = sys.modules.get(name)
        if not expected.is_file() or (loaded and Path(loaded.__file__).resolve() != expected):
            return False
    return (tools_dir / "estimate_photo_width.mjs").is_file()


def resolve_tools_dir(health_check: str | Path | None = None, *, required_file: str = "estimate_photo_width.mjs") -> Path:
    """Find sibling workers in both the editable tree and the installed AI image."""
    if health_check is None:
        health_check = os.environ.get("FIRELANE_MODEL_HEALTH_CHECK")
    if health_check:
        return Path(health_check).resolve().parent
    candidates = (Path(__file__).resolve().parents[2] / "tools", Path.cwd() / "tools")
    for candidate in candidates:
        if (candidate / required_file).is_file():
            return candidate.resolve()
    return candidates[0]


SEGMENTATION_TIMEOUT_SECONDS = 75
WIDTH_TIMEOUT_SECONDS = 20

# 사진마다 Python·torch를 새로 띄우지 않도록 모델 폴더마다 SegFormer 서비스 하나를 계속 쓴다(DECISIONS §409).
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


def _prefer_worker_directory(tools_dir: Path) -> None:
    path = str(tools_dir)
    if sys.path[:1] != [path]:
        sys.path[:] = [path, *(item for item in sys.path if item != path)]


def _load_pipeline(tools_dir: Path | None = None):
    """Load tools lazily so the ordinary API image remains importable."""
    tools_dir = tools_dir or resolve_tools_dir()
    if not _worker_files_available(tools_dir):
        raise AnalysisRuntimeError("dependency_unavailable")
    _prefer_worker_directory(tools_dir)
    try:
        segment_photo = importlib.import_module("segment_photo")
        road_width_service = importlib.import_module("road_width_service")
        serve = importlib.import_module("serve")
    except Exception:
        raise AnalysisRuntimeError("dependency_unavailable") from None
    if not _worker_files_available(tools_dir):
        raise AnalysisRuntimeError("dependency_unavailable")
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
    with_obstacles: bool = False, tools_dir: Path | None = None,
) -> WidthEstimate:
    """Return an estimated ROI width or a genuine width-unavailable result.

    A segmentation or Node failure raises AnalysisRuntimeError instead of being
    mistaken for an ROI measurement failure. One SegFormer worker per model folder
    stays open between photos so a job does not start Python and torch again (§409).
    It is replaced only when it is closed or not ready, returns evidence for another
    photo, or fails unexpectedly; a width or DaCUP failure leaves it open.
    with_obstacles (the SegFormer + DaCUP config, DECISIONS §396) also runs the existing
    DaCUP adapter and hands its mask to the same width tool, as the local demo does.
    A missing DaCUP runtime is dependency_unavailable; it never falls back to SegFormer only.
    This is the one-photo form of analyze_photos.
    """
    outcome = analyze_photos([(data, reference_width_m, with_obstacles)],
                             model_dir=model_dir, tools_dir=tools_dir)[0]
    if isinstance(outcome, AnalysisRuntimeError):
        raise outcome
    return outcome


def analyze_photos(
    items: Sequence[tuple[bytes, float | None, bool]], *, model_dir: Path | None = None,
    tools_dir: Path | None = None,
) -> list[WidthEstimate | AnalysisRuntimeError]:
    """Analyze several stored photos, segmenting them in one worker exchange when possible.

    묶음 분석(#418). items holds (photo bytes, GIS reference width, with_obstacles) per
    photo. The result keeps the same positions: each is that photo's WidthEstimate or the
    AnalysisRuntimeError the one-photo form would have raised, so one bad photo never fails
    the others. Only failures that leave no usable worker for anyone (tools missing, the
    service cannot be created) raise for the whole call. A worker the batch shows to be
    untrustworthy (closed or not ready, another model, evidence for another photo, an
    unexpected error) is retired once and every photo still waiting on it gets that error.
    Width measurement and DaCUP stay per photo. Without service.analyze_many the photos go
    to the worker one by one, so this runs before the worker learns to take several.
    """
    tools_dir = tools_dir or resolve_tools_dir()
    segment_photo, road_width_service, serve = _load_pipeline(tools_dir)
    outcomes: list = [None] * len(items)
    pending: list[int] = []
    for index, (data, reference_width_m, _with_obstacles) in enumerate(items):
        if not isinstance(data, bytes) or not 0 < len(data) <= segment_photo.MAX_PHOTO_BYTES:
            outcomes[index] = AnalysisRuntimeError("internal_error")
        elif reference_width_m is not None and not road_width_service.positive_number(reference_width_m):
            outcomes[index] = WidthEstimate("unavailable", None, None, "invalid_reference_width")
        else:
            pending.append(index)
    dacup_photo = None
    if any(items[index][2] for index in pending):
        dacup_photo = importlib.import_module("dacup_photo")
        if not _dacup_ready(dacup_photo):
            # DaCUP 설정 사진만 실패한다. 같은 묶음의 SegFormer 설정 사진은 그대로 분석한다.
            for index in [index for index in pending if items[index][2]]:
                outcomes[index] = AnalysisRuntimeError("dependency_unavailable")
                pending.remove(index)
            dacup_photo = None
    if not pending:
        return outcomes

    try:
        service = _shared_segmentation_service(serve, model_dir)
    except Exception:
        raise AnalysisRuntimeError("dependency_unavailable") from None
    previews = _segment_photos(serve, service, model_dir, [items[index][0] for index in pending])
    for index, preview in zip(pending, previews, strict=True):
        if isinstance(preview, AnalysisRuntimeError):
            outcomes[index] = preview
            continue
        data, reference_width_m, with_obstacles = items[index]
        outcomes[index] = _measure_width(
            serve, road_width_service, tools_dir, data, reference_width_m, preview,
            dacup_photo if with_obstacles else None,
        )
    return outcomes


def _call_segmentation(method, argument):
    # dev의 tools/serve.py(진욱 공동 소유)에는 analyze의 timeout 인자가 없다. 그 인자는 가연의
    # 후속 PR로 들어오고, 그 전에는 serve의 기본 한도(WORKER_TIMEOUT_SECONDS)로 묶인다.
    if "timeout" in inspect.signature(method).parameters:
        return method(argument, timeout=SEGMENTATION_TIMEOUT_SECONDS)
    return method(argument)


def _segment_photos(serve, service, model_dir, photos: list[bytes]) -> list:
    """Return each photo's segmentation record or the AnalysisRuntimeError it causes.

    With service.analyze_many the photos go to the worker in one exchange; the reply is a
    list of the same length holding a record or a LocalAnalysisError per photo. Without it
    the photos go one by one. Either way a reply that makes the worker untrustworthy
    retires the service once, and the photos after it are neither sent to nor trusted from it.
    """
    many = getattr(service, "analyze_many", None)
    replies: list | None = None
    if many is not None:
        try:
            replies = list(_call_segmentation(many, list(photos)))
            if len(replies) != len(photos):
                raise ValueError("worker answered a different number of photos")
        except serve.LocalAnalysisError as exc:
            # 교환 전체의 503·시간 초과·응답 오류는 사진마다 같은 오류가 온 것과 같다.
            replies = [exc] * len(photos)
        except Exception:
            _retire_segmentation_service(model_dir, service, "unexpected_failure")
            return [AnalysisRuntimeError("internal_error") for _photo in photos]
    outcomes: list = []
    for position, data in enumerate(photos):
        if replies is not None:
            reply = replies[position]
        else:
            try:
                reply = _call_segmentation(service.analyze, data)
            except Exception as exc:
                reply = exc
        outcome, retired = _classify_segmentation(serve, service, model_dir, data, reply)
        outcomes.append(outcome)
        if retired:
            # 버린 작업자의 나머지 답은 믿지 않고, 아직 보내지 않은 사진은 보내지 않는다.
            outcomes.extend(AnalysisRuntimeError(outcome.reason_code) for _rest in photos[position + 1:])
            break
    return outcomes


def _classify_segmentation(serve, service, model_dir, data: bytes, reply) -> tuple:
    """Map one worker reply to a record or error; True when the service was retired for it."""
    if isinstance(reply, serve.LocalAnalysisError):
        # 시간 초과·응답 오류는 작업자가 이미 그 프로세스를 버렸고, 사진 형식 오류 뒤에는 프로세스가 정상이다.
        # 503(서비스가 닫혔거나 실행 준비 확인 실패)만 서비스를 바꿔 다음 사진이 새로 시작하게 한다.
        if reply.status == 503:
            _retire_segmentation_service(model_dir, service, "not_ready")
            return AnalysisRuntimeError("dependency_unavailable"), True
        return AnalysisRuntimeError("internal_error"), False
    if isinstance(reply, BaseException):
        # 다른 사진의 근거나 예상 밖 오류 뒤에는 작업자 상태를 믿을 수 없다.
        _retire_segmentation_service(model_dir, service, "unexpected_failure")
        return AnalysisRuntimeError("internal_error"), True
    if not is_b2_preview(reply):
        # 다른 모델(B0 등)의 근거는 설치 문제라 같은 작업자로 다시 시도해도 같다(dev PR #405).
        _retire_segmentation_service(model_dir, service, "stale_worker")
        return AnalysisRuntimeError("dependency_unavailable"), True
    source = reply.get("source")
    if not isinstance(source, dict) or source.get("sha256") != hashlib.sha256(data).hexdigest():
        _retire_segmentation_service(model_dir, service, "unexpected_failure")
        return AnalysisRuntimeError("internal_error"), True
    return reply, False


def _measure_width(serve, road_width_service, tools_dir: Path, data: bytes,
                   reference_width_m: float | None, preview: dict, dacup_photo):
    """Run DaCUP (when asked) and the Node width tool for one segmented photo."""
    try:
        payload = {"preview": preview, "reference_width_m": reference_width_m}
        if dacup_photo is not None:
            payload["obstacles"] = dacup_photo.analyze(data, preview, serve.run_worker)
        request = json.dumps(payload, ensure_ascii=True, allow_nan=False).encode("utf-8")
        code, encoded = serve.run_worker(
            [os.environ.get("FIRE_LANE_NODE", "node"), str(tools_dir / "estimate_photo_width.mjs")],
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
        return AnalysisRuntimeError("dependency_unavailable" if exc.status == 503 else "internal_error")
    except OSError:
        return AnalysisRuntimeError("dependency_unavailable")
    except AnalysisRuntimeError as exc:
        return exc
    except Exception:
        return AnalysisRuntimeError("internal_error")



def compare_frames(reference: bytes, current: bytes, *, tools_dir: Path | None = None,
                   max_work_pixels: int | None = None) -> dict[str, str]:
    """Compare a camera's last successful photo with the new one (tools/frame_change.py).

    Returns only the action ("reuse" or "measure") and a fixed code. Anything that
    cannot be compared is measured again; it is never treated as "unchanged".
    """
    return _compare_frames(reference, current, tools_dir, max_work_pixels, None)


def compare_bottleneck_frames(reference: bytes, current: bytes, measurement: dict | None, preview: dict | None,
                              *, tools_dir: Path | None = None, max_work_pixels: int | None = None) -> dict[str, str]:
    """Compare the previous measured obstructions at the corridor edges, in that photo's coordinates."""
    if not isinstance(measurement, dict) or not is_b2_preview(preview):
        return {"action": "measure", "code": "no_comparable_roi"}
    return _compare_frames(reference, current, tools_dir, max_work_pixels, (measurement, preview))


def _compare_frames(reference, current, tools_dir, max_work_pixels, bottleneck_evidence):
    tools_dir = tools_dir or resolve_tools_dir(required_file="frame_change.py")
    _prefer_worker_directory(tools_dir)
    try:
        frame_change = importlib.import_module("frame_change")
        if Path(frame_change.__file__).resolve() != tools_dir / "frame_change.py":
            return {"action": "measure", "code": "comparison_unavailable"}
    except Exception:
        return {"action": "measure", "code": "comparison_unavailable"}
    try:
        if max_work_pixels is not None:
            from PIL import Image

            # 비교기는 폭을 고정해 가늘고 긴 사진을 크게 확대할 수 있다. API의 픽셀 상한을
            # 확대 후 크기에도 적용한다. EXIF 5~8은 비교기가 회전한 뒤의 크기를 사용한다.
            work_width = frame_change.DEFAULT_CONFIG.work_width
            for data in (reference, current):
                with Image.open(io.BytesIO(data)) as image:
                    width, height = image.size
                    if image.getexif().get(274, 1) in (5, 6, 7, 8):
                        width, height = height, width
                    if work_width * max(1, round(height * work_width / width)) > max_work_pixels:
                        return {"action": "measure", "code": "comparison_unavailable"}
        if bottleneck_evidence is None:
            result = frame_change.compare_frames(reference, current)
        else:
            result = frame_change.compare_bottleneck(reference, current, *bottleneck_evidence)
    except Exception:
        return {"action": "measure", "code": "comparison_failed"}
    if result.get("action") == "reuse" and result.get("status") in {"unchanged", "identical"}:
        return {"action": "reuse", "code": result["code"]}
    return {"action": "measure", "code": str(result.get("code") or "comparison_failed")}
