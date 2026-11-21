"""관제자 판단 API(09 §6.1·§6.2, DECISIONS §410): 등록·조회·취소·권한·재전송과 도로 상태 연결.

앞부분은 DB 없이 요청 형식·권한·라우트를 보고, 뒷부분은 합성 시험 DB(tests.test_api_postgres의
fixture)에서 실제 저장·버전·데이터셋 분리와 새 분석 게시 뒤 재검토 전환을 본다. 자료는 모두 합성이다.
"""
from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta

import psycopg
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from contracts.api_v1 import READ, REVIEW
from contracts.navigation import TEAM_VEHICLE_WIDTHS_M
from contracts.navigation import TEMPORARY_VEHICLE_ID as VEHICLE_ID
from firelane_api.analysis_runtime import WidthEstimate
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.features import FEATURE_ROUTERS, roads
from firelane_api.features import manual_judgments as feature
from firelane_api.features.manual_judgments import ManualJudgmentIn, RevocationIn
from firelane_api.idempotency import PostgresIdempotencyExecutor
from firelane_api.photo_analysis_service import CONFIG_ID, PhotoAnalysisService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_photo_analysis import CAMERA_ID, PREVIEW, ROAD_ID, image_bytes, metadata

pytest_plugins = ("tests.test_api_postgres",)

REVIEWER = "synthetic-reviewer"
OPERATOR = "synthetic-operator"
VIEWER = "synthetic-viewer"
JUDGMENTS = f"/api/v1/roads/{ROAD_ID}/manual-judgments"
CREATED_KEYS = {
    "judgment_id", "road_segment_id", "vehicle_profile_id", "decision", "reason", "evidence_ref",
    "observation_scope", "observed_at", "expires_at", "status", "review_reason", "actor_id",
    "created_at", "road_status_version",
}
HISTORY_KEYS = CREATED_KEYS | {"based_on_analysis_result_id", "based_on_status_version", "revoked_at",
                               "revoke_reason", "revoked_by"}


