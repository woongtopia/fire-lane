"""원본을 저장하지 않는 얼굴·번호판 자동·수동 블러 테스트 화면."""

from __future__ import annotations

import json
from dataclasses import replace
from io import BytesIO

import streamlit as st
from PIL import Image, ImageOps, UnidentifiedImageError
from streamlit_image_coordinates import streamlit_image_coordinates

from cv.privacy import (
    PrivacyRegion,
    S3UploadConfig,
    detect_and_mask_image_bytes,
    mask_image_bytes,
    upload_masked_artifact,
)
from cv.privacy.correction import region_from_drag
from cv.privacy.detector import PRIVACY_MODELS, PanoramaxDetector, registered_model_path


def _clear_result() -> None:
    st.session_state.pop("privacy_masked_artifact", None)
    st.session_state.pop("privacy_result_settings", None)
    st.session_state.pop("privacy_failed_timing", None)
    st.session_state.pop("privacy_manual_regions", None)


def _show_timing(timing: dict | None, label: str) -> None:
    if timing is None:
        st.caption(f"{label}: 시간 미측정(이전 실행 결과)")
        return
    st.metric(f"{label} 실행 시간", f"{timing['total_s']:.3f} 초")
    st.dataframe(timing["stages"], hide_index=True)


def _read_dimensions(image_bytes: bytes) -> tuple[int, int] | None:
    try:
        with Image.open(BytesIO(image_bytes)) as image:
            if (image.format or "").upper() not in {"JPEG", "MPO", "PNG"}:
                return None
            image.seek(0)
            return ImageOps.exif_transpose(image).size
    except (OSError, UnidentifiedImageError):
        return None


def _regions_from_json(value: str) -> list[PrivacyRegion]:
    payload = json.loads(value)
    if not isinstance(payload, list):
        raise ValueError("영역 JSON은 목록이어야 합니다.")
    regions = []
    for item in payload:
        if not isinstance(item, dict):
            raise ValueError("각 영역은 객체여야 합니다.")
        bbox = item.get("bbox_px")
        if not isinstance(bbox, list) or len(bbox) != 4:
            raise ValueError("bbox_px는 [x1, y1, x2, y2] 형식이어야 합니다.")
        region = PrivacyRegion(
            kind=item.get("kind"),
            bbox_px=tuple(float(number) for number in bbox),
            confidence=float(item["confidence"]) if item.get("confidence") is not None else None,
        )
        if not region.is_valid():
            raise ValueError("kind, bbox_px 또는 confidence 값이 올바르지 않습니다.")
        regions.append(region)
    return regions


st.set_page_config(page_title="개인정보 블러 테스트", page_icon="🫥", layout="wide")
st.title("얼굴·번호판 블러 마스킹 테스트")
st.warning(
    "자동 얼굴·번호판 검출 모델은 Panoramax YOLO11l/YOLOv8s 테스트 모델입니다. "
    "한국 번호판·작은 얼굴의 검출 정확도는 미검증이며 누락될 수 있습니다. "
    "업로드 원본은 앱 코드에서 파일로 저장하지 않으며 결과 화면에도 표시하지 않습니다."
)

with st.sidebar:
    st.header("개인정보 처리 원칙")
    st.write("- 비마스킹 원본 저장·S3 업로드 금지")
    st.write("- 마스킹 성공 결과만 화면 표시·다운로드")
    st.write("- 실패하면 결과 이미지 반환 금지")
    st.info("S3 업로드는 이 테스트 화면에서 항상 비활성입니다.")

uploaded = st.file_uploader(
    "외부 JPEG, JPG(MPO 포함) 또는 PNG 이미지",
    type=["jpg", "jpeg", "png"],
    key="privacy_upload",
    on_change=_clear_result,
)

source_bytes: bytes | None = None
dimensions: tuple[int, int] | None = None
if uploaded is not None:
    source_bytes = uploaded.getvalue()
    dimensions = _read_dimensions(source_bytes)
    if dimensions is None:
        st.error("JPEG 또는 PNG 이미지를 읽을 수 없습니다.")
    else:
        st.info(f"입력 해상도: {dimensions[0]} × {dimensions[1]} px")

