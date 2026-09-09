from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

SOURCE_ROOT = Path(__file__).resolve().parents[3]
if str(SOURCE_ROOT) not in sys.path:
    sys.path.insert(0, str(SOURCE_ROOT))

import cv2
import numpy as np
import streamlit as st

from contracts.vision import ObsSpec  # noqa: E402
from cv.homography import CaptureMetadata, load_calibration, load_layout  # noqa: E402
from cv.input.change_gate import (  # noqa: E402
    ChangeGate,
    FileReferenceStore,
    GateConfig,
)
from cv.paths import CHANGE_GATE_STATE_DIR, MODEL_ROOT  # noqa: E402
from cv.perception.obstacle_detection import UltralyticsObstaclePredictor  # noqa: E402
from cv.perception.road_segmentation import UltralyticsRoadPredictor  # noqa: E402
from cv.pipeline import (  # noqa: E402
    PipelineInput,
    PipelineOptions,
    PipelineResult,
    run_integrated_pipeline,
)
from cv.privacy import PrivacyRegion  # noqa: E402


def _model_files() -> list[Path]:
    if not MODEL_ROOT.exists():
        return []
    suffixes = {".pt", ".onnx"}
    return sorted(path for path in MODEL_ROOT.rglob("*") if path.suffix.lower() in suffixes)


@st.cache_resource(show_spinner=False)
def _load_yolo(path: str):
    from ultralytics import YOLO

    return YOLO(path)


def _privacy_regions(text: str) -> tuple[PrivacyRegion, ...]:
    payload = json.loads(text)
    if not isinstance(payload, list):
        raise ValueError("개인정보 영역 JSON은 배열이어야 합니다.")
    regions: list[PrivacyRegion] = []
    for item in payload:
        if not isinstance(item, dict):
            raise ValueError("각 개인정보 영역은 객체여야 합니다.")
        bbox = tuple(float(value) for value in item["bbox_px"])
        if len(bbox) != 4:
            raise ValueError("bbox_px는 [x1, y1, x2, y2] 형식이어야 합니다.")
        regions.append(
            PrivacyRegion(
                kind=str(item["kind"]),  # type: ignore[arg-type]
                bbox_px=(bbox[0], bbox[1], bbox[2], bbox[3]),
                confidence=(
                    None if item.get("confidence") is None else float(item["confidence"])
                ),
            )
        )
    return tuple(regions)


def _decode_masked(data: bytes) -> np.ndarray:
    image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("마스킹 이미지를 표시할 수 없습니다.")
    return image


def _overlay(result: PipelineResult) -> np.ndarray | None:
    data = result.artifacts.masked_image_bytes
    if data is None:
        return None
    image = _decode_masked(data)
    mask = result.artifacts.road_mask
    if mask is not None and mask.shape == image.shape[:2]:
        tint = image.copy()
        tint[mask] = (70, 180, 70)
        image = cv2.addWeighted(image, 0.68, tint, 0.32, 0.0)
    for points, color in (
        (result.artifacts.left_boundary_px, (255, 220, 40)),
        (result.artifacts.right_boundary_px, (40, 220, 255)),
    ):
        if len(points) >= 2:
            polyline = np.asarray(points, dtype=np.int32).reshape(-1, 1, 2)
            cv2.polylines(image, [polyline], False, color, 3, cv2.LINE_AA)
    for item in result.artifacts.objects:
        x1, y1, x2, y2 = (int(round(value)) for value in item["bbox_px"])
        cv2.rectangle(image, (x1, y1), (x2, y2), (40, 40, 240), 3)
        contact = item["ground_contact_px"]
        left = tuple(int(round(value)) for value in contact["left"])
        right = tuple(int(round(value)) for value in contact["right"])
        cv2.line(image, left, right, (0, 150, 255), 5, cv2.LINE_AA)
        cv2.putText(
            image,
            str(item["object_type"]),
            (x1, max(20, y1 - 8)),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.6,
            (40, 40, 240),
            2,
            cv2.LINE_AA,
        )
    return cv2.cvtColor(image, cv2.COLOR_BGR2RGB)


def _safe_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2)


st.set_page_config(page_title="FireLane CV 통합", page_icon="🚒", layout="wide")
st.title("FireLane CV 통합 실행")
st.caption("마스킹 → 변화 게이트 → H → 도로·장애물 → 지면 좌표 → 유효 폭 → GIS 계약")
st.warning(
    "현재 개인정보 영역은 외부 자동 검출기 대신 JSON으로 입력합니다. "
    "얼굴·번호판이 있는데 영역을 입력하지 않은 사진은 실행하지 마세요."
)

