"""경로 API DB 연결(navigation_db)의 DB 없이 확인할 수 있는 규칙(DECISIONS §336).

실제 표·트랜잭션·근거 파일 흐름은 tests/test_api_postgres.py가 임시 PostgreSQL에서 검사한다.
"""
from __future__ import annotations

import math
from datetime import UTC, datetime

import pytest

from contracts.navigation import (
    TEMPORARY_VEHICLE_ID,
    ExpectedRoadVersion,
    GraphSnapshot,
    RoadEdge,
    RoadState,
    RouteCommand,
)
from firelane_api.errors import ApiError
from firelane_api.navigation_db import (
    PostgresNavigationSource,
    _state,
    decode_snapshot,
    encode_snapshot,
    graph_version,
)
from firelane_api.navigation_service import QueuedRouteQuery

DIGEST = "a" * 64


class RowsTx:
    """graph_version이 보내는 한 문장에 정해 둔 행을 돌려주는 시험용 트랜잭션."""

    def __init__(self, rows):
        self.rows = rows

    def table(self, name):
        from psycopg import sql
        return sql.Identifier("real", name)

    def execute(self, query, params=None):
        rows = self.rows

        class Cursor:
            def fetchall(self):
                return rows

        return Cursor()


def test_graph_version_is_the_single_published_segments_digest():
    tx = RowsTx([(f"segments.geojson sha256:{DIGEST}",),
                 (f"segments.geojson sha256:{DIGEST}; width_src=ngii1k",)])
    assert graph_version(tx) == f"segments-sha256:{DIGEST}"


@pytest.mark.parametrize("rows", [
    [],
    [(None,)],
    [("hand-entered",)],
    [(f"segments.geojson sha256:{DIGEST}",), (f"segments.geojson sha256:{'b' * 64}",)],
])
def test_graph_version_refuses_missing_or_mixed_road_data(rows):
    with pytest.raises(ApiError) as error:
        graph_version(RowsTx(rows))
    assert error.value.code == "dependency_unavailable"


class EditionChangedTx:
    """버전만 따로 읽으면 옛 판, 도로 행에는 이미 새 판이 보이는 시험용 트랜잭션.

    접수 중 두 SELECT 사이에 --update-attributes가 끝난 상황이다(PR #325 리뷰).
    """

    def __init__(self, old, new):
        from types import SimpleNamespace
        self.context = SimpleNamespace(dataset_id="real")
        self.old, self.new = old, new

    def table(self, name):
        from psycopg import sql
        return sql.Identifier("real", name)

    def execute(self, query, params=None):
        text = query.as_string(None)
        if "DISTINCT source_ref" in text:
            rows = [(f"segments.geojson sha256:{self.old}",)]
        elif "road_status" in text:
            rows = [("road-1", TEMPORARY_VEHICLE_ID, 0, "missing")]
        elif "road_node" in text:
            rows = [("n1",), ("n2",)]
        else:
            rows = [("road-1", "n1", "n2", 12.5, "both", 4.47, f"segments.geojson sha256:{self.new}")]

        class Cursor:
            def fetchall(self):
                return rows

        return Cursor()


def test_snapshot_version_comes_from_the_same_rows_as_road_attributes():
    new = "b" * 64
    snapshot = PostgresNavigationSource(lambda: None).snapshot(
        EditionChangedTx(DIGEST, new), TEMPORARY_VEHICLE_ID)
    assert snapshot.road_graph_version == f"segments-sha256:{new}"
    assert [edge.reference_width_m for edge in snapshot.edges] == [4.47]


def test_missing_observation_is_unconfirmed_without_cctv_registration():
    state = _state("road-1", TEMPORARY_VEHICLE_ID, 3, "missing")
    assert (state.analysis_state, state.has_cctv, state.ai_color, state.effective_passability,
            state.version) == ("no_observation", False, None, "review_required", 3)


@pytest.mark.parametrize("observation", ["current", "review_required"])
def test_states_without_published_evidence_are_not_interpreted(observation):
    with pytest.raises(ApiError) as error:
        _state("road-1", TEMPORARY_VEHICLE_ID, 1, observation)
    assert error.value.code == "dependency_unavailable"


CURRENT_EVIDENCE = {
    "analysis_result_id": "result-1",
    "result_status": "succeeded",
    "publication_status": "published",
    "ai_color": "green",
    "raw_free_width_m": 3.2,
    "free_width_m": 2.9,
    "result_vehicle_profile_id": TEMPORARY_VEHICLE_ID,
    "photo_road_segment_id": "road-1",
    "result_road_status_version": 1,
}


@pytest.mark.parametrize("color, passability", [
    ("green", "passable"), ("yellow", "passable"), ("red", "impassable"),
])
def test_published_current_analysis_keeps_color_widths_and_result_id(color, passability):
    state = _state("road-1", TEMPORARY_VEHICLE_ID, 1, "current",
                   **(CURRENT_EVIDENCE | {"ai_color": color}))
    assert (state.analysis_state, state.ai_color, state.effective_passability,
            state.analysis_result_id, state.raw_free_width_m, state.free_width_m,
            state.has_cctv) == ("succeeded", color, passability, "result-1", 3.2, 2.9, False)


