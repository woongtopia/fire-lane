from __future__ import annotations

import hashlib
from datetime import date, datetime, time, timedelta, timezone

import cv2
import numpy as np
import streamlit as st

from cv.input.change_gate import (
    ChangeGate,
    FrameInput,
    FrameMetadata,
    GateAction,
    GateConfig,
    InMemoryReferenceStore,
    ReasonCode,
    ReferenceSnapshot,
    ReferenceStoreError,
)

KST = timezone(timedelta(hours=9))
STORE_KEY = "change_gate_ui_memory_store"
RUN_KEY = "change_gate_ui_run"
SIGNATURE_KEY = "change_gate_ui_signature"


def _aware_datetime(day: date, clock: time) -> datetime:
    return datetime.combine(day, clock, tzinfo=KST)


def _datetime_inputs(label: str, initial: datetime, key: str) -> datetime:
    columns = st.columns(2)
    selected_day = columns[0].date_input(
        f"{label} 날짜",
        value=initial.date(),
        key=f"{key}_date",
    )
    selected_time = columns[1].time_input(
        f"{label} 시각",
        value=initial.timetz().replace(tzinfo=None),
        step=60,
        key=f"{key}_time",
    )
    return _aware_datetime(selected_day, selected_time)


def _decode_size(data: bytes) -> tuple[int, int]:
    encoded = np.frombuffer(data, dtype=np.uint8)
    image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("이미지 파일을 읽을 수 없습니다.")
    return int(image.shape[1]), int(image.shape[0])


def _make_frame(
    *,
    image_bytes: bytes,
    frame_id: str,
    observation_id: str,
    camera_id: str,
    lens_id: str,
    capture_mode: str,
    capture_session_id: str,
    captured_at: datetime,
    masked: bool,
    quality_passed: bool,
) -> FrameInput:
    return FrameInput(
        metadata=FrameMetadata(
            frame_id=frame_id,
            observation_id=observation_id,
            camera_id=camera_id,
            lens_id=lens_id,
            capture_mode=capture_mode,
            capture_session_id=capture_session_id,
            captured_at=captured_at,
            image_size=_decode_size(image_bytes),
            masked=masked,
            quality_passed=quality_passed,
        ),
        image_bytes=image_bytes,
    )


def _sha256(data: bytes | None) -> str | None:
    return None if data is None else hashlib.sha256(data).hexdigest()


def _format_metric(value: int | float | None) -> str:
    if value is None:
        return "미산출"
    if isinstance(value, int):
        return f"{value:,}"
    return f"{value:.6f}"


st.set_page_config(page_title="변화 게이트 단독 테스트", page_icon="🚦", layout="wide")
st.title("변화 게이트 단독 테스트")
st.warning(
    "개발 검증 화면입니다. 마스킹 완료 이미지만 올리세요. "
    "H 유효성은 이 화면에서 판정하지 않습니다."
)

if STORE_KEY not in st.session_state:
    st.session_state[STORE_KEY] = InMemoryReferenceStore()
memory_store: InMemoryReferenceStore = st.session_state[STORE_KEY]

now = datetime.now(KST).replace(second=0, microsecond=0)

with st.sidebar:
    st.header("게이트 설정")
    observe_only = st.checkbox(
        "관찰 모드 (실제 생략 안 함)",
        value=True,
        help="후보가 skip_cv여도 최종 action은 run_cv로 유지합니다.",
    )
    force_minutes = st.number_input(
        "주기적 전체 CV 간격 (분)",
        min_value=1,
        max_value=10080,
        value=30,
        step=1,
    )
    params_version = st.text_input("게이트 설정 버전", value="change-gate-v1")
    evaluated_at = _datetime_inputs("판정", now, "evaluated_at")
    st.caption("모든 입력 시각은 Asia/Seoul(+09:00) 기준입니다.")

st.subheader("1. 관측점과 이미지")
observation_id = st.text_input("관측점 ID", value="OBS-001")
reference_source = st.radio(
    "기준 프레임 출처",
    ["기준 이미지 업로드", "이 세션에서 명시적으로 승격한 기준"],
    horizontal=True,
)

