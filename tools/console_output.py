"""사람이 읽는 도구 출력의 인코딩 보호. 데이터·경로 디코딩에는 쓰지 않는다.

encoding_check·release_brief의 기존 보호를 공유한다. Windows cp949는
em dash·이모지 등을 표현하지 못하므로 안내문 출력이 검사 자체를 중단할 수
있다. 출력 인코딩은 유지하고 표시할 수 없는 문자만 이스케이프한다.
기계가 읽는 JSON은 호출자가 ensure_ascii=True 등 유효한 형식으로 직렬화한다.
"""
from __future__ import annotations

import sys


def safe_stdout() -> None:
    """현재 출력 인코딩을 유지하고 표현할 수 없는 문자만 이스케이프한다."""
    reconfigure = getattr(sys.stdout, "reconfigure", None)
    if reconfigure is not None:
        try:
            reconfigure(errors="backslashreplace")
        except (ValueError, OSError):
            pass