@pytest.mark.parametrize("field, value", [
    ("analysis_result_id", None), ("result_status", "failed"),
    ("publication_status", "history_only"), ("ai_color", None),
    ("raw_free_width_m", math.nan), ("raw_free_width_m", math.inf),
    ("raw_free_width_m", -0.1), ("free_width_m", -math.inf),
    ("result_vehicle_profile_id", "another-vehicle"),
    ("photo_road_segment_id", "another-road"), ("result_road_status_version", 2),
    ("result_road_status_version", None),
])
def test_current_analysis_rejects_missing_or_mismatched_evidence(field, value):
    with pytest.raises(ApiError) as error:
        _state("road-1", TEMPORARY_VEHICLE_ID, 1, "current", **(CURRENT_EVIDENCE | {field: value}))
    assert error.value.code == "dependency_unavailable"


def test_road_reverted_to_an_earlier_published_result_is_still_current():
    # 시나리오 삭제(DECISIONS §411)는 도로 번호를 올리고 남은 이전 게시 결과를 가리킨다.
    state = _state("road-1", TEMPORARY_VEHICLE_ID, 3, "current",
                   **(CURRENT_EVIDENCE | {"result_road_status_version": 1}))
    assert (state.analysis_state, state.version, state.analysis_result_id) == ("succeeded", 3, "result-1")


def test_missing_observation_rejects_a_linked_result():
    with pytest.raises(ApiError) as error:
        _state("road-1", TEMPORARY_VEHICLE_ID, 1, "missing", analysis_result_id="result-1")
    assert error.value.code == "dependency_unavailable"


def test_analysis_link_remains_not_found_after_analysis_jobs_exist():
    with pytest.raises(ApiError) as error:
        PostgresNavigationSource(lambda: None).analysis_link(None, "job-1", TEMPORARY_VEHICLE_ID)
    assert (error.value.code, error.value.status_code) == ("not_found", 404)


def queued():
    snapshot = GraphSnapshot(
        "real", f"segments-sha256:{DIGEST}", TEMPORARY_VEHICLE_ID, frozenset({"n1", "n2"}),
        (RoadEdge("road-1", "n1", "n2", 12.5, reference_width_m=3.2),),
        (RoadState("road-1", TEMPORARY_VEHICLE_ID, 0, "no_observation", False, None, None,
                   "review_required"),),
    )
    command = RouteCommand("session-1", "n1", "n2", TEMPORARY_VEHICLE_ID, None,
                           (ExpectedRoadVersion("road-1", 0),))
    return QueuedRouteQuery("query-1", "real", "operator-a", command, snapshot, None,
                            datetime(2026, 10, 22, 9, 0, tzinfo=UTC), "key-1", "f" * 64)


def test_snapshot_evidence_round_trips_and_is_byte_stable():
    query = queued()
    content = encode_snapshot(query)
    assert content == encode_snapshot(query)
    snapshot, command = decode_snapshot(content, query_id="query-1", dataset_id="real")
    assert (snapshot, command) == (query.snapshot, query.command)


@pytest.mark.parametrize("query_id, dataset_id", [("query-2", "real"), ("query-1", "simulation")])
def test_snapshot_evidence_of_another_query_or_dataset_is_rejected(query_id, dataset_id):
    with pytest.raises(ValueError):
        decode_snapshot(encode_snapshot(queued()), query_id=query_id, dataset_id=dataset_id)


class FlakyRepository:
    """real은 조회 하나가 계산 중 실패, simulation은 저장소 장애인 상황."""

    def __init__(self):
        self.calls = []

    def recover(self, context, *, stale_after):
        self.calls.append((context.dataset_id, stale_after))
        if context.dataset_id == "simulation":
            raise ConnectionError("synthetic outage")
        return ["query-bad", "query-good"]


class RecordingService:
    def __init__(self):
        self.processed = []

    def process_query(self, context, query_id):
        if query_id == "query-bad":
            raise RuntimeError("synthetic calculation crash")
        self.processed.append((context.dataset_id, context.principal.role, query_id))
        return True


def test_recovery_sweep_keeps_going_past_failed_queries_and_datasets():
    from datetime import timedelta

    from firelane_api.navigation_db import RouteRecovery

    repository, service = FlakyRepository(), RecordingService()
    resumed = RouteRecovery(service, repository).sweep(timedelta(seconds=60))
    assert resumed == {"real": 2}
    assert service.processed == [("real", "worker", "query-good")]
    assert {call[0] for call in repository.calls} == {"real", "simulation"}


def test_recovery_start_reclaims_every_dataset_before_serving_requests():
    """시작 회수를 끝낸 뒤에 돌아온다. 다시 계산이 길어져도 다른 데이터셋 회수를 미루지 않는다.

    회수 전에 요청을 받으면 그 사이 접수된 정상 계산까지 끊긴 것으로 보던 문제(PR #325 리뷰).
    """
    import threading
    from datetime import timedelta

    from firelane_api.navigation_db import RouteRecovery

    release = threading.Event()

    class Repository:
        def __init__(self):
            self.calls = []

        def recover(self, context, *, stale_after):
            # 회수가 start()를 부른 스레드(요청 처리 전)에서 일어났는지 함께 남긴다.
            self.calls.append((context.dataset_id, stale_after, threading.current_thread() is caller))
            return [f"{context.dataset_id}-stalled"]

    class SlowService:
        def __init__(self):
            self.processed = []

        def process_query(self, context, query_id):
            release.wait(5)
            self.processed.append(query_id)

    caller = threading.current_thread()
    repository, service = Repository(), SlowService()
    recovery = RouteRecovery(service, repository, interval_s=60)
    thread = recovery.start()
    try:
        assert repository.calls == [("real", timedelta(0), True), ("simulation", timedelta(0), True)]
        assert service.processed == []
    finally:
        release.set()
        recovery.stop()
        thread.join(5)
    assert service.processed == ["real-stalled", "simulation-stalled"]
