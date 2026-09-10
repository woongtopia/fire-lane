from __future__ import annotations

from pathlib import Path

from streamlit.testing.v1 import AppTest

APP_PATH = Path(__file__).resolve().parents[1] / "apps" / "perception_app.py"


def _button(app: AppTest, label: str):
    return next(item for item in app.button if item.label == label)


def test_perception_app_starts_and_does_not_fake_missing_models() -> None:
    app = AppTest.from_file(str(APP_PATH), default_timeout=20).run()

    assert not app.exception
    assert app.title[0].value == "도로·장애물 탐지 단독 확인"
    assert _button(app, "도로·장애물 탐지 실행").disabled
    assert any("가짜 추론은 제공하지 않습니다" in item.value for item in app.warning)
    assert any("road_segmentation" in item.value for item in app.code)
    assert any("obstacle_detection" in item.value for item in app.code)
    assert any(item.label == "현재 건너뜀 상태" for item in app.expander)


def test_mask_confirmation_is_required() -> None:
    app = AppTest.from_file(str(APP_PATH), default_timeout=20).run()

    checkbox = next(
        item
        for item in app.checkbox
        if "마스킹이 완료된 기준 원본" in item.label
    )
    assert checkbox.value is False
    assert _button(app, "도로·장애물 탐지 실행").disabled
