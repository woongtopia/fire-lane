"""Catalog/경로 서비스 연결 검사. 합성 자료·메모리 저장소는 이 시험에서만 쓴다.

PostgreSQL 트랜잭션·S3 영속 저장·실제 팀장 도로 자료 검증을 대신하지 않는다.
"""
from __future__ import annotations

import logging
from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest

from contracts.navigation import (
    NARROW_VEHICLE_ID,
    NARROW_VEHICLE_WIDTH_M,
    TEMPORARY_VEHICLE,
    TEMPORARY_VEHICLE_ID,
    AnalysisLink,
    CatalogSnapshot,
    ExpectedRoadVersion,
    GraphSnapshot,
    RoadEdge,
    RoadState,
    RouteCommand,
    VehicleProfile,
)
from firelane_api import audit
from firelane_api.auth import Principal, RequestContext
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.navigation_service import (
    NavigationService,
    QueryClaim,
    StoredRouteQuery,
)

NOW = datetime(2026, 10, 22, 1, 0, tzinfo=UTC)
ROAD = "test-road-a"
ORIGIN = "test-node-a"
DESTINATION = "test-node-b"
# DB의 팀 임시 차량 행(§317)과 같은 폭 기준. 계약의 시험용 기준값은 DB 제약(03 §3.4)에 없다.
VEHICLE = replace(TEMPORARY_VEHICLE, width_basis="unknown")
# 경형 펌프차 DB 행(§372)과 같은 ID·폭·폭 기준. 이름·출처 문구는 시험용이다.
NARROW = VehicleProfile(NARROW_VEHICLE_ID, "test light pumper", NARROW_VEHICLE_WIDTH_M,
                        "unknown", "test-ledger:pump_light")


def context(dataset_id="simulation"):
    return RequestContext(Principal(
        actor_id="test-operator", role="operator", datasets=frozenset({"simulation", "real"}),
        expires_at=datetime(2099, 1, 1, tzinfo=UTC), token_id="test-token-id",
    ), dataset_id)


def snapshot():
    return GraphSnapshot(
        "simulation", "test-graph-v1", TEMPORARY_VEHICLE_ID,
        frozenset({ORIGIN, DESTINATION}),
        (RoadEdge(ROAD, ORIGIN, DESTINATION, 10, reference_width_m=None),),
        (RoadState(ROAD, TEMPORARY_VEHICLE_ID, 0, "no_observation", False, None, None,
                   "review_required"),),
    )


class FakeSource:
    """자료 공급자 경계 시험 전용. DB에서 읽었다고 주장하지 않는다."""

    def __init__(self):
        self.graph = snapshot()
        self.catalog_value = CatalogSnapshot(
            "simulation", "simulation", self.graph.road_graph_version,
            "/api/v1/test-road-data", (VEHICLE,), (),
        )
        self.analysis_value = AnalysisLink("analysis-job-test", "client-run-test",
                                           NOW - timedelta(seconds=7), NOW - timedelta(seconds=2))
        self.analysis_error = None
        self.snapshot_calls = []
        self.analysis_calls = []

    def catalog(self, request_context):
        return self.catalog_value

    def snapshot(self, tx, vehicle_profile_id):
        self.snapshot_calls.append((tx.context.dataset_id, vehicle_profile_id))
        return self.graph

    def analysis_link(self, tx, analysis_job_id, vehicle_profile_id):
        self.analysis_calls.append((tx.context.dataset_id, analysis_job_id, vehicle_profile_id))
        if self.analysis_error is not None:
            raise self.analysis_error
        return self.analysis_value


