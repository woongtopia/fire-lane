"""합성 서비스로 검사하는 navigation HTTP 계약. 실제 PostgreSQL/도로 통합 시험 아님.

메모리 실행기는 HTTP의 공통 중복 요청 호출 여부만 검증한다. DB 원자성·경합은
기존 test_api_postgres와 실제 도로/저장 어댑터 연결 후 별도 확인해야 한다.
"""
from __future__ import annotations

import copy
import hashlib
from dataclasses import asdict, replace

import pytest
from fastapi.testclient import TestClient

from contracts.navigation import TEMPORARY_VEHICLE, TEMPORARY_VEHICLE_ID, RouteCommand
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.errors import ApiError
from firelane_api.idempotency import (
    PostgresIdempotencyExecutor,
    ScopedTransaction,
    canonical_json,
)

PATH = "/api/v1"
VALID = {
    "control_session_id": "synthetic-session",
    "origin_node_id": "synthetic-node-a",
    "destination_node_id": "synthetic-node-b",
    "vehicle_profile_id": TEMPORARY_VEHICLE_ID,
    "analysis_job_id": None,
    "expected_road_versions": [{"road_segment_id": "synthetic-road", "version": 0}],
}


class MemoryIdempotencyExecutor(PostgresIdempotencyExecutor):
    """시험용 대역. 운영 앱은 이 객체를 만들거나 자동 연결하지 않는다."""

    def __init__(self):
        self.saved = {}

    def execute(self, context, *, method, path, key, payload, action):
        scope = (context.actor_id, context.dataset_id, method, path, key)
        fingerprint = canonical_json(payload)
        if scope in self.saved:
            previous, response = self.saved[scope]
            if previous != fingerprint:
                raise ApiError("idempotency_conflict", "같은 키에 다른 본문을 보냈습니다.")
            return replace(copy.deepcopy(response), replayed=True)
        response = action(ScopedTransaction(None, context))
        self.saved[scope] = (fingerprint, copy.deepcopy(response))
        return response


class StubNavigation:
    """응답/호출 문맥을 확인하는 합성 서비스이며 계산·DB를 흉내내지 않는다."""

    def __init__(self):
        self.calls = []
        self.error = None

    def _record(self, operation, context):
        self.calls.append((operation, context))
        if self.error is not None:
            raise self.error

    def catalog(self, context):
        self._record("catalog", context)
        return {
            "dataset_id": context.dataset_id,
            "dataset_kind": context.dataset_id,
            "road_graph_version": "synthetic-graph",
            "road_data_url": "/api/v1/synthetic-roads",
            "vehicle_profiles": [asdict(TEMPORARY_VEHICLE)],
            "analysis_configs": [],
        }

    def create_session(self, tx):
        self._record("create_session", tx.context)
        return {
            "session_id": "synthetic-session",
            "selection_version": 0,
            "selection_status": "unselected",
            "created_at": "2026-10-22T00:00:00Z",
        }

    def enqueue(self, tx, command, *, request_key):
        self._record("enqueue", tx.context)
        self.command = command
        self.request_key = request_key
        return {
            "query_id": "synthetic-query",
            "job_status": "queued",
            "route_status": None,
            "candidates": [],
            "status_path": "/api/v1/route-queries/synthetic-query",
        }

    def get_query(self, context, query_id):
        self._record("get_query", context)
        return {
            "query_id": query_id,
            "control_session_id": "synthetic-session",
            "analysis_job_id": None,
            "client_run_id": None,
            "job_status": "completed",
            "road_graph_version": "synthetic-graph",
            "route_status": "available",
            "reason_code": None,
            "candidates": [{
                "route_candidate_id": "synthetic-candidate",
                "route_type": "fast", "status": "ready",
                "guidance_end_node_id": "synthetic-node-b",
                "distance_m": 50.0, "policy_version": "synthetic-policy",
                "duration_s": None, "time_basis": None,
                "segments": [{
                    "sequence_no": 1, "road_segment_id": "synthetic-road",
                    "direction": "forward", "analysis_result_id": None,
                    "road_status_version": 0, "snapshot_color": None,
                    "analysis_state": "no_observation", "has_cctv": False,
                    "manual_judgment_id": None, "effective_passability": "review_required",
                }],
            }],
        }


