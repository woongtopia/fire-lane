from __future__ import annotations

import hashlib
import json
import logging
from io import BytesIO
from pathlib import Path
from typing import Any

import numpy as np
import streamlit as st
from PIL import Image, ImageDraw, ImageOps

from cv.paths import MODEL_ROOT
from cv.perception.boundary_extraction import (
    BoundaryExtractionConfig,
    BoundaryExtractionError,
    extract_road_boundaries,
)
from cv.perception.obstacle_detection import (
    DetectionConfig,
    ObstacleDetectionError,
    UltralyticsObstaclePredictor,
    detect_obstacles,
)
from cv.perception.road_segmentation import (
    RoadSegmentationConfig,
    RoadSegmentationError,
    UltralyticsRoadPredictor,
    segment_road,
)
from cv.timing import StageTiming, TimingReport, elapsed_ms, monotonic_ns

ROAD_MODEL_DIR = MODEL_ROOT / "perception" / "road_segmentation"
OBSTACLE_MODEL_DIR = MODEL_ROOT / "perception" / "obstacle_detection"
MODEL_SUFFIXES = {".pt", ".onnx", ".engine", ".torchscript"}
LOGGER = logging.getLogger(__name__)


def _model_files(root: Path) -> list[Path]:
    if not root.exists():
        return []
    return sorted(
        path
        for path in root.rglob("*")
        if path.is_file() and path.suffix.lower() in MODEL_SUFFIXES
    )


def _decode_image(data: bytes) -> np.ndarray:
    if not data:
        raise ValueError("업로드한 이미지가 비어 있습니다.")
    with Image.open(BytesIO(data)) as opened:
        image = ImageOps.exif_transpose(opened).convert("RGB")
        return np.asarray(image).copy()


def _mask_rle(mask: np.ndarray) -> dict[str, Any]:
    """큰 road_mask를 JSON에서 보존할 수 있도록 행 우선 RLE로 변환한다."""

    flat = np.asarray(mask, dtype=np.uint8).reshape(-1)
    counts: list[int] = []
    current = 0
    run_length = 0
    for value in flat:
        bit = int(value)
        if bit == current:
            run_length += 1
        else:
            counts.append(run_length)
            current = bit
            run_length = 1
    counts.append(run_length)
    return {
        "encoding": "row_major_rle_starting_with_zero",
        "shape": list(mask.shape),
        "counts": counts,
    }


def _segmentation_json(result: Any) -> dict[str, Any]:
    payload = result.to_dict()
    payload["road_mask"] = _mask_rle(payload["road_mask"])
    return payload


def _json_bytes(payload: dict[str, Any]) -> bytes:
    return json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")


def _duration_ms(started_ns: int) -> float:
    return elapsed_ms(started_ns)


def _timing_payload(total_ms: float, stages: list[dict[str, Any]]) -> dict[str, Any]:
    stage_objects = tuple(
        StageTiming(
            name=str(stage["name"]),
            category=stage["category"],
            status=stage["status"],
            duration_ms=(
                float(stage["duration_ms"])
                if "duration_ms" in stage
                else float(stage["duration_s"]) * 1000.0
            ),
        )
        for stage in stages
    )
    return TimingReport(total_ms=max(0.0, total_ms), stages=stage_objects).to_dict()


def _with_initialization_timing(
    payload: dict[str, Any],
    *,
    stage_name: str,
    duration_ms: float,
) -> dict[str, Any]:
    result = dict(payload)
    timing = dict(result["timing"])
    initialization = {
        "name": stage_name,
        "category": "model_initialization",
        "status": "success",
        "duration_ms": duration_ms,
    }
    result["timing"] = _timing_payload(
        duration_ms + float(timing["total_s"]) * 1000.0,
        [initialization, *timing["stages"]],
    )
    return result


def _overlay(
    image: np.ndarray,
    road_mask: np.ndarray,
    boundaries: Any,
    obstacles: Any,
) -> Image.Image:
    base = Image.fromarray(image, mode="RGB").convert("RGBA")
    road_layer = Image.new("RGBA", base.size, (30, 180, 80, 0))
    road_layer.putalpha(Image.fromarray((road_mask.astype(np.uint8) * 72), mode="L"))
    composed = Image.alpha_composite(base, road_layer)
    draw = ImageDraw.Draw(composed)

    if len(boundaries.left_boundary_px) >= 2:
        draw.line(boundaries.left_boundary_px, fill=(0, 220, 255, 255), width=4)
    if len(boundaries.right_boundary_px) >= 2:
        draw.line(boundaries.right_boundary_px, fill=(255, 220, 0, 255), width=4)

    for obstacle in obstacles.objects:
        color = {
            "vehicle": (255, 70, 70, 255),
            "hard": (180, 60, 255, 255),
            "soft": (255, 150, 40, 255),
            "other": (255, 255, 255, 255),
        }[obstacle.category]
        draw.rectangle(obstacle.bbox_px, outline=color, width=4)
        left, right = obstacle.ground_contact_px
        draw.line((left, right), fill=color, width=5)
        radius = 5
        for x, y in (left, right):
            draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)
        label = f"{obstacle.object_type} {obstacle.confidence:.2f}"
        draw.text((obstacle.bbox_px[0], max(0.0, obstacle.bbox_px[1] - 14)), label, fill=color)
    return composed.convert("RGB")


