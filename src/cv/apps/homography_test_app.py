from __future__ import annotations

import json
from pathlib import Path

import streamlit as st

from cv.homography import (
    CaptureMetadata,
    HomographyError,
    estimate_homography,
    estimate_test_corner_homography,
    find_image_files,
    find_json_files,
    load_calibration,
    load_layout,
    save_json,
)
from cv.paths import (
    CALIBRATION_ARTIFACT_DIR,
    DEFAULT_HOMOGRAPHY_LAYOUT,
    HOMOGRAPHY_IMAGE_DIR,
    HOMOGRAPHY_LAYOUT_DIR,
    HOMOGRAPHY_OUTPUT_DIR,
)

CALIBRATION_DIRS = (CALIBRATION_ARTIFACT_DIR,)
LAYOUT_DIR = HOMOGRAPHY_LAYOUT_DIR
IMAGE_DIR = HOMOGRAPHY_IMAGE_DIR
DEFAULT_LAYOUT = DEFAULT_HOMOGRAPHY_LAYOUT


def show_timing(timing: dict[str, object] | None, title: str) -> None:
    if not timing:
        return
    with st.expander(title, expanded=True):
        st.metric("전체 실제 경과 시간", f"{float(timing['total_s']):.3f}초")
        st.dataframe(timing["stages"], use_container_width=True, hide_index=True)


st.set_page_config(page_title="TEST 호모그래피", page_icon="🧪", layout="wide")
st.title("TEST 호모그래피")
st.error("테스트 전용입니다. 여기서 생성한 H와 거리·폭은 실제 결과로 사용하지 마세요.")

calibration_files = find_json_files(*CALIBRATION_DIRS)
calibration_options: list[Path | None] = [None, *calibration_files]
calibration_path = st.selectbox(
    "캘리브레이션 JSON (선택 사항)",
    calibration_options,
    format_func=lambda path: "사용 안 함" if path is None else path.name,
)

image_files = find_image_files(IMAGE_DIR)
image_mode = st.radio("테스트 사진", ["입력 폴더 자동 검색", "파일 업로드"], horizontal=True)
image_path = None
image_upload = None
if image_mode == "입력 폴더 자동 검색":
    if image_files:
        image_path = st.selectbox("사진 파일", image_files, format_func=lambda path: path.name)
    else:
        st.warning(f"사진을 넣어주세요: {IMAGE_DIR}")
else:
    image_upload = st.file_uploader(
        "테스트 사진",
        type=["jpg", "jpeg", "png", "bmp", "tif", "tiff", "webp"],
    )

skip_aruco = st.checkbox("ArUco 마커 검출 스킵", value=True)
layout_path = None
width_m = 4.0
length_m = 10.0
if skip_aruco:
    st.info("사진 안쪽 네 모서리를 가상 평면에 자동 대응합니다. 실측 기준점은 사용하지 않습니다.")
    size_columns = st.columns(2)
    width_m = size_columns[0].number_input("가상 폭 (m)", min_value=0.1, value=4.0, step=0.5)
    length_m = size_columns[1].number_input("가상 길이 (m)", min_value=0.1, value=10.0, step=0.5)
else:
    layout_files = find_json_files(LAYOUT_DIR)
    layout_options = [*layout_files]
    if DEFAULT_LAYOUT not in layout_options:
        layout_options.append(DEFAULT_LAYOUT)
    layout_path = st.selectbox("마커 레이아웃", layout_options, format_func=lambda path: path.name)

if st.button("TEST H 생성", type="primary", use_container_width=True):
    try:
        capture = CaptureMetadata.test_fixture("test-ui-session")
        calibration = None if calibration_path is None else load_calibration(calibration_path.read_bytes())
        if image_mode == "입력 폴더 자동 검색":
            if image_path is None:
                raise HomographyError("inputs/images 폴더에 테스트 사진을 넣으세요.")
            image_bytes = image_path.read_bytes()
        else:
            if image_upload is None:
                raise HomographyError("테스트 사진을 업로드하세요.")
            image_bytes = image_upload.getvalue()

        if skip_aruco:
            run = estimate_test_corner_homography(
                image_bytes,
                calibration,
                width_m=float(width_m),
                length_m=float(length_m),
                capture=capture,
            )
        else:
            if layout_path is None:
                raise HomographyError("마커 레이아웃 JSON이 필요합니다.")
            layout = load_layout(layout_path.read_bytes())
            run = estimate_homography(
                image_bytes,
                layout,
                calibration,
                capture=capture,
                test_only=True,
            )
        if not str(run.payload["h_id"]).startswith("test-"):
            raise HomographyError("TEST 출력 h_id에 test- 접두어가 없습니다.")
        st.session_state["test_homography_run"] = run
        st.session_state.pop("test_homography_failure", None)
        st.session_state.pop("test_homography_failure_timing", None)
    except (HomographyError, OSError, ValueError) as exc:
        st.session_state.pop("test_homography_run", None)
        st.session_state["test_homography_failure"] = str(exc)
        st.session_state["test_homography_failure_timing"] = getattr(exc, "timing", None)

failure = st.session_state.get("test_homography_failure")
if failure:
    st.error(f"FAILED — {failure}")
    show_timing(
        st.session_state.get("test_homography_failure_timing"),
        "실패 시점까지의 실행 시간",
    )

run = st.session_state.get("test_homography_run")
if run is not None:
    payload = run.payload
    st.subheader("TEST 결과")
    metrics = st.columns(3)
    metrics[0].metric("h_id", payload["h_id"])
    metrics[1].metric("방식", payload.get("method", "test_aruco"))
    metrics[2].metric("처리 시간", f"{payload['timing']['total_s']:.3f}초")
    show_timing(payload.get("timing"), "TEST H 생성 단계별 실행 시간")

    image_columns = st.columns(2)
    image_columns[0].image(run.preview_jpeg, caption="TEST 입력 대응점")
    image_columns[1].image(run.bev_jpeg, caption="TEST BEV")

    with st.expander("TEST H 행렬"):
        st.code(json.dumps(payload["h_matrix"], indent=2))
    json_bytes = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    output_name = f"{payload['h_id']}.json"
    actions = st.columns(2)
    actions[0].download_button(
        "TEST H JSON 다운로드",
        data=json_bytes,
        file_name=output_name,
        mime="application/json",
        use_container_width=True,
    )
    if actions[1].button("TEST outputs에 저장", use_container_width=True):
        output_path = HOMOGRAPHY_OUTPUT_DIR / output_name
        save_json(payload, output_path)
        st.success(f"저장 완료: {output_path}")
