from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

import streamlit as st

from cv.homography import (
    CaptureMetadata,
    HomographyError,
    apply_homography,
    estimate_homography,
    find_image_files,
    find_json_files,
    load_calibration,
    load_homography,
    load_layout,
    save_json,
    validate_homography_compatibility,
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


def show_timing(timing: dict[str, object] | None, title: str) -> None:
    if not timing:
        return
    with st.expander(title, expanded=True):
        st.metric("전체 실제 경과 시간", f"{float(timing['total_s']):.3f}초")
        st.dataframe(timing["stages"], use_container_width=True, hide_index=True)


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

st.subheader("2. 촬영 확인")
confirmation_columns = st.columns(2)
tripod_locked = confirmation_columns[0].checkbox("삼각대가 촬영 중 고정됨")
input_masked = confirmation_columns[1].checkbox("얼굴·번호판 마스킹 완료 입력임")
st.caption("세션 ID는 H를 만들 때 자동으로 생성됩니다. 높이와 카메라 각도는 입력하지 않습니다.")

st.subheader("3. 마커 지면좌표 레이아웃")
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

st.subheader("4. ArUco 도로 사진")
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
        test_only = calibration_mode == "캘리브레이션 없이 기능 테스트"
        session_id = datetime.now().astimezone().strftime("field-%Y%m%d-%H%M%S-%f")
        capture = (
            CaptureMetadata.test_fixture(session_id)
            if test_only
            else CaptureMetadata.one_time_session(
                session_id,
                input_masked=bool(input_masked),
                tripod_locked=bool(tripod_locked),
            )
        )
        # 실제 도로 이미지는 마스킹·삼각대 확인 후에만 파일을 읽는다.
        if not test_only and not capture.input_masked:
            raise HomographyError("마스킹 완료 확인 후에만 실제 도로 사진을 처리할 수 있습니다.")
        if not test_only and not capture.tripod_locked:
            raise HomographyError("삼각대 고정 확인이 필요합니다.")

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
                capture=capture,
                test_only=test_only,
            )
        st.session_state["homography_run"] = run
        st.session_state["homography_generation_calibration"] = calibration
        st.session_state.pop("homography_generation_failure", None)
        st.session_state.pop("homography_generation_failure_timing", None)
    except (HomographyError, OSError, ValueError) as exc:
        st.session_state.pop("homography_run", None)
        st.session_state["homography_generation_failure"] = str(exc)
        st.session_state["homography_generation_failure_timing"] = getattr(
            exc, "timing", None
        )

generation_failure = st.session_state.get("homography_generation_failure")
if generation_failure:
    st.error(f"FAILED — {generation_failure}")
    show_timing(
        st.session_state.get("homography_generation_failure_timing"),
        "실패 시점까지의 실행 시간",
    )

run = st.session_state.get("homography_run")
if run is not None:
    payload = run.payload
    quality = payload["quality"]
    st.subheader("5. 자동 호모그래피 결과")
    metrics = st.columns(5)
    metrics[0].metric("검출 마커", len(payload["detected_marker_ids"]))
    metrics[1].metric("매칭/인라이어", f"{payload['matched_markers']} / {payload['inlier_markers']}")
    metrics[2].metric("지면 RMS", f"{quality['ground_rms_m'] * 100:.2f} cm")
    metrics[3].metric("픽셀 RMS", f"{quality['image_rms_px']:.2f} px")
    metrics[4].metric("처리 시간", f"{payload['timing']['total_s']:.3f}초")
    show_timing(payload.get("timing"), "H 생성 단계별 실행 시간")

    if quality["status"] == "pass":
        st.success("PASS — 마커 6개 이상과 지면 RMS 기준을 통과했습니다.")
    else:
        st.warning("REVIEW — H는 생성됐지만 최종 사용 전 마커 수와 오차를 검토하세요.")
    missing_marker_ids = payload.get("missing_marker_ids", [])
    if missing_marker_ids:
        st.warning(f"레이아웃에는 있지만 검출되지 않은 마커 ID: {missing_marker_ids}")
    else:
        st.success("레이아웃의 모든 마커가 검출되었습니다.")
    if payload.get("test_only"):
        st.error("캘리브레이션 없이 만든 TEST H입니다. 실제 거리·폭 계산에 사용할 수 없습니다.")
    st.caption(
        f"자동 촬영 세션: {payload['capture']['session_id']} · "
        "자세 수치 미사용(ArUco 대응점으로 H 계산)"
    )

    image_columns = st.columns(2)
    image_columns[0].image(
        run.preview_jpeg,
        caption="마커·대응점: 초록=인라이어, 주황=제외, 빨강=레이아웃에 없음",
    )
    image_columns[1].image(run.bev_jpeg, caption="검증용 BEV 미리보기(저장하지 않음)")

    st.dataframe(payload["points"], use_container_width=True, hide_index=True)
    with st.expander("호모그래피 행렬 H"):
        st.code(json.dumps(payload["h_matrix"], indent=2))

    calibration = st.session_state.get("homography_generation_calibration")
    if calibration is not None:
        camera = calibration.camera_metadata
        compatibility_rows = [
            {"항목": "calib_id", "기록값": calibration.calib_id, "결과": "PASS"},
            {
                "항목": "해상도",
                "기록값": f"{calibration.image_size[0]}×{calibration.image_size[1]}",
                "결과": "PASS",
            },
            {"항목": "카메라", "기록값": camera.get("device", "기록 없음"), "결과": "PASS"},
            {"항목": "렌즈", "기록값": camera.get("lens", "기록 없음"), "결과": "PASS"},
            {
                "항목": "촬영 모드",
                "기록값": camera.get("capture_mode", "기록 없음"),
                "결과": "PASS",
            },
            {"항목": "자동 촬영 세션", "기록값": payload["capture"]["session_id"], "결과": "기준 기록"},
        ]
        st.subheader("카메라·렌즈·해상도·세션 기록")
        st.dataframe(compatibility_rows, use_container_width=True, hide_index=True)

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