mode = st.radio(
    "블러 영역 지정",
    ["얼굴·번호판 자동 탐지", "얼굴·번호판 좌표 JSON 입력", "전체 이미지 블러로 동작 확인"],
    index=None,
    key="privacy_mode",
    on_change=_clear_result,
)

regions: list[PrivacyRegion] = []
region_error: str | None = None
confidence = 0.20
image_size = 1280
model_key = "yolo11l"
if mode == "얼굴·번호판 자동 탐지":
    model_key = st.selectbox(
        "탐지 모델",
        options=list(PRIVACY_MODELS),
        format_func=lambda key: PRIVACY_MODELS[key].label,
        on_change=_clear_result,
        help="YOLO11l과 YOLOv8s를 같은 설정으로 각각 실행해 검출 수와 시간을 비교하세요.",
    )
    if not registered_model_path(model_key).is_file():
        region_error = "등록된 모델 파일이 없습니다. privacy/README.md의 설치 방법을 확인하세요."
        st.error(region_error)
    else:
        st.info(
            f"{PRIVACY_MODELS[model_key].label} 등록됨 · 얼굴 + 번호판 · CPU 실행"
        )
    confidence = st.slider(
        "탐지 신뢰도 기준", 0.05, 0.80, 0.20, 0.05, on_change=_clear_result,
        help="낮추면 더 많은 후보를 블러하지만 잘못 검출한 영역도 늘어날 수 있습니다.",
    )
    image_size = st.select_slider(
        "탐지 해상도", options=[640, 1280, 2048], value=1280, on_change=_clear_result,
        help="높이면 작은 얼굴·번호판 탐지에 유리할 수 있지만 CPU 처리 시간이 늘어납니다.",
    )
if dimensions is not None and mode == "전체 이미지 블러로 동작 확인":
    regions = [PrivacyRegion("face", (0, 0, dimensions[0], dimensions[1]), confidence=1.0)]
    st.warning(
        "선택한 모드는 사진 전체를 하나의 테스트 영역으로 처리합니다. "
        "얼굴·번호판만 흐리게 하는 자동 검출 모드가 아닙니다."
    )
elif mode == "얼굴·번호판 좌표 JSON 입력":
    default_regions = json.dumps(
        [
            {"kind": "face", "bbox_px": [100, 80, 220, 220], "confidence": 1.0},
            {
                "kind": "license_plate",
                "bbox_px": [300, 250, 460, 310],
                "confidence": 1.0,
            },
        ],
        ensure_ascii=False,
        indent=2,
    )
    region_text = st.text_area(
        "원본 이미지 픽셀 좌표",
        value=default_regions,
        height=260,
        key="privacy_regions",
        on_change=_clear_result,
    )
    try:
        regions = _regions_from_json(region_text)
    except (json.JSONDecodeError, TypeError, ValueError) as exc:
        region_error = str(exc)
        st.error(f"영역 입력 오류: {region_error}")

run_disabled = (
    source_bytes is None or dimensions is None or mode is None or region_error is not None
)
if st.button(
    "메모리에서 강한 블러 실행",
    type="primary",
    use_container_width=True,
    disabled=run_disabled,
):
    with st.spinner("얼굴·번호판 탐지 및 블러 처리 중..."):
        if mode == "얼굴·번호판 자동 탐지":
            artifact = detect_and_mask_image_bytes(
                source_bytes, PanoramaxDetector(confidence, image_size, model_key)
            )
        else:
            artifact = mask_image_bytes(
                source_bytes,
                regions,
                review_evidence="human_review",
            )
    if artifact.can_persist:
        st.session_state["privacy_masked_artifact"] = artifact
        st.session_state["privacy_result_settings"] = {
            "mode": mode,
            "model": PRIVACY_MODELS[model_key].label if mode == "얼굴·번호판 자동 탐지" else None,
            "confidence_threshold": confidence if mode == "얼굴·번호판 자동 탐지" else None,
            "image_size": image_size if mode == "얼굴·번호판 자동 탐지" else None,
        }
    else:
        _clear_result()
        st.session_state["privacy_failed_timing"] = artifact.timing
        st.error(f"마스킹 실패: {artifact.failure_code}")
        st.caption("can_persist: false · 이미지 저장·다운로드 불가")