def registry():
    return TokenRegistry.from_config({"tokens": [{
        "token_id": role,
        "token_sha256": hashlib.sha256(f"synthetic-{role}".encode()).hexdigest(),
        "actor_id": f"actor-{role}",
        "role": role,
        "datasets": ["simulation"],
        "expires_at": "2099-01-01T00:00:00Z",
    } for role in ("viewer", "operator", "reviewer", "worker")]})


def headers(role="operator", *, key="synthetic-key", dataset="simulation"):
    return {
        "Authorization": f"Bearer synthetic-{role}",
        "X-Dataset-Id": dataset,
        "Idempotency-Key": key,
    }


@pytest.fixture
def api():
    service = StubNavigation()
    app = create_app(
        token_registry=registry(), navigation_service=service,
        idempotency_executor=MemoryIdempotencyExecutor(),
    )
    with TestClient(app, raise_server_exceptions=False) as client:
        yield client, service


def test_catalog_uses_authenticated_dataset_and_single_temporary_vehicle(api):
    client, service = api
    response = client.get(f"{PATH}/catalog", headers=headers("viewer"))
    assert response.status_code == 200
    assert response.json()["vehicle_profiles"] == [asdict(TEMPORARY_VEHICLE)]
    assert response.json()["dataset_id"] == "simulation"
    assert service.calls[0][1].actor_id == "actor-viewer"
    assert service.calls[0][1].dataset_id == "simulation"


@pytest.mark.parametrize("method,path,body", [
    ("GET", "/catalog", None),
    ("POST", "/control-sessions", {}),
    ("POST", "/route-queries", VALID),
    ("GET", "/route-queries/synthetic-query", None),
])
def test_unconfigured_routes_report_503_not_fake_success(method, path, body):
    with TestClient(create_app(token_registry=registry())) as client:
        response = client.request(method, PATH + path, headers=headers(), json=body)
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "dependency_unavailable"


def test_no_database_executor_cannot_create_session():
    service = StubNavigation()
    with TestClient(create_app(token_registry=registry(), navigation_service=service)) as client:
        response = client.post(f"{PATH}/control-sessions", json={}, headers=headers())
    assert response.status_code == 503
    assert service.calls == []


@pytest.mark.parametrize("path,body", [("/control-sessions", {}), ("/route-queries", VALID)])
def test_viewer_cannot_create_resources(api, path, body):
    client, service = api
    response = client.post(PATH + path, json=body, headers=headers("viewer"))
    assert response.status_code == 403
    assert service.calls == []


@pytest.mark.parametrize("path", ["/catalog", "/route-queries/synthetic-query"])
def test_worker_cannot_read_navigation(api, path):
    client, service = api
    response = client.get(PATH + path, headers=headers("worker"))
    assert response.status_code == 403
    assert service.calls == []


def test_unauthorized_dataset_does_not_reach_service(api):
    client, service = api
    response = client.get(f"{PATH}/catalog", headers=headers(dataset="real"))
    assert response.status_code == 403
    assert service.calls == []


def test_unauthenticated_request_does_not_reach_service(api):
    client, service = api
    response = client.get(f"{PATH}/catalog")
    assert response.status_code == 401
    assert service.calls == []


def test_session_requires_empty_object_and_returns_201(api):
    client, service = api
    invalid = client.post(f"{PATH}/control-sessions", json={"actor_id": "fake"}, headers=headers())
    assert invalid.status_code == 422
    assert service.calls == []
    response = client.post(f"{PATH}/control-sessions", json={}, headers=headers())
    assert response.status_code == 201
    assert response.json()["selection_status"] == "unselected"
    assert response.json()["selection_version"] == 0
    assert service.calls[0][1].actor_id == "actor-operator"