def later(minutes=30):
    return (datetime.now(UTC) + timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")


def body(**values):
    return {"vehicle_profile_id": VEHICLE_ID, "expected_status_version": 0,
            "based_on_analysis_result_id": None, "decision": "passable",
            "reason": "현장 확인 결과 차량이 지나갈 수 있음", "evidence_ref": "photo-synthetic",
            "observation_scope": "사진에 보이는 입구 구간, 중간은 직접 확인하지 않음",
            "observed_at": "2026-11-05T01:00:00Z", "expires_at": later()} | values


def registry():
    expires = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
    return TokenRegistry.from_config({"tokens": [
        {"token_id": token, "actor_id": token, "role": role,
         "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
         "datasets": ["real", "simulation"], "expires_at": expires}
        for token, role in ((REVIEWER, "reviewer"), (OPERATOR, "operator"), (VIEWER, "viewer"))
    ]})


def headers(token=REVIEWER, *, dataset="real", key=None):
    values = {"Authorization": f"Bearer {token}", "X-Dataset-Id": dataset}
    if key is not None:
        values["Idempotency-Key"] = key
    return values


# ── 라우트·요청 형식(DB 없음) ──────────────────────────────────────────────

def test_routes_are_registered_with_review_and_read_permissions():
    assert feature.review_router in FEATURE_ROUTERS and feature.read_router in FEATURE_ROUTERS
    routes = {(path, method): route.permission for router in (feature.review_router, feature.read_router)
              for route in router.routes for path in [route.path] for method in route.methods}
    assert routes == {
        ("/api/v1/roads/{road_id}/manual-judgments", "POST"): REVIEW,
        ("/api/v1/roads/{road_id}/manual-judgments", "GET"): READ,
        ("/api/v1/manual-judgments/{judgment_id}/revocation", "POST"): REVIEW,
    }


@pytest.mark.parametrize("missing", sorted(body()))
def test_every_key_is_required_even_when_null_is_allowed(missing):
    values = body(based_on_analysis_result_id=None, observed_at=None, expires_at=None)
    values.pop(missing)
    with pytest.raises(ValidationError):
        ManualJudgmentIn.model_validate(values)


@pytest.mark.parametrize("values", [
    {"reason": "   "}, {"observation_scope": "\n\t"}, {"evidence_ref": " "},
    {"decision": "unknown"}, {"vehicle_profile_id": None}, {"expected_status_version": -1},
    {"expected_status_version": "1"}, {"expires_at": "2026-11-05T10:00:00"},  # 시간대 없음
    {"observed_at": "2026-11-05T10:00:00+09:00"}, {"reason": "a\x00b"}, {"extra": 1},
])
def test_invalid_judgment_bodies_are_rejected(values):
    with pytest.raises(ValidationError):
        ManualJudgmentIn.model_validate(body(**values))


def test_nullable_fields_accept_null():
    model = ManualJudgmentIn.model_validate(body(based_on_analysis_result_id=None, observed_at=None,
                                                 expires_at=None))
    assert model.expires_at is None and model.observed_at is None


@pytest.mark.parametrize("values", [{"reason": "x"}, {"expected_status_version": 1}, {
    "expected_status_version": 1, "reason": "  "}, {"expected_status_version": 1, "reason": "x", "extra": 1}])
def test_revocation_needs_both_keys_and_a_reason(values):
    with pytest.raises(ValidationError):
        RevocationIn.model_validate(values)


def test_permission_and_request_checks_come_before_the_database():
    with TestClient(create_app(token_registry=registry())) as client:
        for token in (VIEWER, OPERATOR):
            response = client.post(JUDGMENTS, headers=headers(token, key="k"), json=body())
            assert response.status_code == 403 and response.json()["error"]["code"] == "forbidden"
            response = client.post("/api/v1/manual-judgments/judgment-" + "0" * 32 + "/revocation",
                                   headers=headers(token, key="k"),
                                   json={"expected_status_version": 1, "reason": "x"})
            assert response.status_code == 403
        assert client.post(JUDGMENTS, json=body()).status_code == 401
        missing_key = client.post(JUDGMENTS, headers=headers(), json=body())
        assert missing_key.status_code == 400 and missing_key.json()["error"]["code"] == "malformed_request"
        # 저장소가 없으면 저장 성공을 가장하지 않는다.
        assert client.post(JUDGMENTS, headers=headers(key="k"), json=body()).status_code == 503
        unknown = client.post("/api/v1/manual-judgments/not-a-judgment/revocation", headers=headers(key="k"),
                              json={"expected_status_version": 1, "reason": "x"})
        assert unknown.status_code == 404
        no_vehicle = client.get(JUDGMENTS, headers=headers(VIEWER))
        assert no_vehicle.status_code == 422
        assert "query.vehicle_profile_id" in no_vehicle.json()["error"]["fields"]


# ── 도로 상태 항목에 적용 판단 붙이기(DB 없음) ─────────────────────────────────

NOW = datetime(2026, 11, 5, 3, 0, tzinfo=UTC)
RED = {"analysis_result_id": "analysis-a", "result_status": "succeeded", "publication_status": "published",
       "ai_color": "red", "raw_free_width_m": 2.4, "free_width_m": 2.1, "captured_at": NOW,
       "result_vehicle_profile_id": "vehicle-a", "photo_road_segment_id": "road-a"}


def judgment_row(decision="passable", expires_at=NOW + timedelta(minutes=5), road="road-a"):
    return ("judgment-" + "1" * 32, road, "vehicle-a", decision, "active", "관제자 확인", NOW,
            "analysis-a", expires_at)


def test_active_judgment_overrides_the_ai_color_without_changing_it():
    item = roads.status_item("road-a", "vehicle-a", 3, "current", NOW, **RED,
                             judgment=judgment_row(), now=NOW)
    assert item["ai_color"] == "red" and item["free_width_m"] == 2.1
    assert item["effective_passability"] == "passable"
    assert item["manual_judgment"] == {
        "judgment_id": "judgment-" + "1" * 32, "decision": "passable", "status": "active",
        "reason": "관제자 확인", "created_at": "2026-11-05T03:00:00Z",
        "based_on_analysis_result_id": "analysis-a"}


def test_expired_judgment_is_shown_for_review_and_the_ai_result_applies():
    item = roads.status_item("road-a", "vehicle-a", 3, "current", NOW, **RED,
                             judgment=judgment_row(expires_at=NOW), now=NOW)
    assert item["manual_judgment"]["status"] == "needs_review"
    assert item["effective_passability"] == "impassable"


def test_judgment_applies_to_an_unobserved_road_and_keeps_the_reason_code():
    item = roads.status_item("road-a", "vehicle-a", 1, "missing", NOW,
                             judgment=judgment_row("impassable"), now=NOW)
    assert item["effective_passability"] == "impassable"
    assert item["reason_code"] == "no_observation" and item["ai_color"] is None


def test_judgment_of_another_road_is_never_applied():
    with pytest.raises(RuntimeError):
        roads.status_item("road-a", "vehicle-a", 1, "missing", NOW, judgment=judgment_row(road="road-b"),
                          now=NOW)


# ── API와 실제 PostgreSQL(합성 시험 DB) ─────────────────────────────────────

def api(pg):
    """두 데이터셋 모두에 도로 하나·팀 차량 둘을 넣고 판단·도로 상태·사진·분석(가짜 AI)을 연결한 앱."""
    with psycopg.connect(pg.admin_dsn) as admin:
        for schema in ("real", "simulation"):
            admin.execute(f"INSERT INTO {schema}.road_node (id) VALUES ('mj-a'), ('mj-b')")
            admin.execute(f"""INSERT INTO {schema}.road_segment
                (id, from_node_id, to_node_id, length_m, direction, reference_width_m, source_ref)
                VALUES (%s, 'mj-a', 'mj-b', 10, 'both', 6.2, %s)""",
                          (ROAD_ID, "segments.geojson sha256:" + "a" * 64))
            for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items():
                admin.execute(f"""INSERT INTO {schema}.vehicle_profile
                    (id, name, input_width_m, width_basis, source_ref)
                    VALUES (%s, 'Synthetic pumper', %s, 'unknown', 'synthetic team profile')""",
                              (vehicle, width))
                admin.execute(f"""INSERT INTO {schema}.road_status
                    (road_segment_id, vehicle_profile_id, observation_state) VALUES (%s, %s, 'missing')""",
                              (ROAD_ID, vehicle))
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(store=MemoryObjectStore(), connection_factory=factory,
                            max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
                            privacy_verifier=lambda *_args: True)
    analyze = lambda *_args, **_kwargs: WidthEstimate("estimated", 3.1, 0.5, "synthetic", PREVIEW)  # noqa: E731
    return TestClient(create_app(
        token_registry=registry(),
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), object_storage=storage,
        photo_analysis_service=PhotoAnalysisService(factory, storage, analyzer=analyze),
        photo_camera_ids=frozenset({CAMERA_ID}),
    ))


