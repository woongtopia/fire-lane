from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
from datetime import date
from pathlib import Path

import streamlit as st

from cv.calibration import (
    BoardSpec,
    CalibrationError,
    CameraMetadata,
    UndistortionError,
    analyze_images,
    calibrate_analysis,
    extract_video_frames,
    load_calibration,
    load_calibration_bytes,
    undistort_image_bytes,
    undistort_video_file,
)
from cv.calibration.io import (
    collect_image_paths,
    list_capture_folders,
    load_image_inputs,
    save_json,
)
from cv.calibration.models import (
    BOARD_DICTIONARY,
    BOARD_MARKER_LENGTH_MM,
    BOARD_SQUARE_LENGTH_MM,
    BOARD_SQUARES_X,
    BOARD_SQUARES_Y,
    CAMERA_PROFILES,
)
from cv.calibration.photo_checks import inspect_photo_inputs, require_photo_checks
from cv.paths import (
    CALIBRATION_ARTIFACT_DIR,
    CALIBRATION_CAPTURE_DIR,
    CALIBRATION_OUTPUT_DIR,
)

BASE_DIR = CALIBRATION_CAPTURE_DIR
MAX_IMAGES = 30


def show_timing(timing: dict[str, object] | None, *, key: str) -> None:
    if not timing:
        return
    st.metric("실제 실행 시간", f"{float(timing['total_s']):.3f}초")
    st.dataframe(timing["stages"], use_container_width=True, hide_index=True, key=key)


st.set_page_config(page_title="카메라 캘리브레이션", page_icon="📷", layout="wide")
st.title("ChArUco 카메라 캘리브레이션")
st.caption(
    "채팅2 단독 테스트 화면 · 사진과 영상을 별도 프로필로 캘리브레이션합니다. "
    "한 번에 최대 30프레임/장."
)

with st.sidebar:
    st.header("고정 ChArUco 보드")
    st.write(f"논리 배열: `{BOARD_SQUARES_X} × {BOARD_SQUARES_Y}`")
    st.write(f"사각형 길이: `{BOARD_SQUARE_LENGTH_MM:.2f} mm`")
    st.write(f"검은 마커 길이: `{BOARD_MARKER_LENGTH_MM:.2f} mm`")
    st.write(f"Dictionary: `{BOARD_DICTIONARY}`")
    st.caption("고정 실측값: 사각형 29 mm · 검은 마커 21 mm")

st.subheader("1. 카메라 및 촬영 정보")
owner = "백진욱"
profile = CAMERA_PROFILES[owner]
device = profile["device"]
st.info(f"고정 설정: **{owner} · {device}**")
capture_label = st.radio("캘리브레이션 종류", ["사진", "영상"], horizontal=True)
effective_capture_mode = "video" if capture_label == "영상" else "photo"
if effective_capture_mode == "photo":
    photo_width, photo_height = profile["photo_image_size"]
    st.caption(
        "현재 사진 고정 조건: "
        f"{profile['photo_lens']} · {profile['photo_megapixels']}MP · "
        f"세로 {photo_width}×{photo_height}"
    )
else:
    video_width, video_height = profile["video_image_size"]
    st.caption(
        "현재 영상 고정 조건: "
        f"일반 비디오 · {profile['video_lens']} · {profile['video_resolution']} "
        f"{profile['video_fps']:.0f}fps · 세로 {video_width}×{video_height}"
    )
    st.markdown(
        "자동 FPS **끔** · HDR 비디오 **끔** · 카메라 잠금 **켬** · "
        "안정화 향상 **끔** · 화이트 밸런스 잠금 **켬** · "
        "액션/시네마틱 **사용 안 함**"
    )

