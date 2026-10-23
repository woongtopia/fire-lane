"""GET /api/v1/roads/status — 차량별 현재 도로 상태 조회(09 §4.1, #250 1단계, DECISIONS §315).
GET /api/v1/road-graph — catalog가 가리키는 도로망 GeoJSON(09 §3.1, DECISIONS §336).

지금은 분석 결과·사람 판단 표가 없어 모든 도로가 관측 없음(missing)이다. 응답은 명세의
항목을 모두 담되 아직 만들 수 없는 값은 null이고, 통합 판단은 review_required다.
임의의 초록·통행 가능을 만들지 않는다. has_cctv는 카메라 표가 생기기 전까지 null이다.
분석 게시(#258)·사람 판단(#263)이 생기면 그 표를 읽어 같은 항목을 채운다.

차량 ID와 도로 ID는 등록된 값만 받는다(없으면 422 invalid_input). 목록은 도로 ID 순서이며
cursor는 마지막 도로 ID를 담은 불투명 문자열이다. 조회는 행을 만들거나 바꾸지 않는다.

IN    vehicle_profile_id(필수), road_segment_id(반복), limit, cursor
OUT   {items: [...], next_cursor}
PARAM LIMIT_DEFAULT, LIMIT_MAX, FILTER_MAX
"""
from __future__ import annotations

import base64
import binascii
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import Query
from psycopg import sql
from starlette.requests import Request

from contracts.api_v1 import READ
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.navigation_db import version_from_source_refs
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router

# 목록 limit 기본 50, 1~100(09 §1 응답 규약).
LIMIT_DEFAULT = 50
LIMIT_MAX = 100
# 한 번에 지정할 수 있는 도로 ID 수. 명세에 없어 목록 상한과 같게 정했다(DECISIONS §315).
FILTER_MAX = 100

router = api_router(permission=READ, tags=["roads"])


def _invalid(field: str, message: str) -> ApiError:
    # 공통 입력 검사(errors._safe_location)와 같은 `query.이름` 위치로 알린다.
    return ApiError("invalid_input", "입력값을 확인해 주세요.", fields={f"query.{field}": message})


def encode_cursor(road_segment_id: str) -> str:
    return base64.urlsafe_b64encode(road_segment_id.encode("utf-8")).decode("ascii").rstrip("=")


def decode_cursor(cursor: str) -> str:
    try:
        value = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise _invalid("cursor", "이전 응답의 next_cursor 값을 그대로 보내 주세요.") from None
    if not value or encode_cursor(value) != cursor:
        raise _invalid("cursor", "이전 응답의 next_cursor 값을 그대로 보내 주세요.")
    return value


def _utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def status_item(road_segment_id: str, vehicle_profile_id: str, version: int,
                observation_state: str, updated_at: datetime) -> dict[str, Any]:
    """한 도로·차량 행을 명세 항목으로 만든다. 분석·판단 표가 생기기 전에는 missing만 해석한다."""
    if observation_state != "missing":
        # 지금 구조에는 이 상태를 뒷받침할 분석·판단 행이 없다. 근거 없는 값을 내보내지 않는다.
        raise RuntimeError("observation state requires analysis tables that do not exist yet")
    return {
        "road_segment_id": road_segment_id,
        "vehicle_profile_id": vehicle_profile_id,
        "version": version,
        "observation_state": observation_state,
        "has_cctv": None,
        "captured_at": None,
        "updated_at": _utc(updated_at),
        "analysis_result_id": None,
        "ai_color": None,
        "raw_free_width_m": None,
        "free_width_m": None,
        "manual_judgment": None,
        "effective_passability": "review_required",
        "reason_code": "no_observation",
    }