def register(client, key=None, *, dataset="real", **values):
    return client.post(JUDGMENTS, headers=headers(dataset=dataset, key=key or uuid.uuid4().hex),
                       json=body(**values))


def revoke(client, judgment_id, version, key=None, *, reason="현장 재확인 결과 판단 철회"):
    return client.post(f"/api/v1/manual-judgments/{judgment_id}/revocation",
                       headers=headers(key=key or uuid.uuid4().hex),
                       json={"expected_status_version": version, "reason": reason})


def status(client, *, dataset="real", vehicle=VEHICLE_ID):
    response = client.get("/api/v1/roads/status", headers=headers(VIEWER, dataset=dataset),
                          params={"vehicle_profile_id": vehicle, "road_segment_id": ROAD_ID})
    assert response.status_code == 200, response.text
    [item] = response.json()["items"]
    return item


def history(client, *, dataset="real", **params):
    response = client.get(JUDGMENTS, headers=headers(VIEWER, dataset=dataset),
                          params={"vehicle_profile_id": VEHICLE_ID} | params)
    assert response.status_code == 200, response.text
    return response.json()


def judgment_rows(pg, schema="real"):
    with psycopg.connect(pg.admin_dsn) as admin:
        return admin.execute(f"""SELECT id, status, review_reason, revoked_by FROM {schema}.manual_judgment
            ORDER BY created_at, id""").fetchall()