class MemoryRepository:
    """호출 순서/claim 계약 시험용이다. 실제 동시성·재시작 복구는 검증하지 않는다."""

    def __init__(self):
        self.sessions = {}
        self.queries = {}
        self.claim_tokens = {}
        self.claim_count = 0
        self.finish_count = 0
        self.lose_claim_on_finish = False

    def create_session(self, tx, session):
        assert session.dataset_id == tx.context.dataset_id
        self.sessions[(tx.context.dataset_id, session.session_id)] = session

    def session_exists(self, tx, session_id):
        return (tx.context.dataset_id, session_id) in self.sessions

    def enqueue(self, tx, query):
        assert query.dataset_id == tx.context.dataset_id
        self.queries[(tx.context.dataset_id, query.query_id)] = StoredRouteQuery(deepcopy(query))

    def get_query(self, request_context, query_id):
        return self.queries.get((request_context.dataset_id, query_id))

    def claim(self, request_context, query_id):
        key = (request_context.dataset_id, query_id)
        record = self.queries.get(key)
        if record is None or record.job_status != "queued":
            return None
        self.claim_count += 1
        token = f"test-claim-{self.claim_count}"
        self.claim_tokens[key] = token
        self.queries[key] = replace(record, job_status="running")
        return QueryClaim(record.query, token)

    def finish(self, request_context, claim, calculation, route_candidate_id):
        self.finish_count += 1
        key = (request_context.dataset_id, claim.query.query_id)
        if self.lose_claim_on_finish:
            self.claim_tokens[key] = "test-new-owner"
        if self.claim_tokens.get(key) != claim.token:
            return False
        self.queries[key] = StoredRouteQuery(
            claim.query, calculation.job_status, deepcopy(calculation), route_candidate_id,
        )
        del self.claim_tokens[key]
        return True


@pytest.fixture
def setup():
    source, repository = FakeSource(), MemoryRepository()
    service = NavigationService(source, repository, now=lambda: NOW)
    ctx = context()
    # 서비스의 포트 호출만 확인하며 SQL을 실행하지 않는다.
    tx = ScopedTransaction(None, ctx)
    session = service.create_session(tx)
    command = RouteCommand(session["session_id"], ORIGIN, DESTINATION, TEMPORARY_VEHICLE_ID,
                           None, (ExpectedRoadVersion(ROAD, 0),))
    return service, source, repository, ctx, tx, command


def assert_api_error(call, code, status_code):
    with pytest.raises(ApiError) as error:
        call()
    assert error.value.code == code
    assert error.value.status_code == status_code


def test_catalog_has_only_named_temporary_vehicle_and_no_fabricated_analysis_config(setup):
    service, source, _, ctx, _, _ = setup
    result = service.catalog(ctx)
    assert result["dataset_id"] == "simulation"
    assert result["road_graph_version"] == source.graph.road_graph_version
    assert result["analysis_configs"] == []
    assert len(result["vehicle_profiles"]) == 1
    vehicle = result["vehicle_profiles"][0]
    assert vehicle["id"] == TEMPORARY_VEHICLE_ID
    assert vehicle["input_width_m"] == 2.5
    assert vehicle["width_basis"] == "unknown"
    assert vehicle["source_ref"] == VEHICLE.source_ref


def test_catalog_lists_both_team_vehicles_once_the_narrow_one_is_loaded(setup):
    # 경로 성공률 KPI의 차량 2종(DECISIONS §372). 순서는 공급자(DB ORDER BY id)를 따른다.
    service, source, _, ctx, _, _ = setup
    source.catalog_value = replace(source.catalog_value, vehicle_profiles=(VEHICLE, NARROW))
    result = service.catalog(ctx)
    assert [(v["id"], v["input_width_m"], v["width_basis"]) for v in result["vehicle_profiles"]] == [
        (TEMPORARY_VEHICLE_ID, 2.5, "unknown"), (NARROW_VEHICLE_ID, 1.9, "unknown")]


