"""프레임 판정 확정 규칙(이슈 #448 규칙 3·4·5). 서버와 화면이 함께 보는 정본이다.

사진 한 장으로는 차가 지나가는 중인지 서 있는지 알 수 없다. 그래서 같은 CCTV 방향의
사진을 순서대로 보고, 경로에 쓸 확정 색을 다음처럼 정한다.

- 그 방향을 처음 찍은 사진은 판정을 그대로 확정한다(규칙 5).
- 같거나 좋아진 사진은 한 장으로 바로 반영한다(규칙 4). 빈 길 사진은 그 순간 길이
  열려 있다는 직접 증거다.
- 나빠진 사진은 바로 앞 사진과 화면이 그대로이고 판정도 같을 때만 확정한다(규칙 3).
  화면이 달라지는 동안은 불가가 몇 장 이어져도 확정하지 않는다. 움직이는 차는 소방차가
  오면 비켜 줄 수 있으므로 막힌 길로 보지 않고, 관제자가 CCTV를 보고 직접 막을 수 있다.

분석에 실패한 사진(color=None)은 확정 색을 바꾸지 않는다. 판정 숫자는 없다.
규칙을 바꿀 때는 이 파일과 이슈 #448, docs/DECISIONS.md의 해당 기록을 함께 고친다.
마이그레이션 62d54a7c83bf는 적용 시점의 규칙을 자기 파일 안에 따로 갖고 있다.
"""
from __future__ import annotations

# 색의 나쁜 정도. 숫자가 클수록 나쁘다. 색의 뜻과 경계 폭은 분석 설정이 정하며 여기서 바꾸지 않는다.
COLOR_RANK = {"green": 0, "yellow": 1, "red": 2}


def advance(confirmed: str | None, previous: str | None, color: str | None, comparison: str) -> str | None:
    """직전 확정 색, 바로 앞 사진의 색, 이번 사진의 색과 화면 비교 결과로 새 확정 색을 돌려준다.

    comparison은 바로 앞 사진과의 화면 비교다: "unchanged"·"changed"·"unavailable".
    """
    if color is None:
        return confirmed
    if confirmed is None or COLOR_RANK[color] <= COLOR_RANK[confirmed]:
        return color
    return color if previous == color and comparison == "unchanged" else confirmed