@st.cache_resource(show_spinner=False)
def _load_yolo(model_path: str) -> Any:
    try:
        from ultralytics import YOLO
    except ImportError as exc:
        raise RuntimeError(
            "Ultralytics가 설치되지 않았습니다. `uv sync --extra vision`을 실행하세요."
        ) from exc
    return YOLO(model_path)


def _timed_model_load(
    stage_name: str,
    model_path: Path,
    stages: list[dict[str, Any]],
) -> tuple[Any, float]:
    started_ns = monotonic_ns()
    try:
        model = _load_yolo(str(model_path))
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        duration = _duration_ms(started_ns)
        stages.append(
            {
                "name": stage_name,
                "category": "model_initialization",
                "status": status,
                "duration_ms": duration,
            }
        )
        raise
    duration = _duration_ms(started_ns)
    stages.append(
        {
            "name": stage_name,
            "category": "model_initialization",
            "status": "success",
            "duration_ms": duration,
        }
    )
    return model, duration


def _timed_image_decode(data: bytes, stages: list[dict[str, Any]]) -> np.ndarray:
    started_ns = monotonic_ns()
    try:
        image = _decode_image(data)
    except BaseException as exc:
        status = "aborted" if isinstance(exc, (KeyboardInterrupt, SystemExit)) else "failed"
        stages.append(
            {
                "name": "reference_image_decode",
                "category": "file_io",
                "status": status,
                "duration_ms": _duration_ms(started_ns),
            }
        )
        raise
    stages.append(
        {
            "name": "reference_image_decode",
            "category": "file_io",
            "status": "success",
            "duration_ms": _duration_ms(started_ns),
        }
    )
    return image


def _status_message(label: str, result: Any) -> None:
    text = f"{label}: {result.status} / {result.reason_code}"
    if result.status == "ok":
        st.success(text)
    elif result.status == "uncertain":
        st.warning(text)
    else:
        st.error(text)


st.set_page_config(page_title="도로·장애물 탐지", page_icon="🚧", layout="wide")
st.title("도로·장애물 탐지 단독 확인")
st.caption(
    "마스킹된 기준 원본을 입력해 도로 마스크, 좌우 경계, 장애물과 접지점을 "
    "기준 원본 픽셀 좌표로 확인합니다. H 적용과 미터 폭 계산은 하지 않습니다."
)

road_models = _model_files(ROAD_MODEL_DIR)
obstacle_models = _model_files(OBSTACLE_MODEL_DIR)

with st.sidebar:
    st.header("모델 상태")
    if road_models:
        road_model = st.selectbox(
            "도로 세그멘테이션 모델",
            road_models,
            format_func=lambda path: path.name,
        )
    else:
        road_model = None
        st.selectbox("도로 세그멘테이션 모델", ["모델 없음"], disabled=True)
        st.warning("도로 세그멘테이션 모델이 없습니다.")
        st.code(str(ROAD_MODEL_DIR), language=None)

    if obstacle_models:
        obstacle_model = st.selectbox(
            "장애물 탐지 모델",
            obstacle_models,
            format_func=lambda path: path.name,
        )
    else:
        obstacle_model = None
        st.selectbox("장애물 탐지 모델", ["모델 없음"], disabled=True)
        st.warning("장애물 탐지 모델이 없습니다.")
        st.code(str(OBSTACLE_MODEL_DIR), language=None)

    st.info(
        "모델 파일은 Git에 넣지 않습니다. 신뢰할 수 있는 모델만 위 로컬 작업공간에 배치하세요."
    )
    st.header("추론 설정")
    road_threshold = st.slider("도로 마스크 임계값", 0.0, 1.0, 0.5, 0.01)
    road_min_confidence = st.slider("도로 최소 신뢰도", 0.0, 1.0, 0.55, 0.01)
    obstacle_min_confidence = st.slider("장애물 최소 신뢰도", 0.0, 1.0, 0.35, 0.01)
    nms_threshold = st.slider("장애물 NMS IoU", 0.0, 1.0, 0.5, 0.01)
    row_step = st.number_input("경계 표본 행 간격(px)", min_value=1, value=4, step=1)