@pytest.mark.parametrize("change", [
    {"dataset_id": "real"}, {"dataset_kind": "real"}, {"road_graph_version": ""},
    {"vehicle_profiles": ()}, {"vehicle_profiles": (VEHICLE, VEHICLE)},
    {"vehicle_profiles": (replace(VEHICLE, input_width_m=3.0),)},
    {"vehicle_profiles": (replace(VEHICLE, width_basis="verified"),)},
    {"vehicle_profiles": (TEMPORARY_VEHICLE,)},
    {"vehicle_profiles": (VEHICLE, replace(NARROW, input_width_m=2.5))},
    {"vehicle_profiles": (VEHICLE, replace(NARROW, input_width_m=None))},
    {"vehicle_profiles": (VEHICLE, NARROW, NARROW)},
    {"vehicle_profiles": (VEHICLE, replace(NARROW, id="vehicle-unregistered"))},
    {"road_data_url": "https://unverified.example/roads.json"},
])
def test_invalid_catalog_is_dependency_failure_not_success(setup, change):
    service, source, _, ctx, _, _ = setup
    source.catalog_value = replace(source.catalog_value, **change)
    assert_api_error(lambda: service.catalog(ctx), "dependency_unavailable", 503)


def test_session_keeps_authenticated_actor_dataset_and_utc_time(setup):
    _, _, repository, ctx, _, command = setup
    stored = repository.sessions[(ctx.dataset_id, command.control_session_id)]
    assert stored.created_by == ctx.actor_id
    assert stored.created_at == NOW
    assert stored.dataset_id == ctx.dataset_id


def test_unconfirmed_route_queue_process_get_preserves_nulls_and_versions(setup):
    service, _, repository, ctx, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="test-enqueue-1")
    query_id = accepted["query_id"]
    assert accepted["job_status"] == "queued"
    assert accepted["route_status"] is None
    assert accepted["candidates"] == []
    assert accepted["status_path"] == f"/api/v1/route-queries/{query_id}"
    waiting = service.get_query(ctx, query_id)
    assert waiting["job_status"] == "queued"
    assert repository.claim_count == 0  # GET은 계산을 시작하지 않는다.
    assert service.process_query(ctx, query_id) is True
    result = service.get_query(ctx, query_id)
    assert result["job_status"] == "completed"
    assert result["route_status"] == "available"
    assert result["analysis_job_id"] is result["client_run_id"] is None
    assert len(result["candidates"]) == 1
    candidate = result["candidates"][0]
    assert candidate["distance_m"] == 10
    assert candidate["guidance_end_node_id"] == DESTINATION
    assert candidate["duration_s"] is candidate["time_basis"] is None
    segment = candidate["segments"][0]
    assert segment["snapshot_color"] is segment["analysis_result_id"] is None
    assert segment["analysis_state"] == "no_observation"
    assert segment["effective_passability"] == "review_required"
    assert segment["road_status_version"] == 0
    stored = repository.get_query(ctx, query_id)
    assert stored.calculation.weighted_cost == 50
    assert stored.query.snapshot.edges[0].reference_width_m is None
    assert stored.query.snapshot.states[0].free_width_m is None
    assert stored.query.request_key == "test-enqueue-1"
    assert len(stored.query.request_fingerprint) == 64


def test_queued_snapshot_survives_source_graph_and_status_updates(setup):
    service, source, repository, ctx, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="before-change")
    source.graph = replace(source.graph, road_graph_version="test-graph-v2", states=(
        replace(source.graph.states[0], version=1, analysis_state="succeeded", ai_color="red",
                analysis_result_id="new-red-result", effective_passability="impassable",
                raw_free_width_m=2.6, free_width_m=2.3),
    ))
    service.process_query(ctx, accepted["query_id"])
    result = service.get_query(ctx, accepted["query_id"])
    assert result["road_graph_version"] == "test-graph-v1"
    assert result["route_status"] == "available"
    assert result["candidates"][0]["segments"][0]["snapshot_color"] is None
    assert len(source.snapshot_calls) == 1
    assert repository.get_query(ctx, accepted["query_id"]).query.snapshot.states[0].version == 0
    # 새 요청은 갱신한 상태를 사용하고 이전 후보를 소급 변경하지 않는다.
    second = service.enqueue(tx, replace(command, expected_road_versions=(ExpectedRoadVersion(ROAD, 1),)),
                             request_key="after-change")
    service.process_query(ctx, second["query_id"])
    unreachable = service.get_query(ctx, second["query_id"])
    assert unreachable["job_status"] == "completed"
    assert unreachable["route_status"] == "unreachable"
    assert unreachable["reason_code"] == "no_passable_route"