def test_register_shows_in_road_status_and_history_of_that_dataset_only(pg):
    with api(pg) as client:
        created = register(client)
        assert created.status_code == 201, created.text
        result = created.json()
        assert set(result) == CREATED_KEYS
        assert result["status"] == "active" and result["review_reason"] is None
        assert result["actor_id"] == REVIEWER and result["road_status_version"] == 1
        assert result["road_segment_id"] == ROAD_ID and result["decision"] == "passable"

        item = status(client)
        assert item["version"] == 1 and item["effective_passability"] == "passable"
        assert item["observation_state"] == "missing" and item["ai_color"] is None
        assert item["reason_code"] == "no_observation"
        assert item["manual_judgment"] == {
            "judgment_id": result["judgment_id"], "decision": "passable", "status": "active",
            "reason": result["reason"], "created_at": result["created_at"],
            "based_on_analysis_result_id": None}
        # 판단은 그 차량에만 적용된다.
        other = next(vehicle for vehicle in TEAM_VEHICLE_WIDTHS_M if vehicle != VEHICLE_ID)
        assert status(client, vehicle=other)["manual_judgment"] is None

        listed = history(client)
        assert listed["next_cursor"] is None
        [row] = listed["items"]
        assert set(row) == HISTORY_KEYS
        assert row["based_on_status_version"] == 0 and row["revoked_at"] is None
        assert {key: row[key] for key in CREATED_KEYS} == result

        # real에 남긴 판단은 simulation 도로 상태·이력에 보이지 않는다.
        assert status(client, dataset="simulation")["manual_judgment"] is None
        assert history(client, dataset="simulation")["items"] == []
        assert judgment_rows(pg, "simulation") == []


def test_simulation_stores_its_own_judgments(pg):
    with api(pg) as client:
        created = register(client, dataset="simulation", decision="impassable")
        assert created.status_code == 201, created.text
        assert status(client, dataset="simulation")["effective_passability"] == "impassable"
        assert status(client)["manual_judgment"] is None
        assert [row[0] for row in judgment_rows(pg, "simulation")] == [created.json()["judgment_id"]]


def test_same_idempotency_key_replays_without_a_second_judgment(pg):
    with api(pg) as client:
        values = body()
        first = client.post(JUDGMENTS, headers=headers(key="judge-1"), json=values)
        assert first.status_code == 201, first.text
        again = client.post(JUDGMENTS, headers=headers(key="judge-1"), json=values)
        assert again.status_code == 201 and again.json() == first.json()
        assert status(client)["version"] == 1
        assert len(judgment_rows(pg)) == 1
        other = client.post(JUDGMENTS, headers=headers(key="judge-1"), json=values | {"decision": "impassable"})
        assert other.status_code == 409 and other.json()["error"]["code"] == "idempotency_conflict"
        assert len(judgment_rows(pg)) == 1

        judgment_id = first.json()["judgment_id"]
        revoked = revoke(client, judgment_id, 1, key="revoke-1")
        assert revoked.status_code == 200, revoked.text
        replay = revoke(client, judgment_id, 1, key="revoke-1")
        assert replay.status_code == 200 and replay.json() == revoked.json()
        assert status(client)["version"] == 2


