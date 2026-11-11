"""프레임 판정 확정 규칙(#448 규칙 3·4·5). DB 없이 규칙과 프레임 묶기를 확인한다."""
from __future__ import annotations

import pytest

from contracts import frame_confirmation as rule
from firelane_api.incident_frame_confirmations import real_frames_from_rows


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
    # 차가 계속 지나다니는 길: 화면이 달라지는 동안은 불가가 몇 장 이어져도 확정하지 않는다.
    (("green*", "red*", "red*", "red*", "red*", "red*"), ("green", rule.FIRST_FRAME, "red")),
    # 주의도 같은 규칙이다.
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


# ── real 분석 행을 프레임으로 묶기(PR #449 리뷰 1·2번) ───────────────────────────

def row(photo, color, raw, *, reason=None, sha="same"):
    """접수 순서의 분석 행 하나. sha는 분석이 기록한 원본 지문이고 'same'이면 사진 ID로 만든다."""
    return ("road", "camera", photo, f"analysis-{photo}-{raw}-{reason}", color, raw - 0.3, raw, reason,
            f"sha-{photo}" if sha == "same" else sha)


def confirmation(rows):
    [sequence] = real_frames_from_rows(rows).values()
    found = rule.confirm_frames(sequence)
    return found["confirmed_color"], found["pending_color"], found["latest_color"], found["frame_count"]


def test_reanalysing_an_earlier_photo_is_not_a_new_frame_even_after_another_photo():
    blocked = [row("open", "green", 4.2), row("a", "red", 2.2), row("b", "red", 2.1), row("a", "red", 2.2)]
    assert confirmation(blocked) == ("green", "red", "red", 3)
    # 다시 분석한 사진 뒤에 온 '그대로' 사진은 바로 앞의 실제 사진 b와 견준다.
    still = [*blocked, row("c", "red", 2.1, reason="frame_unchanged", sha=None)]
    assert confirmation(still) == ("red", None, "red", 4)


def test_a_replaced_file_under_the_same_photo_id_is_a_new_frame():
    replaced = [row("open", "green", 4.2), row("a", "red", 2.2), row("a", "green", 4.1, sha="sha-a-version-2")]
    assert confirmation(replaced) == ("green", None, "green", 3)
    # 화면 비교로 재사용한 결과에는 지문이 없다. 같은 사진의 그런 결과는 다시 세지 않는다.
    reused_twice = [row("open", "green", 4.2), row("a", "red", 2.2, reason="frame_unchanged", sha=None),
                    row("a", "red", 2.2)]
    assert confirmation(reused_twice)[3] == 2


def test_a_result_reused_from_an_older_photo_is_a_changed_frame_not_an_unchanged_one():
    """다른 차량 요청이 섞이면 재사용 기준이 예전 사진일 수 있다. 길이 열린 첫 사진에서 초록으로 돌아온다."""
    rows = [row("open", "green", 4.2), row("blocked", "red", 2.2),
            row("still", "red", 2.2, reason="frame_unchanged", sha=None)]
    assert confirmation(rows) == ("red", None, "red", 3)
    # 새 사진이 예전 초록 사진과 같아 그 결과를 재사용했다. 바로 앞 프레임(빨강)과는 값이 다르다.
    reopened = [*rows, row("reopened", "green", 4.2, reason="frame_unchanged", sha=None)]
    assert confirmation(reopened) == ("green", None, "green", 4)
    # 반대로 예전 빨강 결과를 재사용한 사진은 '그대로'가 아니라 나빠진 새 사진이다. 한 장 더 본다.
    relapse = [row("open", "green", 4.2), row("old-red", "red", 2.0), row("clear", "green", 4.2),
               row("again", "red", 2.0, reason="frame_unchanged", sha=None)]
    assert confirmation(relapse) == ("green", "red", "red", 4)
