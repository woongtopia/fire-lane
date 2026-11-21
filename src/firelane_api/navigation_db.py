"""경로 API의 PostgreSQL·비공개 저장소 연결(DECISIONS §336, 09 §3.1·§4.2~§4.4, 03 §3.9~§3.12).

navigation_service의 공급자 계약(NavigationDataSource·NavigationRepository)을 실제 표로 구현한다.

    도로망     road_node·road_segment를 그대로 읽는다. 버전은 넣기 도구가 source_ref에 남긴 발행
               segments.geojson의 SHA-256이다(tools/db_load_roads.py). 여러 판이 섞여 있으면 503.
    상태       road_status·analysis_result·photo를 한 문장으로 읽어 고정한다. missing과
               게시된 성공 분석의 current를 해석하고 근거 없는 상태는 503.
    CCTV       카메라 표(03 §3.3)가 없어 등록된 실제 CCTV가 없다 → has_cctv=false(03 §3.3 규칙).
               GET /roads/status의 null(§315)과 다르며, 카메라 표가 생기면 거기서 읽는다.
    스냅샷     접수 트랜잭션 안에서 JSON 근거 파일로 비공개 저장소에 두고 route_query.
               state_snapshot_key가 장부를 가리킨다. 계산은 그 파일만 읽으므로 접수 뒤 상태가
               바뀌어도 접수 시점의 상태로 계산한다.
    분석 연결  경로 조회의 선택적 analysis_job_id 연결은 아직 없어 보내면 404다.
    복구       서버가 켜질 때 한 번, 그 뒤 60초마다 멈춘 계산(running 60초 초과)과 남은 대기를
               다시 계산한다. 재시도는 최대 2회, 넘으면 failed·calculation_interrupted(§337).
    차량       vehicle_profile 행을 그대로 쓴다(중형 §317·경형 §372, width_basis=unknown).

IN    인증 컨텍스트, 같은 요청의 트랜잭션(ScopedTransaction), 접수한 조회
OUT   CatalogSnapshot·GraphSnapshot, route_query·route_candidate·route_segment 행, 근거 파일
PARAM ROAD_DATA_PATH, SNAPSHOT_KIND, ROUTE_MAX_RETRIES, RECOVERY_STALE_AFTER, RECOVERY_INTERVAL_S
"""
from __future__ import annotations

import json
import math
import re
import secrets
import threading
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
from psycopg import sql
from psycopg.pq import TransactionStatus
from psycopg.rows import tuple_row

from contracts.analysis_models import ACTIVE_CONFIG_IDS
from contracts.api_v1 import DATASETS
from contracts.navigation import (
    AnalysisConfig,
    AnalysisLink,
    CatalogSnapshot,
    ExpectedRoadVersion,
    GraphSnapshot,
    RoadEdge,
    RoadState,
    RouteCalculation,
    RouteCommand,
    RouteStep,
    VehicleProfile,
)
from firelane.db_config import API_ROLE
from firelane_api import audit
from firelane_api.auth import Principal, RequestContext
from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.navigation_service import (
    ControlSession,
    QueryClaim,
    QueuedRouteQuery,
    StoredRouteQuery,
)
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage, StorageUnavailable

# catalog가 알려 주는 도로망 GeoJSON(features/roads.py의 GET /road-graph).
ROAD_DATA_PATH = "/api/v1/road-graph"
# 근거 파일 형식. 바꾸면 이전 파일을 읽을 수 있게 새 이름을 쓴다.
SNAPSHOT_KIND = "firelane.route-state-snapshot.v1"

# tools/db_load_roads.py가 남기는 출처 표기: "segments.geojson sha256:<64자리>[; width_src=...]"
_SOURCE_DIGEST = re.compile(r"segments\.geojson sha256:([0-9a-f]{64})(?:;|\Z)")


def _unavailable(message: str = "도로·경로 저장소 연결을 확인해 주세요.") -> ApiError:
    return ApiError("dependency_unavailable", message)


def _session_key_conflict(message: str = "같은 세션·재전송 키로 다른 내용을 보낼 수 없습니다.") -> ApiError:
    return ApiError("idempotency_conflict", message)