@router.get("/roads/status")
def road_status(
    request: Request,
    vehicle_profile_id: Annotated[str, Query(min_length=1)],
    road_segment_id: Annotated[list[str] | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=LIMIT_MAX)] = LIMIT_DEFAULT,
    cursor: Annotated[str | None, Query(min_length=1)] = None,
) -> dict[str, Any]:
    roads = road_segment_id or []
    if len(roads) > FILTER_MAX:
        raise _invalid("road_segment_id", f"도로 ID는 한 번에 {FILTER_MAX}개까지 지정할 수 있습니다.")
    if any(not road for road in roads) or len(set(roads)) != len(roads):
        raise _invalid("road_segment_id", "비어 있거나 중복된 도로 ID가 있습니다.")
    after = decode_cursor(cursor) if cursor is not None else None

    def action(tx: ScopedTransaction) -> dict[str, Any]:
        found = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id = %s").format(
            tx.table("vehicle_profile")), (vehicle_profile_id,)).fetchone()
        if found is None:
            raise _invalid("vehicle_profile_id", "등록되지 않은 차량입니다.")
        if roads:
            known = {row[0] for row in tx.execute(sql.SQL("SELECT id FROM {} WHERE id = ANY(%s)").format(
                tx.table("road_segment")), (roads,)).fetchall()}
            missing = [road for road in roads if road not in known]
            if missing:
                raise _invalid("road_segment_id", f"등록되지 않은 도로 {len(missing)}개: {', '.join(missing[:5])}")
        conditions = [sql.SQL("vehicle_profile_id = %s")]
        params: list[Any] = [vehicle_profile_id]
        if roads:
            conditions.append(sql.SQL("road_segment_id = ANY(%s)"))
            params.append(roads)
        if after is not None:
            conditions.append(sql.SQL("road_segment_id > %s"))
            params.append(after)
        rows = tx.execute(
            sql.SQL("""SELECT road_segment_id, vehicle_profile_id, version, observation_state, updated_at
                FROM {} WHERE {} ORDER BY road_segment_id LIMIT %s""").format(
                tx.table("road_status"), sql.SQL(" AND ").join(conditions)),
            (*params, limit + 1),
        ).fetchall()
        page = rows[:limit]
        return {
            "items": [status_item(*row) for row in page],
            "next_cursor": encode_cursor(page[-1][0]) if len(rows) > limit else None,
        }

    return read_scoped(request, action)


@router.get("/road-graph")
def road_graph(request: Request) -> dict[str, Any]:
    """catalog의 road_data_url(09 §3.1): 경로 요청에 쓸 노드·도로 ID와 형상을 담은 GeoJSON.

    DB에 넣은 도로망을 그대로 돌려준다. 노드 ID(RN-...)는 넣기 도구가 만들었으므로 발행
    segments.geojson에는 없고 이 응답에서만 얻는다(DECISIONS §315·§336).
    """
    def action(tx: ScopedTransaction) -> dict[str, Any]:
        rows = tx.execute(sql.SQL(
            """SELECT id, name, from_node_id, to_node_id, length_m, direction, reference_width_m,
                geometry_json, source_ref FROM {} ORDER BY id""").format(
            tx.table("road_segment"))).fetchall()
        # 버전과 속성을 같은 문장의 행에서 정한다(navigation_db.version_from_source_refs).
        version = version_from_source_refs(row[8] for row in rows)
        segments = [{
            "type": "Feature",
            "geometry": row[7],
            "properties": {
                "kind": "road_segment", "road_segment_id": row[0], "name": row[1],
                "from_node_id": row[2], "to_node_id": row[3], "length_m": row[4],
                "direction": row[5], "reference_width_m": row[6],
            },
        } for row in rows]
        nodes = [{
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [row[1], row[2]]},
            "properties": {"kind": "road_node", "road_node_id": row[0]},
        } for row in tx.execute(sql.SQL(
            "SELECT id, longitude, latitude FROM {} ORDER BY id").format(
            tx.table("road_node"))).fetchall()]
        return {"type": "FeatureCollection", "road_graph_version": version,
                "features": segments + nodes}

    return read_scoped(request, action)
