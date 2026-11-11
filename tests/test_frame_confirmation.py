"""프레임 판정 확정 규칙(#448 규칙 3·4·5). DB 없이 규칙만 확인한다."""
from __future__ import annotations

import pytest

from contracts import frame_confirmation as rule


def frames(*steps):
    """'red*'는 화면이 달라진 불가, 'red='는 화면이 그대로인 불가(재사용)다."""
    return [{"color": step[:-1], "unchanged": step[-1] == "=", "photo_id": f"photo-{index}",
             "analysis_result_id": f"analysis-{index}", "free_width_m": None}
            for index, step in enumerate(steps)]


def state(*steps):
    found = rule.confirm_frames(frames(*steps))
    return found["confirmed_color"], found["confirmed_reason"], found["pending_color"]


@pytest.mark.parametrize(("steps", "expected"), [
    # 처음 찍은 사진은 비교할 것이 없으므로 그대로 쓴다(규칙 5).
    (("red*",), ("red", rule.FIRST_FRAME, None)),
    # 지나가는 차: 불가가 한 번 나오고 다음 사진이 가능이면 아무것도 바뀌지 않는다.
    (("green*", "red*"), ("green", rule.FIRST_FRAME, "red")),
    (("green*", "red*", "green*"), ("green", rule.FIRST_FRAME, None)),
    # 주차한 차: 다음 사진이 그대로이고 불가이면 그 사진에서 확정한다.
    (("green*", "red*", "red="), ("red", rule.UNCHANGED_NEXT_FRAME, None)),
    # 자리 잡느라 움직이다 멈춘 차: 세 번째 사진(그대로)에서 확정한다.
    (("green*", "red*", "red*"), ("green", rule.FIRST_FRAME, "red")),
    (("green*", "red*", "red*", "red="), ("red", rule.UNCHANGED_NEXT_FRAME, None)),
    # 화면이 계속 달라져도 불가가 세 프레임 연속이면 확정한다.
    (("green*", "red*", "red*", "red*"), ("red", rule.CONSECUTIVE_BLOCKED, None)),
    # 사이에 다른 색이 끼면 연속이 끊긴다.
    (("green*", "red*", "red*", "yellow*", "red*"), ("green", rule.FIRST_FRAME, "red")),
    # 주의는 화면이 계속 달라지는 동안 확정하지 않고, 그대로인 사진이 오면 확정한다.
    (("green*", "yellow*", "yellow*", "yellow*"), ("green", rule.FIRST_FRAME, "yellow")),
    (("green*", "yellow*", "yellow="), ("yellow", rule.UNCHANGED_NEXT_FRAME, None)),
    (("yellow*", "red*", "red="), ("red", rule.UNCHANGED_NEXT_FRAME, None)),
    # 좋아지는 변화는 한 장으로 바로 반영한다(규칙 4).
    (("red*", "green*"), ("green", rule.IMPROVED, None)),
    (("red*", "yellow*"), ("yellow", rule.IMPROVED, None)),
    (("green*", "red*", "red=", "green*"), ("green", rule.IMPROVED, None)),
    # 확정된 뒤 화면이 그대로인 사진은 아무것도 바꾸지 않는다.
    (("red*", "red=", "red="), ("red", rule.FIRST_FRAME, None)),
])
def test_worsening_waits_for_the_next_frame_and_improvement_applies_at_once(steps, expected):
    assert state(*steps) == expected


def test_reports_which_photo_confirmed_the_state_and_which_is_still_being_checked():
    found = rule.confirm_frames(frames("green*", "red*", "red=", "yellow*", "red*"))
    assert found["confirmed_photo_id"] == "photo-3" and found["confirmed_analysis_result_id"] == "analysis-3"
    assert found["confirmed_color"] == "yellow" and found["confirmed_reason"] == rule.IMPROVED
    assert (found["pending_color"], found["pending_photo_id"]) == ("red", "photo-4")
    assert (found["latest_color"], found["latest_photo_id"], found["frame_count"]) == ("red", "photo-4", 5)


def test_frames_without_a_usable_colour_change_nothing():
    assert rule.confirm_frames([]) is None
    assert rule.confirm_frames(frames("gray*")) is None
    assert state("green*", "red*", "gray*", "red=") == ("red", rule.UNCHANGED_NEXT_FRAME, None)