def test_stale_version_and_inconsistent_inputs_save_nothing(pg):
    with api(pg) as client:
        stale = register(client, expected_status_version=4)
        assert stale.status_code == 409
        error = stale.json()["error"]
        assert error["code"] == "version_conflict"
        assert error["fields"] == {"expected_status_version": 4, "current_status_version": 0}
        past = register(client, expires_at="2026-01-01T00:00:00Z")
        assert past.status_code == 422 and "expires_at" in past.json()["error"]["fields"]
        wrong_analysis = register(client, based_on_analysis_result_id="analysis-other")
        assert wrong_analysis.status_code == 422
        assert "based_on_analysis_result_id" in wrong_analysis.json()["error"]["fields"]
        unknown_vehicle = register(client, vehicle_profile_id="vehicle-unknown")
        assert unknown_vehicle.status_code == 422
        assert "vehicle_profile_id" in unknown_vehicle.json()["error"]["fields"]
        unknown_road = client.post("/api/v1/roads/DM-unknown/manual-judgments",
                                   headers=headers(key=uuid.uuid4().hex), json=body())
        assert unknown_road.status_code == 404
        blank = register(client, reason="   ")
        assert blank.status_code == 422
        assert client.get("/api/v1/roads/DM-unknown/manual-judgments", headers=headers(VIEWER),
                          params={"vehicle_profile_id": VEHICLE_ID}).status_code == 404
        unknown_query = client.get(JUDGMENTS, headers=headers(VIEWER), params={"vehicle_profile_id": "nope"})
        assert unknown_query.status_code == 422
        assert "query.vehicle_profile_id" in unknown_query.json()["error"]["fields"]
        assert judgment_rows(pg) == [] and status(client)["version"] == 0


def test_viewer_and_operator_cannot_write_but_viewer_reads_history(pg):
    with api(pg) as client:
        created = register(client).json()
        for token in (VIEWER, OPERATOR):
            denied = client.post(JUDGMENTS, headers=headers(token, key=uuid.uuid4().hex),
                                 json=body(expected_status_version=1))
            assert denied.status_code == 403
            denied = client.post(f"/api/v1/manual-judgments/{created['judgment_id']}/revocation",
                                 headers=headers(token, key=uuid.uuid4().hex),
                                 json={"expected_status_version": 1, "reason": "x"})
            assert denied.status_code == 403
        assert [row["judgment_id"] for row in history(client)["items"]] == [created["judgment_id"]]
        assert len(judgment_rows(pg)) == 1 and status(client)["version"] == 1


def test_new_active_judgment_supersedes_and_unset_expiry_does_not_replace(pg):
    with api(pg) as client:
        first = register(client).json()
        unset = register(client, expected_status_version=1, decision="impassable", expires_at=None)
        assert unset.status_code == 201, unset.text
        assert unset.json()["status"] == "needs_review" and unset.json()["review_reason"] == "validity_unset"
        item = status(client)
        assert item["version"] == 2 and item["manual_judgment"]["judgment_id"] == first["judgment_id"]
        assert item["effective_passability"] == "passable"

        third = register(client, expected_status_version=2, decision="impassable")
        assert third.status_code == 201 and third.json()["status"] == "active"
        item = status(client)
        assert item["manual_judgment"]["judgment_id"] == third.json()["judgment_id"]
        assert item["effective_passability"] == "impassable"
        listed = history(client)["items"]
        assert [(row["judgment_id"], row["status"]) for row in listed] == [
            (third.json()["judgment_id"], "active"), (unset.json()["judgment_id"], "needs_review"),
            (first["judgment_id"], "superseded")]
        # 한 쪽에 두 개씩 이어 읽어도 같은 순서다.
        page = history(client, limit=2)
        rest = history(client, limit=2, cursor=page["next_cursor"])
        assert [row["judgment_id"] for row in page["items"] + rest["items"]] == [row["judgment_id"] for row in listed]
        assert rest["next_cursor"] is None


