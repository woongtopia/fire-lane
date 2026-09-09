from __future__ import annotations

from pathlib import Path

import pytest


def test_homography_streamlit_app_starts_without_exception() -> None:
    streamlit_testing = pytest.importorskip("streamlit.testing.v1")
    app_path = Path(__file__).resolve().parents[2] / "apps" / "homography_app.py"

    app = streamlit_testing.AppTest.from_file(app_path).run(timeout=20)

    assert not app.exception
    assert app.title[0].value == "자동 ArUco 호모그래피"
    assert any(button.label == "마커 검출 및 호모그래피 생성" for button in app.button)
    assert any(button.label == "기존 H 적용" for button in app.button)
    labels = {
        element.label
        for collection in (app.text_input, app.number_input, app.selectbox)
        for element in collection
    }
    assert "촬영 세션 ID" not in labels
    assert "렌즈 중심 높이 (m)" not in labels
    assert "Pitch (°)" not in labels
    assert "Roll (°)" not in labels
    assert "Yaw (°)" not in labels
    assert "자세값 출처" not in labels