with st.expander("촬영 전 확인"):
    st.markdown(
        "보드는 **5×7 · DICT_4X4_50 · 사각형 29mm · 검은 마커 21mm**입니다. "
        "종이가 휘지 않게 평평한 판에 고정하세요.\n\n"
        "사진은 원본 1~2장부터 **촬영 조건 먼저 확인**을 실행하세요. "
        "영상은 20~30초 동안 폰을 천천히 이동하여 중앙·네 귀퉁이, 거리와 각도가 "
        "고르게 나오게 촬영합니다. 프로그램이 최대 30프레임을 선별합니다.\n\n"
        "보드 전체가 보이게 찍는 것을 기본으로 하세요. 일부가 가려져도 검출할 수 있지만 "
        "일부러 위·아래 한 줄을 자르는 것이 목표는 아닙니다. "
        "폰을 이동하거나 기울여도 됩니다. 렌즈·줌·해상도·세로 방향은 유지하고, "
        "영상은 급격히 흔들거나 중간에 줌을 바꾸지 마세요.\n\n"
        "JPG 원본을 사용하세요. HEIC는 현재 직접 지원하지 않습니다. "
        "크기 변경·크롭·추가 보정 없이 옮기고 ISO/셔터속도를 억지로 고정하지 마세요."
    )
    st.caption("최소 유효 8장·RMS 1px는 이 프로젝트의 기준이며 정확도 보증이 아닙니다.")

with st.expander("고급 설정 (보통 변경하지 않아도 됨)"):
    lens = st.text_input(
        "렌즈/줌",
        value=profile[f"{effective_capture_mode}_lens"],
        key=f"lens_{effective_capture_mode}",
    )
    captured_on = st.date_input("촬영일", value=date.today())
    calib_id_override = st.text_input(
        "calib_id 직접 지정 (비워두면 자동 생성)",
        value="",
    )

st.subheader("2. 이미지 선택")
uploaded_files = None
uploaded_video = None
uploaded_video_signature = None
video_extraction = None
folder_text = ""
if effective_capture_mode == "video":
    source_mode = "영상 업로드"
    uploaded_video = st.file_uploader(
        "ChArUco 원본 영상",
        type=["mov", "mp4", "m4v", "avi"],
        accept_multiple_files=False,
        help="파일당 최대 1024MB입니다. 설정 변경 후에는 Streamlit 서버를 다시 시작해야 합니다.",
    )
    if uploaded_video is not None:
        video_bytes = uploaded_video.getvalue()
        video_signature = (uploaded_video.name, hashlib.sha256(video_bytes).hexdigest())
        uploaded_video_signature = video_signature
        if st.button("영상 분석 및 프레임 선별", use_container_width=True):
            try:
                with st.spinner("영상에서 ChArUco 프레임을 찾는 중입니다..."):
                    extraction = extract_video_frames(uploaded_video.name, video_bytes)
                st.session_state["video_extraction"] = extraction
                st.session_state["video_extraction_signature"] = video_signature
            except (CalibrationError, ValueError, OSError) as exc:
                st.session_state.pop("video_extraction", None)
                st.session_state.pop("video_extraction_signature", None)
                st.error(str(exc))
        if st.session_state.get("video_extraction_signature") == video_signature:
            video_extraction = st.session_state.get("video_extraction")
        if video_extraction is not None:
            info = video_extraction.info
            info_cols = st.columns(4)
            info_cols[0].metric("방향 적용 해상도", f"{info.width_px}×{info.height_px}")
            info_cols[1].metric("FPS", f"{info.fps:.3f}")
            info_cols[2].metric("길이", f"{info.duration_seconds:.1f}초")
            info_cols[3].metric("선별 프레임", info.selected_frames)
            st.dataframe(video_extraction.selection_rows, use_container_width=True, hide_index=True)
            show_timing(video_extraction.timing, key="video_selection_timing")
    else:
        st.caption("MOV/MP4 원본 한 개를 올린 뒤 영상 분석을 실행하세요. 파일당 최대 1024MB.")
else:
    source_mode = st.radio(
        "입력 방식",
        ["기본 촬영 폴더", "이미지 업로드", "다른 로컬 폴더"],
        horizontal=True,
    )

if effective_capture_mode == "photo" and source_mode == "이미지 업로드":
    uploaded_files = st.file_uploader(
        "ChArUco 이미지 (최대 30장)",
        type=["jpg", "jpeg", "png", "bmp", "tif", "tiff", "webp"],
        accept_multiple_files=True,
    )
    if uploaded_files:
        st.write(f"선택: {len(uploaded_files)} / {MAX_IMAGES}장")
        if len(uploaded_files) > MAX_IMAGES:
            st.error("한 번에 최대 30장만 사용할 수 있습니다.")
