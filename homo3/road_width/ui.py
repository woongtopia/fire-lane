from __future__ import annotations

import streamlit as st

from .pipeline import AnalysisResult


def render_analysis_result(result: AnalysisResult, source_name: str | None = None) -> None:
    st.title("도로 폭 분석 결과")
    if source_name:
        st.caption(f"분석 이미지: {source_name}")
    st.caption(f"호모그래피 방식: {result.homography_mode}")

    measurement = result.measurement
    if measurement.metric_available:
        road_value = f"{measurement.road_width_m:.2f} m" if measurement.road_width_m is not None else "계산 실패"
        passage_value = f"{measurement.passage_width_m:.2f} m" if measurement.passage_width_m is not None else "계산 실패"
        pass_value = ("가능" if measurement.can_pass else "불가능") if measurement.can_pass is not None else "판정 불가"
    else:
        road_value = f"{measurement.road_width_px:.0f} px" if measurement.road_width_px is not None else "계산 실패"
        passage_value = f"{measurement.passage_width_px:.0f} px" if measurement.passage_width_px is not None else "계산 실패"
        pass_value = "판정 불가 (m 단위 축척 필요)"

    scale_labels = {
        "provisional": "임시 도로폭 가정값",
        "measured_road": "입력한 실측 도로폭",
        "aruco": "ArUco 반복 보정값",
        "config": "측정 설정 JSON",
    }
    scale_label = scale_labels.get(measurement.metric_scale_source, "축척 없음")
    if measurement.metric_scale_source == "provisional":
        st.warning(
            "현재 m 값은 임시 도로 폭을 기준으로 변환한 추정값입니다. "
            "반복 측정의 오차는 일관되게 유지되지만 절대값에는 편향이 있을 수 있습니다."
        )
    elif measurement.metric_scale_source == "aruco":
        st.success("ArUco 마커 반복 촬영으로 보정한 m/px 축척을 적용했습니다.")
    if measurement.meters_per_pixel is not None:
        st.caption(
            f"미터 변환 기준: {scale_label} · "
            f"{measurement.meters_per_pixel:.8f} m/px"
        )

    summary_left, summary_right = st.columns(2)
    with summary_left:
        st.metric("도로 전체 폭", road_value)
        st.metric("좌측 장애물", measurement.left_obstacle or "없음")
        st.metric("우측 장애물", measurement.right_obstacle or "없음")
    with summary_right:
        st.metric("장애물을 제외한 최소 통행 가능 폭", passage_value)
        st.metric("기준 차량 폭", f"{measurement.reference_vehicle_width_m:.2f} m")
        st.metric("통행 가능 여부", pass_value)

    st.subheader("분석 시각화")
    visual_left, visual_right = st.columns(2)
    with visual_left:
        st.image(
            result.annotated_image,
            caption=f"도로 분할·객체 탐지·호모그래피 기준점 (도로 신뢰도 {result.road_confidence:.0%})",
            width="stretch",
        )
    with visual_right:
        if result.birdseye_image is not None:
            st.image(
                result.birdseye_image,
                caption="호모그래피 결과(BEV)와 도로·통행 폭",
                width="stretch",
            )
        else:
            st.info("호모그래피 결과를 생성하지 못했습니다. 경고 내용을 확인하세요.")

    if result.detections:
        st.subheader("탐지 객체")
        rows = [
            {"번호": f"O{index}", "객체": detection.label, "신뢰도": f"{detection.score:.1%}"}
            for index, detection in enumerate(result.detections, start=1)
        ]
        st.dataframe(rows, hide_index=True, width="stretch")

    for warning in measurement.warnings:
        st.warning(warning)


def render_results_page() -> None:
    result = st.session_state.get("analysis_result")
    if result is None:
        st.title("도로 폭 분석 결과")
        st.info("아직 분석 결과가 없습니다. 먼저 입력 및 호모그래피 페이지에서 분석을 실행하세요.")
        return
    render_analysis_result(result, st.session_state.get("analysis_source_name"))
