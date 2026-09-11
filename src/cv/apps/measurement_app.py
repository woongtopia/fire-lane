from __future__ import annotations

import json

import streamlit as st

from cv.measurement import WidthJudgmentError, judge_width
from cv.paths import MEASUREMENT_EXAMPLE

EXAMPLE_PATH = MEASUREMENT_EXAMPLE


def _measurement_exports(result: dict) -> tuple[dict, dict]:
    """Return decision-free detailed and summary payloads for download."""
    excluded = {"status", "can_pass", "reason_code", "reason", "required_width_m"}
    details = {key: value for key, value in result.items() if key not in excluded}
    summary_keys = (
        "output_unit",
        "quality_status",
        "quality_reason_codes",
        "minimum_road_width_m",
        "maximum_occupied_width_m",
        "minimum_passable_width_m",
        "minimum_passable_width_hard_m",
        "minimum_section_station_m",
        "minimum_hard_section_station_m",
        "metadata",
        "timing",
    )
    return details, {key: details[key] for key in summary_keys}


def _render_timing(timing: dict) -> None:
    st.subheader("실제 실행 시간")
    st.metric("전체 실행 시간", f"{timing['total_s']:.3f} 초")
    st.caption(f"단위: {timing['unit']} · 시계: {timing['clock']}")
    st.dataframe(
        [
            {
                "단계": stage["name"],
                "분류": stage["category"],
                "상태": stage["status"],
                "실행 시간(초)": stage["duration_s"],
            }
            for stage in timing["stages"]
        ],
        width="stretch",
        hide_index=True,
    )


def _plan_view_spec(result: dict) -> dict:
    """Build a local road-axis view exclusively from measurement-core sections."""
    boundaries = []
    sections = []
    obstacles = []
    for row in result["sections"]:
        station = row["station_m"]
        road_left, road_right = row["road_interval_m"]
        boundaries.extend(
            (
                {"side": "좌측 경계", "lateral_m": road_left, "station_m": station},
                {"side": "우측 경계", "lateral_m": road_right, "station_m": station},
            )
        )
        sections.append(
            {
                "station_m": station,
                "start_m": road_left,
                "end_m": road_right,
                "road_width_m": row["road_width_m"],
                "hard_width_m": row["hard_passable_width_m"],
                "passable_width_m": row["passable_width_m"],
            }
        )
        object_ids = ", ".join(row["active_object_ids"]) or "없음"
        for start, end in row["blocked_intervals_m"]:
            obstacles.append(
                {
                    "station_m": station,
                    "start_m": start,
                    "end_m": end,
                    "object_ids": object_ids,
                }
            )

    x_axis = {"field": "lateral_m", "type": "quantitative", "title": "횡방향 거리 (m)"}
    y_axis = {"field": "station_m", "type": "quantitative", "title": "종방향 위치 (m)"}
    return {
        "height": 520,
        "layer": [
            {
                "data": {"values": sections},
                "mark": {"type": "rule", "color": "#94a3b8", "opacity": 0.25},
                "encoding": {
                    "x": {"field": "start_m", "type": "quantitative", "title": "횡방향 거리 (m)"},
                    "x2": {"field": "end_m"},
                    "y": y_axis,
                    "tooltip": [
                        {"field": "station_m", "type": "quantitative", "title": "위치(m)"},
                        {"field": "road_width_m", "type": "quantitative", "title": "도로 폭(m)"},
                        {"field": "hard_width_m", "type": "quantitative", "title": "고정 장애물 기준(m)"},
                        {"field": "passable_width_m", "type": "quantitative", "title": "전체 유효 폭(m)"},
                    ],
                },
            },
            {
                "data": {"values": boundaries},
                "mark": {"type": "line", "strokeWidth": 3},
                "encoding": {
                    "x": x_axis,
                    "y": y_axis,
                    "color": {
                        "field": "side",
                        "type": "nominal",
                        "title": "도로 경계",
                        "scale": {"range": ["#2563eb", "#0f766e"]},
                    },
                },
            },
            {
                "data": {"values": obstacles},
                "mark": {"type": "rule", "color": "#dc2626", "strokeWidth": 8},
                "encoding": {
                    "x": {"field": "start_m", "type": "quantitative"},
                    "x2": {"field": "end_m"},
                    "y": y_axis,
                    "tooltip": [
                        {"field": "station_m", "type": "quantitative", "title": "위치(m)"},
                        {"field": "object_ids", "type": "nominal", "title": "영향 객체"},
                    ],
                },
            },
            {
                "data": {"values": [{"station_m": result["minimum_section_station_m"]}]},
                "mark": {"type": "rule", "color": "#f59e0b", "strokeWidth": 3},
                "encoding": {"y": y_axis},
            },
        ],
        "resolve": {"scale": {"color": "independent"}},
    }