elif effective_capture_mode == "photo" and source_mode == "기본 촬영 폴더":
    capture_root = BASE_DIR / profile["folder_name"]
    capture_folders = list_capture_folders(capture_root)
    if not capture_folders:
        capture_folders = [capture_root]
    root_folder_label = "루트 폴더 (직접 들어 있는 사진만)"
    folder_names = [root_folder_label] + [
        path.relative_to(capture_root).as_posix() for path in capture_folders[1:]
    ]
    preferred_name = "24MP_새촬영"
    selected_folder = st.selectbox(
        "촬영 묶음",
        folder_names,
        index=folder_names.index(preferred_name) if preferred_name in folder_names else 0,
        key=f"capture_folder_{owner}",
    )
    selected_folder_index = folder_names.index(selected_folder)
    folder_text = str(capture_folders[selected_folder_index])
    st.code(folder_text, language=None)
    st.caption("선택한 폴더의 사진만 읽습니다. 날짜·해상도가 다른 묶음은 자동으로 합치지 않습니다.")
elif effective_capture_mode == "photo":
    folder_text = st.text_input(
        "이미지 폴더",
        value=str(BASE_DIR),
    )

def selected_images():
    if effective_capture_mode == "video":
        if video_extraction is None:
            raise CalibrationError("먼저 영상을 올리고 '영상 분석 및 프레임 선별'을 실행해 주세요.")
        if video_extraction.info.selected_frames < 8:
            raise CalibrationError(
                f"사용 가능한 영상 프레임이 {video_extraction.info.selected_frames}개뿐입니다. "
                "보드가 선명하게 보이는 구간을 8개 이상 확보해 다시 촬영하세요."
            )
        return video_extraction.images
    if source_mode == "이미지 업로드":
        if not uploaded_files:
            raise CalibrationError("이미지를 선택해 주세요.")
        if len(uploaded_files) > MAX_IMAGES:
            raise CalibrationError("한 번에 최대 30장만 사용할 수 있습니다.")
        from cv.calibration import ImageInput

        return [ImageInput(name=item.name, data=item.getvalue()) for item in uploaded_files]
    paths = collect_image_paths(Path(folder_text), max_images=MAX_IMAGES)
    return load_image_inputs(paths)


effective_fps = (
    video_extraction.info.fps
    if effective_capture_mode == "video" and video_extraction is not None
    else None
)


def selected_metadata(resolution_label=""):
    return CameraMetadata(
        owner=owner,
        device=device,
        lens=lens.strip(),
        capture_mode=effective_capture_mode,
        resolution_label=resolution_label,
        fps=None if effective_fps is None else float(effective_fps),
        captured_on=captured_on.isoformat(),
        capture_settings=(
            dict(profile["video_capture_settings"])
            if effective_capture_mode == "video"
            else None
        ),
    )


# Invalidate results when settings/files change, including changes to a local folder.
try:
    folder_stamp = tuple(
        (path.name, path.stat().st_size, path.stat().st_mtime_ns)
        for path in sorted(Path(folder_text).iterdir()) if path.is_file()
    ) if folder_text else ()
except OSError:
    folder_stamp = ()
input_signature = (
    owner, lens, effective_capture_mode, effective_fps, captured_on, calib_id_override,
    source_mode, folder_text, folder_stamp,
    tuple((item.name, hashlib.sha256(item.getvalue()).hexdigest()) for item in (uploaded_files or [])),
    uploaded_video_signature,
)
if st.session_state.get("calibration_input_signature") != input_signature:
    for state_key in ("calibration_analysis", "calibration_run", "photo_checks"):
        st.session_state.pop(state_key, None)
    st.session_state["calibration_input_signature"] = input_signature
    st.session_state["calibration_conditions_confirmed"] = False

if effective_capture_mode == "photo" and st.button("촬영 조건 먼저 확인"):
    st.session_state.pop("photo_checks", None)
    try:
        st.session_state["photo_checks"] = inspect_photo_inputs(selected_images(), selected_metadata())
    except (CalibrationError, ValueError, OSError) as exc:
        st.error(str(exc))

confirmation_text = (
    "선택한 기기의 같은 렌즈·줌·사진 모드·방향으로 찍은 편집하지 않은 원본입니다."
    if effective_capture_mode == "photo"
    else "위의 iPhone 15 일반 비디오 4K·60fps 고정 설정 10가지를 모두 지킨 원본 영상입니다."
)
calibration_conditions_confirmed = st.checkbox(
    confirmation_text,
    key="calibration_conditions_confirmed",
)

