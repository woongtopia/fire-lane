from __future__ import annotations

import json

import streamlit as st

from cv.measurement import WidthJudgmentError, judge_width
from cv.measurement.synthetic import build_scenarios, evaluate_scenarios
from cv.paths import MEASUREMENT_EXAMPLE

EXAMPLE_PATH = MEASUREMENT_EXAMPLE


def _quick_payload(
    road_width: float,
    road_length: float,
    obstacle_enabled: bool,
    obstacle_left: float,
    obstacle_right: float,
    obstacle_station: float,
    confidence: float,
    min_confidence: float,
    required_width: float | None,
) -> dict:
    objects = []
    if obstacle_enabled:
        objects.append(
            {
                "object_id": "quick-test-object",
                "object_type": "car",
                "category": "vehicle",
                "bbox_px": [100.0, 100.0, 300.0, 400.0],
                "confidence": confidence,
                "ground_contact_px": {
                    "left": [120.0, 400.0],
                    "right": [280.0, 400.0],
                },
                "ground_contact_ground": {
                    "left": [obstacle_left, obstacle_station],
                    "right": [obstacle_right, obstacle_station],
                },
            }
        )
    return {
        "coordinate_unit": "m",
        "calib_id": "quick-test-calib",
        "h_id": "quick-test-h",
        "bearing_deg": 0.0,
        "left_boundary_ground": [[0.0, 0.0], [0.0, road_length]],
        "right_boundary_ground": [[road_width, 0.0], [road_width, road_length]],
        "objects": objects,
        "config": {
            "required_width": required_width,
            "section_interval": 0.5,
            "min_detection_confidence": min_confidence,
            "station_merge_tolerance": 0.0,
            "params_ver": "streamlit-test-v1",
        },
    }


def _render_result(result: dict) -> None:
    status = result["status"]
    if status == "pass":
        st.success("통행 가능")
    elif status == "blocked":
        st.error("통행 불가")
    else:
        st.warning("기준 폭 미설정: 폭만 계산했으며 통행 여부는 판정하지 않았습니다.")

    metrics = st.columns(4)
    metrics[0].metric("판정", status)
    metrics[1].metric("최소 유효 통행폭", f"{result['minimum_passable_width_m']:.3f} m")
    required = result["required_width_m"]
    metrics[2].metric("기준 폭", "미설정" if required is None else f"{required:.3f} m")
    metrics[3].metric("최협소 위치", f"{result['minimum_section_station_m']:.3f} m")

    narrowest = result["narrowest_section"]
    st.write(
        "판정 사유:",
        result["reason_code"],
        f"(영향 객체: {', '.join(narrowest['active_object_ids']) or '없음'})",
    )

    st.subheader("구간별 폭")
    table_rows = [
        {
            "종방향 위치(m)": row["station_m"],
            "도로 폭(m)": row["road_width_m"],
            "유효 통행폭(m)": row["passable_width_m"],
            "영향 객체": ", ".join(row["active_object_ids"]),
            "점유 구간(m)": row["blocked_intervals_m"],
        }
        for row in result["sections"]
    ]
    st.dataframe(table_rows, use_container_width=True, hide_index=True)

    st.subheader("결과 JSON")
    with st.expander("전체 결과 보기"):
        st.json(result)
    result_bytes = json.dumps(result, ensure_ascii=False, indent=2).encode("utf-8")
    st.download_button(
        "결과 JSON 내려받기",
        data=result_bytes,
        file_name="width_judgment_result.json",
        mime="application/json",
    )


st.set_page_config(page_title="유효 통행폭 판정", page_icon="📏", layout="wide")
st.title("실제 유효 통행폭 계산 · 통행 판정")
st.caption(
    "Homography 변환이 끝난 실제 지면 좌표를 입력합니다. "
    "객체 바운딩박스 전체가 아닌 하단 좌우 지면 접점만 계산에 사용합니다."
)

with st.sidebar:
    st.header("이 모듈의 범위")
    st.write("- 실제 지면 좌표 기반 폭 계산")
    st.write("- 가장 긴 연속 빈 구간 계산")
    st.write("- 설정된 기준 폭과 비교")
    st.info("캘리브레이션, H 계산, 객체탐지, 개인정보 마스킹은 수행하지 않습니다.")

input_mode = st.radio(
    "입력 방식", ["빠른 테스트", "JSON 편집 · 업로드", "가상 시나리오 검증"], horizontal=True
)

