from __future__ import annotations

from pathlib import Path

from streamlit.testing.v1 import AppTest

from cv.privacy.correction import region_from_drag

APP_PATH = Path(__file__).resolve().parents[2] / "apps" / "privacy_test_app.py"


def test_privacy_test_app_starts_without_exception() -> None:
    app = AppTest.from_file(str(APP_PATH), default_timeout=20).run()
    assert not app.exception
    assert app.title[0].value == "얼굴·번호판 블러 마스킹 테스트"
    assert any("자동 얼굴·번호판 검출 모델" in item.value for item in app.warning)
    assert any("항상 비활성" in item.value for item in app.info)
    mode = next(item for item in app.radio if item.label == "블러 영역 지정")
    assert mode.value is None
    run_button = next(item for item in app.button if item.label == "메모리에서 강한 블러 실행")
    assert run_button.disabled


def test_manual_invalid_json_keeps_run_disabled() -> None:
    app = AppTest.from_file(str(APP_PATH), default_timeout=20).run()
    mode = next(item for item in app.radio if item.label == "블러 영역 지정")
    mode.set_value("얼굴·번호판 좌표 JSON 입력").run()
    regions = next(item for item in app.text_area if item.label == "원본 이미지 픽셀 좌표")
    regions.set_value("not-json").run()
    assert not app.exception
    assert any("영역 입력 오류" in item.value for item in app.error)
    run_button = next(item for item in app.button if item.label == "메모리에서 강한 블러 실행")
    assert run_button.disabled


def test_measured_result_displays_total_and_stage_table() -> None:
    from cv.privacy import mask_image_bytes

    from .test_blur import _checkerboard_png

    app = AppTest.from_file(str(APP_PATH), default_timeout=20)
    app.session_state["privacy_masked_artifact"] = mask_image_bytes(
        _checkerboard_png(), [], review_evidence="human_review"
    )
    app.run()
    assert not app.exception
    labels = {metric.label for metric in app.metric}
    assert {"마스킹 실행 시간", "S3 실행 시간"} <= labels
    assert all(metric.value.endswith(" 초") for metric in app.metric if "실행 시간" in metric.label)
    assert len(app.dataframe) == 2


def test_drag_coordinates_are_scaled_to_original_pixels() -> None:
    region = region_from_drag(
        {"x1": 20, "y1": 10, "x2": 60, "y2": 30, "width": 100, "height": 50},
        (1000, 500),
        "license_plate",
    )
    assert region is not None
    assert region.bbox_px == (200.0, 100.0, 600.0, 300.0)
