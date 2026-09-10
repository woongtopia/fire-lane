from __future__ import annotations

from io import BytesIO
from pathlib import Path

from PIL import Image
from streamlit.testing.v1 import AppTest

from cv.calibration import CalibrationError, ImageInput

APP_PATH = Path(__file__).resolve().parents[2] / "apps" / "calibration_app.py"
README_PATH = Path(__file__).resolve().parents[2] / "calibration" / "README.md"


def test_streamlit_app_starts_without_exception() -> None:
    app = AppTest.from_file(str(APP_PATH), default_timeout=20).run()
    assert not app.exception
    assert app.title[0].value == "ChArUco 카메라 캘리브레이션"
    assert any(header.value == "사진 렌즈 왜곡 보정" for header in app.header)
    assert any(header.value == "영상 렌즈 왜곡 보정" for header in app.header)
    assert not any(item.label == "촬영자" for item in app.selectbox)
    assert any("백진욱 · iPhone 15" in item.value for item in app.info)


def test_calibration_readme_documents_standalone_app() -> None:
    guide = README_PATH.read_text(encoding="utf-8")
    assert "$env:PYTHONPATH = (Resolve-Path .\\src).Path" in guide
    assert "python -m streamlit run src/cv/apps/calibration_app.py" in guide
    assert "ModuleNotFoundError: No module named 'cv'" in guide
    assert "사진 캘리브레이션" in guide
    assert "영상 캘리브레이션" in guide
    assert "ChArUco 코너 오버레이" in guide
    assert "JSON 다운로드" in guide
    assert "원본 이미지 좌표 → 필요한 점 왜곡 보정 → H → 지면 좌표" in guide


def test_streamlit_video_mode_uses_fixed_4k60_profile() -> None:
    app = AppTest.from_file(str(APP_PATH), default_timeout=20).run()
    capture_kind = next(item for item in app.radio if item.label == "캘리브레이션 종류")
    capture_kind.set_value("영상").run()
    assert not app.exception
    assert any(item.label == "ChArUco 원본 영상" for item in app.get("file_uploader"))
    assert any("4K 60fps" in item.value for item in app.caption)
    assert _button(app, "코너 검출 및 캘리브레이션").disabled


def _button(app, label):
    return next(item for item in app.button if item.label == label)


def test_current_capture_folder_and_empty_preflight(monkeypatch) -> None:
    import cv.calibration.io as image_io

    def no_images(*args, **kwargs):
        raise CalibrationError("사진 준비 대기 중입니다.")

    monkeypatch.setattr(image_io, "collect_image_paths", no_images)
    monkeypatch.setattr(
        image_io,
        "list_capture_folders",
        lambda root: [root, root / "24MP_새촬영"],
    )
    app = AppTest.from_file(str(APP_PATH)).run()
    session = next(item for item in app.selectbox if item.label == "촬영 묶음")
    assert session.value == "24MP_새촬영"
    _button(app, "촬영 조건 먼저 확인").click().run()
    assert not app.exception
    assert any("사진 준비 대기" in item.value for item in app.error)
    assert app.session_state.filtered_state.get("calibration_run") is None


def test_changing_input_clears_stale_calibration() -> None:
    app = AppTest.from_file(str(APP_PATH)).run()
    app.session_state["calibration_run"] = "stale-result-must-not-render"
    app.session_state["calibration_analysis"] = "stale-analysis"
    lens = next(item for item in app.text_input if item.label == "렌즈/줌")
    lens.set_value("temporary changed lens").run()
    assert not app.exception
    assert app.session_state.filtered_state.get("calibration_run") is None
    assert app.session_state.filtered_state.get("calibration_analysis") is None


def test_one_photo_preflight_does_not_attempt_calibration(monkeypatch) -> None:
    import cv.calibration.io as image_io

    with Image.new("L", (4284, 5712), 128) as photo, BytesIO() as buffer:
        photo.save(buffer, format="JPEG")
        inputs = [ImageInput("test-header-only.jpg", buffer.getvalue())]
    monkeypatch.setattr(image_io, "collect_image_paths", lambda *args, **kwargs: [])
    monkeypatch.setattr(image_io, "load_image_inputs", lambda *args, **kwargs: inputs)
    app = AppTest.from_file(str(APP_PATH)).run()
    assert _button(app, "코너 검출 및 캘리브레이션").disabled
    _button(app, "촬영 조건 먼저 확인").click().run()
    assert not app.exception
    assert not app.error
    assert app.session_state["photo_checks"][0]["방향 적용 해상도"] == "4284x5712"
    assert app.session_state["photo_checks"][0]["상태"] == "확인 가능"
    assert app.session_state.filtered_state.get("calibration_run") is None


def test_failed_rerun_clears_old_result(monkeypatch) -> None:
    import cv.calibration.io as image_io

    def no_images(*args, **kwargs):
        raise CalibrationError("테스트 입력 오류")

    monkeypatch.setattr(image_io, "collect_image_paths", no_images)
    app = AppTest.from_file(str(APP_PATH)).run()
    app.checkbox(key="calibration_conditions_confirmed").check().run()
    app.session_state["calibration_run"] = "stale-result-must-not-render"
    app.session_state["calibration_analysis"] = "stale-analysis"
    _button(app, "코너 검출 및 캘리브레이션").click().run()
    assert not app.exception
    assert any("테스트 입력 오류" in item.value for item in app.error)
    assert app.session_state.filtered_state.get("calibration_run") is None
    assert app.session_state.filtered_state.get("calibration_analysis") is None
