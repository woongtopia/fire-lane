"""시각. **시간대 없는 값이 저장물에 들어가지 못하게 하는 것**이 단일 책임이다.

`contracts/vision.py::VisionResult._tz_aware` 가 시간대 없는 시각을 거부한다 —
MASTER §19 의 하드 강제 4개 중 하나다. 오프셋이 없으면 관측 신선도
(`now - observed_at`)가 9시간 어긋난 채 조용히 들어간다.

    입력   2026-09-01T14:00            CLI. KST 분 단위
    저장   2026-09-01T14:00:00+09:00   ISO 8601 + 오프셋

★ 문이 셋이다 — 적재 · 반입 · 공개. `require_tz_aware_iso()` 를 세 곳이
  부른다. 한 곳만 막으면 옛 객체가 다른 문으로 들어온다.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone
from typing import Any

KST = timezone(timedelta(hours=9), "KST")


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_observed_at(value: str) -> tuple[datetime, str]:
    """KST 분 단위 문자열 → **시간대가 붙은** datetime 과 세션 stamp.

    ★ `+0900` 을 붙여서 파싱하므로 여기서 naive 가 나올 길이 없다.
      naive 를 만들어두고 나중에 붙이는 방식은 붙이는 것을 잊는다.
    """
    try:
        dt = datetime.strptime(f"{value}+0900", "%Y-%m-%dT%H:%M%z")
    except ValueError as exc:
        raise ValueError(
            f"--observed-at은 2026-09-01T14:00 형식이어야 한다: {value!r}"
        ) from exc
    if dt.strftime("%Y-%m-%dT%H:%M") != value:
        raise ValueError(
            f"--observed-at은 2026-09-01T14:00 형식이어야 한다: {value!r}"
        )
    return dt, dt.strftime("%Y%m%dT%H%M")


def observed_at_iso(dt: datetime) -> str:
    """저장·전달용 촬영 시각."""
    if dt.tzinfo is None:
        raise ValueError("observed_at 에 시간대가 없다. parse_observed_at 을 거쳐라.")
    return dt.isoformat(timespec="seconds")


def parse_utc_timestamp(value: Any, *, field_name: str) -> datetime:
    """시간대가 포함된 ISO-8601 값을 UTC datetime 으로."""
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"{field_name} 형식이 올바르지 않다.") from exc
    if parsed.tzinfo is None:
        raise ValueError(f"{field_name}에는 시간대가 필요하다.")
    return parsed.astimezone(UTC)


def require_tz_aware_iso(value: Any, *, field_name: str) -> str:
    """시간대 없는 시각이 저장물에 들어가지 못하게 막는다. 원문을 돌려준다."""
    text = str(value)
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"{field_name} 가 ISO 8601 이 아니다: {text!r}") from exc
    if parsed.tzinfo is None:
        raise ValueError(
            f"{field_name} 에 시간대가 없다: {text!r}\n"
            "  '2026-09-01T14:00:00+09:00' 처럼 오프셋을 붙인다.\n"
            "  없으면 관측 신선도 계산이 9시간 어긋난다(MASTER §19)."
        )
    return text