artifact = st.session_state.get("privacy_masked_artifact")
failed_timing = st.session_state.get("privacy_failed_timing")
if (artifact is not None and artifact.timing is not None and artifact.timing.get("unit") != "s") or (
    failed_timing is not None and failed_timing.get("unit") != "s"
):
    _clear_result()
    artifact = None
    st.info("시간 표시 단위가 초로 변경되었습니다. 블러를 다시 실행하세요.")
if st.session_state.get("privacy_failed_timing") is not None:
    _show_timing(st.session_state["privacy_failed_timing"], "실패한 마스킹")
if artifact is not None:
    st.divider()
    st.success("마스킹 성공 — 아래 이미지는 블러 처리 완료본입니다.")
    if artifact.face_count + artifact.plate_count == 0:
        st.warning("검출된 영역이 0개라 블러된 영역이 없습니다. 개인정보가 없다는 보장은 아닙니다.")
    metrics = st.columns(4)
    metrics[0].metric("상태", artifact.masking_status)
    metrics[1].metric("얼굴 영역", artifact.face_count)
    metrics[2].metric("번호판 영역", artifact.plate_count)
    metrics[3].metric("방식", artifact.mask_method)
    _show_timing(artifact.timing, "마스킹")
    with st.expander("처리 상태와 사용 설정"):
        st.json({
            **st.session_state.get("privacy_result_settings", {}),
            "can_persist": artifact.can_persist,
            "failure_code": artifact.failure_code,
            "review_status": artifact.review_status,
            "review_method": artifact.review_method,
            "timing": artifact.timing,
        })
    st.image(artifact.image_bytes, caption="마스킹 완료 이미지", use_container_width=True)
    st.subheader("누락 영역 직접 추가")
    st.caption(
        "아래 마스킹 완료 이미지에서 누락된 얼굴이나 번호판을 드래그하세요. "
        "추가 영역은 원본이 아닌 현재 마스킹 결과에 다시 블러됩니다."
    )
    correction_kind = st.radio(
        "추가할 영역 종류",
        ["license_plate", "face"],
        format_func=lambda value: "번호판" if value == "license_plate" else "얼굴",
        horizontal=True,
        key="privacy_correction_kind",
    )
    correction_image = Image.open(BytesIO(artifact.image_bytes))
    correction_image.load()
    selection = streamlit_image_coordinates(
        correction_image,
        width="stretch",
        click_and_drag=True,
        cursor="crosshair",
        image_format="JPEG" if artifact.media_type == "image/jpeg" else "PNG",
        key=f"privacy_correction_{artifact.masked_sha256}",
    )
    selected_region = region_from_drag(
        selection,
        (artifact.width_px, artifact.height_px),
        correction_kind,
    )
    if selected_region is not None:
        st.write(f"선택 좌표: {[round(value, 1) for value in selected_region.bbox_px]}")
        if st.button("선택 영역 추가", type="secondary"):
            st.session_state.setdefault("privacy_manual_regions", []).append(selected_region)
    manual_regions = st.session_state.get("privacy_manual_regions", [])
    if manual_regions:
        st.dataframe(
            [
                {"종류": region.kind, "bbox_px": [round(value, 1) for value in region.bbox_px]}
                for region in manual_regions
            ],
            hide_index=True,
        )
        if st.button("추가 영역까지 블러 적용", type="primary"):
            corrected = mask_image_bytes(artifact.image_bytes, manual_regions)
            if corrected.can_persist:
                st.session_state["privacy_masked_artifact"] = replace(
                    corrected,
                    face_count=artifact.face_count
                    + sum(region.kind == "face" for region in manual_regions),
                    plate_count=artifact.plate_count
                    + sum(region.kind == "license_plate" for region in manual_regions),
                )
                st.session_state["privacy_manual_regions"] = []
                st.session_state["privacy_result_settings"]["manual_corrections"] = len(
                    manual_regions
                )
                st.rerun()
            else:
                st.error(f"추가 블러 실패: {corrected.failure_code}")
    extension = "jpg" if artifact.media_type == "image/jpeg" else "png"
    st.download_button(
        "마스킹 이미지 내려받기",
        data=artifact.image_bytes,
        file_name=f"masked-result.{extension}",
        mime=artifact.media_type,
    )
    upload = upload_masked_artifact(artifact, S3UploadConfig())
    st.info(f"S3 업로드 상태: {upload.upload_status}")
    _show_timing(upload.timing, "S3")