def _utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def version_from_source_refs(source_refs: Iterable[str | None]) -> str:
    """도로 행들의 source_ref로 도로망 버전을 정한다. 발행 파일 한 판에서 온 자료가 아니면 503.

    버전과 길이·폭을 함께 쓰는 곳은 같은 SELECT의 행으로 버전을 정한다. 문장을 나누면
    READ COMMITTED에서 그 사이에 끝난 --update-attributes가 옛 버전과 새 속성을 섞는다.
    """
    digests = set()
    for source_ref in source_refs:
        match = _SOURCE_DIGEST.match(source_ref or "")
        digests.add(match[1] if match else None)
    if len(digests) != 1 or None in digests:
        raise _unavailable("도로망 자료가 없거나 여러 판이 섞여 있습니다.")
    return f"segments-sha256:{digests.pop()}"


def graph_version(tx: ScopedTransaction) -> str:
    """이 데이터셋에 넣은 도로망의 버전(catalog처럼 버전만 필요한 곳)."""
    rows = tx.execute(sql.SQL("SELECT DISTINCT source_ref FROM {}").format(
        tx.table("road_segment"))).fetchall()
    return version_from_source_refs(row[0] for row in rows)


def _state(road_segment_id: str, vehicle_profile_id: str, version: int,
           observation_state: str, analysis_result_id: str | None = None,
           result_status: str | None = None, publication_status: str | None = None,
           ai_color: str | None = None, raw_free_width_m: float | None = None,
           free_width_m: float | None = None, result_vehicle_profile_id: str | None = None,
           photo_road_segment_id: str | None = None,
           result_road_status_version: int | None = None) -> RoadState:
    if observation_state == "missing" and analysis_result_id is None:
        return RoadState(
            road_segment_id=road_segment_id, vehicle_profile_id=vehicle_profile_id, version=version,
            analysis_state="no_observation", has_cctv=False, ai_color=None, analysis_result_id=None,
            effective_passability="review_required",
        )
    if observation_state == "current" and (
        analysis_result_id and result_status == "succeeded"
        and publication_status == "published" and ai_color in {"red", "yellow", "green"}
        and type(raw_free_width_m) in (int, float) and math.isfinite(raw_free_width_m)
        and raw_free_width_m >= 0
        and type(free_width_m) in (int, float) and math.isfinite(free_width_m)
        and result_vehicle_profile_id == vehicle_profile_id
        and photo_road_segment_id == road_segment_id
        # 게시 때는 두 번호가 같다. 시나리오 삭제가 도로를 남은 이전 게시 결과로 되돌리면
        # 도로 번호만 올라가므로 결과 번호가 더 작을 수 있다(DECISIONS §411). 더 큰 것은 어긋남이다.
        and type(result_road_status_version) is int and result_road_status_version <= version
    ):
        return RoadState(
            road_segment_id=road_segment_id, vehicle_profile_id=vehicle_profile_id, version=version,
            analysis_state="succeeded", has_cctv=False, ai_color=ai_color,
            analysis_result_id=analysis_result_id,
            effective_passability="impassable" if ai_color == "red" else "passable",
            raw_free_width_m=raw_free_width_m, free_width_m=free_width_m,
        )
    # 검토 대기·사람 판단은 해당 표와 정책이 연결된 뒤 해석한다.
    raise _unavailable("분석·판단 근거가 연결되지 않은 도로 상태가 있습니다.")


# ── 스냅샷 근거 파일 ───────────────────────────────────────────────