image_columns = st.columns(2)
with image_columns[0]:
    st.markdown("#### 기준 마스킹 이미지")
    reference_upload = None
    reference_masked = True
    if reference_source == "기준 이미지 업로드":
        reference_upload = st.file_uploader(
            "기준 이미지",
            type=["jpg", "jpeg", "png", "bmp", "tif", "tiff", "webp"],
            key="reference_upload",
        )
        reference_masked = st.checkbox(
            "기준 이미지가 마스킹 완료됨",
            value=False,
            key="reference_masked",
        )
        if reference_upload is not None:
            reference_bytes_for_preview = reference_upload.getvalue()
            st.image(reference_bytes_for_preview, caption=reference_upload.name)
            try:
                width, height = _decode_size(reference_bytes_for_preview)
                st.caption(f"감지 해상도: {width}×{height}px")
            except ValueError as exc:
                st.error(str(exc))
    else:
        promoted = memory_store.load(observation_id)
        if promoted is None:
            st.info("아래의 명시적 승격 버튼으로 세션 기준을 먼저 만드세요.")
        else:
            st.image(promoted.frame.image_bytes, caption=promoted.reference_id)
            width, height = promoted.frame.metadata.image_size
            st.success(f"세션 기준 사용: {promoted.reference_id} · {width}×{height}px")

with image_columns[1]:
    st.markdown("#### 현재 마스킹 이미지")
    current_upload = st.file_uploader(
        "현재 이미지",
        type=["jpg", "jpeg", "png", "bmp", "tif", "tiff", "webp"],
        key="current_upload",
    )
    current_masked = st.checkbox(
        "현재 이미지가 마스킹 완료됨",
        value=False,
        key="current_masked",
    )
    current_quality_passed = st.checkbox(
        "채팅4 입력 품질 검사 통과",
        value=True,
        key="current_quality_passed",
    )
    if current_upload is not None:
        current_bytes_for_preview = current_upload.getvalue()
        st.image(current_bytes_for_preview, caption=current_upload.name)
        try:
            width, height = _decode_size(current_bytes_for_preview)
            st.caption(f"감지 해상도: {width}×{height}px")
        except ValueError as exc:
            st.error(str(exc))

st.subheader("2. 기준·현재 메타데이터")
metadata_columns = st.columns(2)
with metadata_columns[0]:
    st.markdown("#### 기준 프레임")
    reference_id = st.text_input("기준 ID", value="REF-001")
    reference_frame_id = st.text_input("기준 frame_id", value="FRAME-REFERENCE")
    reference_camera_id = st.text_input("기준 camera_id", value="CAM-001")
    reference_lens_id = st.text_input("기준 lens_id", value="1x-main")
    reference_capture_mode = st.selectbox(
        "기준 촬영 모드",
        ["video", "photo"],
        key="reference_capture_mode",
    )
    reference_session_id = st.text_input("기준 촬영 세션", value="SESSION-001")
    reference_captured_at = _datetime_inputs(
        "기준 촬영",
        now - timedelta(minutes=10),
        "reference_captured_at",
    )
    last_full_cv_at = _datetime_inputs(
        "마지막 전체 CV 완료",
        now - timedelta(minutes=9),
        "last_full_cv_at",
    )
    reference_params_version = st.text_input(
        "기준 설정 버전",
        value="change-gate-v1",
    )

with metadata_columns[1]:
    st.markdown("#### 현재 프레임")
    current_frame_id = st.text_input("현재 frame_id", value="FRAME-CURRENT")
    current_camera_id = st.text_input("현재 camera_id", value="CAM-001")
    current_lens_id = st.text_input("현재 lens_id", value="1x-main")
    current_capture_mode = st.selectbox(
        "현재 촬영 모드",
        ["video", "photo"],
        key="current_capture_mode",
    )
    current_session_id = st.text_input("현재 촬영 세션", value="SESSION-001")
    current_captured_at = _datetime_inputs(
        "현재 촬영",
        now - timedelta(minutes=1),
        "current_captured_at",
    )