st.divider()
st.header("기존 H JSON 적용 시험")
st.caption("H를 다시 계산하지 않고, 외부에서 받은 이미지 픽셀 좌표만 지면 좌표(m)로 변환합니다.")

apply_h_upload = st.file_uploader("기존 H JSON", type=["json"], key="apply_h_upload")
artifact = None
if apply_h_upload is not None:
    try:
        artifact = load_homography(apply_h_upload.getvalue())
        st.caption(
            f"h_id={artifact.h_id} · calib_id={artifact.calib_id} · "
            f"해상도={artifact.image_size[0]}×{artifact.image_size[1]}"
        )
        if artifact.test_only:
            st.warning("TEST H입니다. 좌표 흐름 확인 외 실제 측정에는 사용할 수 없습니다.")
    except HomographyError as exc:
        st.error(f"FAILED — {exc}")

apply_calibration_files = find_json_files(INPUT_CALIBRATION_DIR, CALIBRATION_DIR)
apply_calibration_mode = st.radio(
    "현재 캘리브레이션 불러오기 방식",
    ["입력 폴더 자동 검색", "JSON 업로드"],
    horizontal=True,
    key="apply_calibration_mode",
)
apply_calibration_path = None
apply_calibration_upload = None
if apply_calibration_mode == "입력 폴더 자동 검색":
    if apply_calibration_files:
        apply_calibration_path = st.selectbox(
            "현재 캘리브레이션 JSON",
            apply_calibration_files,
            format_func=lambda path: path.name,
            key="apply_calibration_path",
        )
    else:
        st.warning(f"캘리브레이션 JSON이 없습니다: {INPUT_CALIBRATION_DIR}")
else:
    apply_calibration_upload = st.file_uploader(
        "현재 캘리브레이션 JSON 업로드",
        type=["json"],
        key="apply_calibration_upload",
    )

st.subheader("현재 입력 확인")
apply_confirmation_columns = st.columns(2)
apply_tripod_locked = apply_confirmation_columns[0].checkbox(
    "H 생성 사진과 같은 고정 촬영임", key="apply_tripod_locked"
)
apply_input_masked = apply_confirmation_columns[1].checkbox(
    "현재 입력도 얼굴·번호판 마스킹 완료", key="apply_input_masked"
)

current_capture = None
if artifact is not None:
    current_capture = CaptureMetadata.one_time_session(
        artifact.capture.session_id,
        input_masked=bool(apply_input_masked),
        tripod_locked=bool(apply_tripod_locked),
    )
    st.caption(f"H에 자동 기록된 촬영 세션 사용: {artifact.capture.session_id}")