payload: dict | None = None
if input_mode == "빠른 테스트":
    st.subheader("1. 테스트 도로")
    road_columns = st.columns(2)
    road_width = road_columns[0].number_input("도로 폭 (m)", min_value=0.1, value=4.0, step=0.1)
    road_length = road_columns[1].number_input("측정 구간 길이 (m)", min_value=0.5, value=10.0, step=0.5)

    st.subheader("2. 테스트 장애물")
    obstacle_enabled = st.checkbox("장애물 포함", value=True)
    obstacle_columns = st.columns(4)
    obstacle_left = obstacle_columns[0].number_input("왼쪽 접점 X (m)", value=0.0, step=0.1)
    obstacle_right = obstacle_columns[1].number_input("오른쪽 접점 X (m)", value=1.4, step=0.1)
    obstacle_station = obstacle_columns[2].number_input(
        "장애물 위치 Y (m)", min_value=0.0, value=5.0, step=0.5
    )
    confidence = obstacle_columns[3].number_input(
        "탐지 신뢰도", min_value=0.0, max_value=1.0, value=0.94, step=0.01
    )

    st.subheader("3. 판정 설정")
    setting_columns = st.columns(2)
    min_confidence = setting_columns[0].number_input(
        "최소 탐지 신뢰도", min_value=0.0, max_value=1.0, value=0.5, step=0.05
    )
    apply_required_width = setting_columns[1].checkbox("기준 폭을 적용해 판정", value=False)
    required_width = None
    if apply_required_width:
        required_width = st.number_input(
            "테스트 기준 폭 (m)", min_value=0.1, value=3.0, step=0.1
        )
        st.caption("운영 기준값이 아니라 이 화면에서 통과/차단 동작을 시험하기 위한 입력값입니다.")

    payload = _quick_payload(
        float(road_width),
        float(road_length),
        obstacle_enabled,
        float(obstacle_left),
        float(obstacle_right),
        float(obstacle_station),
        float(confidence),
        float(min_confidence),
        None if required_width is None else float(required_width),
    )
    with st.expander("생성된 입력 JSON 보기"):
        st.json(payload)
elif input_mode == "JSON 편집 · 업로드":
    st.subheader("입력 JSON")
    uploaded = st.file_uploader("JSON 업로드", type=["json"])
    default_text = EXAMPLE_PATH.read_text(encoding="utf-8")
    if uploaded is not None:
        try:
            default_text = uploaded.getvalue().decode("utf-8-sig")
        except UnicodeDecodeError:
            st.error("JSON 파일은 UTF-8로 저장해야 합니다.")
            default_text = ""
    json_text = st.text_area("JSON을 직접 수정할 수 있습니다.", value=default_text, height=480)
    try:
        payload = json.loads(json_text)
    except json.JSONDecodeError as exc:
        st.error(f"JSON 형식 오류: {exc}")
else:
    st.subheader("실제 데이터 없이 가상 좌표로 검증")
    st.warning(
        "모든 좌표·탐지 정보는 합성 데이터입니다. 비교 기준 3m도 테스트용이며 운영 기준이 아닙니다. "
        "현장 측정 정확도나 차량의 실제 주행 가능성을 검증한 결과가 아닙니다."
    )
    cases_by_title = {case.title: case for case in build_scenarios()}
    selected = st.selectbox("검증 시나리오", list(cases_by_title), key="synthetic_scenario")
    case = cases_by_title[selected]
    payload = case.payload
    st.write(case.description)
    st.caption(f"예상 결과: {case.expected_width_m:.3f}m / {case.expected_status}")
    with st.expander("가상 도로·접점 좌표와 입력 JSON"):
        st.json(payload)
    st.download_button(
        "시나리오 입력 JSON 내려받기",
        json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
        file_name=f"test-{case.scenario_id}.json",
        mime="application/json",
    )
    if st.button("전체 가상 시나리오 검증", key="run_all_synthetic"):
        st.session_state["synthetic_batch"] = evaluate_scenarios()
    if "synthetic_batch" in st.session_state:
        rows = st.session_state["synthetic_batch"]
        matched = sum(row["matched"] for row in rows)
        if matched == len(rows):
            st.success(f"{matched} / {len(rows)} 시나리오가 예상 폭·판정·사유와 일치합니다.")
        else:
            st.error(f"{matched} / {len(rows)} 일치: 불일치 사례를 확인하세요.")
        st.dataframe(rows, use_container_width=True, hide_index=True)
        st.download_button(
            "검증 요약 JSON 내려받기",
            json.dumps({"synthetic_only": True, "results": rows}, ensure_ascii=False, indent=2).encode("utf-8"),
            file_name="test-synthetic-summary.json",
            mime="application/json",
        )

# A result must never appear to belong to newly edited coordinates or another scenario.
input_signature = json.dumps([input_mode, payload], sort_keys=True, ensure_ascii=False)
if st.session_state.get("width_result_signature") != input_signature:
    st.session_state.pop("width_result", None)

if st.button("유효 통행폭 계산", type="primary", use_container_width=True, key="calculate_width"):
    if payload is None:
        st.error("올바른 입력 JSON을 준비해 주세요.")
    else:
        try:
            st.session_state["width_result"] = judge_width(payload)
            st.session_state["width_result_signature"] = input_signature
        except WidthJudgmentError as exc:
            st.session_state.pop("width_result", None)
            st.error(f"입력 또는 도로 기하 오류: {exc}")
        except Exception as exc:
            st.session_state.pop("width_result", None)
            st.error(f"예상하지 못한 오류: {exc}")

if "width_result" in st.session_state:
    st.divider()
    _render_result(st.session_state["width_result"])