@pytest.mark.parametrize("path,body", [("/control-sessions", {}), ("/route-queries", VALID)])
def test_post_requires_idempotency_key(api, path, body):
    client, service = api
    request_headers = headers()
    request_headers.pop("Idempotency-Key")
    response = client.post(PATH + path, json=body, headers=request_headers)
    assert response.status_code == 400
    assert service.calls == []


def test_route_accepts_required_null_and_builds_typed_command(api):
    client, service = api
    response = client.post(f"{PATH}/route-queries", json=VALID, headers=headers())
    assert response.status_code == 202
    assert response.json()["job_status"] == "queued"
    assert response.json()["candidates"] == []
    assert response.json()["route_status"] is None
    assert response.json()["status_path"] == "/api/v1/route-queries/synthetic-query"
    assert isinstance(service.command, RouteCommand)
    assert service.command.analysis_job_id is None
    assert service.command.expected_road_versions[0].version == 0
    assert service.request_key == "synthetic-key"


def test_missing_analysis_key_is_not_implicitly_null(api):
    client, service = api
    body = {key: value for key, value in VALID.items() if key != "analysis_job_id"}
    response = client.post(f"{PATH}/route-queries", json=body, headers=headers())
    assert response.status_code == 422
    assert service.calls == []


@pytest.mark.parametrize("version", [True, -1, 0.0, "0", None])
def test_road_versions_are_nonnegative_strict_integers(api, version):
    client, service = api
    body = {**VALID, "expected_road_versions": [{"road_segment_id": "synthetic-road", "version": version}]}
    response = client.post(f"{PATH}/route-queries", json=body, headers=headers())
    assert response.status_code == 422
    assert service.calls == []


def test_duplicate_road_versions_are_rejected(api):
    client, service = api
    body = {**VALID, "expected_road_versions": VALID["expected_road_versions"] * 2}
    response = client.post(f"{PATH}/route-queries", json=body, headers=headers())
    assert response.status_code == 422
    assert service.calls == []


@pytest.mark.parametrize("endpoint", [[126.9, 35.1], None, 123, " "])
def test_coordinates_are_not_silently_snapped(api, endpoint):
    client, service = api
    response = client.post(
        f"{PATH}/route-queries", json={**VALID, "origin_node_id": endpoint}, headers=headers(),
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_endpoint"
    assert service.calls == []


def test_replay_reuses_queued_response_without_second_enqueue(api):
    client, service = api
    first = client.post(f"{PATH}/route-queries", json=VALID, headers=headers())
    second = client.post(f"{PATH}/route-queries", json=VALID, headers=headers())
    conflict = client.post(
        f"{PATH}/route-queries", json={**VALID, "destination_node_id": "synthetic-node-c"},
        headers=headers(),
    )
    assert first.status_code == second.status_code == 202
    assert first.json() == second.json()
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "idempotency_conflict"
    assert len(service.calls) == 1
    assert first.headers["X-Request-Id"] != second.headers["X-Request-Id"]


def test_get_preserves_unknown_snapshot_and_original_destination(api):
    client, _ = api
    response = client.get(f"{PATH}/route-queries/synthetic-query", headers=headers("viewer"))
    assert response.status_code == 200
    candidate = response.json()["candidates"][0]
    segment = candidate["segments"][0]
    assert segment["snapshot_color"] is None
    assert segment["analysis_result_id"] is None
    assert segment["analysis_state"] == "no_observation"
    assert segment["effective_passability"] == "review_required"
    assert candidate["guidance_end_node_id"] == VALID["destination_node_id"]
    assert candidate["duration_s"] is candidate["time_basis"] is None


@pytest.mark.parametrize("code,status", [("version_conflict", 409), ("invalid_endpoint", 422),
                                        ("stale_analysis", 409), ("not_found", 404)])
def test_service_errors_use_common_error_envelope(api, code, status):
    client, service = api
    service.error = ApiError(code, "합성 실패")
    response = client.post(f"{PATH}/route-queries", json=VALID, headers=headers())
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert response.json()["error"]["request_id"] == response.headers["X-Request-Id"]