def encode_snapshot(query: QueuedRouteQuery) -> bytes:
    """접수한 조회와 고정한 도로 상태를 재현 가능한 JSON으로 만든다(키 정렬, NaN 금지)."""
    snapshot = query.snapshot
    command = asdict(query.command)
    command["expected_road_versions"] = [asdict(v) for v in query.command.expected_road_versions]
    document = {
        "kind": SNAPSHOT_KIND,
        "query_id": query.query_id,
        "dataset_id": snapshot.dataset_id,
        "road_graph_version": snapshot.road_graph_version,
        "vehicle_profile_id": snapshot.vehicle_profile_id,
        "requested_at": _utc(query.requested_at),
        "command": command,
        "node_ids": sorted(snapshot.node_ids),
        "edges": [asdict(edge) for edge in snapshot.edges],
        "states": [asdict(state) for state in snapshot.states],
    }
    return json.dumps(document, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode("utf-8")


def decode_snapshot(content: bytes, *, query_id: str, dataset_id: str) -> tuple[GraphSnapshot, RouteCommand]:
    """근거 파일을 계산 입력으로 되돌린다. 다른 조회·데이터셋의 파일이면 ValueError."""
    document = json.loads(content.decode("utf-8"))
    if (document.get("kind") != SNAPSHOT_KIND or document.get("query_id") != query_id
            or document.get("dataset_id") != dataset_id):
        raise ValueError("snapshot evidence belongs to another query")
    raw = document["command"]
    command = RouteCommand(
        control_session_id=raw["control_session_id"], origin_node_id=raw["origin_node_id"],
        destination_node_id=raw["destination_node_id"], vehicle_profile_id=raw["vehicle_profile_id"],
        analysis_job_id=raw["analysis_job_id"],
        expected_road_versions=tuple(ExpectedRoadVersion(**v) for v in raw["expected_road_versions"]),
    )
    snapshot = GraphSnapshot(
        dataset_id=document["dataset_id"], road_graph_version=document["road_graph_version"],
        vehicle_profile_id=document["vehicle_profile_id"], node_ids=frozenset(document["node_ids"]),
        edges=tuple(RoadEdge(**edge) for edge in document["edges"]),
        states=tuple(RoadState(**state) for state in document["states"]),
    )
    return snapshot, command


# ── 읽기 공급자 ────────────────────────────────────────────────────

class PostgresNavigationSource:
    """도로망·차량·현재 상태를 DB에서 읽는다(NavigationDataSource)."""

    def __init__(self, connection_factory: Callable[[], psycopg.Connection]) -> None:
        self._reads = PostgresReadExecutor(connection_factory)

    def catalog(self, context: RequestContext) -> CatalogSnapshot:
        def action(tx: ScopedTransaction) -> CatalogSnapshot:
            version = graph_version(tx)
            vehicles = tuple(VehicleProfile(*row) for row in tx.execute(sql.SQL(
                "SELECT id, name, input_width_m, width_basis, source_ref FROM {} ORDER BY id").format(
                tx.table("vehicle_profile"))).fetchall())
            configs = tuple(AnalysisConfig(*row) for row in tx.execute(sql.SQL(
                "SELECT id, algorithm_version, passage_deduction_m, yellow_upper_m "
                "FROM {} WHERE id = ANY(%s) ORDER BY id").format(tx.table("analysis_config")),
                (list(ACTIVE_CONFIG_IDS),)).fetchall())
            return CatalogSnapshot(context.dataset_id, DATASETS[context.dataset_id], version,
                                   ROAD_DATA_PATH, vehicles, configs)

        return self._reads.read(context, action)

    def snapshot(self, tx: ScopedTransaction, vehicle_profile_id: str) -> GraphSnapshot:
        # 버전은 도로 행과 같은 문장에서 정한다(version_from_source_refs). 노드·상태는 속성
        # 고치기가 바꾸지 않고 구조 변경은 넣기 도구가 멈추므로 따로 읽어도 판이 섞이지 않는다.
        segments = tx.execute(sql.SQL(
            """SELECT id, from_node_id, to_node_id, length_m, direction, reference_width_m, source_ref
            FROM {} ORDER BY id""").format(tx.table("road_segment"))).fetchall()
        version = version_from_source_refs(row[6] for row in segments)
        edges = tuple(RoadEdge(*row[:6]) for row in segments)
        nodes = frozenset(row[0] for row in tx.execute(
            sql.SQL("SELECT id FROM {}").format(tx.table("road_node"))).fetchall())
        # 한 문장으로 읽어 모든 도로의 상태를 같은 시점으로 고정한다.
        rows = tx.execute(sql.SQL(
            """SELECT s.road_segment_id, s.vehicle_profile_id, s.version,
                s.observation_state, s.analysis_result_id, a.status, a.publication_status,
                a.color, a.raw_free_width_m, a.free_width_m, a.vehicle_profile_id,
                p.road_segment_id, a.road_status_version
            FROM {} AS s
            LEFT JOIN {} AS a ON a.id = s.analysis_result_id
            LEFT JOIN {} AS p ON p.id = a.photo_id
            WHERE s.vehicle_profile_id = %s ORDER BY s.road_segment_id""").format(
            tx.table("road_status"), tx.table("analysis_result"), tx.table("photo")),
            (vehicle_profile_id,)).fetchall()
        states = tuple(_state(*row) for row in rows)
        return GraphSnapshot(tx.context.dataset_id, version, vehicle_profile_id, nodes, edges, states)

    def analysis_link(self, tx: ScopedTransaction, analysis_job_id: str,
                      vehicle_profile_id: str) -> AnalysisLink:
        # 선택적 분석 작업 연결은 아직 구현되지 않았다.
        raise ApiError("not_found", "분석 작업을 찾을 수 없습니다.")


# ── 저장소 ─────────────────────────────────────────────────────────

class PostgresNavigationRepository:
    """세션·조회·후보를 DB에, 고정 스냅샷을 비공개 저장소에 둔다(NavigationRepository)."""

    def __init__(self, connection_factory: Callable[[], psycopg.Connection],
                 storage: ObjectStorage) -> None:
        self._connection_factory = connection_factory
        self._reads = PostgresReadExecutor(connection_factory)
        self._storage = storage

    @contextmanager
    def _write(self, context: RequestContext) -> Iterator[ScopedTransaction]:
        """요청 밖(계산 실행)의 쓰기 트랜잭션. 실행 계정만 허용한다."""
        try:
            with self._connection_factory() as connection:
                if connection.info.transaction_status != TransactionStatus.IDLE:
                    raise RuntimeError("A fresh connection without an active transaction is required.")
                with connection.transaction():
                    cursor = connection.cursor(row_factory=tuple_row)
                    cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                    cursor.execute("SELECT current_user")
                    if cursor.fetchone() != (API_ROLE,):
                        raise RuntimeError("Route storage requires the firelane_api DB role.")
                    yield ScopedTransaction(connection, context)
        except (psycopg.OperationalError, psycopg.InterfaceError):
            raise _unavailable("저장소에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.") from None

    def create_session(self, tx: ScopedTransaction, session: ControlSession) -> None:
        tx.execute(sql.SQL("INSERT INTO {} (id, created_by, created_at) VALUES (%s, %s, %s)").format(
            tx.table("control_session")), (session.session_id, session.created_by, session.created_at))

    def session_exists(self, tx: ScopedTransaction, session_id: str) -> bool:
        return tx.execute(sql.SQL("SELECT 1 FROM {} WHERE id = %s").format(
            tx.table("control_session")), (session_id,)).fetchone() is not None

    def enqueue(self, tx: ScopedTransaction, query: QueuedRouteQuery) -> str | None:
        if query.analysis_link is not None:
            # 선택적 analysis_job_id 연결과 경로 조회 저장은 후속 범위다.
            raise RuntimeError("analysis-linked route queries are not implemented")
        command = query.command
        # 공통 재전송 기록은 요청 주체별이라(09 §1) 다른 운영자가 같은 세션·키를 쓰면 여기까지
        # 온다. 같은 내용(지문)이면 기존 조회 ID를 돌려주고 다른 내용이면 409다(09 §4.3·03 §3.10).
        # 어느 쪽이든 새 근거 파일은 만들지 않는다.
        existing = tx.execute(sql.SQL(
            "SELECT id, request_fingerprint FROM {} WHERE control_session_id = %s AND request_key = %s").format(
            tx.table("route_query")), (command.control_session_id, query.request_key)).fetchone()
        if existing is not None:
            if existing[1] != query.request_fingerprint:
                raise _session_key_conflict()
            return existing[0]
        stored = self._storage.store_generated(tx, tx.context, encode_snapshot(query))
        try:
            tx.execute(sql.SQL(
                """INSERT INTO {} (id, control_session_id, request_key, request_fingerprint,
                    state_snapshot_key, road_graph_version, origin_node_id, destination_node_id,
                    vehicle_profile_id, job_status, requested_by, requested_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 'queued', %s, %s)""").format(
                tx.table("route_query")),
                (query.query_id, command.control_session_id, query.request_key, query.request_fingerprint,
                 stored.object_key, query.snapshot.road_graph_version, command.origin_node_id,
                 command.destination_node_id, command.vehicle_profile_id, query.created_by,
                 query.requested_at))
        except psycopg.errors.UniqueViolation as exc:
            # 두 운영자가 동시에 접수해 위 확인을 함께 지난 경우. 이 접수만 409로 끝나고, 같은 키로
            # 다시 보내면 위 확인에서 기존 조회를 받는다(동시 시험은 두지 않음, DECISIONS §336).
            # 다른 제약 위반은 그대로 둔다.
            if exc.diag.constraint_name != "uq_route_query_session_key":
                raise
            raise _session_key_conflict(
                "같은 세션·재전송 키의 다른 접수와 동시에 처리됐습니다. 같은 키로 다시 보내 주세요.") from None
        return None

    def get_query(self, context: RequestContext, query_id: str) -> StoredRouteQuery | None:
        def action(tx: ScopedTransaction) -> StoredRouteQuery | None:
            row = tx.execute(sql.SQL(
                """SELECT control_session_id, road_graph_version, origin_node_id,
                    destination_node_id, vehicle_profile_id, job_status, route_status, reason_code,
                    requested_by, requested_at, request_key, request_fingerprint
                FROM {} WHERE id = %s""").format(tx.table("route_query")), (query_id,)).fetchone()
            if row is None:
                return None
            (session_id, version, origin, destination, vehicle, job_status, route_status, reason_code,
             requested_by, requested_at, request_key, fingerprint) = row
            # 조회 응답은 도로망 버전만 쓴다. 고정한 상태 전체는 근거 파일에 있다.
            header = GraphSnapshot(context.dataset_id, version, vehicle, frozenset(), (), ())
            command = RouteCommand(session_id, origin, destination, vehicle, None, ())
            query = QueuedRouteQuery(query_id, context.dataset_id, requested_by, command, header,
                                     None, requested_at, request_key, fingerprint)
            candidate = tx.execute(sql.SQL(
                "SELECT id, status, distance_m, policy_version FROM {} WHERE query_id = %s").format(
                tx.table("route_candidate")), (query_id,)).fetchone()
            steps: tuple[RouteStep, ...] = ()
            if candidate is not None:
                steps = tuple(RouteStep(
                    sequence_no=r[0], road_segment_id=r[1], direction=r[2], analysis_result_id=r[8],
                    road_status_version=r[3], snapshot_color=r[4], analysis_state=r[5],
                    has_cctv=r[6], manual_judgment_id=None, effective_passability=r[7],
                ) for r in tx.execute(sql.SQL(
                    """SELECT sequence_no, road_segment_id, direction, road_status_version,
                        snapshot_color, analysis_state, has_cctv, effective_passability,
                        analysis_result_id
                    FROM {} WHERE route_candidate_id = %s ORDER BY sequence_no""").format(
                    tx.table("route_segment")), (candidate[0],)).fetchall())
            calculation = None
            if job_status in ("completed", "failed"):
                # 선택 점수(weighted_cost)는 계산 감사 사건에 남기고 표에는 두지 않는다(03 §3.11).
                calculation = RouteCalculation(
                    job_status, route_status, reason_code,
                    candidate[2] if candidate else None, None, steps,
                    any(s.snapshot_color is None or s.effective_passability == "review_required"
                        for s in steps),
                    candidate[3] if candidate else None,
                )
            return StoredRouteQuery(query, job_status, calculation,
                                    candidate[0] if candidate else None,
                                    candidate[1] if candidate else "ready")

        return self._reads.read(context, action)

    def recover(self, context: RequestContext, *, stale_after: timedelta) -> list[str]:
        """멈춘 계산을 되살리고 다시 계산할 조회 ID를 돌려준다(DECISIONS §337).

        stale_after보다 오래 running인 조회는 재시도 수를 올려 retrying으로 돌린다. 이미
        ROUTE_MAX_RETRIES번 재시도했으면 failed·calculation_interrupted로 끝낸다. 늦게 깨어난
        옛 계산은 claim_token이 달라 결과를 저장하지 못한다(finish). 다시 계산할 대상은
        retrying과 stale_after보다 오래 queued인 조회다. 계산은 접수 때의 근거 파일로 한다.
        """
        with self._write(context) as tx:
            interrupted = tx.execute(sql.SQL(
                """UPDATE {} SET
                    job_status = CASE WHEN retry_count >= %(max)s THEN 'failed' ELSE 'retrying' END,
                    reason_code = CASE WHEN retry_count >= %(max)s THEN 'calculation_interrupted'
                                       ELSE reason_code END,
                    retry_count = LEAST(retry_count + 1, %(max)s),
                    claim_token = NULL, claimed_at = NULL
                WHERE job_status = 'running' AND claimed_at <= clock_timestamp() - %(stale)s
                RETURNING id, job_status, retry_count""").format(tx.table("route_query")),
                {"max": ROUTE_MAX_RETRIES, "stale": stale_after}).fetchall()
            pending = [row[0] for row in tx.execute(sql.SQL(
                """SELECT id FROM {} WHERE job_status = 'retrying'
                    OR (job_status = 'queued' AND requested_at <= clock_timestamp() - %s)
                ORDER BY requested_at, id""").format(tx.table("route_query")),
                (stale_after,)).fetchall()]
        for query_id, status, retries in interrupted:
            audit.emit("route_recovery", query_id=query_id, dataset=context.dataset_id,
                       outcome="retrying" if status == "retrying" else "failed", retry_count=retries)
        return pending

    def claim(self, context: RequestContext, query_id: str) -> QueryClaim | None:
        token = secrets.token_hex(16)
        with self._write(context) as tx:
            row = tx.execute(sql.SQL(
                """UPDATE {} SET job_status = 'running', claim_token = %s, claimed_at = clock_timestamp()
                WHERE id = %s AND job_status IN ('queued', 'retrying')
                RETURNING state_snapshot_key, requested_by, requested_at, request_key,
                    request_fingerprint""").format(tx.table("route_query")),
                (token, query_id)).fetchone()
        if row is None:
            return None
        key, requested_by, requested_at, request_key, fingerprint = row
        try:
            content = self._storage.read_linked(context.dataset_id, key)
            snapshot, command = decode_snapshot(content, query_id=query_id, dataset_id=context.dataset_id)
        except (StorageUnavailable, ValueError, KeyError, TypeError) as exc:
            reason = exc.reason if isinstance(exc, StorageUnavailable) else "snapshot_invalid"
            # 근거 없이 다시 읽은 현재 상태로 계산하지 않는다. 실패로 남기고 원인을 기록한다.
            with self._write(context) as tx:
                tx.execute(sql.SQL(
                    """UPDATE {} SET job_status = 'failed', reason_code = 'snapshot_unavailable',
                        claim_token = NULL WHERE id = %s AND claim_token = %s""").format(
                    tx.table("route_query")), (query_id, token))
            audit.emit("route_snapshot", query_id=query_id, dataset=context.dataset_id,
                       outcome="failed", reason=reason)
            return None
        query = QueuedRouteQuery(query_id, context.dataset_id, requested_by, command, snapshot,
                                 None, requested_at, request_key, fingerprint)
        return QueryClaim(query, token)

    def finish(self, context: RequestContext, claim: QueryClaim,
               calculation: RouteCalculation, route_candidate_id: str | None) -> bool:
        query = claim.query
        with self._write(context) as tx:
            updated = tx.execute(sql.SQL(
                """UPDATE {} SET job_status = %s, route_status = %s, reason_code = %s, claim_token = NULL
                WHERE id = %s AND job_status = 'running' AND claim_token = %s""").format(
                tx.table("route_query")),
                (calculation.job_status, calculation.route_status, calculation.reason_code,
                 query.query_id, claim.token)).rowcount
            if updated != 1:
                return False
            if calculation.route_status != "available":
                return True
            if route_candidate_id is None:
                raise RuntimeError("an available route needs a candidate id")
            tx.execute(sql.SQL(
                """INSERT INTO {} (id, query_id, route_type, status, guidance_end_node_id,
                    distance_m, policy_version, created_at)
                VALUES (%s, %s, 'fast', 'ready', %s, %s, %s, clock_timestamp())""").format(
                tx.table("route_candidate")),
                (route_candidate_id, query.query_id, query.command.destination_node_id,
                 calculation.distance_m, calculation.policy_version))
            for step in calculation.segments:
                tx.execute(sql.SQL(
                    """INSERT INTO {} (route_candidate_id, sequence_no, road_segment_id, direction,
                        snapshot_color, has_cctv, road_status_version, effective_passability,
                        analysis_state, analysis_result_id)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""").format(tx.table("route_segment")),
                    (route_candidate_id, step.sequence_no, step.road_segment_id, step.direction,
                     step.snapshot_color, step.has_cctv, step.road_status_version,
                     step.effective_passability, step.analysis_state, step.analysis_result_id))
        return True


# ── 멈춘 계산 복구(DECISIONS §337) ────────────────────────────────

# 03 §3.10 retry_count CHECK(0~2): 최초 실행 뒤 추가 재시도 최대 2회.
ROUTE_MAX_RETRIES = 2
# running이 이보다 오래되면 멈춘 계산으로 본다. 로컬에서 접수부터 결과까지 1초 안이었다.
# 명세에 없는 운영값이며 2026-10-22 사용자가 시험값으로 정했다.
RECOVERY_STALE_AFTER = timedelta(seconds=60)
# 위 점검을 다시 하는 간격(초). 멈춘 계산은 60~120초 안에 다시 계산된다.
RECOVERY_INTERVAL_S = 60.0


def recovery_context(dataset_id: str) -> RequestContext:
    """요청 밖 복구 작업의 주체. 토큰이 아니라 서버 내부 작업자이며 데이터셋만 고른다."""
    return RequestContext(Principal(
        actor_id="route-recovery", role="worker", datasets=frozenset(DATASETS),
        expires_at=datetime(9999, 12, 31, tzinfo=UTC), token_id="internal-route-recovery",
    ), dataset_id)


class RouteRecovery:
    """서버가 켜질 때 한 번(모든 running·queued) 그리고 일정 간격으로 멈춘 계산을 되살린다.

    서버가 켜질 때의 회수는 요청을 받기 전에 끝내므로(start) 그때의 running은 모두 이전
    프로세스의 끊긴 계산이다. API를 여러 개 띄워도 claim_token 확인으로 같은 결과를 두 번
    저장하지 않는다. 다시 계산해도 10초 기한은 최초 요청 기준이다(03 §3.10). 복구는 KPI 성공이 아니다.
    """

    def __init__(self, service: Any, repository: PostgresNavigationRepository, *,
                 stale_after: timedelta = RECOVERY_STALE_AFTER,
                 interval_s: float = RECOVERY_INTERVAL_S) -> None:
        self._service = service
        self._repository = repository
        self._stale_after = stale_after
        self._interval_s = interval_s
        self._stop = threading.Event()

    def reclaim(self, stale_after: timedelta) -> dict[str, list[str]]:
        """데이터셋마다 멈춘 계산을 되살리고 다시 계산할 조회 ID를 모은다. 실패한 데이터셋은 건너뛴다."""
        pending: dict[str, list[str]] = {}
        for dataset_id in DATASETS:
            try:
                pending[dataset_id] = self._repository.recover(
                    recovery_context(dataset_id), stale_after=stale_after)
            except Exception as exc:
                audit.emit("route_recovery", dataset=dataset_id, outcome="failed",
                           error=type(exc).__name__)
        return pending

    def process(self, pending: dict[str, list[str]]) -> dict[str, int]:
        """모은 조회를 다시 계산한다. 한 조회의 실패가 나머지를 막지 않는다."""
        for dataset_id, query_ids in pending.items():
            context = recovery_context(dataset_id)
            for query_id in query_ids:
                try:
                    self._service.process_query(context, query_id)
                except Exception as exc:
                    audit.emit("route_recovery", query_id=query_id, dataset=dataset_id,
                               outcome="failed", error=type(exc).__name__)
        return {dataset_id: len(query_ids) for dataset_id, query_ids in pending.items()}

    def sweep(self, stale_after: timedelta) -> dict[str, int]:
        """되살리고 다시 계산한다. 한 데이터셋·조회의 실패가 나머지를 막지 않는다."""
        return self.process(self.reclaim(stale_after))

    def start(self) -> threading.Thread:
        # 시작 회수는 요청을 받기 전에 여기서 끝낸다(serve가 포트를 확보한 뒤, uvicorn 전).
        # 요청을 받은 뒤 회수하면 그 사이 새로 접수된 정상 계산까지 끊긴 것으로 보고 재시도
        # 수를 올린다. 다시 계산은 시간이 걸리므로 뒤에서 한다.
        initial = self.reclaim(timedelta(0))

        def run() -> None:
            self.process(initial)
            while not self._stop.wait(self._interval_s):
                self.sweep(self._stale_after)

        thread = threading.Thread(target=run, name="route-recovery", daemon=True)
        thread.start()
        return thread

    def stop(self) -> None:
        self._stop.set()