reference_bytes = reference_upload.getvalue() if reference_upload is not None else None
current_bytes = current_upload.getvalue() if current_upload is not None else None
promoted_reference = memory_store.load(observation_id)
active_reference_hash = (
    _sha256(reference_bytes)
    if reference_source == "기준 이미지 업로드"
    else _sha256(promoted_reference.frame.image_bytes) if promoted_reference is not None else None
)
input_signature = (
    reference_source,
    active_reference_hash,
    _sha256(current_bytes),
    observation_id,
    reference_id,
    reference_frame_id,
    reference_camera_id,
    reference_lens_id,
    reference_capture_mode,
    reference_session_id,
    reference_captured_at,
    last_full_cv_at,
    reference_params_version,
    current_frame_id,
    current_camera_id,
    current_lens_id,
    current_capture_mode,
    current_session_id,
    current_captured_at,
    reference_masked,
    current_masked,
    current_quality_passed,
    observe_only,
    force_minutes,
    params_version,
    evaluated_at,
)
if st.session_state.get(SIGNATURE_KEY) != input_signature:
    st.session_state.pop(RUN_KEY, None)
    st.session_state[SIGNATURE_KEY] = input_signature

reference_available = (
    reference_upload is not None
    if reference_source == "기준 이미지 업로드"
    else promoted_reference is not None
)
can_evaluate = (
    reference_available
    and current_upload is not None
    and current_masked
    and (reference_masked or reference_source != "기준 이미지 업로드")
)

if st.button(
    "변화 게이트 판정 실행",
    type="primary",
    width="stretch",
    disabled=not can_evaluate,
):
    try:
        assert current_bytes is not None
        current_frame = _make_frame(
            image_bytes=current_bytes,
            frame_id=current_frame_id,
            observation_id=observation_id,
            camera_id=current_camera_id,
            lens_id=current_lens_id,
            capture_mode=current_capture_mode,
            capture_session_id=current_session_id,
            captured_at=current_captured_at,
            masked=current_masked,
            quality_passed=current_quality_passed,
        )
        if reference_source == "기준 이미지 업로드":
            assert reference_bytes is not None
            reference_frame = _make_frame(
                image_bytes=reference_bytes,
                frame_id=reference_frame_id,
                observation_id=observation_id,
                camera_id=reference_camera_id,
                lens_id=reference_lens_id,
                capture_mode=reference_capture_mode,
                capture_session_id=reference_session_id,
                captured_at=reference_captured_at,
                masked=reference_masked,
                quality_passed=True,
            )
            reference = ReferenceSnapshot(
                reference_id=reference_id,
                frame=reference_frame,
                last_full_cv_at=last_full_cv_at,
                params_version=reference_params_version,
            )
        else:
            reference = memory_store.load(observation_id)
            if reference is None:
                raise ValueError("이 관측점의 승격된 세션 기준이 없습니다.")

        gate = ChangeGate(
            GateConfig(
                force_full_cv_after=timedelta(minutes=int(force_minutes)),
                params_version=params_version,
                observe_only=observe_only,
            )
        )
        result = gate.evaluate(current_frame, reference, evaluated_at=evaluated_at)
        st.session_state[RUN_KEY] = {
            "result": result,
            "reference_bytes": reference.frame.image_bytes,
            "current_bytes": current_frame.image_bytes,
            "reference_hash": _sha256(reference.frame.image_bytes),
            "current_hash": _sha256(current_frame.image_bytes),
        }
    except (ReferenceStoreError, TypeError, ValueError) as exc:
        st.error(str(exc))