uploaded = st.file_uploader(
    "마스킹된 기준 원본 사진",
    type=["jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"],
)
masked_confirmed = st.checkbox(
    "얼굴·번호판 마스킹이 완료된 기준 원본임을 확인했습니다.",
    value=False,
)

image_bytes = uploaded.getvalue() if uploaded is not None else b""
signature = (
    hashlib.sha256(image_bytes).hexdigest() if image_bytes else "",
    str(road_model),
    str(obstacle_model),
    road_threshold,
    road_min_confidence,
    obstacle_min_confidence,
    nms_threshold,
    int(row_step),
)
if st.session_state.get("perception_signature") != signature:
    st.session_state.pop("perception_result", None)
    st.session_state.pop("perception_failure_timing", None)

ready = bool(image_bytes and masked_confirmed and road_model and obstacle_model)
if not road_models or not obstacle_models:
    st.warning("필요한 모델 두 개를 모두 배치해야 실행할 수 있습니다. 가짜 추론은 제공하지 않습니다.")
if image_bytes and not masked_confirmed:
    st.warning("비마스킹 원본은 이 화면에서 처리하지 않습니다. 마스킹 완료 여부를 확인하세요.")

if not ready:
    skipped = []
    if not image_bytes or not masked_confirmed:
        skipped.append(
            StageTiming("reference_image_decode", "file_io", "skipped", 0.0)
        )
    if road_model is None:
        skipped.append(
            StageTiming("road_model_initialization", "model_initialization", "skipped", 0.0)
        )
    if obstacle_model is None:
        skipped.append(
            StageTiming(
                "obstacle_model_initialization", "model_initialization", "skipped", 0.0
            )
        )
    if skipped:
        with st.expander("현재 건너뜀 상태"):
            st.json({"timing": TimingReport(total_ms=0.0, stages=tuple(skipped)).to_dict()})

if st.button(
    "도로·장애물 탐지 실행",
    type="primary",
    use_container_width=True,
    disabled=not ready,
):
    run_started_ns = monotonic_ns()
    executed_stages: list[dict[str, Any]] = []
    try:
        image = _timed_image_decode(image_bytes, executed_stages)
        with st.spinner("실제 perception 모듈로 추론·후처리 중..."):
            road_yolo, road_initialization_ms = _timed_model_load(
                "road_model_initialization", road_model, executed_stages
            )
            obstacle_yolo, obstacle_initialization_ms = _timed_model_load(
                "obstacle_model_initialization", obstacle_model, executed_stages
            )
            segmentation = segment_road(
                image,
                UltralyticsRoadPredictor(road_yolo),
                RoadSegmentationConfig(
                    threshold=float(road_threshold),
                    min_confidence=float(road_min_confidence),
                ),
            )
            executed_stages.extend(segmentation.timing.to_dict()["stages"])
            boundaries = extract_road_boundaries(
                segmentation.road_mask,
                BoundaryExtractionConfig(row_step=int(row_step)),
            )
            executed_stages.extend(boundaries.timing.to_dict()["stages"])
            obstacles = detect_obstacles(
                image,
                UltralyticsObstaclePredictor(obstacle_yolo),
                DetectionConfig(
                    min_confidence=float(obstacle_min_confidence),
                    nms_iou_threshold=float(nms_threshold),
                ),
            )
            executed_stages.extend(obstacles.timing.to_dict()["stages"])
        overall_timing = _timing_payload(_duration_ms(run_started_ns), executed_stages)
        st.session_state["perception_result"] = {
            "image": image,
            "segmentation": segmentation,
            "boundaries": boundaries,
            "obstacles": obstacles,
            "road_initialization_ms": road_initialization_ms,
            "obstacle_initialization_ms": obstacle_initialization_ms,
            "timing": overall_timing,
        }
        st.session_state["perception_signature"] = signature
        st.session_state.pop("perception_failure_timing", None)
        LOGGER.info("perception_run_completed timing=%s", overall_timing)
    except (
        BoundaryExtractionError,
        ObstacleDetectionError,
        RoadSegmentationError,
        OSError,
        RuntimeError,
        ValueError,
    ) as exc:
        st.session_state.pop("perception_result", None)
        error_timing = getattr(exc, "timing", None)
        if error_timing is not None:
            executed_stages.extend(error_timing.to_dict()["stages"])
        failure_timing = _timing_payload(_duration_ms(run_started_ns), executed_stages)
        st.session_state["perception_failure_timing"] = failure_timing
        LOGGER.error(
            "perception_run_failed error_type=%s timing=%s",
            type(exc).__name__,
            failure_timing,
        )
        st.error(f"탐지 실행 실패: {exc}")

failure_timing = st.session_state.get("perception_failure_timing")
if failure_timing is not None:
    st.subheader("실패 실행 시간")
    st.metric("실패까지 총 경과 시간", f"{failure_timing['total_s']:.3f}초")
    st.dataframe(failure_timing["stages"], use_container_width=True, hide_index=True)