if st.button(
    "코너 검출 및 캘리브레이션", type="primary", use_container_width=True,
    disabled=not calibration_conditions_confirmed,
):
    for state_key in ("calibration_analysis", "calibration_run", "photo_checks"):
        st.session_state.pop(state_key, None)
    try:
        board_spec = BoardSpec(
            squares_x=BOARD_SQUARES_X,
            squares_y=BOARD_SQUARES_Y,
            square_length_m=BOARD_SQUARE_LENGTH_MM / 1000.0,
            marker_length_m=BOARD_MARKER_LENGTH_MM / 1000.0,
            dictionary_name=BOARD_DICTIONARY,
        )
        images = selected_images()
        if effective_capture_mode == "photo":
            checks = inspect_photo_inputs(images, selected_metadata())
            st.session_state["photo_checks"] = checks
            require_photo_checks(checks)
        with st.spinner("ChArUco 코너를 검출하고 카메라 파라미터를 계산하는 중입니다..."):
            analysis = analyze_images(images, board_spec)
            width, height = analysis.target_image_size
            resolution_label = f"{width}x{height}"
            st.session_state["calibration_analysis"] = analysis
            calib_id = calib_id_override.strip() or (
                f"{profile['slug']}-{effective_capture_mode}-{resolution_label}-{captured_on:%Y%m%d}"
            )
            metadata = selected_metadata(resolution_label)
            run = calibrate_analysis(analysis, metadata, calib_id)
            st.session_state["calibration_run"] = run
    except (CalibrationError, ValueError, OSError) as exc:
        st.error(str(exc))

photo_checks = st.session_state.get("photo_checks")
if effective_capture_mode == "photo" and photo_checks:
    st.subheader("사진 사전 확인")
    st.dataframe(photo_checks, use_container_width=True, hide_index=True)
    if any(row["상태"] == "차단" for row in photo_checks):
        st.warning("차단된 사진이 있습니다. 해상도·기기·파일 형식을 확인하세요.")
    else:
        st.info("헤더 기준 차단 항목이 없습니다. 실제 픽셀 읽기·보드 검출·품질 검증은 별도입니다.")

analysis = st.session_state.get("calibration_analysis")
run = st.session_state.get("calibration_run")

if analysis is not None:
    st.subheader("3. 검출 결과")
    accepted_count = len(analysis.accepted)
    summary_cols = st.columns(4)
    summary_cols[0].metric("입력 이미지", len(analysis.detections))
    summary_cols[1].metric("사용 가능", accepted_count)
    summary_cols[2].metric("제외", len(analysis.detections) - accepted_count)
    summary_cols[3].metric(
        "기준 해상도",
        f"{analysis.target_image_size[0]}×{analysis.target_image_size[1]}",
    )
    st.dataframe([item.row() for item in analysis.detections], use_container_width=True, hide_index=True)
    resolution_mismatches = [
        item for item in analysis.detections if item.reason.startswith("resolution_mismatch")
    ]
    if resolution_mismatches:
        st.warning(
            f"서로 다른 해상도의 이미지 {len(resolution_mismatches)}장은 자동 제외했습니다. "
            "촬영 모드·해상도별로 별도의 calib_id를 만들어야 합니다."
        )

    preview_names = [item.name for item in analysis.detections if item.preview_jpeg]
    if preview_names:
        selected_name = st.selectbox("검출 미리보기", preview_names)
        selected = next(item for item in analysis.detections if item.name == selected_name)
        detection_status = "성공" if selected.accepted else "실패"
        exclusion_reason = selected.reason or "없음"
        st.image(
            selected.preview_jpeg,
            caption=(
                f"{selected.name} · 검출 {detection_status} · "
                f"ChArUco 코너 {selected.charuco_count}개 · 제외 사유: {exclusion_reason}"
            ),
            width=600,
        )