apply_calibration = None
compatibility = None
if artifact is not None and current_capture is not None:
    try:
        if apply_calibration_mode == "입력 폴더 자동 검색":
            if apply_calibration_path is None:
                raise HomographyError("현재 캘리브레이션 JSON을 선택하세요.")
            apply_calibration = load_calibration(apply_calibration_path.read_bytes())
        else:
            if apply_calibration_upload is None:
                raise HomographyError("현재 캘리브레이션 JSON을 업로드하세요.")
            apply_calibration = load_calibration(apply_calibration_upload.getvalue())

        compatibility = validate_homography_compatibility(
            artifact,
            apply_calibration,
            current_capture,
        )
        reference_camera = artifact.calibration_camera_metadata
        current_camera = apply_calibration.camera_metadata
        compatibility_labels = {
            "calib_id": "캘리브레이션 ID",
            "image_size": "해상도",
            "camera_device": "카메라 기기",
            "camera_lens": "렌즈",
            "capture_mode": "촬영 모드",
            "camera_pose": "자동 세션·촬영 고정",
        }
        pose_differences = compatibility.pose_validation.differences
        if all(value is None for value in pose_differences.values()):
            pose_comparison = "자세 수치 미사용 · 자동 세션 일치 확인"
        else:
            pose_comparison = ", ".join(
                f"{name} Δ={value:.3f}"
                for name, value in pose_differences.items()
                if value is not None
            )
        compatibility_values = {
            "calib_id": f"H={artifact.calib_id} / 현재={apply_calibration.calib_id}",
            "image_size": (
                f"H={artifact.image_size[0]}×{artifact.image_size[1]} / "
                f"현재={apply_calibration.image_size[0]}×{apply_calibration.image_size[1]}"
            ),
            "camera_device": (
                f"H={reference_camera.get('device', '기록 없음')} / "
                f"현재={current_camera.get('device', '기록 없음')}"
            ),
            "camera_lens": (
                f"H={reference_camera.get('lens', '기록 없음')} / "
                f"현재={current_camera.get('lens', '기록 없음')}"
            ),
            "capture_mode": (
                f"H={reference_camera.get('capture_mode', '기록 없음')} / "
                f"현재={current_camera.get('capture_mode', '기록 없음')}"
            ),
            "camera_pose": pose_comparison,
        }
        compatibility_rows = [
            {
                "검사항목": compatibility_labels[name],
                "비교값": compatibility_values[name],
                "결과": "PASS" if passed else "REJECT",
            }
            for name, passed in compatibility.checks.items()
        ]
        st.subheader("호환성 검증 결과")
        st.dataframe(compatibility_rows, use_container_width=True, hide_index=True)
        if compatibility.reusable:
            st.success("PASS — 현재 입력에 기존 H를 적용할 수 있습니다.")
        else:
            st.error("REJECT — " + " / ".join(compatibility.reasons))
        show_timing(compatibility.timing, "촬영·캘리브레이션 호환성 검증 시간")
    except (HomographyError, OSError, ValueError) as exc:
        st.error(f"FAILED — {exc}")

points_text = st.text_area(
    "적용할 원본 이미지 좌표 [[x, y], ...]",
    placeholder="예: [[2100, 3500], [2600, 3520]] (비워두면 유효 영역 중심점 사용)",
    key="apply_points_text",
    help="객체 지면 접점이나 도로 경계점을 x, y 순서로 입력합니다.",
)
apply_option_columns = st.columns(2)
points_are_undistorted = apply_option_columns[0].checkbox(
    "이미 왜곡 보정된 좌표임", value=False, key="apply_points_are_undistorted"
)
enforce_valid_region = apply_option_columns[1].checkbox(
    "기준점 유효 영역 밖 좌표 거부", value=True, key="apply_enforce_valid_region"
)

if st.button("기존 H 적용", type="primary", use_container_width=True):
    try:
        if artifact is None or apply_calibration is None or current_capture is None:
            raise HomographyError("H JSON과 현재 캘리브레이션·촬영 정보가 필요합니다.")
        if points_text.strip():
            points = json.loads(points_text)
        else:
            polygon = artifact.valid_pixel_polygon
            points = [[float(polygon[:, 0].mean()), float(polygon[:, 1].mean())]]
        result = apply_homography(
            points,
            artifact,
            apply_calibration,
            current_capture,
            points_are_undistorted=bool(points_are_undistorted),
            enforce_valid_region=bool(enforce_valid_region),
        )
        application_rows = []
        for index in range(len(result.ground_points_m)):
            application_rows.append(
                {
                    "index": index,
                    "입력 x(px)": result.input_points_px[index, 0],
                    "입력 y(px)": result.input_points_px[index, 1],
                    "보정 x(px)": result.undistorted_points_px[index, 0],
                    "보정 y(px)": result.undistorted_points_px[index, 1],
                    "지면 X(m)": result.ground_points_m[index, 0],
                    "지면 Y(m)": result.ground_points_m[index, 1],
                    "유효 영역": bool(result.inside_valid_region[index]),
                }
            )
        st.session_state["homography_application_rows"] = application_rows
        st.session_state["homography_application_timing"] = result.timing
        st.session_state.pop("homography_application_failure", None)
        st.session_state.pop("homography_application_failure_timing", None)
    except (HomographyError, json.JSONDecodeError, TypeError, ValueError) as exc:
        st.session_state.pop("homography_application_rows", None)
        st.session_state.pop("homography_application_timing", None)
        st.session_state["homography_application_failure"] = str(exc)
        st.session_state["homography_application_failure_timing"] = getattr(
            exc, "timing", None
        )

application_failure = st.session_state.get("homography_application_failure")
if application_failure:
    st.error(f"FAILED — {application_failure}")
    show_timing(
        st.session_state.get("homography_application_failure_timing"),
        "실패 시점까지의 H 적용 시간",
    )
application_rows = st.session_state.get("homography_application_rows")
if application_rows:
    st.success("PASS — 원본 픽셀 → 점 왜곡 보정 → H → 지면 좌표 변환을 완료했습니다.")
    st.dataframe(application_rows, use_container_width=True, hide_index=True)
    show_timing(
        st.session_state.get("homography_application_timing"),
        "H 적용 단계별 실행 시간",
    )