with st.sidebar:
    st.header("실행 설정")
    gate_enabled = st.checkbox("변화 게이트 사용", value=True)
    observe_only = st.checkbox(
        "게이트 관찰 모드",
        value=True,
        help="켜면 skip 후보가 나와도 실제 CV는 계속 실행합니다.",
        disabled=not gate_enabled,
    )
    force_minutes = st.number_input("주기적 전체 CV(분)", 1, 1440, 30)
    st.caption(f"모델 폴더: {MODEL_ROOT}")
    st.caption(f"게이트 상태: {CHANGE_GATE_STATE_DIR}")

st.subheader("1. 사진과 개인정보 마스킹")
image_upload = st.file_uploader("도로 사진", type=["jpg", "jpeg", "png"])
privacy_text = st.text_area(
    "얼굴·번호판 영역 JSON",
    value="[]",
    height=120,
    help='예: [{"kind":"license_plate","bbox_px":[100,200,180,235]}]',
)
no_private_info = st.checkbox("이 사진에 식별 가능한 얼굴·번호판이 없음을 확인했습니다.")

st.subheader("2. 관측점과 촬영 세션")
id_columns = st.columns(4)
obs_id = id_columns[0].text_input("관측 ID", value="OBS-001")
seg_uid = id_columns[1].text_input("구간 UID", value="DM-000001-000001-TEST")
camera_id = id_columns[2].text_input("카메라 ID", value="iphone15-main")
lens_id = id_columns[3].text_input("렌즈 ID", value="wide-1x")
capture_columns = st.columns(5)
session_id = capture_columns[0].text_input("촬영 세션 ID", value="SESSION-001")
camera_height = capture_columns[1].number_input("높이(m)", 0.1, 20.0, 1.5, 0.05)
pitch = capture_columns[2].number_input("Pitch(°)", -90.0, 90.0, 0.0, 0.1)
roll = capture_columns[3].number_input("Roll(°)", -180.0, 180.0, 0.0, 0.1)
yaw = capture_columns[4].number_input("Yaw(°)", -180.0, 180.0, 0.0, 0.1)
tripod_locked = st.checkbox("삼각대 고정 확인", value=True)

st.subheader("3. 캘리브레이션과 H")
calibration_upload = st.file_uploader("캘리브레이션 JSON", type=["json"], key="calibration")
h_mode = st.radio("H 준비 방식", ["기존 H JSON", "현재 ArUco 사진에서 생성"], horizontal=True)
h_upload = None
layout_upload = None
if h_mode == "기존 H JSON":
    h_upload = st.file_uploader("H JSON", type=["json"], key="homography")
else:
    layout_upload = st.file_uploader("ArUco 레이아웃 JSON", type=["json"], key="layout")

st.subheader("4. 탐지 모델")
models = _model_files()
if models:
    labels = [str(path.relative_to(MODEL_ROOT)) for path in models]
    model_columns = st.columns(2)
    road_label = model_columns[0].selectbox("도로 세그멘테이션 모델", labels)
    obstacle_label = model_columns[1].selectbox("장애물 모델", labels)
    road_model_path = MODEL_ROOT / road_label
    obstacle_model_path = MODEL_ROOT / obstacle_label
else:
    road_model_path = None
    obstacle_model_path = None
    st.error("CV_Workspace/models에 .pt 또는 .onnx 모델 파일이 없습니다.")

inputs_ready = all(
    (
        image_upload is not None,
        calibration_upload is not None,
        road_model_path is not None,
        obstacle_model_path is not None,
        h_upload is not None if h_mode == "기존 H JSON" else layout_upload is not None,
    )
)

