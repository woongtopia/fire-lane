from __future__ import annotations

import hashlib
import json

import cv2
import numpy as np
import streamlit as st
from streamlit_image_coordinates import streamlit_image_coordinates

from road_width.aruco_calibration import ARUCO_DICTIONARIES, calibrate_aruco_scale
from road_width.config import MeasurementConfig
from road_width.homography import build_manual_homography
from road_width.image_utils import (
    draw_homography_points,
    make_display_preview,
    prepare_image,
    preview_points_to_original,
)
from road_width.pipeline import analyze_image, undistort_image
from road_width.ui import render_results_page


st.set_page_config(page_title="도로 통행 가능 폭 분석", page_icon="🛣️", layout="wide")

PREVIEW_MAX_SIZE_PX = (800, 600)
MANUAL_PREVIEW_MAX_SIZE_PX = (520, 600)


def render_setup_page() -> None:
    st.title("입력 및 호모그래피 설정")
    st.caption("이미지를 선택하고 호모그래피 결과를 확인한 뒤 도로 폭 분석을 실행합니다.")

    with st.expander("측정 방식과 정확도 안내", expanded=False):
        st.markdown(
            """
            - **자동:** 도로 분할 경계로 호모그래피를 추정합니다.
            - **수동:** 도로 평면의 네 기준점을 직접 선택하고 BEV 결과를 즉시 확인합니다.
            - **측정 설정 JSON:** 렌즈 왜곡 보정과 저장된 호모그래피를 적용하며 자동/수동 선택보다 우선합니다.
            - 실측값이 없으면 기본 도로 폭 5.0m를 사용해 항상 m 단위로 임시 변환합니다.
            - 같은 카메라의 ArUco 사진을 3~5장 이상 보정하면 임시 축척 대신 반복 보정값을 적용합니다.
            """
        )

    left, right = st.columns([2, 1])
    with left:
        image_file = st.file_uploader("도로 이미지", type=["jpg", "jpeg", "png", "webp"])
    with right:
        config_file = st.file_uploader("측정 설정 JSON (선택)", type=["json"])
        homography_choice = st.radio(
            "호모그래피 방식",
            ("자동", "수동"),
            horizontal=True,
            help="자동은 도로 분할 경계를 사용하고, 수동은 이미지에서 네 기준점을 직접 선택합니다.",
        )
        known_road_width_m = st.number_input(
            "미터 변환 기준 도로 폭(m)",
            min_value=0.5,
            value=5.0,
            step=0.1,
            help="실측값이 없다면 기본 5.0m를 유지합니다. 결과에는 임시 추정값으로 표시됩니다.",
        )
        road_width_is_measured = st.checkbox(
            "현장에서 실측한 도로 폭입니다",
            value=False,
            help="선택하지 않으면 입력값을 임시 가정값으로 취급합니다.",
        )
        reference_vehicle_width_m = st.number_input(
            "기준 차량 폭(m)", min_value=0.5, value=2.5, step=0.1
        )
        rotation_label = st.selectbox(
            "이미지 회전",
            ("회전 안 함", "오른쪽 90°", "180°", "왼쪽 90°"),
            help="사진의 EXIF 방향은 먼저 자동 보정됩니다.",
        )
        detection_confidence = st.slider(
            "객체 탐지 최소 신뢰도", 0.05, 0.80, 0.20, 0.05
        )

        aruco_scale = st.session_state.get("aruco_meters_per_pixel")
        if aruco_scale is not None:
            st.success(f"ArUco 보정 축척 적용 중: {aruco_scale:.8f} m/px")
            if st.button("ArUco 보정값 해제"):
                st.session_state.pop("aruco_meters_per_pixel", None)
                st.session_state.pop("aruco_calibration", None)
                st.rerun()
        else:
            st.caption("ArUco 보정 전에는 위 도로 폭을 기준으로 임시 m 값을 계산합니다.")

    rotation_degrees = {
        "회전 안 함": 0,
        "오른쪽 90°": 90,
        "180°": 180,
        "왼쪽 90°": 270,
    }[rotation_label]

    config: MeasurementConfig | None = None
    if config_file is not None:
        try:
            config = MeasurementConfig.from_json(config_file.getvalue())
            st.success("측정 설정 JSON의 캘리브레이션과 호모그래피를 적용합니다.")
        except (ValueError, json.JSONDecodeError) as error:
            st.error(f"측정 설정을 읽지 못했습니다: {error}")

    manual_points_original: np.ndarray | None = None
    manual_selection_ready = homography_choice != "수동" or config is not None

    if image_file is not None:
        source_image = prepare_image(image_file.getvalue(), rotation_degrees)
        if homography_choice == "수동" and config is None:
            click_preview = make_display_preview(source_image, MANUAL_PREVIEW_MAX_SIZE_PX)
            image_identity = hashlib.sha1(
                image_file.getvalue() + str(rotation_degrees).encode("ascii")
            ).hexdigest()[:16]
            if st.session_state.get("manual_image_identity") != image_identity:
                st.session_state.manual_image_identity = image_identity
                st.session_state.manual_homography_points = []
                st.session_state.manual_last_click = None
                st.session_state.manual_reset_nonce = (
                    st.session_state.get("manual_reset_nonce", 0) + 1
                )

            points: list[tuple[int, int]] = st.session_state.setdefault(
                "manual_homography_points", []
            )
            st.subheader("수동 호모그래피 설정")
            st.info(
                "도로 평면을 ① 먼 왼쪽 → ② 먼 오른쪽 → "
                "③ 가까운 오른쪽 → ④ 가까운 왼쪽 순서로 클릭하세요."
            )
            point_names = ("먼 왼쪽", "먼 오른쪽", "가까운 오른쪽", "가까운 왼쪽")
            next_name = point_names[len(points)] if len(points) < 4 else "선택 완료"
            st.write(f"선택 진행: **{len(points)}/4** · 다음 점: **{next_name}**")

            selection_col, preview_col = st.columns(2)
            with selection_col:
                st.caption("기준점 선택 이미지")
                marked_preview = draw_homography_points(click_preview, points)
                click = streamlit_image_coordinates(
                    marked_preview,
                    width=click_preview.width,
                    key=(
                        f"manual_homography_{image_identity}_"
                        f"{st.session_state.manual_reset_nonce}"
                    ),
                    cursor="crosshair",
                )
                if click is not None and len(points) < 4:
                    click_id = (click.get("x"), click.get("y"), click.get("unix_time"))
                    if click_id != st.session_state.manual_last_click:
                        points.append((int(click["x"]), int(click["y"])))
                        st.session_state.manual_last_click = click_id
                        st.rerun()

            if len(points) == 4:
                original_points = preview_points_to_original(
                    points, click_preview.size, source_image.size
                )
                manual_points_original = np.asarray(original_points, dtype=np.float32)
                manual_selection_ready = True
                try:
                    preview_transform = build_manual_homography(manual_points_original)
                except ValueError as error:
                    with preview_col:
                        st.error(f"호모그래피 미리보기를 만들 수 없습니다: {error}")
                    manual_selection_ready = False
                else:
                    bev_preview = cv2.warpPerspective(
                        np.asarray(source_image),
                        preview_transform.matrix,
                        preview_transform.output_size,
                    )
                    with preview_col:
                        st.caption("호모그래피 결과 미리보기(BEV)")
                        st.image(bev_preview, width="stretch")
                        st.success("BEV 결과를 확인했습니다. 아래에서 분석을 실행하세요.")
            else:
                with preview_col:
                    st.caption("호모그래피 결과 미리보기(BEV)")
                    st.info("기준점 네 개를 선택하면 이곳에 BEV 결과가 바로 표시됩니다.")

            reset_col, status_col = st.columns([1, 3])
            with reset_col:
                if st.button("기준점 초기화", width="stretch"):
                    st.session_state.manual_homography_points = []
                    st.session_state.manual_last_click = None
                    st.session_state.manual_reset_nonce += 1
                    st.rerun()
            with status_col:
                if manual_selection_ready:
                    st.success("수동 기준점 선택과 호모그래피 미리보기가 완료되었습니다.")
                else:
                    st.warning("유효한 기준점 네 개를 선택해야 분석할 수 있습니다.")
        else:
            display_preview = make_display_preview(source_image, PREVIEW_MAX_SIZE_PX)
            st.subheader("입력 이미지")
            st.image(
                display_preview,
                caption=(
                    f"{rotation_label} · 원본 {source_image.width}×{source_image.height}px · "
                    f"미리보기 {display_preview.width}×{display_preview.height}px"
                ),
                width=display_preview.width,
            )
            if homography_choice == "자동" and config is None:
                st.info("자동 호모그래피 결과는 분석 실행 후 결과 페이지에서 확인할 수 있습니다.")

        st.caption("웹 미리보기만 축소하며 AI 분석은 회전된 원본 해상도를 사용합니다.")
        if config is not None:
            st.caption("측정 설정 JSON의 호모그래피가 자동/수동 선택보다 우선 적용됩니다.")
        if config is not None and rotation_degrees:
            st.warning("측정 설정의 기준점도 현재 회전 방향의 이미지에서 생성되어야 합니다.")

    analyze_clicked = st.button(
        "도로 폭 분석 실행",
        type="primary",
        disabled=(
            image_file is None
            or (config_file is not None and config is None)
            or not manual_selection_ready
        ),
        width="stretch",
    )

    if analyze_clicked and image_file is not None:
        try:
            with st.spinner("도로와 장애물을 분석하고 BEV에서 통행 폭을 계산하고 있습니다."):
                image_rgb = np.asarray(
                    prepare_image(image_file.getvalue(), rotation_degrees)
                )
                result = analyze_image(
                    image_rgb,
                    config,
                    detection_confidence,
                    auto_homography=homography_choice == "자동",
                    manual_homography_points=manual_points_original,
                    known_road_width_m=known_road_width_m,
                    reference_vehicle_width_m=reference_vehicle_width_m,
                    meters_per_pixel_override=st.session_state.get(
                        "aruco_meters_per_pixel"
                    ),
                    road_width_is_measured=road_width_is_measured,
                )
        except Exception as error:
            st.error("분석을 완료하지 못했습니다.")
            st.exception(error)
        else:
            st.session_state.analysis_result = result
            st.session_state.analysis_source_name = image_file.name
            st.session_state.analysis_rotation_degrees = rotation_degrees
            st.session_state.analysis_config = config
            st.switch_page(RESULTS_PAGE)