if run is not None:
    st.subheader("4. 캘리브레이션 결과")
    payload = run.payload
    result_cols = st.columns(4)
    result_cols[0].metric("RMS", f"{payload['calibration_rms_px']:.4f} px")
    result_cols[1].metric("최대 이미지 오차", f"{payload['quality']['max_view_rmse_px']:.4f} px")
    result_cols[2].metric("유효 이미지", payload["valid_images"])
    result_cols[3].metric("품질", payload["quality"]["status"])
    if payload["quality"]["status"] == "pass":
        st.success("재투영 RMS가 1.0px 이하입니다. 프로젝트의 수치 기준을 통과했습니다.")
    else:
        st.warning("재투영 RMS가 1.0px를 초과했습니다. 보드 규격과 촬영 품질을 확인하세요.")
    st.caption(
        "RMS만으로 가장자리 왜곡 보정의 정확성을 보장하지 않습니다. "
        "이미지별 오차·코너 분포와 별도 직선 사진의 보정 결과도 확인하세요."
    )
    show_timing(payload.get("timing"), key="calibration_timing")

    with st.expander("카메라 행렬과 왜곡 계수"):
        st.write("camera_matrix")
        st.code(json.dumps(payload["camera_matrix"], indent=2))
        st.write("dist_coeffs")
        st.code(json.dumps(payload["dist_coeffs"], indent=2))

    json_bytes = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
    output_name = f"{payload['calib_id']}.json"
    action_cols = st.columns(2)
    action_cols[0].download_button(
        "JSON 다운로드",
        data=json_bytes,
        file_name=output_name,
        mime="application/json",
        use_container_width=True,
    )
    if action_cols[1].button("calibration_result 폴더에 저장", use_container_width=True):
        output_path = CALIBRATION_ARTIFACT_DIR / output_name
        save_json(payload, output_path)
        st.success(f"저장 완료: {output_path}")

st.divider()
st.header("사진 렌즈 왜곡 보정")
st.caption("검증된 사진용 캘리브레이션 JSON을 실제 촬영 사진에 적용합니다.")
st.info(
    "이 전체 사진 보정은 육안 검증·내보내기용입니다. 공통 좌표 파이프라인은 "
    "`원본 이미지 좌표 → 필요한 점 왜곡 보정 → H → 지면 좌표` 순서를 사용하고, "
    "사용한 calib_id를 함께 기록합니다. 호모그래피는 이 화면에서 수행하지 않습니다."
)

calibration_source = st.radio(
    "캘리브레이션 JSON 선택 방식",
    ["저장된 결과", "JSON 업로드"],
    horizontal=True,
    key="undistortion_calibration_source",
)
calibration_profile = None
calibration_bytes = None
if calibration_source == "저장된 결과":
    all_result_paths = sorted(CALIBRATION_ARTIFACT_DIR.glob("*.json"))
    result_paths: list[Path] = []
    excluded_result_names: list[str] = []
    for candidate_path in all_result_paths:
        try:
            load_calibration(candidate_path)
            result_paths.append(candidate_path)
        except UndistortionError:
            excluded_result_names.append(candidate_path.name)
    if result_paths:
        selected_result_name = st.selectbox(
            "저장된 사진용 결과",
            [path.name for path in result_paths],
            key="undistortion_saved_calibration",
        )
        selected_result_path = CALIBRATION_ARTIFACT_DIR / selected_result_name
        try:
            calibration_profile = load_calibration(selected_result_path)
        except UndistortionError as exc:
            st.error(str(exc))
    else:
        st.warning("사용 가능한 pass 상태의 사진용 JSON이 없습니다.")
    if excluded_result_names:
        st.caption(
            f"사진용 pass 조건에 맞지 않는 JSON {len(excluded_result_names)}개는 목록에서 제외했습니다."
        )
else:
    uploaded_calibration = st.file_uploader(
        "사진용 캘리브레이션 JSON",
        type=["json"],
        key="undistortion_calibration_upload",
    )
    if uploaded_calibration is not None:
        calibration_bytes = uploaded_calibration.getvalue()
        try:
            calibration_profile = load_calibration_bytes(calibration_bytes)
        except UndistortionError as exc:
            st.error(str(exc))

if calibration_profile is not None:
    calibration_cols = st.columns(5)
    calibration_cols[0].metric("calib_id", calibration_profile.calib_id)
    calibration_cols[1].metric("기기", calibration_profile.device)
    calibration_cols[2].metric("렌즈/줌", calibration_profile.lens)
    calibration_cols[3].metric("모드", calibration_profile.capture_mode)
    calibration_cols[4].metric(
        "필수 해상도",
        f"{calibration_profile.image_size[0]}×{calibration_profile.image_size[1]}",
    )