if st.button("전체 CV 실행", type="primary", use_container_width=True, disabled=not inputs_ready):
    try:
        regions = _privacy_regions(privacy_text)
        if not regions and not no_private_info:
            raise ValueError("개인정보 영역을 입력하거나 개인정보가 없음을 확인해야 합니다.")
        assert image_upload is not None
        assert calibration_upload is not None
        assert road_model_path is not None and obstacle_model_path is not None
        calibration = load_calibration(calibration_upload.getvalue())
        capture = CaptureMetadata(
            session_id=session_id,
            camera_height_m=float(camera_height),
            pitch_deg=float(pitch),
            roll_deg=float(roll),
            yaw_deg=float(yaw),
            pose_source="manual",
            input_masked=True,
            tripod_locked=tripod_locked,
        )
        observation = ObsSpec(
            obs_id=obs_id,
            seg_uid=seg_uid,
            bearing_deg=0.0,
            length_m=10.0,
            ref_points=[],
        )
        marker_layout = (
            None if layout_upload is None else load_layout(layout_upload.getvalue())
        )
        pipeline_input = PipelineInput(
            image_bytes=image_upload.getvalue(),
            obs_spec=observation,
            frame_id=f"{obs_id}-{datetime.now().astimezone().timestamp():.0f}",
            camera_id=camera_id,
            lens_id=lens_id,
            capture_mode="photo",
            captured_at=datetime.now().astimezone(),
            capture=capture,
            calibration=calibration,
            road_predictor=UltralyticsRoadPredictor(_load_yolo(str(road_model_path))),
            obstacle_predictor=UltralyticsObstaclePredictor(
                _load_yolo(str(obstacle_model_path))
            ),
            privacy_regions=regions,
            homography_payload=None if h_upload is None else h_upload.getvalue(),
            marker_layout=marker_layout,
        )
        gate = (
            ChangeGate(
                GateConfig(
                    force_full_cv_after=timedelta(minutes=int(force_minutes)),
                    observe_only=observe_only,
                )
            )
            if gate_enabled
            else None
        )
        store = FileReferenceStore(CHANGE_GATE_STATE_DIR) if gate_enabled else None
        with st.spinner("전체 CV 파이프라인 실행 중..."):
            st.session_state["integrated_result"] = run_integrated_pipeline(
                pipeline_input,
                options=PipelineOptions(),
                gate=gate,
                reference_store=store,
            )
    except Exception as exc:
        st.session_state.pop("integrated_result", None)
        st.error(f"입력 준비 실패: {type(exc).__name__}: {exc}")

result: PipelineResult | None = st.session_state.get("integrated_result")
if result is not None:
    st.divider()
    if result.status == "success":
        st.success("전체 CV 실행과 공용 결과 계약 검증이 완료됐습니다.")
    elif result.status == "review":
        st.warning("폭은 계산됐지만 품질 검토가 필요합니다.")
    elif result.status == "skipped":
        st.info("변화 없음이 확인되어 후속 CV를 생략했습니다.")
    else:
        st.error(f"{result.failure_stage} 단계 실패: {result.failure_code}")

    st.subheader("단계별 실행 기록")
    if result.timing is not None:
        st.metric("전체 CV 실행 시간", f"{result.timing.total_s:.3f}초")
    st.dataframe(result.stage_rows(), use_container_width=True, hide_index=True)

    overlay = _overlay(result)
    if overlay is not None:
        st.subheader("검출 결과 오버레이")
        st.image(overlay, use_container_width=True)

    preview_columns = st.columns(2)
    if result.artifacts.homography_preview_jpeg is not None:
        preview_columns[0].image(
            result.artifacts.homography_preview_jpeg,
            caption="ArUco/H 품질",
            use_container_width=True,
        )
    if result.artifacts.bev_jpeg is not None:
        preview_columns[1].image(
            result.artifacts.bev_jpeg,
            caption="지면 평면 확인용 BEV",
            use_container_width=True,
        )

    measurement = result.artifacts.measurement
    if measurement is not None:
        st.subheader("유효 통행 폭")
        metric_columns = st.columns(3)
        metric_columns[0].metric(
            "현재 최소 폭", f"{measurement['minimum_passable_width_m']:.3f} m"
        )
        metric_columns[1].metric(
            "고정 장애물 기준 폭",
            f"{measurement['minimum_passable_width_hard_m']:.3f} m",
        )
        metric_columns[2].metric(
            "최소 폭 위치", f"{measurement['minimum_section_station_m']:.3f} m"
        )
        with st.expander("폭 계산 상세 JSON"):
            st.json(measurement)

    if result.vision_result is not None:
        st.subheader("GIS 전달 계약")
        vision_payload = result.vision_result.model_dump(mode="json")
        st.json(vision_payload)
        st.download_button(
            "VisionResult JSON 다운로드",
            data=_safe_json(vision_payload).encode("utf-8"),
            file_name=f"{result.vision_result.obs_id}-vision-result.json",
            mime="application/json",
        )
