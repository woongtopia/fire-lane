from __future__ import annotations

import json
from pathlib import Path

import streamlit as st

from cv.homography import (
    HomographyError,
    estimate_homography,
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

CALIBRATION_DIR = CALIBRATION_ARTIFACT_DIR
DEFAULT_LAYOUT = DEFAULT_HOMOGRAPHY_LAYOUT
INPUT_CALIBRATION_DIR = CALIBRATION_ARTIFACT_DIR
INPUT_LAYOUT_DIR = HOMOGRAPHY_LAYOUT_DIR
INPUT_IMAGE_DIR = HOMOGRAPHY_IMAGE_DIR


st.set_page_config(page_title="자동 ArUco 호모그래피", page_icon="🗺️", layout="wide")
st.title("자동 ArUco 호모그래피")
st.caption("마커 ID를 실측 지면 좌표와 자동 연결하여 왜곡 보정 좌표 → 지면 좌표 H를 계산합니다.")

with st.sidebar:
    st.header("현장 배치 원칙")
    st.write("- 서로 다른 ID 마커 최소 4개")
    st.write("- 정확도 권장 6개 이상")
    st.write("- 도로 바닥의 넓은 영역에 분산")
    st.write("- 카메라가 움직이면 H 재생성")
    st.info("레이아웃 좌표는 마커 중심점 기준이며 단위는 미터(m)입니다.")

st.subheader("1. 캘리브레이션 JSON")
calibration_files = find_json_files(INPUT_CALIBRATION_DIR, CALIBRATION_DIR)
calibration_mode = st.radio(
    "불러오기 방식",
    ["입력 폴더 자동 검색", "JSON 업로드", "캘리브레이션 없이 기능 테스트"],
    horizontal=True,
)
calibration_upload = None
calibration_path = None
if calibration_mode == "입력 폴더 자동 검색":
    if calibration_files:
        selected_calibration = st.selectbox(
            "캘리브레이션 결과",
            calibration_files,
            format_func=lambda path: path.name,
        )
        calibration_path = selected_calibration
    else:
        st.warning(f"JSON이 없습니다: {INPUT_CALIBRATION_DIR}")
elif calibration_mode == "JSON 업로드":
    calibration_upload = st.file_uploader("캘리브레이션 JSON", type=["json"])
else:
    st.warning("기능 테스트 전용입니다. 실제 거리 측정 결과로 사용하지 마세요.")

st.subheader("2. 마커 지면좌표 레이아웃")
layout_files = find_json_files(INPUT_LAYOUT_DIR)
layout_mode = st.radio(
    "레이아웃 방식",
    ["입력 폴더 자동 검색", "기본 테스트 레이아웃", "JSON 업로드"],
    horizontal=True,
)
layout_upload = None
layout_path = None
if layout_mode == "입력 폴더 자동 검색":
    if layout_files:
        layout_path = st.selectbox(
            "마커 레이아웃",
            layout_files,
            format_func=lambda path: path.name,
        )
    else:
        st.warning(f"레이아웃 JSON이 없습니다: {INPUT_LAYOUT_DIR}")
elif layout_mode == "기본 테스트 레이아웃":
    st.code(str(DEFAULT_LAYOUT), language=None)
    st.warning("기본 레이아웃은 4m × 10m 테스트용입니다. 실제 배치 전에 좌표를 실측해 교체하세요.")
    st.download_button(
        "레이아웃 JSON 내려받기",
        data=DEFAULT_LAYOUT.read_bytes(),
        file_name=DEFAULT_LAYOUT.name,
        mime="application/json",
    )
else:
    layout_upload = st.file_uploader("마커 레이아웃 JSON", type=["json"])

st.subheader("3. ArUco 도로 사진")
image_files = find_image_files(INPUT_IMAGE_DIR)
image_mode = st.radio(
    "이미지 방식",
    ["입력 폴더 자동 검색", "파일 업로드", "로컬 파일"],
    horizontal=True,
)
image_upload = None
image_path_text = ""
image_path = None
if image_mode == "입력 폴더 자동 검색":
    if image_files:
        image_path = st.selectbox(
            "도로 사진",
            image_files,
            format_func=lambda path: path.name,
        )
    else:
        st.warning(f"이미지가 없습니다: {INPUT_IMAGE_DIR}")
elif image_mode == "파일 업로드":
    image_upload = st.file_uploader(
        "ArUco 마커가 보이는 사진",
        type=["jpg", "jpeg", "png", "bmp", "tif", "tiff", "webp"],
    )
else:
    image_path_text = st.text_input("이미지 경로")

with st.expander("고급 설정"):
    ransac_threshold_m = st.number_input(
        "RANSAC 허용 오차 (m)",
        min_value=0.005,
        max_value=0.5,
        value=0.05,
        step=0.005,
        format="%.3f",
    )

if st.button("마커 검출 및 호모그래피 생성", type="primary", use_container_width=True):
    try:
        calibration = None
        if calibration_mode == "입력 폴더 자동 검색":
            if calibration_path is None:
                raise HomographyError("캘리브레이션 JSON을 먼저 저장하거나 업로드 방식을 선택하세요.")
            calibration = load_calibration(calibration_path.read_bytes())
        elif calibration_mode == "JSON 업로드":
            if calibration_upload is None:
                raise HomographyError("캘리브레이션 JSON을 업로드하세요.")
            calibration = load_calibration(calibration_upload.getvalue())

        if layout_mode == "입력 폴더 자동 검색":
            if layout_path is None:
                raise HomographyError("마커 레이아웃 JSON을 inputs/layouts에 넣으세요.")
            layout = load_layout(layout_path.read_bytes())
        elif layout_mode == "기본 테스트 레이아웃":
            layout = load_layout(DEFAULT_LAYOUT.read_bytes())
        else:
            if layout_upload is None:
                raise HomographyError("마커 레이아웃 JSON을 업로드하세요.")
            layout = load_layout(layout_upload.getvalue())

        if image_mode == "입력 폴더 자동 검색":
            if image_path is None:
                raise HomographyError("ArUco 도로 사진을 inputs/images에 넣으세요.")
            image_bytes = image_path.read_bytes()
        elif image_mode == "파일 업로드":
            if image_upload is None:
                raise HomographyError("ArUco 도로 사진을 업로드하세요.")
            image_bytes = image_upload.getvalue()
        else:
            image_path = Path(image_path_text.strip())
            if not image_path.exists() or not image_path.is_file():
                raise HomographyError(f"이미지 파일이 없습니다: {image_path}")
            image_bytes = image_path.read_bytes()

        with st.spinner("마커 검출, 왜곡 보정, RANSAC 호모그래피 계산 중..."):
            run = estimate_homography(
                image_bytes,
                layout,
                calibration,
                ransac_threshold_m=float(ransac_threshold_m),
            )
        st.session_state["homography_run"] = run
    except (HomographyError, OSError, ValueError) as exc:
        st.error(str(exc))

run = st.session_state.get("homography_run")
if run is not None:
    payload = run.payload
    quality = payload["quality"]
    st.subheader("4. 자동 호모그래피 결과")
    metrics = st.columns(5)
    metrics[0].metric("검출 마커", len(payload["detected_marker_ids"]))
    metrics[1].metric("매칭/인라이어", f"{payload['matched_markers']} / {payload['inlier_markers']}")
    metrics[2].metric("지면 RMS", f"{quality['ground_rms_m'] * 100:.2f} cm")
    metrics[3].metric("픽셀 RMS", f"{quality['image_rms_px']:.2f} px")
    metrics[4].metric("처리 시간", f"{payload['processing_ms']:.1f} ms")

    if quality["status"] == "pass":
        st.success("마커 6개 이상과 지면 RMS 기준을 통과했습니다.")
    else:
        st.warning("H는 생성됐지만 최종 사용 전 마커 수와 오차를 검토하세요.")

    image_columns = st.columns(2)
    image_columns[0].image(run.preview_jpeg, caption="마커 검출: 초록=인라이어, 주황=제외, 빨강=레이아웃에 없음")
    image_columns[1].image(run.bev_jpeg, caption="검증용 BEV 미리보기")

    st.dataframe(payload["points"], use_container_width=True, hide_index=True)
    with st.expander("호모그래피 행렬 H"):
        st.code(json.dumps(payload["h_matrix"], indent=2))

    json_bytes = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    output_name = f"{payload['h_id']}.json"
    actions = st.columns(2)
    actions[0].download_button(
        "H JSON 다운로드",
        data=json_bytes,
        file_name=output_name,
        mime="application/json",
        use_container_width=True,
    )
    if actions[1].button("outputs 폴더에 저장", use_container_width=True):
        output_path = HOMOGRAPHY_OUTPUT_DIR / output_name
        save_json(payload, output_path)
        st.success(f"저장 완료: {output_path}")