def test_expected_status_version_conflict_stops_before_enqueue(setup):
    service, _, repository, _, tx, command = setup
    command = replace(command, expected_road_versions=(ExpectedRoadVersion(ROAD, 1),))
    assert_api_error(lambda: service.enqueue(tx, command, request_key="conflict"),
                     "version_conflict", 409)
    assert repository.queries == {}


def test_narrow_vehicle_route_uses_that_vehicle_snapshot(setup):
    service, source, repository, ctx, tx, command = setup
    graph = source.graph
    source.graph = replace(graph, vehicle_profile_id=NARROW_VEHICLE_ID, states=tuple(
        replace(state, vehicle_profile_id=NARROW_VEHICLE_ID) for state in graph.states))
    command = replace(command, vehicle_profile_id=NARROW_VEHICLE_ID)
    accepted = service.enqueue(tx, command, request_key="narrow")
    assert source.snapshot_calls == [(ctx.dataset_id, NARROW_VEHICLE_ID)]
    stored = repository.queries[(ctx.dataset_id, accepted["query_id"])]
    assert stored.query.snapshot.vehicle_profile_id == NARROW_VEHICLE_ID


def test_unregistered_vehicle_is_rejected_before_reading_state(setup):
    service, source, repository, _, tx, command = setup
    command = replace(command, vehicle_profile_id="vehicle-unregistered")
    assert_api_error(lambda: service.enqueue(tx, command, request_key="unregistered"),
                     "invalid_input", 422)
    assert source.snapshot_calls == [] and repository.queries == {}


@pytest.mark.parametrize("field", ["origin_node_id", "destination_node_id"])
def test_unknown_endpoint_is_422_without_snapping(setup, field):
    service, _, repository, _, tx, command = setup
    command = replace(command, **{field: "126.92,35.14"})
    assert_api_error(lambda: service.enqueue(tx, command, request_key="outside"),
                     "invalid_endpoint", 422)
    assert repository.queries == {}


def test_other_dataset_session_and_query_are_not_found(setup):
    service, _, _, _, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="same-dataset")
    other_ctx = context("real")
    assert_api_error(lambda: service.enqueue(ScopedTransaction(None, other_ctx), command,
                                            request_key="other-dataset"), "not_found", 404)
    assert_api_error(lambda: service.get_query(other_ctx, accepted["query_id"]), "not_found", 404)
    assert service.process_query(other_ctx, accepted["query_id"]) is False


def test_service_defends_get_against_repository_returning_other_dataset_record(setup, monkeypatch):
    service, _, repository, ctx, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="dataset-guard")
    record = repository.get_query(ctx, accepted["query_id"])
    monkeypatch.setattr(repository, "get_query", lambda *_: record)
    assert_api_error(lambda: service.get_query(context("real"), accepted["query_id"]),
                     "not_found", 404)


