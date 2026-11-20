"""기계가 읽는 감사 사건. 한 줄에 한 사건을 key=value로 남긴다.

사람이 읽는 진행 안내(firelane_api 로거)와 분리한다(AGENTS §4 로깅).

- 키는 FIELDS에 적은 것만 남긴다. 토큰·비밀번호·서명 URL·요청 본문은 키 목록에
  없으므로 실수로 넘겨도 남지 않고, 버린 개수만 dropped로 남긴다.
- 값은 ASCII 퍼센트 인코딩으로 적는다. Windows cp949 콘솔에서도 깨지지 않고
  공백·줄바꿈을 섞어 가짜 사건을 만드는 것을 막는다.
- 로그 출력이 실패해도 요청 처리를 멈추지 않는다.

IN    사건 이름과 키·값
OUT   firelane_api.audit 로거의 INFO 한 줄
PARAM FIELDS(허용 키와 출력 순서), MAX_VALUE_LENGTH
"""
from __future__ import annotations

import logging
from collections.abc import Mapping
from contextvars import ContextVar
from urllib.parse import quote

AUDIT_LOGGER = "firelane_api.audit"
AUDIT_SCOPE_KEY = "firelane.audit"
CURRENT_REQUEST_ID: ContextVar[str | None] = ContextVar("firelane_request_id", default=None)

# 허용 키와 출력 순서. 새 키는 여기에만 추가한다.
FIELDS = (
    "request_id",
    "method",
    "route",
    "status",
    "duration_ms",
    "actor_id",
    "token_id",
    "role",
    "dataset",
    "outcome",
    "reason",
    "error",
    "query_id",
    "job_id",  # 서버가 발급한 분석 작업 번호. 별도 스레드·재시도에서도 같은 작업을 추적한다.
    "job_status",
    "route_status",
    "reason_code",
    "policy_version",
    "weighted_cost",
    "contains_unconfirmed",
    "retry_count",
    "count",
    "comparison",  # 사진 분석의 기준 사진 비교 결과 코드(frame_change)
    "scenario_id",  # 시나리오 전체 삭제(DECISIONS §411). 서버가 만든 scenario-<hex>
    "files_failed",  # 그 삭제에서 지우지 못했거나 미룬 파일 수(장부 cleanup_failed·deferred 등)
    "capture_request_id",  # 촬영 회차 번호. 한 회차의 요청·분석·완료 기록을 이 번호로 잇는다
    "claim_ms",  # 회차 접수부터 3D가 받아 가기까지의 서버 기준 경과 ms
    "elapsed_ms",  # 회차 접수부터 종료 보고까지의 서버 기준 경과 ms. 요청 한 건의 duration_ms와 구분한다
    "gis_displayed_at",  # GIS가 결과·경로를 표시한 UTC 시각. 보고 수신 시각과 구분한다
    "display_ms",  # GIS가 잰 촬영 요청부터 결과·경로 표시까지의 ms(capture_display). 서버 시계가 아니다
    "results_ms",  # 같은 GIS 시계로 잰 촬영 요청부터 결과 반영까지의 ms
    "route_ms",  # 같은 GIS 시계로 잰 촬영 요청부터 경로 다시 그리기까지의 ms. 다시 그리지 않았으면 없다
    "camera_id",  # capture_photo_timing: 같은 회차의 방향별 촬영 대상 식별자
    "direction_id",
    "client_run_id",
    "photo_id",  # 사진 등록 전에 실패했으면 없다
    "analysis_status",
    "capture_ms",  # 3D 브라우저 시계로 잰 단계 시간. 서버 elapsed_ms·순수 추론 시간이 아니다
    "registration_ms",
    "analysis_ms",
)

# 값 하나의 최대 길이. 넘으면 잘라 끝에 ~ 를 붙인다.
MAX_VALUE_LENGTH = 200

# 인코딩하지 않고 그대로 두는 문자(영문·숫자 외)
_SAFE_CHARS = "._:/@+-"

_logger = logging.getLogger(AUDIT_LOGGER)


def _encode(value: object) -> str:
    text = str(value)
    if len(text) > MAX_VALUE_LENGTH:
        text = text[:MAX_VALUE_LENGTH] + "~"
    return quote(text, safe=_SAFE_CHARS) or "-"


def format_event(event: str, fields: Mapping[str, object]) -> str:
    """사건 한 줄을 만든다. 값이 None인 키는 생략한다."""
    parts = [f"event={_encode(event)}"]
    for key in FIELDS:
        value = fields.get(key)
        if value is not None:
            parts.append(f"{key}={_encode(value)}")
    dropped = sum(1 for key in fields if key not in FIELDS)
    if dropped:
        parts.append(f"dropped={dropped}")
    return " ".join(parts)


def emit(event: str, **fields: object) -> None:
    """감사 사건을 남긴다. 어떤 출력 오류도 호출자에게 넘기지 않는다."""
    try:
        # 동기 라우터의 threadpool에도 요청 컨텍스트가 전달된다. 요청 밖 사건은 비워 둔다.
        if "request_id" not in fields and CURRENT_REQUEST_ID.get() is not None:
            fields["request_id"] = CURRENT_REQUEST_ID.get()
        _logger.info(format_event(event, fields))
    except Exception:  # 로그 실패가 본 작업을 멈추지 않게 한다(AGENTS §4)
        pass