run = st.session_state.get("perception_result")
if run is not None:
    image = run["image"]
    segmentation = run["segmentation"]
    boundaries = run["boundaries"]
    obstacles = run["obstacles"]
    road_initialization_ms = run["road_initialization_ms"]
    obstacle_initialization_ms = run["obstacle_initialization_ms"]

    st.divider()
    st.subheader("품질 상태")
    _status_message("도로 분할", segmentation)
    _status_message("경계 추출", boundaries)
    _status_message("장애물 탐지", obstacles)
    metrics = st.columns(4)
    metrics[0].metric("도로 신뢰도", f"{segmentation.confidence:.3f}")
    metrics[1].metric("경계 신뢰도", f"{boundaries.confidence:.3f}")
    metrics[2].metric("포함 장애물", len(obstacles.objects))
    metrics[3].metric("제외 후보", len(obstacles.ignored))

    segmentation_payload = _with_initialization_timing(
        _segmentation_json(segmentation),
        stage_name="road_model_initialization",
        duration_ms=road_initialization_ms,
    )
    obstacle_payload = _with_initialization_timing(
        obstacles.to_dict(),
        stage_name="obstacle_model_initialization",
        duration_ms=obstacle_initialization_ms,
    )
    boundary_payload = boundaries.to_dict()
    st.subheader("실행 시간")
    timing_columns = st.columns(4)
    timing_columns[0].metric("전체", f"{run['timing']['total_s']:.3f}초")
    timing_columns[1].metric(
        "도로 분할", f"{segmentation_payload['timing']['total_s']:.3f}초"
    )
    timing_columns[2].metric(
        "장애물 탐지", f"{obstacle_payload['timing']['total_s']:.3f}초"
    )
    timing_columns[3].metric(
        "경계 추출", f"{boundary_payload['timing']['total_s']:.3f}초"
    )
    timing_rows = []
    for feature, payload in (
        ("road_segmentation", segmentation_payload),
        ("obstacle_detection", obstacle_payload),
        ("boundary_extraction", boundary_payload),
    ):
        timing_rows.extend(
            {"feature": feature, **stage} for stage in payload["timing"]["stages"]
        )
    st.dataframe(timing_rows, use_container_width=True, hide_index=True)

    st.subheader("화면 산출물")
    views = st.columns(3)
    views[0].image(image, caption="마스킹된 기준 원본", use_container_width=True)
    views[1].image(
        segmentation.road_mask.astype(np.uint8) * 255,
        caption="도로 마스크(road_mask)",
        clamp=True,
        use_container_width=True,
    )
    views[2].image(
        _overlay(image, segmentation.road_mask, boundaries, obstacles),
        caption="경계·bbox·접지점 오버레이",
        use_container_width=True,
    )
    st.caption("오버레이: 도로=반투명 초록, 왼쪽 경계=청록, 오른쪽 경계=노랑")

    st.subheader("장애물 포함·제외 내역")
    included_rows = [
        {
            "상태": "포함",
            "ID": item.object_id,
            "클래스": item.object_type,
            "분류": item.category,
            "confidence": item.confidence,
            "사유": "최소 confidence 통과",
            "접지점 출처": item.contact_source,
        }
        for item in obstacles.objects
    ]
    excluded_rows = [
        {
            "상태": "제외",
            "ID": "",
            "클래스": item.get("object_type", ""),
            "분류": "",
            "confidence": item.get("confidence"),
            "사유": item.get("reason_code", "unknown"),
            "접지점 출처": "",
        }
        for item in obstacles.ignored
    ]
    rows = included_rows + excluded_rows
    if rows:
        st.dataframe(rows, use_container_width=True, hide_index=True)
    else:
        st.info("포함되거나 confidence 기준으로 제외된 장애물 후보가 없습니다.")

    raw_results = {
        "road_segmentation": segmentation_payload,
        "obstacle_detection": obstacle_payload,
        "boundary_extraction": boundary_payload,
        "timing": run["timing"],
    }
    st.subheader("원시 결과 JSON")
    for label, key, file_name in (
        ("Road segmentation", "road_segmentation", "road_segmentation_result.json"),
        ("Obstacle detection", "obstacle_detection", "obstacle_detection_result.json"),
        ("Boundary extraction", "boundary_extraction", "boundary_extraction_result.json"),
    ):
        with st.expander(label):
            st.json(raw_results[key])
            st.download_button(
                f"{label} JSON 내려받기",
                data=_json_bytes(raw_results[key]),
                file_name=file_name,
                mime="application/json",
                key=f"download_{key}",
            )

    st.download_button(
        "전체 perception 결과 JSON 내려받기",
        data=_json_bytes(raw_results),
        file_name="perception_results.json",
        mime="application/json",
        use_container_width=True,
    )