undistortion_photo = st.file_uploader(
    "왜곡을 보정할 실제 촬영 사진",
    type=["jpg", "jpeg", "png", "bmp", "tif", "tiff", "webp"],
    key="undistortion_photo_upload",
)
rotation_options = {
    "자동(EXIF 방향 사용)": "auto",
    "오른쪽으로 90°": "clockwise_90",
    "왼쪽으로 90°": "counterclockwise_90",
    "180°": "rotate_180",
}
selected_rotation_label = st.selectbox(
    "입력 사진 방향 보정",
    list(rotation_options),
    help="EXIF 자동 방향이 맞지 않을 때만 변경합니다. 왜곡 보정 전에 적용됩니다.",
)
input_rotation = rotation_options[selected_rotation_label]
crop_to_valid_roi = st.checkbox(
    "유효 영역으로 크롭",
    value=False,
    help="출력 크기와 좌표 원점이 바뀝니다. 후속 좌표 처리에는 기본값(해제)을 권장합니다.",
)
field_of_view_alpha = st.slider(
    "보정 후 화각 유지 (확대 느낌 조절)",
    min_value=0.0,
    max_value=1.0,
    value=1.0,
    step=0.05,
    help=(
        "0은 검은 영역을 최소화하지만 더 확대되어 보입니다. "
        "1은 원본 화각을 가장 많이 남기지만 가장자리에 검은 영역이 생길 수 있습니다. "
        "렌즈 왜곡 보정 강도를 바꾸는 값은 아닙니다."
    ),
)
st.caption(
    "권장 시작값: 1.0(화각 우선). 검은 가장자리가 거슬리면 조금씩 낮추세요. "
    "유효 영역 크롭을 켜면 출력 크기와 좌표 원점도 바뀝니다."
)
conditions_confirmed = st.checkbox(
    "사진이 표시된 기기·렌즈·줌·해상도·방향의 사진 모드 조건과 일치합니다.",
    value=False,
)

current_signature = None
if calibration_profile is not None and undistortion_photo is not None:
    source_photo_bytes = undistortion_photo.getvalue()
    current_signature = (
        calibration_profile.calib_id,
        undistortion_photo.name,
        hashlib.sha256(source_photo_bytes).hexdigest(),
        input_rotation,
        crop_to_valid_roi,
        field_of_view_alpha,
    )

if st.button(
    "사진 왜곡 보정 실행",
    type="primary",
    use_container_width=True,
    disabled=(
        calibration_profile is None
        or undistortion_photo is None
        or not conditions_confirmed
    ),
):
    assert calibration_profile is not None
    assert undistortion_photo is not None
    try:
        source_photo_bytes = undistortion_photo.getvalue()
        source_suffix = Path(undistortion_photo.name).suffix.lower()
        output_extension = ".png" if source_suffix == ".png" else ".jpg"
        timing_holder: list[dict[str, object]] = []
        corrected_bytes = undistort_image_bytes(
            source_photo_bytes,
            calibration_profile,
            output_extension=output_extension,
            input_rotation=input_rotation,
            crop_to_valid_roi=crop_to_valid_roi,
            field_of_view_alpha=field_of_view_alpha,
            timing_callback=timing_holder.append,
        )
        output_name = f"{Path(undistortion_photo.name).stem}_undistorted{output_extension}"
        st.session_state["undistortion_result"] = {
            "signature": current_signature,
            "source_bytes": source_photo_bytes,
            "corrected_bytes": corrected_bytes,
            "output_name": output_name,
            "calib_id": calibration_profile.calib_id,
            "input_rotation_label": selected_rotation_label,
            "cropped": crop_to_valid_roi,
            "field_of_view_alpha": field_of_view_alpha,
            "timing": timing_holder[0],
        }
    except (UndistortionError, ValueError) as exc:
        st.error(str(exc))