def test_revocation_clears_the_active_judgment_and_never_reactivates_history(pg):
    with api(pg) as client:
        first = register(client).json()
        second = register(client, expected_status_version=1, decision="impassable").json()
        # 대체된 판단을 취소해도 기록만 남고 지금 판단은 그대로다.
        old = revoke(client, first["judgment_id"], 2)
        assert old.status_code == 200, old.text
        assert old.json()["road_status_version"] == 3
        item = status(client)
        assert item["manual_judgment"]["judgment_id"] == second["judgment_id"]

        stale = revoke(client, second["judgment_id"], 2)
        assert stale.status_code == 409 and stale.json()["error"]["code"] == "version_conflict"
        done = revoke(client, second["judgment_id"], 3)
        assert done.status_code == 200, done.text
        result = done.json()
        assert set(result) == {"judgment_id", "status", "revoked_at", "revoked_by", "revoke_reason",
                               "road_status_version"}
        assert result["status"] == "revoked" and result["revoked_by"] == REVIEWER
        assert result["road_status_version"] == 4
        item = status(client)
        # 취소 뒤 과거 판단을 되살리지 않는다.
        assert item["manual_judgment"] is None and item["effective_passability"] == "review_required"
        again = revoke(client, second["judgment_id"], 4)
        assert again.status_code == 409
        assert revoke(client, "judgment-" + "f" * 32, 4).status_code == 404
        rows = {row["judgment_id"]: row for row in history(client)["items"]}
        assert rows[second["judgment_id"]]["revoke_reason"] == "현장 재확인 결과 판단 철회"
        assert rows[first["judgment_id"]]["status"] == "revoked"
        assert status(client)["version"] == 4


def test_expired_judgment_reads_as_review_and_the_next_write_records_it(pg):
    with api(pg) as client:
        first = register(client).json()
        with psycopg.connect(pg.admin_dsn) as admin:
            # 시간이 지난 상황을 만든다. 조회는 행을 바꾸지 않는다.
            admin.execute("UPDATE real.manual_judgment SET expires_at = now() - interval '1 minute'")
        item = status(client)
        assert item["manual_judgment"]["status"] == "needs_review"
        assert item["effective_passability"] == "review_required"
        [row] = history(client)["items"]
        assert (row["status"], row["review_reason"]) == ("needs_review", "expired")
        assert judgment_rows(pg)[0][1] == "active"

        nxt = register(client, expected_status_version=1, decision="impassable")
        assert nxt.status_code == 201, nxt.text
        assert [row[1:3] for row in judgment_rows(pg)] == [("needs_review", "expired"), ("active", None)]
        assert status(client)["manual_judgment"]["judgment_id"] == nxt.json()["judgment_id"]
        assert first["judgment_id"] != nxt.json()["judgment_id"]


def upload_and_analyze(client, run):
    photo = client.post("/api/v1/photos", headers=headers(OPERATOR, dataset="simulation", key=f"photo-{run}"),
                        data={"metadata": json.dumps(metadata())},
                        files={"file": ("capture.png", image_bytes(), "image/png"),
                               "experiment_manifest": ("m.json", b'{"basis":"auto"}', "application/json")})
    assert photo.status_code == 201, photo.text
    accepted = client.post("/api/v1/analysis-jobs", headers=headers(OPERATOR, dataset="simulation", key=f"job-{run}"),
                           json={"client_run_id": run, "photo_id": photo.json()["photo_id"],
                                 "config_id": CONFIG_ID, "vehicle_profile_id": VEHICLE_ID})
    assert accepted.status_code == 202, accepted.text
    job = client.get(accepted.json()["status_path"], headers=headers(OPERATOR, dataset="simulation")).json()
    assert job["status"] == "succeeded", job
    return job


def test_new_analysis_moves_the_active_judgment_to_review_and_keeps_ai_values(pg):
    with api(pg) as client:
        upload_and_analyze(client, "run-1")
        before = status(client, dataset="simulation")
        assert before["observation_state"] == "current" and before["analysis_result_id"] is not None
        judged = register(client, dataset="simulation", decision="impassable",
                          expected_status_version=before["version"],
                          based_on_analysis_result_id=before["analysis_result_id"])
        assert judged.status_code == 201, judged.text
        applied = status(client, dataset="simulation")
        assert applied["effective_passability"] == "impassable"
        assert (applied["ai_color"], applied["free_width_m"]) == (before["ai_color"], before["free_width_m"])

        upload_and_analyze(client, "run-2")
        after = status(client, dataset="simulation")
        assert after["analysis_result_id"] != before["analysis_result_id"]
        assert after["manual_judgment"] is None
        assert after["effective_passability"] != "review_required"
        [row] = history(client, dataset="simulation")["items"]
        assert (row["status"], row["review_reason"]) == ("needs_review", "new_observation")
        assert row["based_on_analysis_result_id"] == before["analysis_result_id"]