def render_aruco_calibration_page() -> None:
    st.title("ArUco 미터 축척 보정")
    st.caption("고정된 카메라의 호모그래피는 유지하고, 반복 촬영한 마커로 px→m 축척을 보정합니다.")

    result = st.session_state.get("analysis_result")
    if (
        result is None
        or result.homography_matrix is None
        or result.homography_reference_size is None
    ):
        st.info("먼저 입력 페이지에서 자동 또는 수동 호모그래피 분석을 한 번 실행하세요.")
        return

    st.info(
        "같은 카메라 위치·줌·회전으로 촬영하세요. 마커를 도로에 평평하게 놓고 "
        "한 변을 도로 폭 방향과 평행하게 맞춘 뒤, 가까운 곳·중간·먼 곳 등 "
        "서로 다른 위치에서 최소 3장(권장 5장 이상) 촬영하면 좋습니다."
    )

    settings_left, settings_right = st.columns(2)
    with settings_left:
        marker_size_cm = st.number_input(
            "인쇄 후 측정한 마커 한 변 길이(cm)",
            min_value=5.0,
            value=20.0,
            step=1.0,
            help="검은색 정사각형 바깥쪽 한 변을 자로 실측한 값을 입력하세요.",
        )
    with settings_right:
        dictionary_name = st.selectbox(
            "ArUco 사전",
            tuple(ARUCO_DICTIONARIES),
            index=0,
        )

    marker = cv2.aruco.generateImageMarker(
        cv2.aruco.getPredefinedDictionary(ARUCO_DICTIONARIES[dictionary_name]),
        0,
        800,
    )
    encoded_ok, encoded_marker = cv2.imencode(".png", marker)
    if encoded_ok:
        st.download_button(
            "ID 0 ArUco 마커 PNG 다운로드",
            encoded_marker.tobytes(),
            file_name=f"aruco_{dictionary_name}_id0.png",
            mime="image/png",
        )

    calibration_files = st.file_uploader(
        "ArUco 보정 사진 3장 이상",
        type=["jpg", "jpeg", "png", "webp"],
        accept_multiple_files=True,
        key="aruco_calibration_files",
    )
    calibrate_clicked = st.button(
        "ArUco 반복 보정 실행",
        type="primary",
        disabled=len(calibration_files) < 3,
        width="stretch",
    )

    if calibrate_clicked:
        rotation_degrees = st.session_state.get("analysis_rotation_degrees", 0)
        config = st.session_state.get("analysis_config")
        images_rgb: list[np.ndarray] = []
        for calibration_file in calibration_files:
            image_rgb = np.asarray(
                prepare_image(calibration_file.getvalue(), rotation_degrees)
            )
            if config is not None:
                image_rgb = undistort_image(image_rgb, config)
            images_rgb.append(image_rgb)

        try:
            calibration = calibrate_aruco_scale(
                images_rgb,
                result.homography_matrix,
                result.homography_reference_size,
                marker_size_cm / 100.0,
                dictionary_name=dictionary_name,
            )
        except ValueError as error:
            st.error(f"ArUco 보정에 실패했습니다: {error}")
        else:
            st.session_state.aruco_meters_per_pixel = calibration.meters_per_pixel
            st.session_state.aruco_calibration = calibration
            st.success(
                f"보정 완료: {calibration.meters_per_pixel:.8f} m/px · "
                f"유효 사진 {len(calibration.sample_values)}장 · "
                f"검출 마커 {calibration.detected_markers}개"
            )
            st.dataframe(
                [
                    {"사진": index, "측정 축척(m/px)": f"{value:.8f}"}
                    for index, value in enumerate(calibration.sample_values, start=1)
                ],
                hide_index=True,
                width="stretch",
            )
            if calibration.relative_spread > 0.05:
                st.warning(
                    f"사진 간 보정값 산포가 {calibration.relative_spread:.1%}로 큽니다. "
                    "마커 방향·평탄도·원거리 호모그래피 기준점을 점검하고 사진을 더 추가하세요."
                )
            else:
                st.success(
                    f"사진 간 강건 표준 산포: {calibration.relative_spread:.1%}. "
                    "입력 페이지에서 다시 분석하면 이 보정값이 적용됩니다."
                )


SETUP_PAGE = st.Page(
    render_setup_page,
    title="1. 입력 및 호모그래피",
    icon=":material/transform:",
    default=True,
)
RESULTS_PAGE = st.Page(
    render_results_page,
    title="2. 도로 폭 분석 결과",
    icon=":material/straighten:",
)
ARUCO_PAGE = st.Page(
    render_aruco_calibration_page,
    title="3. ArUco 축척 보정",
    icon=":material/grid_on:",
)

navigation = st.navigation([SETUP_PAGE, RESULTS_PAGE, ARUCO_PAGE], position="top")
navigation.run()