undistortion_result = st.session_state.get("undistortion_result")
if (
    undistortion_result is not None
    and current_signature is not None
    and undistortion_result["signature"] == current_signature
):
    st.subheader("왜곡 보정 결과")
    preview_cols = st.columns(2)
    preview_cols[0].image(
        undistortion_result["source_bytes"],
        caption="원본",
        use_container_width=True,
    )
    preview_cols[1].image(
        undistortion_result["corrected_bytes"],
        caption="왜곡 보정",
        use_container_width=True,
    )
    st.success(
        f"보정 완료 · calib_id: {undistortion_result['calib_id']} · "
        f"입력 방향: {undistortion_result['input_rotation_label']} · "
        f"화각 유지: {undistortion_result['field_of_view_alpha']:.2f} · "
        f"ROI 크롭: {'사용' if undistortion_result['cropped'] else '미사용'}"
    )
    show_timing(undistortion_result["timing"], key="photo_undistortion_timing")
    result_action_cols = st.columns(2)
    mime = (
        "image/png"
        if undistortion_result["output_name"].lower().endswith(".png")
        else "image/jpeg"
    )
    result_action_cols[0].download_button(
        "보정 이미지 다운로드",
        data=undistortion_result["corrected_bytes"],
        file_name=undistortion_result["output_name"],
        mime=mime,
        use_container_width=True,
    )
    if result_action_cols[1].button(
        "undistortion_result 폴더에 저장",
        use_container_width=True,
    ):
        output_path = CALIBRATION_OUTPUT_DIR / undistortion_result["output_name"]
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_bytes(undistortion_result["corrected_bytes"])
        st.success(f"저장 완료: {output_path}")

st.divider()
st.header("영상 렌즈 왜곡 보정")
st.caption(
    "검증된 영상용 JSON을 같은 iPhone 15 · 메인 1× · 4K 60fps · 세로 원본 영상에 "
    "적용하는 육안 검증·내보내기 기능입니다."
)
st.info(
    "출력은 H.264 MP4이며 원본 음성 트랙이 있으면 그대로 유지합니다. "
    "4K 60fps는 프레임별로 처리하므로 영상 재생시간보다 오래 걸릴 수 있습니다."
)

video_calibration_source = st.radio(
    "영상용 캘리브레이션 JSON 선택 방식",
    ["저장된 결과", "JSON 업로드"],
    horizontal=True,
    key="video_undistortion_calibration_source",
)
video_calibration_profile = None
if video_calibration_source == "저장된 결과":
    video_result_paths: list[Path] = []
    for candidate_path in sorted(CALIBRATION_ARTIFACT_DIR.glob("*.json")):
        try:
            load_calibration(candidate_path, expected_capture_mode="video")
            video_result_paths.append(candidate_path)
        except UndistortionError:
            pass
    if video_result_paths:
        selected_video_result_name = st.selectbox(
            "저장된 영상용 결과",
            [path.name for path in video_result_paths],
            key="video_undistortion_saved_calibration",
        )
        try:
            video_calibration_profile = load_calibration(
                CALIBRATION_ARTIFACT_DIR / selected_video_result_name,
                expected_capture_mode="video",
            )
        except UndistortionError as exc:
            st.error(str(exc))
    else:
        st.warning("사용 가능한 pass 상태의 영상용 JSON이 없습니다.")
else:
    uploaded_video_calibration = st.file_uploader(
        "영상용 캘리브레이션 JSON",
        type=["json"],
        key="video_undistortion_calibration_upload",
    )
    if uploaded_video_calibration is not None:
        try:
            video_calibration_profile = load_calibration_bytes(
                uploaded_video_calibration.getvalue(),
                expected_capture_mode="video",
            )
        except UndistortionError as exc:
            st.error(str(exc))

if video_calibration_profile is not None:
    video_calibration_cols = st.columns(5)
    video_calibration_cols[0].metric("calib_id", video_calibration_profile.calib_id)
    video_calibration_cols[1].metric("기기", video_calibration_profile.device)
    video_calibration_cols[2].metric("렌즈/줌", video_calibration_profile.lens)
    video_calibration_cols[3].metric(
        "FPS",
        "미기록" if video_calibration_profile.fps is None else f"{video_calibration_profile.fps:.3f}",
    )
    video_calibration_cols[4].metric(
        "필수 해상도",
        f"{video_calibration_profile.image_size[0]}×{video_calibration_profile.image_size[1]}",
    )

