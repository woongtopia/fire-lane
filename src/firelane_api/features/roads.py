"""GET /api/v1/roads/status — 차량별 현재 도로 상태 조회(09 §4.1, #250 1단계, DECISIONS §315).
GET /api/v1/road-graph — catalog가 가리키는 도로망 GeoJSON(09 §3.1, DECISIONS §336).

분석 결과가 게시된 도로는 그 결과와 사진을 조회해 현재 AI 상태를 보여 준다. 미관측
도로는 review_required를 유지한다. 도로 상태가 가리키는 사람 판단이 있으면 manual_judgment로
함께 주고, 기한 안의 판단만 effective_passability에 반영한다(DECISIONS §410). 원본 AI 값은
그대로다. 카메라 표는 아직 없어 has_cctv는 null이다.

차량 ID와 도로 ID는 등록된 값만 받는다(없으면 422 invalid_input). 목록은 도로 ID 순서이며
cursor는 마지막 도로 ID를 담은 불투명 문자열이다. 조회는 행을 만들거나 바꾸지 않는다.

IN    vehicle_profile_id(필수), road_segment_id(반복), limit, cursor
OUT   {items: [...], next_cursor}
PARAM LIMIT_DEFAULT, LIMIT_MAX, FILTER_MAX
"""
from __future__ import annotations

import base64
import binascii
import math
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import Query
from psycopg import sql
from starlette.requests import Request

from contracts.api_v1 import READ
from firelane_api import manual_judgments
from firelane_api.auth import resolve_context
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.navigation_db import version_from_source_refs
from firelane_api.photo_analysis_service import STATUS_CHANGING_RESULT
from firelane_api.reads import read_scoped
from firelane_api.routing import api_router

# 목록 limit 기본 50, 1~100(09 §1 응답 규약).
LIMIT_DEFAULT = 50
LIMIT_MAX = 100
# 한 번에 지정할 수 있는 도로 ID 수. 명세에 없어 목록 상한과 같게 정했다(DECISIONS §315).
FILTER_MAX = 100
# 조회 한 행에서 status_item의 위치 인자로 넘기는 앞쪽 열 수. 나머지는 적용 판단 열이다.
STATUS_COLUMNS = 14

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
                observation_state: str, updated_at: datetime,
                analysis_result_id: str | None = None, result_status: str | None = None,
                publication_status: str | None = None, ai_color: str | None = None,
                raw_free_width_m: float | None = None, free_width_m: float | None = None,
                captured_at: datetime | None = None,
                result_vehicle_profile_id: str | None = None,
                photo_road_segment_id: str | None = None, *,
                judgment: tuple[Any, ...] | None = None,
                now: datetime | None = None) -> dict[str, Any]:
    """현재본은 게시된 성공 결과만 해석하고, 근거가 어긋나면 통행 판정을 만들지 않는다.

    judgment는 도로 상태가 가리키는 적용 판단(manual_judgments.APPLIED_COLUMNS 순서)이다.
    """
    if observation_state == "current":
        if (not analysis_result_id or result_status != "succeeded"
                or publication_status != "published" or ai_color not in {"red", "yellow", "green"}
                or raw_free_width_m is None or not math.isfinite(raw_free_width_m)
                or free_width_m is None or not math.isfinite(free_width_m)
                or result_vehicle_profile_id != vehicle_profile_id
                or photo_road_segment_id != road_segment_id):
            raise RuntimeError("current road status requires its published analysis result")
    elif observation_state != "missing" or analysis_result_id is not None:
        # 검토 대기 관측 상태는 해당 정책이 연결될 때 해석한다.
        raise RuntimeError("road status cannot be interpreted without its evidence")
    manual, decision = manual_judgments.applied(
        road_segment_id, vehicle_profile_id, judgment, now or datetime.now(UTC))
    ai_passability = (("impassable" if ai_color == "red" else "passable")
                      if observation_state == "current" else "review_required")
    return {
        "road_segment_id": road_segment_id,
        "vehicle_profile_id": vehicle_profile_id,
        "version": version,
        "observation_state": observation_state,
        "has_cctv": None,
        "captured_at": _utc(captured_at) if captured_at is not None else None,
        "updated_at": _utc(updated_at),
        "analysis_result_id": analysis_result_id,
        "ai_color": ai_color,
        "raw_free_width_m": raw_free_width_m,
        "free_width_m": free_width_m,
        "manual_judgment": manual,
        "effective_passability": decision or ai_passability,
        "reason_code": None if observation_state == "current" else "no_observation",
    }


