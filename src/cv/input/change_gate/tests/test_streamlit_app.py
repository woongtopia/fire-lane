from pathlib import Path

from streamlit.testing.v1 import AppTest


def test_change_gate_streamlit_app_starts() -> None:
    app_path = Path(__file__).parents[1] / "streamlit_app.py"
    app = AppTest.from_file(str(app_path), default_timeout=15).run()
    assert not app.exception
    assert app.title[0].value == "변화 게이트 단독 테스트"
    assert app.button[0].label == "변화 게이트 판정 실행"