def _render_result(result: dict) -> None:
    metrics = st.columns(4)
    metrics[0].metric(
        "전체 장애물 기준 최소 유효 폭",
        f"{result['minimum_passable_width_m']:.3f} m",
    )
    metrics[1].metric(
        "고정 장애물 기준 최소 폭",
        f"{result['minimum_passable_width_hard_m']:.3f} m",
    )
    metrics[2].metric("최소 폭 위치", f"{result['minimum_section_station_m']:.3f} m")
    metrics[3].metric("품질 상태", result["quality_status"])

    quality_reasons = result["quality_reason_codes"]
    if quality_reasons:
        st.warning("품질 사유: " + ", ".join(quality_reasons))
    else:
        st.info("품질 사유 코드가 없습니다.")

    _render_timing(result["timing"])

    st.subheader("입력 평면도와 측정 단면")
    st.caption(
        "가로축은 도로 횡방향, 세로축은 종방향입니다. "
        "파란·청록 선은 경계, 회색 선은 측정 단면, 빨간 선은 장애물 점유 구간, "
        "주황 선은 전체 장애물 기준 최소 폭 위치입니다."
    )
    st.vega_lite_chart(spec=_plan_view_spec(result), width="stretch")

    st.subheader("단면별 측정값")
    table_rows = [
        {
            "종방향 위치(m)": row["station_m"],
            "원래 도로 폭(m)": row["road_width_m"],
            "고정 장애물 점유 폭(m)": row["hard_occupied_width_m"],
            "고정 장애물 기준 폭(m)": row["hard_passable_width_m"],
            "전체 장애물 점유 폭(m)": row["occupied_width_m"],
            "전체 장애물 기준 유효 폭(m)": row["passable_width_m"],
            "고정 장애물": ", ".join(row["hard_active_object_ids"]),
            "전체 영향 객체": ", ".join(row["active_object_ids"]),
            "점유 구간(m)": row["blocked_intervals_m"],
        }
        for row in result["sections"]
    ]
    st.dataframe(table_rows, width="stretch", hide_index=True)

    details, summary = _measurement_exports(result)
    st.subheader("측정 JSON")
    detail_tab, summary_tab = st.tabs(["계산 상세", "측정 결과"])
    with detail_tab:
        st.json(details)
        st.download_button(
            "계산 상세 JSON 다운로드",
            data=json.dumps(details, ensure_ascii=False, indent=2).encode("utf-8"),
            file_name="measurement_details.json",
            mime="application/json",
        )
    with summary_tab:
        st.json(summary)
        st.download_button(
            "측정 결과 JSON 다운로드",
            data=json.dumps(summary, ensure_ascii=False, indent=2).encode("utf-8"),
            file_name="measurement_result.json",
            mime="application/json",
        )


st.set_page_config(page_title="유효 통행 폭 측정", page_icon="📏", layout="wide")
st.title("유효 통행 폭 단독 측정")
st.caption(
    "Homography 적용이 끝난 지면 좌표를 실제 measurement 모듈로 계산합니다. "
    "이 화면은 폭 측정 결과만 보여주며 통행 가능·불가를 판정하지 않습니다."
)

with st.sidebar:
    st.header("화면 범위")
    st.write("- 좌우 도로 경계와 장애물 지면 좌표 입력")
    st.write("- 입력 평면도와 횡단면 시각화")
    st.write("- 도로·고정 장애물·전체 장애물 기준 폭 확인")
    st.info("캘리브레이션, H 계산, 객체탐지와 GIS 최종 판정은 수행하지 않습니다.")

st.subheader("지면 좌표 JSON")
uploaded = st.file_uploader("입력 JSON 업로드", type=["json"])
default_text = EXAMPLE_PATH.read_text(encoding="utf-8")
if uploaded is not None:
    try:
        default_text = uploaded.getvalue().decode("utf-8-sig")
    except UnicodeDecodeError:
        st.error("JSON 파일은 UTF-8로 저장해야 합니다.")
        default_text = ""
json_text = st.text_area(
    "좌우 경계와 장애물 접촉 구간 또는 고정 장애물 점유 폴리곤을 입력합니다.",
    value=default_text,
    height=480,
)

payload: dict | None = None
try:
    payload = json.loads(json_text)
except json.JSONDecodeError as exc:
    st.error(f"JSON 형식 오류: {exc}")

if payload is not None and payload.get("config", {}).get("required_width") is not None:
    st.error(
        "이 단독 측정 화면에서는 임계폭과 최종 판정을 사용하지 않습니다. "
        "config.required_width를 null로 바꿔 주세요."
    )
    payload = None

# A result must never appear to belong to newly edited coordinates.
input_signature = json.dumps(payload, sort_keys=True, ensure_ascii=False)
if st.session_state.get("width_result_signature") != input_signature:
    st.session_state.pop("width_result", None)
    st.session_state.pop("width_failure_timing", None)
    st.session_state.pop("width_failure_message", None)

if st.button("유효 통행 폭 측정", type="primary", width="stretch", key="calculate_width"):
    if payload is None:
        st.error("판정 임계폭이 없는 올바른 입력 JSON을 준비해 주세요.")
    else:
        try:
            st.session_state["width_result"] = judge_width(payload)
            st.session_state["width_result_signature"] = input_signature
            st.session_state.pop("width_failure_timing", None)
            st.session_state.pop("width_failure_message", None)
        except WidthJudgmentError as exc:
            st.session_state.pop("width_result", None)
            st.session_state["width_result_signature"] = input_signature
            st.session_state["width_failure_timing"] = exc.timing
            st.session_state["width_failure_message"] = str(exc)
            st.error(f"입력 또는 도로 기하 오류: {exc}")
        except Exception as exc:
            st.session_state.pop("width_result", None)
            st.error(f"예상하지 못한 오류: {exc}")

if "width_result" in st.session_state:
    st.divider()
    _render_result(st.session_state["width_result"])
elif st.session_state.get("width_failure_timing") is not None:
    st.divider()
    st.error("측정 실패: " + st.session_state["width_failure_message"])
    _render_timing(st.session_state["width_failure_timing"])
