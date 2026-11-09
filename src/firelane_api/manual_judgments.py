"""관제자(사람)의 통행 판단 등록·이력 조회·취소(09 §6.1·§6.2, 03 §3.18, DECISIONS §410).

판단은 원본 AI 결과와 별도 표(manual_judgment)에 남기고, 도로·차량 현재본(road_status)은 지금
적용하는 판단 하나만 active_manual_judgment_id로 가리킨다. 판단 쓰기는 road_status 행을 먼저
잠그고(분석 게시와 같은 순서) expected_status_version을 비교한 뒤 버전을 1 올린다.

- 기한(expires_at)이 있는 판단만 active다. 기한 미정(null)은 needs_review·validity_unset로 남기고
  기존 판단을 대체하지 않는다(09 §6.1).
- 기한 경과는 저장하지 않고 조회 시각으로 needs_review·expired로 보여 준다. 다음 쓰기가 그 행을
  needs_review로 적는다(capture_requests의 만료와 같은 방식). 조회는 행을 바꾸지 않는다.
- 새 분석이 도로 상태에 게시되면 active 판단을 needs_review·new_observation으로 바꾼다(09 §4.1).
- 원본 AI 폭·색상은 읽기만 하고 바꾸지 않는다.

IN    reviewer의 등록·취소, viewer의 이력 조회, 분석 게시의 새 관측
OUT   데이터셋 스키마의 manual_judgment 행, road_status의 적용 판단·버전
PARAM LIMIT_DEFAULT, LIMIT_MAX
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from psycopg import sql

from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction

# 목록 limit 기본 50, 1~100(09 §1 응답 규약).
LIMIT_DEFAULT = 50
LIMIT_MAX = 100
_COLUMNS = (
    "id", "road_segment_id", "vehicle_profile_id", "based_on_analysis_result_id",
    "based_on_status_version", "decision", "reason", "evidence_ref", "observation_scope",
    "observed_at", "expires_at", "review_reason", "actor_id", "created_at", "status",
    "revoked_at", "revoke_reason", "revoked_by",
)
# roads.status_item이 받는 적용 판단 열(roads.py의 LEFT JOIN과 순서가 같다).
APPLIED_COLUMNS = (
    "id", "road_segment_id", "vehicle_profile_id", "decision", "status", "reason", "created_at",
    "based_on_analysis_result_id", "expires_at",
)
_JUDGMENT_ID = re.compile(r"judgment-[0-9a-f]{32}")


def is_judgment_id(value: str) -> bool:
    """서버가 만든 판단 번호 모양인가. 다른 값은 DB·재전송 기록에 닿기 전에 없는 판단으로 답한다."""
    return _JUDGMENT_ID.fullmatch(value) is not None


def _now() -> datetime:
    return datetime.now(UTC)


def _utc(value: datetime | None) -> str | None:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z") if value is not None else None


def effective_status(status: str, review_reason: str | None, expires_at: datetime | None,
                     now: datetime) -> tuple[str, str | None]:
    """기한이 지난 active는 저장 전이라도 needs_review·expired로 본다."""
    if status == "active" and expires_at is not None and expires_at <= now:
        return "needs_review", "expired"
    return status, review_reason


def applied(road_segment_id: str, vehicle_profile_id: str, judgment: Sequence[Any] | None,
            now: datetime) -> tuple[dict[str, Any] | None, str | None]:
    """도로 상태가 가리키는 판단을 GET /roads/status의 manual_judgment로 바꾼다(09 §4.1).

    두 번째 값은 지금 적용할 결정(passable/impassable)이며 기한이 지났으면 None이다.
    """
    if judgment is None:
        return None, None
    row = dict(zip(APPLIED_COLUMNS, judgment, strict=True))
    if (row["road_segment_id"] != road_segment_id or row["vehicle_profile_id"] != vehicle_profile_id
            or row["status"] != "active"):
        # 현재본은 같은 도로·차량의 active 판단만 가리킨다. 어긋나면 판정을 만들지 않는다.
        raise RuntimeError("road status points at a judgment that is not its active judgment")
    status, _review = effective_status(row["status"], None, row["expires_at"], now)
    return {
        "judgment_id": row["id"],
        "decision": row["decision"],
        "status": status,
        "reason": row["reason"],
        "created_at": _utc(row["created_at"]),
        "based_on_analysis_result_id": row["based_on_analysis_result_id"],
    }, row["decision"] if status == "active" else None


def _created(row: dict[str, Any], now: datetime) -> dict[str, Any]:
    """등록 201 응답(09 §6.1). 판단 하나의 쓰기는 도로 상태 버전을 정확히 1 올린다."""
    status, review_reason = effective_status(row["status"], row["review_reason"], row["expires_at"], now)
    return {
        "judgment_id": row["id"], "road_segment_id": row["road_segment_id"],
        "vehicle_profile_id": row["vehicle_profile_id"], "decision": row["decision"],
        "reason": row["reason"], "evidence_ref": row["evidence_ref"],
        "observation_scope": row["observation_scope"], "observed_at": _utc(row["observed_at"]),
        "expires_at": _utc(row["expires_at"]), "status": status, "review_reason": review_reason,
        "actor_id": row["actor_id"], "created_at": _utc(row["created_at"]),
        "road_status_version": row["based_on_status_version"] + 1,
    }


def _history_item(row: dict[str, Any], now: datetime) -> dict[str, Any]:
    """이력 한 행(09 §6.2): 등록 응답 필드에 기준 분석·버전과 취소 정보를 더한다."""
    return _created(row, now) | {
        "based_on_analysis_result_id": row["based_on_analysis_result_id"],
        "based_on_status_version": row["based_on_status_version"],
        "revoked_at": _utc(row["revoked_at"]), "revoke_reason": row["revoke_reason"],
        "revoked_by": row["revoked_by"],
    }


@dataclass(frozen=True)
class _State:
    version: int
    analysis_result_id: str | None
    active_id: str | None


def _require_road(tx: ScopedTransaction, road_segment_id: str) -> None:
    found = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id = %s").format(
        tx.table("road_segment")), (road_segment_id,)).fetchone()
    if found is None:
        raise ApiError("not_found", "도로를 찾을 수 없습니다.")


def _require_vehicle(tx: ScopedTransaction, vehicle_profile_id: str, field: str) -> None:
    found = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id = %s").format(
        tx.table("vehicle_profile")), (vehicle_profile_id,)).fetchone()
    if found is None:
        raise ApiError("invalid_input", "입력값을 확인해 주세요.", fields={field: "등록되지 않은 차량입니다."})


def _lock_state(tx: ScopedTransaction, road_segment_id: str, vehicle_profile_id: str) -> _State:
    row = tx.execute(sql.SQL("""SELECT version, analysis_result_id, active_manual_judgment_id
        FROM {} WHERE road_segment_id = %s AND vehicle_profile_id = %s FOR UPDATE""").format(
        tx.table("road_status")), (road_segment_id, vehicle_profile_id)).fetchone()
    if row is None:
        raise ApiError("not_found", "이 도로·차량의 도로 상태를 찾을 수 없습니다.")
    return _State(*row)


def _check_version(expected: int, state: _State) -> None:
    if expected != state.version:
        raise ApiError("version_conflict", "도로 상태가 바뀌었습니다. 최신 결과를 확인해 주세요.",
                       fields={"expected_status_version": expected,
                               "current_status_version": state.version})


def _settle(tx: ScopedTransaction, state: _State, now: datetime) -> str | None:
    """현재 적용 판단의 기한이 지났으면 needs_review·expired로 적고, 아직 유효한 판단 번호를 준다."""
    if state.active_id is None:
        return None
    row = tx.execute(sql.SQL("SELECT status, expires_at FROM {} WHERE id = %s FOR UPDATE").format(
        tx.table("manual_judgment")), (state.active_id,)).fetchone()
    if row is None or row[0] != "active":
        raise RuntimeError("road status points at a judgment that is not active")
    if row[1] > now:
        return state.active_id
    tx.execute(sql.SQL("""UPDATE {} SET status = 'needs_review', review_reason = 'expired'
        WHERE id = %s""").format(tx.table("manual_judgment")), (state.active_id,))
    return None


def _save_state(tx: ScopedTransaction, road_segment_id: str, vehicle_profile_id: str,
                state: _State, active_id: str | None, now: datetime) -> int:
    version = state.version + 1
    tx.execute(sql.SQL("""UPDATE {} SET active_manual_judgment_id = %s, version = %s, updated_at = %s
        WHERE road_segment_id = %s AND vehicle_profile_id = %s""").format(tx.table("road_status")),
        (active_id, version, now, road_segment_id, vehicle_profile_id))
    return version


def register(tx: ScopedTransaction, road_segment_id: str, values: dict[str, Any]) -> dict[str, Any]:
    """판단 하나를 등록한다. 버전·기준 분석이 현재 도로 상태와 맞아야 한다(09 §6.1)."""
    now = _now()
    vehicle = values["vehicle_profile_id"]
    _require_road(tx, road_segment_id)
    _require_vehicle(tx, vehicle, "vehicle_profile_id")
    state = _lock_state(tx, road_segment_id, vehicle)
    _check_version(values["expected_status_version"], state)
    if values["based_on_analysis_result_id"] != state.analysis_result_id:
        raise ApiError("invalid_input", "입력값을 확인해 주세요.", fields={
            "based_on_analysis_result_id": "현재 도로 상태의 분석 결과와 다릅니다. 다시 조회해 주세요."})
    if values["expires_at"] is not None and values["expires_at"] <= now:
        raise ApiError("invalid_input", "입력값을 확인해 주세요.",
                       fields={"expires_at": "지금보다 뒤의 UTC 시각이어야 합니다."})
    active_id = _settle(tx, state, now)
    if values["expires_at"] is None:
        # 기한 미정은 적용하지 않고 기존의 유효한 판단도 그대로 둔다.
        status, review_reason = "needs_review", "validity_unset"
    else:
        status, review_reason = "active", None
        if active_id is not None:
            tx.execute(sql.SQL("UPDATE {} SET status = 'superseded' WHERE id = %s").format(
                tx.table("manual_judgment")), (active_id,))
    row = {
        "id": f"judgment-{uuid.uuid4().hex}", "road_segment_id": road_segment_id,
        "vehicle_profile_id": vehicle,
        "based_on_analysis_result_id": values["based_on_analysis_result_id"],
        "based_on_status_version": state.version, "decision": values["decision"],
        "reason": values["reason"], "evidence_ref": values["evidence_ref"],
        "observation_scope": values["observation_scope"], "observed_at": values["observed_at"],
        "expires_at": values["expires_at"], "review_reason": review_reason,
        "actor_id": tx.context.actor_id, "created_at": now, "status": status,
        "revoked_at": None, "revoke_reason": None, "revoked_by": None,
    }
    tx.execute(sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
        tx.table("manual_judgment"), sql.SQL(", ").join(map(sql.Identifier, _COLUMNS)),
        sql.SQL(", ").join(sql.Placeholder() * len(_COLUMNS))), tuple(row[name] for name in _COLUMNS))
    _save_state(tx, road_segment_id, vehicle, state, row["id"] if status == "active" else active_id, now)
    tx.audit_after_commit("manual_judgment", dataset=tx.context.dataset_id, outcome="registered",
                          reason=review_reason or status)
    return _created(row, now)


def revoke(tx: ScopedTransaction, judgment_id: str, values: dict[str, Any]) -> dict[str, Any]:
    """판단을 취소한다. 대체·재검토된 판단도 취소 기록은 남기되 다시 활성화하지 않는다(09 §6.2)."""
    now = _now()
    target = tx.execute(sql.SQL("SELECT road_segment_id, vehicle_profile_id FROM {} WHERE id = %s").format(
        tx.table("manual_judgment")), (judgment_id,)).fetchone()
    if target is None:
        raise ApiError("not_found", "판단을 찾을 수 없습니다.")
    road_segment_id, vehicle = target
    # 등록·분석 게시와 같이 도로 상태 행을 먼저 잠근다.
    state = _lock_state(tx, road_segment_id, vehicle)
    _check_version(values["expected_status_version"], state)
    current = tx.execute(sql.SQL("SELECT status FROM {} WHERE id = %s FOR UPDATE").format(
        tx.table("manual_judgment")), (judgment_id,)).fetchone()[0]
    if current == "revoked":
        raise ApiError("version_conflict", "이미 취소된 판단입니다. 다시 조회해 주세요.",
                       fields={"status": "revoked"})
    active_id = None if state.active_id == judgment_id else _settle(tx, state, now)
    actor = tx.context.actor_id
    tx.execute(sql.SQL("""UPDATE {} SET status = 'revoked', revoked_at = %s, revoke_reason = %s,
        revoked_by = %s WHERE id = %s""").format(tx.table("manual_judgment")),
        (now, values["reason"], actor, judgment_id))
    version = _save_state(tx, road_segment_id, vehicle, state, active_id, now)
    tx.audit_after_commit("manual_judgment", dataset=tx.context.dataset_id, outcome="revoked",
                          reason=current)
    return {"judgment_id": judgment_id, "status": "revoked", "revoked_at": _utc(now),
            "revoked_by": actor, "revoke_reason": values["reason"], "road_status_version": version}


def _encode_cursor(row: dict[str, Any]) -> str:
    raw = json.dumps([_utc(row["created_at"]), row["id"]], separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> tuple[datetime, str]:
    # 손으로 만든 커서도 500이 아니라 422로 답한다(capture_requests와 같은 형식).
    try:
        created, judgment_id = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        if not isinstance(created, str) or not isinstance(judgment_id, str) or not is_judgment_id(judgment_id):
            raise ValueError
        moment = datetime.fromisoformat(created)
        if moment.tzinfo is None:
            raise ValueError
        return moment, judgment_id
    except (ValueError, TypeError, UnicodeError, RecursionError, binascii.Error):
        raise ApiError("invalid_input", "이전 응답의 next_cursor를 보내 주세요.",
                       fields={"query.cursor": "올바르지 않은 커서입니다."}) from None


def history(tx: ScopedTransaction, road_segment_id: str, *, vehicle_profile_id: str, limit: int,
            cursor: str | None) -> dict[str, Any]:
    """한 도로·차량의 판단·취소 이력을 최신 순으로 준다(09 §6.2). 조회는 행을 바꾸지 않는다."""
    now = _now()
    _require_road(tx, road_segment_id)
    _require_vehicle(tx, vehicle_profile_id, "query.vehicle_profile_id")
    clauses = [sql.SQL("road_segment_id = %s AND vehicle_profile_id = %s")]
    params: list[Any] = [road_segment_id, vehicle_profile_id]
    if cursor is not None:
        clauses.append(sql.SQL("(created_at, id) < (%s, %s)"))
        params += list(_decode_cursor(cursor))
    rows = tx.execute(sql.SQL("SELECT {} FROM {} WHERE {} ORDER BY created_at DESC, id DESC LIMIT %s").format(
        sql.SQL(", ").join(map(sql.Identifier, _COLUMNS)), tx.table("manual_judgment"),
        sql.SQL(" AND ").join(clauses)), (*params, limit + 1)).fetchall()
    found = [dict(zip(_COLUMNS, row, strict=True)) for row in rows]
    page = found[:limit]
    return {"items": [_history_item(row, now) for row in page],
            "next_cursor": _encode_cursor(page[-1]) if len(found) > limit else None}


def invalidate_for_new_observation(tx: ScopedTransaction, active_id: str | None) -> None:
    """새 관측이 도로 상태에 게시될 때 호출한다. 호출자는 같은 문장에서 적용 판단 칸을 비운다.

    기존 판단은 지우지 않고 needs_review로 남겨 다시 확인할 때까지 경로에 쓰지 않는다(09 §4.1).
    """
    if active_id is None:
        return
    tx.execute(sql.SQL("""UPDATE {} SET status = 'needs_review',
        review_reason = CASE WHEN expires_at <= %s THEN 'expired' ELSE 'new_observation' END
        WHERE id = %s AND status = 'active'""").format(tx.table("manual_judgment")), (_now(), active_id))
    tx.audit_after_commit("manual_judgment", dataset=tx.context.dataset_id, outcome="needs_review",
                          reason="new_observation")