def test_analysis_lineage_keeps_original_deadline_even_when_already_elapsed(setup):
    service, source, repository, ctx, tx, command = setup
    command = replace(command, analysis_job_id="analysis-job-test")
    accepted = service.enqueue(tx, command, request_key="linked-analysis")
    assert accepted["analysis_job_id"] == "analysis-job-test"
    assert accepted["client_run_id"] == "client-run-test"
    stored = repository.get_query(ctx, accepted["query_id"]).query
    assert stored.requested_at == NOW
    assert stored.analysis_link.requested_at == NOW - timedelta(seconds=7)
    assert stored.analysis_link.deadline_at == NOW - timedelta(seconds=2)
    assert source.analysis_calls == [("simulation", "analysis-job-test", TEMPORARY_VEHICLE_ID)]
    service.process_query(ctx, accepted["query_id"])
    result = service.get_query(ctx, accepted["query_id"])
    assert result["analysis_job_id"] == "analysis-job-test"
    assert result["client_run_id"] == "client-run-test"
    assert repository.get_query(ctx, accepted["query_id"]).query.analysis_link == source.analysis_value


@pytest.mark.parametrize("code", ["stale_analysis", "job_not_ready", "not_found"])
def test_analysis_provider_rejections_are_preserved_without_queued_query(setup, code):
    service, source, repository, _, tx, command = setup
    source.analysis_error = ApiError(code, "test analysis unavailable")
    command = replace(command, analysis_job_id="analysis-job-test")
    assert_api_error(lambda: service.enqueue(tx, command, request_key="invalid-analysis"),
                     code, 404 if code == "not_found" else 409)
    assert repository.queries == {}


def test_worker_second_process_does_not_generate_another_candidate(setup):
    service, _, repository, ctx, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="claim-once")
    assert service.process_query(ctx, accepted["query_id"]) is True
    first = service.get_query(ctx, accepted["query_id"])
    assert service.process_query(ctx, accepted["query_id"]) is False
    assert service.get_query(ctx, accepted["query_id"]) == first
    assert repository.claim_count == repository.finish_count == 1


def test_worker_lost_claim_does_not_publish_result(setup):
    service, _, repository, ctx, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="claim-lost")
    repository.lose_claim_on_finish = True
    assert service.process_query(ctx, accepted["query_id"]) is False
    result = service.get_query(ctx, accepted["query_id"])
    assert result["job_status"] == "running"
    assert result["route_status"] is None
    assert result["candidates"] == []


def test_calculation_exception_is_failed_not_unreachable_and_does_not_leak_detail(setup, monkeypatch):
    service, _, _, ctx, tx, command = setup
    accepted = service.enqueue(tx, command, request_key="calculation-failure")

    def broken_calculation(*_):
        raise RuntimeError("secret exception detail")

    monkeypatch.setattr("firelane_api.navigation_service.calculate_route", broken_calculation)
    assert service.process_query(ctx, accepted["query_id"]) is True
    result = service.get_query(ctx, accepted["query_id"])
    assert result["job_status"] == "failed"
    assert result["route_status"] is None
    assert result["reason_code"] == "calculation_failed"
    assert result["candidates"] == []
    assert "secret exception detail" not in repr(result)


def test_mismatched_snapshot_is_dependency_failure_not_empty_success(setup):
    service, source, repository, _, tx, command = setup
    source.graph = replace(source.graph, states=())
    assert_api_error(lambda: service.enqueue(tx, command, request_key="missing-states"),
                     "dependency_unavailable", 503)
    assert repository.queries == {}


def test_calculation_audit_retains_query_policy_score_and_unknown_without_secrets(setup, caplog):
    service, _, _, ctx, tx, command = setup
    caplog.set_level(logging.INFO, logger=audit.AUDIT_LOGGER)
    accepted = service.enqueue(tx, command, request_key="private-replay-key")
    service.process_query(ctx, accepted["query_id"])
    event = next(r.getMessage() for r in caplog.records
                 if r.getMessage().startswith("event=route_calculation "))
    assert f"query_id={accepted['query_id']}" in event
    assert "policy_version=route-policy-initial-1-2-5" in event
    assert "weighted_cost=50.0" in event
    assert "contains_unconfirmed=True" in event
    assert "job_status=completed" in event
    assert "route_status=available" in event
    assert "dropped=" not in event
    assert "private-replay-key" not in event
