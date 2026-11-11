"""프레임 판정 확정 규칙(이슈 #448 규칙 3·4·5). DB 없이 규칙만 확인한다."""
from __future__ import annotations

import pytest

from contracts.frame_confirmation import advance
from firelane_api import incident_frames


def confirmed_after(*steps):
    """'red*'는 바로 앞 사진과 화면이 달라진 불가, 'red='는 그대로인 불가, 'fail'은 분석 실패다."""
    confirmed = previous = None
    for step in steps:
        color = None if step == "fail" else step[:-1]
        comparison = "unavailable" if step == "fail" else "unchanged" if step[-1] == "=" else "changed"
        confirmed = advance(confirmed, previous, color, comparison)
        previous = color
    return confirmed


@pytest.mark.parametrize(("steps", "expected"), [
    # 규칙 5: 처음 찍은 사진은 그대로 확정한다.
    (("red*",), "red"),
    (("green*",), "green"),
    # 규칙 3: 지나가는 차. 불가가 한 번 나오고 다음 사진이 가능이면 아무것도 바뀌지 않는다.
    (("green*", "red*"), "green"),
    (("green*", "red*", "green*"), "green"),
    # 규칙 3: 주차한 차. 다음 사진이 그대로이고 불가이면 확정한다.
    (("green*", "red*", "red="), "red"),
    # 규칙 3: 움직이다 멈춘 차. 세 번째 사진(그대로)에서 확정한다.
    (("green*", "red*", "red*"), "green"),
    (("green*", "red*", "red*", "red="), "red"),
    # 규칙 3: 차가 계속 지나다니는 길. 화면이 달라지는 동안은 불가가 몇 장 이어져도 확정하지 않는다.
    (("green*", "red*", "red*", "red*", "red*", "red*"), "green"),
    # 주의도 같은 규칙이다.
    (("green*", "yellow*"), "green"),
    (("green*", "yellow*", "yellow="), "yellow"),
    (("yellow*", "red*", "red="), "red"),
    # 규칙 4: 좋아지는 변화는 한 장으로 반영한다. 불가에서 주의로 좋아진 것도 같다.
    (("red*", "green*"), "green"),
    (("green*", "red*", "red=", "green*"), "green"),
    (("green*", "red*", "red=", "yellow*"), "yellow"),
    # 분석 실패는 확정 색을 바꾸지 않고, 실패한 사진과는 판정을 견줄 수 없어 한 장 더 본다.
    (("green*", "fail"), "green"),
    (("green*", "red*", "fail", "red="), "green"),
    (("green*", "red*", "fail", "red=", "red="), "red"),
    # 주의를 거쳐 불가가 되면 불가는 그 사진이 처음이므로 한 장 더 본다.
    (("green*", "yellow*", "red="), "green"),
])
def test_first_and_better_frames_apply_at_once_and_worse_frames_wait_for_an_unchanged_one(steps, expected):
    assert confirmed_after(*steps) == expected


def test_server_uses_the_shared_rule():
    assert incident_frames.advance is advance