run = st.session_state.get(RUN_KEY)
if run is not None:
    result = run["result"]
    st.subheader("3. 판정 결과")
    if result.action is GateAction.SKIP_CV:
        st.success("최종 결과: 후속 CV 생략")
    else:
        st.warning("최종 결과: 후속 CV 실행")

    summary = st.columns(6)
    summary[0].metric("candidate_action", result.candidate_action.value)
    summary[1].metric("최종 action", result.action.value)
    summary[2].metric("무변화 점수", f"{result.unchanged_confidence:.4f}")
    summary[3].metric("자세 상태", result.pose_status.value)
    summary[4].metric("H 재확인 요청", "예" if result.request_h_recheck else "아니오")
    summary[5].metric("전체 실행시간", f"{result.timing.total_s:.3f} 초")
    st.write("reason_codes:", [reason.value for reason in result.reasons])

    st.markdown("#### exact/hash 비교")
    hash_columns = st.columns(3)
    hash_columns[0].metric(
        "SHA-256 일치",
        "예" if run["reference_hash"] == run["current_hash"] else "아니오",
    )
    hash_columns[1].metric(
        "exact_match 판정",
        "예" if ReasonCode.EXACT_MATCH in result.reasons else "아니오",
    )
    hash_columns[2].metric("입력 허용", "예" if result.input_accepted else "아니오")
    st.code(f"기준  {run['reference_hash']}\n현재  {run['current_hash']}", language=None)

    st.markdown("#### 영상 변화·자세 비교 수치")
    metric_labels = {
        "good_matches": "양호 특징점 매칭 수",
        "inlier_ratio": "정합 인라이어 비율",
        "registration_error_px": "정합 오차(px)",
        "translation_ratio": "평행이동/대각선 비율",
        "rotation_deg": "회전량(deg)",
        "scale_delta": "크기 변화량",
        "overlap_ratio": "유효 중첩 비율",
        "changed_pixel_ratio": "변경 픽셀 비율",
        "changed_edge_ratio": "변경 경계 비율",
        "correlation": "영상 상관계수",
        "brightness_shift": "평균 밝기 차이",
    }
    metric_rows = [
        {
            "항목": metric_labels[name],
            "계약 필드": name,
            "값": _format_metric(value),
        }
        for name, value in result.metrics.to_dict().items()
    ]
    st.dataframe(metric_rows, width="stretch", hide_index=True)

    st.markdown("#### 단계별 실제 경과 시간")
    st.caption("단조 시계(perf_counter_ns)로 측정한 초(s) 값입니다.")
    timing_rows = [stage.to_dict() for stage in result.timing.stages]
    st.dataframe(timing_rows, width="stretch", hide_index=True)
    with st.expander("전체 GateResult JSON"):
        st.json(result.to_dict())

st.subheader("4. 현재 이미지를 기준으로 명시적 승격")
st.info(
    "단독 테스트 화면에서는 승격 기준을 Streamlit 세션 메모리에만 보관합니다. "
    "전체 CV가 성공했다고 확인한 경우에만 버튼을 누르세요."
)
full_cv_succeeded = st.checkbox(
    "현재 이미지의 전체 CV 성공을 확인함",
    value=False,
    key="full_cv_succeeded",
)
can_promote = (
    current_upload is not None
    and current_masked
    and current_quality_passed
    and full_cv_succeeded
    and bool(observation_id.strip())
)
if st.button(
    "현재 이미지를 세션 기준으로 승격",
    width="stretch",
    disabled=not can_promote,
):
    try:
        assert current_bytes is not None
        current_frame = _make_frame(
            image_bytes=current_bytes,
            frame_id=current_frame_id,
            observation_id=observation_id,
            camera_id=current_camera_id,
            lens_id=current_lens_id,
            capture_mode=current_capture_mode,
            capture_session_id=current_session_id,
            captured_at=current_captured_at,
            masked=current_masked,
            quality_passed=current_quality_passed,
        )
        promoted = memory_store.promote_after_full_cv(
            current_frame,
            completed_at=evaluated_at,
            params_version=params_version,
        )
        st.session_state.pop(RUN_KEY, None)
        st.success(
            f"명시적으로 승격했습니다: {promoted.reference_id} · "
            "이 기준은 현재 브라우저 세션에만 존재합니다."
        )
    except (ReferenceStoreError, TypeError, ValueError) as exc:
        st.error(str(exc))