@router.get("/roads/status")
def road_status(
    request: Request,
    vehicle_profile_id: Annotated[str, Query(min_length=1)],
    road_segment_id: Annotated[list[str] | None, Query()] = None,
    scenario_id: Annotated[str | None, Query(min_length=1, max_length=255)] = None,
    limit: Annotated[int, Query(ge=1, le=LIMIT_MAX)] = LIMIT_DEFAULT,
    cursor: Annotated[str | None, Query(min_length=1)] = None,
) -> dict[str, Any]:
    """scenario_id를 주면(simulation만) 그 시나리오 사진의 결과만으로 도로 상태를 만든다.

    그 시나리오의 가장 최근 관측이 게시 성공이면 current, 관측을 비운(또는 비웠는지 모르는 이전
    형식의) 측정 실패이거나 결과가 없으면 missing이다. version은 공통 현재본의 번호를 그대로 돌려준다(09 §2.1 시나리오별 조회).
    scenario_id가 없으면 기존 공통 현재본이다.
    """
    roads = road_segment_id or []
    if len(roads) > FILTER_MAX:
        raise _invalid("road_segment_id", f"도로 ID는 한 번에 {FILTER_MAX}개까지 지정할 수 있습니다.")
    if any(not road for road in roads) or len(set(roads)) != len(roads):
        raise _invalid("road_segment_id", "비어 있거나 중복된 도로 ID가 있습니다.")
    if scenario_id is not None and resolve_context(request).schema_name != "simulation":
        raise _invalid("scenario_id", "시나리오별 조회는 simulation 데이터셋에서만 할 수 있습니다.")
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
        conditions = [sql.SQL("s.vehicle_profile_id = %s")]
        params: list[Any] = [vehicle_profile_id]
        if roads:
            conditions.append(sql.SQL("s.road_segment_id = ANY(%s)"))
            params.append(roads)
        if after is not None:
            conditions.append(sql.SQL("s.road_segment_id > %s"))
            params.append(after)
        # 적용 판단도 같은 문장에서 읽어 version과 판단이 한 시점의 값이 되게 한다.
        judgment = sql.SQL(", ").join(sql.Identifier("j", name) for name in manual_judgments.APPLIED_COLUMNS)
        if scenario_id is None:
            rows = tx.execute(
                sql.SQL("""SELECT s.road_segment_id, s.vehicle_profile_id, s.version,
                        s.observation_state, s.updated_at, s.analysis_result_id,
                        a.status, a.publication_status, a.color, a.raw_free_width_m,
                        a.free_width_m, p.captured_at, a.vehicle_profile_id,
                        p.road_segment_id, {}
                    FROM {} AS s
                    LEFT JOIN {} AS a ON a.id = s.analysis_result_id
                    LEFT JOIN {} AS p ON p.id = a.photo_id
                    LEFT JOIN {} AS j ON j.id = s.active_manual_judgment_id
                    WHERE {} ORDER BY s.road_segment_id LIMIT %s""").format(
                    judgment, tx.table("road_status"), tx.table("analysis_result"), tx.table("photo"),
                    tx.table("manual_judgment"), sql.SQL(" AND ").join(conditions)),
                (*params, limit + 1),
            ).fetchall()
        else:
            # 도로마다 이 시나리오 사진의 가장 최근 관측(게시 성공, 관측을 비운 실패, 비웠는지 모르는
            # 이전 형식 실패) 하나를 고르고, 그것이 게시 성공일 때만 현재 결과로 쓴다. 최신 측정 실패
            # 뒤에 과거 성공값을 되살리지 않는다(DECISIONS §412). 적용 판단은 그 결과를 보고 내린 것일 때만 붙인다
            # (다른 시나리오의 판단을 섞지 않는다, DECISIONS §411).
            rows = tx.execute(
                sql.SQL("""SELECT s.road_segment_id, s.vehicle_profile_id, s.version,
                        CASE WHEN r.id IS NULL THEN 'missing' ELSE 'current' END,
                        s.updated_at, r.id, r.status, r.publication_status, r.color,
                        r.raw_free_width_m, r.free_width_m, r.captured_at,
                        r.vehicle_profile_id, r.photo_road_segment_id, {}
                    FROM {} AS s
                    LEFT JOIN LATERAL (SELECT latest.* FROM (
                        SELECT a.id, a.status, a.publication_status, a.color,
                            a.raw_free_width_m, a.free_width_m, p.captured_at,
                            a.vehicle_profile_id, p.road_segment_id AS photo_road_segment_id
                        FROM {} AS a JOIN {} AS p ON p.id = a.photo_id
                        WHERE p.road_segment_id = s.road_segment_id
                          AND a.vehicle_profile_id = s.vehicle_profile_id
                          AND p.scenario_id = %s AND {}
                        ORDER BY a.finished_at DESC, a.id DESC LIMIT 1) AS latest
                        WHERE latest.publication_status = 'published') AS r ON true
                    LEFT JOIN {} AS j ON j.id = s.active_manual_judgment_id
                        AND j.based_on_analysis_result_id = r.id
                    WHERE {} ORDER BY s.road_segment_id LIMIT %s""").format(
                    judgment, tx.table("road_status"), tx.table("analysis_result"), tx.table("photo"),
                    STATUS_CHANGING_RESULT, tx.table("manual_judgment"),
                    sql.SQL(" AND ").join(conditions)),
                (scenario_id, *params, limit + 1),
            ).fetchall()
        page = rows[:limit]
        now = datetime.now(UTC)
        return {
            "items": [status_item(*row[:STATUS_COLUMNS], now=now,
                                  judgment=row[STATUS_COLUMNS:] if row[STATUS_COLUMNS] is not None else None)
                      for row in page],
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
