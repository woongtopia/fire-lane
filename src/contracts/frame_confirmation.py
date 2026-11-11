"""프레임 판정 확정 규칙(#448). 같은 CCTV 방향의 사진을 순서대로 보고 확정된 색을 정한다.

사진 한 장으로는 차가 지나가는 중인지 서 있는지 알 수 없다. 그래서 나빠지는 변화는
다음 사진에서도 화면이 그대로일 때 확정하고, 좋아지는 변화는 한 장으로 바로 반영한다.
규칙의 출처는 이슈 #448의 규칙 3·4·5이고, 이 파일이 서버와 화면이 함께 보는 정본이다.

입력 프레임은 성공한 분석 하나다. 분석 실패·미수신 사진은 넣지 않는다(통행 가능·불가
어느 쪽의 근거도 아니므로 확정 상태를 바꾸지 않는다).
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

# 색의 나쁜 정도. 숫자가 클수록 나쁘다. 색의 뜻과 경계 폭은 분석 설정이 정하며 여기서 바꾸지 않는다.
SEVERITY = {"green": 0, "yellow": 1, "red": 2}

# 화면이 계속 달라져도 불가가 이만큼 연속이면 막힌 것으로 확정한다(#448 규칙 3: 짐을 내리는
# 차처럼 막혀 있는데 화면이 계속 움직이는 경우). 2026-11-10~11 김재웅 결정.
BLOCKED_FRAMES_TO_CONFIRM = 3

# 확정 사유. 화면이 그대로 보여 줄 수 있는 짧은 코드다.
FIRST_FRAME = "first_frame"                    # 그 방향을 처음 찍은 사진(규칙 5)
UNCHANGED_NEXT_FRAME = "unchanged_next_frame"  # 다음 사진도 화면이 그대로(규칙 3)
CONSECUTIVE_BLOCKED = "consecutive_blocked"    # 불가가 세 프레임 연속(규칙 3)
IMPROVED = "improved"                          # 좋아지는 변화는 한 장으로 반영(규칙 4)

_EVIDENCE = ("color", "photo_id", "analysis_result_id", "free_width_m")


def _evidence(prefix: str, frame: Mapping[str, Any] | None) -> dict[str, Any]:
    return {f"{prefix}_{key}": frame[key] if frame else None for key in _EVIDENCE}


def confirm_frames(frames: Iterable[Mapping[str, Any]]) -> dict[str, Any] | None:
    """시간 순서의 프레임을 접어 확정 상태를 돌려준다. 쓸 프레임이 없으면 None.

    프레임: color(green·yellow·red), unchanged(직전에 측정한 사진과 화면이 같아 결과를
    재사용했는지), photo_id, analysis_result_id, free_width_m.
    """
    confirmed = pending = latest = None
    reason = None
    blocked_run = count = 0
    for frame in frames:
        if frame["color"] not in SEVERITY:
            continue
        count += 1
        latest = frame
        if confirmed is None:
            confirmed, reason = frame, FIRST_FRAME
            continue
        if frame["unchanged"]:
            # 화면이 직전 측정 사진과 같다. 확인 중이던 변화가 그대로 남아 있다는 뜻이다.
            if pending is not None and frame["color"] == pending["color"]:
                confirmed, reason, pending, blocked_run = pending, UNCHANGED_NEXT_FRAME, None, 0
            continue
        if SEVERITY[frame["color"]] <= SEVERITY[confirmed["color"]]:
            # 같거나 좋아진 사진: 확인 중이던 변화는 지나간 것으로 보고, 좋아졌으면 바로 반영한다.
            if frame["color"] != confirmed["color"]:
                reason = IMPROVED
            confirmed, pending, blocked_run = frame, None, 0
            continue
        blocked_run = blocked_run + 1 if frame["color"] == "red" else 0
        pending = frame
        if blocked_run >= BLOCKED_FRAMES_TO_CONFIRM:
            confirmed, reason, pending, blocked_run = frame, CONSECUTIVE_BLOCKED, None, 0
    if confirmed is None:
        return None
    return {**_evidence("confirmed", confirmed), "confirmed_reason": reason,
            **_evidence("pending", pending), **_evidence("latest", latest), "frame_count": count}