undistortion_video = st.file_uploader(
    "왜곡을 보정할 실제 촬영 영상",
    type=["mov", "mp4", "m4v", "avi"],
    key="undistortion_video_upload",
    help="파일당 최대 1024MB입니다.",
)
video_field_of_view_alpha = st.slider(
    "영상 보정 후 화각 유지",
    min_value=0.0,
    max_value=1.0,
    value=1.0,
    step=0.05,
    key="video_undistortion_alpha",
    help="1은 원본 화각을 가장 많이 유지합니다. 가장자리에 검은 영역이 생길 수 있습니다.",
)
video_crop_to_valid_roi = st.checkbox(
    "영상 유효 영역으로 크롭",
    value=False,
    key="video_undistortion_crop",
    help="켜면 출력 해상도와 좌표 원점이 바뀝니다. 기본값은 해제입니다.",
)
video_conditions_confirmed = st.checkbox(
    "영상이 표시된 기기·렌즈·줌·4K 60fps·세로 방향과 동일한 원본입니다.",
    value=False,
    key="video_undistortion_conditions_confirmed",
)

video_current_signature = None
if video_calibration_profile is not None and undistortion_video is not None:
    video_current_signature = (
        video_calibration_profile.calib_id,
        undistortion_video.name,
        undistortion_video.size,
        video_field_of_view_alpha,
        video_crop_to_valid_roi,
    )

if st.button(
    "영상 왜곡 보정 실행",
    type="primary",
    use_container_width=True,
    disabled=(
        video_calibration_profile is None
        or undistortion_video is None
        or not video_conditions_confirmed
    ),
):
    assert video_calibration_profile is not None
    assert undistortion_video is not None
    st.session_state.pop("video_undistortion_result", None)
    output_name = f"{Path(undistortion_video.name).stem}_undistorted.mp4"
    output_path = CALIBRATION_OUTPUT_DIR / output_name
    progress_bar = st.progress(0, text="영상 왜곡 보정 준비 중...")
    try:
        CALIBRATION_OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".video-work-", dir=CALIBRATION_OUTPUT_DIR) as work_dir:
            source_path = Path(work_dir) / Path(undistortion_video.name).name
            undistortion_video.seek(0)
            with source_path.open("wb") as source_file:
                shutil.copyfileobj(undistortion_video, source_file, length=16 * 1024 * 1024)

            def update_video_progress(processed: int, total: int) -> None:
                ratio = min(1.0, processed / total) if total > 0 else 0.0
                progress_bar.progress(
                    ratio,
                    text=f"영상 왜곡 보정 중... {processed:,}/{total:,}프레임",
                )

            result = undistort_video_file(
                source_path,
                output_path,
                video_calibration_profile,
                crop_to_valid_roi=video_crop_to_valid_roi,
                field_of_view_alpha=video_field_of_view_alpha,
                crf=18,
                preset="fast",
                progress_callback=update_video_progress,
            )
        progress_bar.progress(1.0, text="영상 왜곡 보정 완료")
        st.session_state["video_undistortion_result"] = {
            "signature": video_current_signature,
            "path": str(result.output_path),
            "output_name": output_name,
            "calib_id": video_calibration_profile.calib_id,
            "frames": result.processed_frames,
            "fps": result.fps,
            "output_size": result.output_size,
            "audio_preserved": result.audio_preserved,
            "alpha": result.field_of_view_alpha,
            "cropped": result.cropped,
            "timing": result.timing,
        }
    except (UndistortionError, ValueError, OSError) as exc:
        progress_bar.empty()
        st.error(str(exc))

video_undistortion_result = st.session_state.get("video_undistortion_result")
if (
    video_undistortion_result is not None
    and video_current_signature is not None
    and video_undistortion_result["signature"] == video_current_signature
):
    result_path = Path(video_undistortion_result["path"])
    if result_path.is_file():
        width, height = video_undistortion_result["output_size"]
        st.success(
            f"보정 완료 · {width}×{height} · {video_undistortion_result['fps']:.3f}fps · "
            f"{video_undistortion_result['frames']:,}프레임 · "
            f"음성: {'유지' if video_undistortion_result['audio_preserved'] else '원본 음성 없음'} · "
            f"calib_id: {video_undistortion_result['calib_id']}"
        )
        show_timing(video_undistortion_result.get("timing"), key="video_undistortion_timing")
        st.code(str(result_path), language=None)
        result_size = result_path.stat().st_size
        if result_size <= 256 * 1024 * 1024:
            st.download_button(
                "보정 영상 다운로드",
                data=result_path.read_bytes(),
                file_name=video_undistortion_result["output_name"],
                mime="video/mp4",
                use_container_width=True,
            )
        else:
            st.caption(
                "결과가 256MB를 초과해 화면 다운로드는 생략했습니다. "
                "위 경로의 파일을 직접 사용하세요."
            )
