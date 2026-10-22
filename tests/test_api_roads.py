"""GET /api/v1/roads/status의 DB 없는 검사(#250 1단계, DECISIONS §315).

입력 검사·권한·저장소 미준비가 DB에 닿기 전에 정해진 오류로 끝나는지 본다. 실제 DB의 조회
결과·쪽 나누기·데이터셋 분리는 tests/test_api_postgres.py가 확인한다.
"""
from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta

import psycopg
import pytest
from fastapi.testclient import TestClient

from contracts.api_v1 import READ
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.features import FEATURE_ROUTERS, roads
from firelane_api.reads import PostgresReadExecutor

TOKEN = "synthetic-roads-token"
HEADERS = {"Authorization": f"Bearer {TOKEN}", "X-Dataset-Id": "real"}
URL = "/api/v1/roads/status"


def client(*, role="viewer", read_executor=None):
    registry = TokenRegistry.from_config({"tokens": [{
        "token_id": TOKEN, "actor_id": "viewer-a", "role": role,
        "token_sha256": hashlib.sha256(TOKEN.encode()).hexdigest(), "datasets": ["real"],
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]})
    return TestClient(create_app(token_registry=registry, read_executor=read_executor))


def unreachable_db():
    raise psycopg.OperationalError("synthetic connection failure")


def test_road_status_route_is_registered_as_a_read_feature():
    assert roads.router in FEATURE_ROUTERS
    [route] = [r for r in roads.router.routes if r.path == URL]
    assert route.methods == {"GET"} and route.permission == READ


@pytest.mark.parametrize(("query", "field"), [
    ("", "query.vehicle_profile_id"),
    ("?vehicle_profile_id=", "query.vehicle_profile_id"),
    ("?vehicle_profile_id=v&limit=0", "query.limit"),
    ("?vehicle_profile_id=v&limit=101", "query.limit"),
    ("?vehicle_profile_id=v&road_segment_id=a&road_segment_id=a", "query.road_segment_id"),
    ("?vehicle_profile_id=v&road_segment_id=", "query.road_segment_id"),
    ("?vehicle_profile_id=v&" + "&".join(f"road_segment_id=r{i}" for i in range(101)), "query.road_segment_id"),
    ("?vehicle_profile_id=v&cursor=%25%25", "query.cursor"),
    ("?vehicle_profile_id=v&cursor=YQ%3D%3D", "query.cursor"),  # 패딩을 붙인 값은 발급한 형식이 아니다
])
def test_invalid_query_is_rejected_before_reading_the_database(query, field):
    response = client(read_executor=PostgresReadExecutor(unreachable_db)).get(URL + query, headers=HEADERS)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_input"
    assert field in response.json()["error"]["fields"]


@pytest.mark.parametrize("read_executor", [None, PostgresReadExecutor(unreachable_db)])
def test_missing_or_unreachable_store_is_503_not_an_empty_list(read_executor):
    response = client(read_executor=read_executor).get(URL + "?vehicle_profile_id=v", headers=HEADERS)
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "dependency_unavailable"


def test_authentication_and_permission_come_first():
    assert client().get(URL + "?vehicle_profile_id=v").status_code == 401
    assert client(role="worker").get(URL + "?vehicle_profile_id=v", headers=HEADERS).status_code == 403


def test_cursor_round_trip():
    value = "DM-193327-283490-U9HZ"
    assert roads.decode_cursor(roads.encode_cursor(value)) == value


def test_status_item_refuses_states_without_their_evidence_tables():
    now = datetime.now(UTC)
    item = roads.status_item("s", "v", 0, "missing", now)
    assert item["effective_passability"] == "review_required" and item["ai_color"] is None
    for state in ("current", "review_required"):
        with pytest.raises(RuntimeError):
            roads.status_item("s", "v", 1, state, now)
