"""도착지 촬영 요청 회차(09 §2.2, DECISIONS §383): 접수·수령·진행·종료·취소·만료와 보고 대조."""
from __future__ import annotations

import hashlib
import io
import json
import sqlite3
import uuid
from contextlib import closing
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import numpy as np
import psycopg
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from psycopg import sql
from pydantic import ValidationError

from contracts.navigation import NARROW_VEHICLE_ID, TEAM_VEHICLE_WIDTHS_M
from contracts.navigation import TEMPORARY_VEHICLE_ID as VEHICLE_ID
from firelane_api import capture_requests
from firelane_api.analysis_runtime import WidthEstimate
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.errors import ApiError
from firelane_api.features.capture_requests import CaptureItemIn, UpdateCaptureRequestIn
from firelane_api.idempotency import PostgresIdempotencyExecutor
from firelane_api.navigation_db import PostgresNavigationRepository, PostgresNavigationSource
from firelane_api.navigation_service import NavigationService
from firelane_api.photo_analysis_service import CONFIG_ID, DACUP_CONFIG_ID, PhotoAnalysisService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_photo_analysis import CAMERA_ID, PREVIEW, ROAD_ID, image_bytes, metadata

pytest_plugins = ("tests.test_api_postgres",)

GIS = "synthetic-gis-operator"
SCENE3D = "synthetic-3d-operator"
VIEWER = "synthetic-viewer"
TAB = "tab-demo-1"
OTHER_CAMERA = "CCTV-synthetic-other"
DESTINATION = {"lon": 126.926858, "lat": 35.147772}


def item(direction="north", **values):
    """한 방향 보고. 촬영 전 기본값에 바꿀 값만 덮어쓴다."""
    return {"camera_id": CAMERA_ID, "direction_id": f"{CAMERA_ID}:{ROAD_ID}:{direction}",
            "road_segment_id": ROAD_ID, "client_run_id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"capture:{direction}")),
            "analysis_status": "pending", "photo_id": None, "captured_at": None,
            "scene_version": None, "analysis_photo_id": None, "job_id": None,
            "analysis_result_id": None, "reason_code": None, "reason_message": None} | values


# ── 보고 형식(DB 없음) ──────────────────────────────────────────────────────

@pytest.mark.parametrize("values", [
    {"analysis_status": "succeeded"},  # 결과 번호 없음
    {"direction_id": None, "road_segment_id": None},  # 매핑 불가인데 failed·사유 없음
    {"road_segment_id": None, "analysis_status": "pending"},  # 도로 없이 촬영 대기
    {"photo_id": "photo-1"},  # 촬영 시각·장면 버전 없음
    {"analysis_status": "failed"},  # 실패 사유 없음
    {"analysis_status": "reused", "photo_id": "photo-1", "captured_at": "2026-10-29T01:00:00Z",
     "scene_version": "v1", "analysis_photo_id": "photo-1", "job_id": "job-1",
     "analysis_result_id": "analysis-1"},  # 재사용인데 같은 사진
    {"analysis_status": "succeeded", "photo_id": "photo-1", "captured_at": "2026-10-29T01:00:00Z",
     "scene_version": "v1", "analysis_photo_id": "photo-0", "job_id": "job-1",
     "analysis_result_id": "analysis-1"},  # 새 분석인데 다른 사진
    {"captured_at": "2026-10-29T10:00:00+09:00", "photo_id": "photo-1", "scene_version": "v1"},
])
def test_item_rules_reject_inconsistent_reports(values):
    with pytest.raises(ValidationError):
        CaptureItemIn.model_validate(item(**values))


def test_item_requires_every_key_even_when_null():
    report = item()
    report.pop("reason_message")
    with pytest.raises(ValidationError):
        CaptureItemIn.model_validate(report)


@pytest.mark.parametrize("body", [
    {"expected_version": 1, "status": "cancelled", "executor_tab_id": TAB},
    {"expected_version": 1, "status": "running", "items": []},
    {"expected_version": 0, "status": "running", "executor_tab_id": TAB, "items": []},
])
def test_update_shape_separates_cancel_from_3d_reports(body):
    with pytest.raises(ValidationError):
        UpdateCaptureRequestIn.model_validate(body)


@pytest.mark.parametrize("analysis_status", ["succeeded", "reused"])
def test_reference_query_checks_analysis_road_even_if_photo_link_has_changed(analysis_status):
    """FK 없는 합성 SQLite 상태로 서비스의 실제 조회 SQL을 검사한다. PostgreSQL 재현이 아니다."""
    target_road = "DM-capture-other"
    run_id = str(uuid.uuid4())
    source_photo = "photo-current" if analysis_status == "succeeded" else "photo-source"
    job_run_id = run_id if analysis_status == "succeeded" else str(uuid.uuid4())
    with closing(sqlite3.connect(":memory:")) as connection:
        connection.executescript("""
            CREATE TABLE photo (id TEXT, camera_id TEXT, road_segment_id TEXT,
                                source_kind TEXT, received_at TEXT);
            CREATE TABLE analysis_job (id TEXT, photo_id TEXT, road_segment_id TEXT,
                                       client_run_id TEXT, vehicle_profile_id TEXT);
            CREATE TABLE analysis_result (id TEXT, analysis_job_id TEXT, photo_id TEXT,
                                          vehicle_profile_id TEXT, config_id TEXT, status TEXT);
        """)
        for photo_id in {"photo-current", source_photo}:
            connection.execute("INSERT INTO photo VALUES (?, ?, ?, 'simulation', ?)",
                               (photo_id, CAMERA_ID, target_road, "2026-10-29T01:00:01Z"))
        connection.execute("INSERT INTO analysis_job VALUES ('job-source', ?, ?, ?, ?)",
                           (source_photo, ROAD_ID, job_run_id, VEHICLE_ID))
        connection.execute("INSERT INTO analysis_result VALUES ('result-source', 'job-source', ?, ?, ?, 'succeeded')",
                           (source_photo, VEHICLE_ID, CONFIG_ID))
        # 반환 tuple을 꾸미지 않고 실제 SQL을 실행한다. 이름/자리표시자만 SQLite에 맞춘다.
        tx = SimpleNamespace(table=sql.Identifier,
                             execute=lambda query, values: connection.execute(
                                 query.as_string().replace("%s", "?"), values))
        row = {"created_at": "2026-10-29T01:00:00Z", "vehicle_profile_id": VEHICLE_ID, "config_id": CONFIG_ID}
        value = item(road_segment_id=target_road, client_run_id=run_id,
                     photo_id="photo-current", analysis_photo_id=source_photo,
                     job_id="job-source", analysis_result_id="result-source", analysis_status=analysis_status)
        with pytest.raises(ApiError) as error:
            capture_requests._check_references(tx, row, value)
        assert error.value.code == "invalid_input"
        assert error.value.fields == {"analysis_result_id": "result-source"}
        connection.execute("UPDATE analysis_job SET road_segment_id = ?", (target_road,))
        capture_requests._check_references(tx, row, value)


# ── API와 실제 PostgreSQL(합성 시험 DB) ─────────────────────────────────────

def headers(token=GIS, *, dataset="simulation", key=None):
    values = {"Authorization": f"Bearer {token}", "X-Dataset-Id": dataset}
    if key is not None:
        values["Idempotency-Key"] = key
    return values


def api(pg, *, public_demo=False, measured_width=3.1):
    """두 팀 차량·도로 하나·CCTV 둘의 합성 simulation과 사진·분석(가짜 AI)까지 연결한 앱."""
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO simulation.road_node (id) VALUES ('cap-a'), ('cap-b')")
        admin.execute("""INSERT INTO simulation.road_segment
            (id, from_node_id, to_node_id, length_m, direction, reference_width_m, source_ref)
            VALUES (%s, 'cap-a', 'cap-b', 10, 'both', 6.2, %s)""",
                      (ROAD_ID, "segments.geojson sha256:" + "a" * 64))
        for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items():
            admin.execute("""INSERT INTO simulation.vehicle_profile
                (id, name, input_width_m, width_basis, source_ref)
                VALUES (%s, 'Synthetic pumper', %s, 'unknown', 'synthetic team profile')""",
                (vehicle, width))
            admin.execute("""INSERT INTO simulation.road_status
                (road_segment_id, vehicle_profile_id, observation_state) VALUES (%s, %s, 'missing')""",
                (ROAD_ID, vehicle))
    expires = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
    registry = TokenRegistry.from_config({"tokens": [
        {"token_id": token, "actor_id": token, "role": role,
         "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
         "datasets": ["simulation", "real"], "expires_at": expires}
        for token, role in ((GIS, "operator"), (SCENE3D, "operator"), (VIEWER, "viewer"))
    ]})
    factory = lambda: psycopg.connect(pg.api_dsn)  # noqa: E731
    storage = ObjectStorage(store=MemoryObjectStore(), connection_factory=factory,
                            max_bytes={"photo": 64 * 1024, "manifest": 64 * 1024},
                            privacy_verifier=lambda *_args: True)
    analyze = lambda *_args, **_kwargs: WidthEstimate("estimated", measured_width, 0.5, "synthetic", PREVIEW)  # noqa: E731
    return TestClient(create_app(
        token_registry=registry,
        public_demo=public_demo,
        idempotency_executor=PostgresIdempotencyExecutor(factory, claim_timeout_ms=10_000),
        read_executor=PostgresReadExecutor(factory), object_storage=storage,
        navigation_service=NavigationService(PostgresNavigationSource(factory),
                                             PostgresNavigationRepository(factory, storage)),
        photo_analysis_service=PhotoAnalysisService(factory, storage, analyzer=analyze),
        photo_camera_ids=frozenset({CAMERA_ID, OTHER_CAMERA}),
    ))


def create_body(**values):
    return {"context_id": str(uuid.uuid4()), "executor_tab_id": TAB, "scenario_id": "scenario-test",
            "destination": DESTINATION, "radius_m": 150, "camera_ids": [CAMERA_ID],
            "vehicle_profile_id": VEHICLE_ID, "config_id": CONFIG_ID} | values


def create(client, key="round-1", **values):
    return client.post("/api/v1/capture-requests", headers=headers(key=key), json=create_body(**values))


@pytest.mark.parametrize("old", ["cfg-segformer-b0-corridor-v1", DACUP_CONFIG_ID])
def test_retired_config_replays_accepted_response_but_cannot_create_round(pg, monkeypatch, old):
    body = create_body(config_id=old)
    with api(pg) as client:
        with monkeypatch.context() as before:
            before.setattr(capture_requests, "ACTIVE_CONFIG_IDS", (old,))
            first = client.post("/api/v1/capture-requests", headers=headers(key="before-b2"), json=body)
            assert first.status_code == 201, first.text
        replay = client.post("/api/v1/capture-requests", headers=headers(key="before-b2"), json=body)
        assert replay.status_code == 201 and replay.json() == first.json()
        conflict = client.post("/api/v1/capture-requests", headers=headers(key="before-b2"),
                               json=body | {"scenario_id": "changed"})
        assert conflict.status_code == 409
        # Finish the previous round so only the model policy rejects the new request.
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("UPDATE simulation.capture_request SET status='cancelled'")
        new = client.post("/api/v1/capture-requests", headers=headers(key="after-b2"), json=body)
        assert new.status_code == 422 and new.json()["error"]["code"] == "invalid_input"


def put(client, request_id, body, *, token=SCENE3D, key=None):
    return client.put(f"/api/v1/capture-requests/{request_id}",
                      headers=headers(token, key=key or f"put-{uuid.uuid4().hex}"), json=body)


def report(version, items, status="running"):
    return {"expected_version": version, "executor_tab_id": TAB, "status": status, "items": items}


def register_photo(client, *, content=None, **values):
    response = client.post("/api/v1/photos", headers=headers(SCENE3D, key=f"photo-{uuid.uuid4().hex}"),
                           data={"metadata": json.dumps(metadata() | values)},
                           files={"file": ("capture.png", image_bytes() if content is None else content, "image/png"),
                                  "experiment_manifest": ("m.json", b'{"basis":"auto"}', "application/json")})
    assert response.status_code == 201, response.text
    return response.json()


def analyze(client, photo_id, run, *, vehicle_profile_id=VEHICLE_ID, config_id=CONFIG_ID):
    accepted = client.post("/api/v1/analysis-jobs", headers=headers(SCENE3D, key=f"job-{run}"),
                           json={"client_run_id": run, "photo_id": photo_id,
                                 "config_id": config_id, "vehicle_profile_id": vehicle_profile_id})
    assert accepted.status_code == 202, accepted.text
    job = client.get(accepted.json()["status_path"], headers=headers(SCENE3D)).json()
    assert job["status"] == "succeeded", job
    return job


def photographed(photo, direction="north", **values):
    return item(direction, photo_id=photo["photo_id"], captured_at=photo["captured_at"],
                scene_version=photo["scene_version"], **values)


def analysed(photo, job, direction="north"):
    return photographed(photo, direction, analysis_status="succeeded", analysis_photo_id=photo["photo_id"],
                        job_id=job["job_id"], analysis_result_id=job["result"]["analysis_result_id"])


@pytest.mark.parametrize(("width", "kind", "final"), [
    (2.2, "persistent", "needs_review"), (3.0, "persistent", "needs_review"),
    (4.2, "persistent", "active"), (2.2, "returned", "active"), (2.2, "unchanged", "active"),
    (2.2, "interrupted", "active"),
    (2.2, "reused-current", "needs_review"), (2.2, "reused-wrong-source", "active"),
    (2.2, "storage-unavailable", "active"),
])
def test_incident_rechecks_only_after_consecutive_persistent_change(pg, monkeypatch, width, kind, final):
    """실제 HTTP·PostgreSQL·사진 비교와 합성 폭 측정. 클라이언트의 재검토 요청 없이 조회에 반영된다."""
    incident_id = str(uuid.uuid4())
    path = f"/api/v1/incidents/{incident_id}"
    scope = create_body(context_id=incident_id, incident_id=incident_id)
    definition = {"origin": [126.925, 35.149], "destination": [DESTINATION["lon"], DESTINATION["lat"]],
                  "vehicle_profile_id": VEHICLE_ID, "scenario_id": scope["scenario_id"]}
    pixels = np.random.default_rng(31).integers(60, 175, (84, 156, 3), dtype=np.uint8)
    def png(frame):
        output = io.BytesIO()
        Image.fromarray(frame).save(output, "PNG")
        return output.getvalue()
    original = png(pixels)
    if kind != "unchanged":
        pixels[27:48, 40:80] = [38, 45, 63]
    changed = png(pixels)
    pixels[5, 5, 0] ^= 1
    last = original if kind == "returned" else png(pixels)

    with api(pg, public_demo=True, measured_width=width) as client:
        if kind == "storage-unavailable":
            from firelane_api.errors import ApiError

            def missing_storage(_request):
                raise ApiError("dependency_unavailable", "시험용 저장소 미연결")
            monkeypatch.setattr("firelane_api.photo_frame_comparison.get_object_storage", missing_storage)
        if kind.startswith("reused-"):
            from tests.test_api_incidents import synthetic_width

            analyzer = client.app.state.photo_analysis_service
            monkeypatch.setattr(analyzer, "_analyzer", lambda data,*_,**__:synthetic_width(data, width))
            monkeypatch.setattr(analyzer, "_comparer", lambda *_: {"action":"measure", "code":"changed"})
        def snapshot():
            return client.get(path, headers=headers(VIEWER)).json()
        def capture(frame, reuse=None):
            request = create(client, key=str(uuid.uuid4()), **scope)
            assert request.status_code == 201, request.text
            rid = request.json()["capture_request_id"]
            run = str(uuid.uuid4())
            target = item(client_run_id=run)
            assert put(client, rid, report(1, [target])).status_code == 200
            photo = register_photo(client, content=frame, scenario_id=scope["scenario_id"],
                                   captured_at=datetime.now(UTC).isoformat())
            if reuse is None:
                job = analyze(client, photo["photo_id"], run)
                done = {**analysed(photo, job), "client_run_id": run}
            else:
                source, job = reuse
                done = photographed(photo, client_run_id=run, analysis_status="reused", analysis_photo_id=source["photo_id"],
                                    job_id=job["job_id"], analysis_result_id=job["result"]["analysis_result_id"])
            completed = put(client, rid, report(2, [done], status="completed"))
            assert completed.status_code == 200, completed.text
            return rid, photo, job
        assert client.put(path, json=definition, headers=headers(key="incident-create")).status_code == 200
        rid, photo, job = capture(original)
        create_judgment = client.post(path + "/judgments", json={
            "road_segment_id": ROAD_ID, "vehicle_profile_id": VEHICLE_ID, "photo_id": photo["photo_id"],
            "photo_version": 1, "expected_status_version": job["result"]["road_status_version"],
            "based_on_analysis_result_id": job["result"]["analysis_result_id"], "expected_judgment_id": None,
            "expected_version": 0, "decision": "passable", "reason": "합성 시험 사진에서 관제자가 허용",
            "observation_scope": "합성 CCTV 북향", "observed_at": None,
            "capture_request_id": rid, "direction_id": item()["direction_id"]},
            headers={"X-Dataset-Id": "simulation", "Idempotency-Key": "manual-save"})
        assert create_judgment.status_code == 201, create_judgment.text
        _, candidate_photo, candidate_job = capture(changed)
        assert snapshot()["judgments"][0]["status"] == "active"
        if kind == "interrupted":
            gap = create(client, key="missed", **scope).json()
            assert put(client, gap["capture_request_id"], {"status": "cancelled", "expected_version": 1}, token=GIS).status_code == 200
        reuse = None
        if kind == "reused-current":
            reuse = candidate_photo, candidate_job
        elif kind == "reused-wrong-source":
            reuse = photo, job
        latest_id, latest_photo, latest_job = capture(last, reuse)
        row = snapshot()["judgments"][0]
        assert row["status"] == final
        if final == "needs_review":
            assert row["review_photo_id"] == latest_photo["photo_id"] and row["review_request_id"] == latest_id
            assert row["review_analysis_result_id"] == latest_job["result"]["analysis_result_id"]
            assert row["review_ai_color"] == latest_job["result"]["color"]
            assert row["review_free_width_m"] == latest_job["result"]["free_width_m"]
            assert row["version"] == 2 and row["judgment_id"] == create_judgment.json()["judgment_id"]
            if width == 2.2 and kind == "persistent":
                # 재검토가 뜬 C 뒤 D가 도착하면 옛 C를 현재 근거로 저장하지 않는다.
                next_id, next_photo, next_job = capture(last)
                stamp = {"X-Dataset-Id":"simulation", "Idempotency-Key":"answer-old"}
                answer = {"road_segment_id":ROAD_ID, "vehicle_profile_id":VEHICLE_ID,
                          "expected_status_version":next_job["result"]["road_status_version"],
                          "expected_judgment_id":row["judgment_id"], "expected_version":row["version"],
                          "decision":"impassable", "reason":"재확인", "observed_at":None,
                          "observation_scope":"합성 CCTV 북향", "direction_id":item()["direction_id"]}
                def reply(rid, photo, job, key):
                    return client.post(path + "/judgments", headers={**stamp, "Idempotency-Key":key},
                                       json={**answer, "photo_id":photo["photo_id"], "photo_version":photo["version"],
                                             "based_on_analysis_result_id":job["result"]["analysis_result_id"],
                                             "capture_request_id":rid})
                assert reply(latest_id, latest_photo, latest_job, "answer-old").status_code == 422
                restored = reply(next_id, next_photo, next_job, "answer-new")
                assert restored.status_code == 201, restored.text
                current = snapshot()["judgments"][0]
                assert (current["status"], current["version"], current["photo_id"], current["decision"]) == (
                    "active", 3, next_photo["photo_id"], "impassable")
        else:
            assert row["review_analysis_result_id"] is None and row["review_ai_color"] is None and row["review_free_width_m"] is None


def test_catalog_config_can_complete_a_capture_round_with_matching_analysis(pg, monkeypatch):
    """SegFormer만 선택·접수하며 과거 DaCUP 결과를 현재 회차에 섞지 않는다(#436)."""
    import firelane_api.photo_analysis_service as module

    with api(pg) as client:
        catalog = client.get("/api/v1/catalog", headers=headers())
        assert catalog.status_code == 200, catalog.text
        configs = {entry["id"] for entry in catalog.json()["analysis_configs"]}
        assert configs == {CONFIG_ID}
        selected = next(entry["id"] for entry in catalog.json()["analysis_configs"]
                        if entry["id"] == CONFIG_ID)
        retired = create(client, key="retired-config", config_id=DACUP_CONFIG_ID)
        assert retired.status_code == 422, retired.text
        assert retired.json()["error"]["code"] == "invalid_input"
        created = create(client, config_id=selected)
        assert created.status_code == 201, created.text
        request_id = created.json()["capture_request_id"]
        pending = client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                             params={"executor_tab_id": TAB, "status": "pending"})
        assert pending.status_code == 200, pending.text
        assert pending.json()["items"][0]["config_id"] == selected
        target = item()
        claimed = put(client, request_id, report(1, [target]))
        assert claimed.status_code == 200, claimed.text
        assert claimed.json()["config_id"] == selected
        assert claimed.json()["items"] == [target]

        photo = register_photo(client)
        # 비활성화 전 저장된 분석을 재현한다. 현재 요청에서는 이 설정을 접수하지 않는다.
        with monkeypatch.context() as before:
            before.setattr(module, "ACTIVE_CONFIG_IDS", (DACUP_CONFIG_ID,))
            wrong_job = analyze(client, photo["photo_id"], str(uuid.uuid4()), config_id=DACUP_CONFIG_ID)
        wrong_report = photographed(register_photo(client), analysis_status="reused",
                                    analysis_photo_id=photo["photo_id"], job_id=wrong_job["job_id"],
                                    analysis_result_id=wrong_job["result"]["analysis_result_id"])
        rejected = put(client, request_id, report(2, [wrong_report], "completed"))
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["error"]["fields"] == {
            "analysis_result_id": wrong_job["result"]["analysis_result_id"]}

        job = analyze(client, photo["photo_id"], target["client_run_id"], config_id=selected)
        assert job["result"]["config_id"] == selected
        done = analysed(photo, job)
        finished = put(client, request_id, report(2, [done], "completed"))
        assert finished.status_code == 200, finished.text
        assert (finished.json()["status"], finished.json()["config_id"], finished.json()["items"]) == (
            "completed", selected, [done])


def test_round_is_created_listed_for_its_tab_and_read_without_actor_names(pg):
    values = create_body()
    with api(pg) as client:
        created = client.post("/api/v1/capture-requests", headers=headers(key="round-1"), json=values)
        assert created.status_code == 201, created.text
        body = created.json()
        request_id = body["capture_request_id"]
        assert request_id.startswith("capture-request-")
        assert body == {"capture_request_id": request_id, "context_id": body["context_id"],
                        "status": "pending", "version": 1,
                        "status_path": f"/api/v1/capture-requests/{request_id}"}
        resource = client.get(body["status_path"], headers=headers(VIEWER)).json()
        assert resource["items"] == [] and resource["camera_ids"] == [CAMERA_ID]
        assert resource["road_segment_ids"] is None  # 도로 목록이 없으면 지금처럼 모든 방향(§418)
        assert (resource["radius_m"], resource["scenario_id"], resource["executor_tab_id"]) == (
            150.0, "scenario-test", TAB)
        assert "requested_by" not in resource and "claimed_by" not in resource
        created_at = datetime.fromisoformat(resource["created_at"])
        assert datetime.fromisoformat(resource["expires_at"]) - created_at == timedelta(
            seconds=capture_requests.PENDING_TIMEOUT_SECONDS)

        pending = client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                             params={"executor_tab_id": TAB, "status": "pending"})
        assert pending.status_code == 200, pending.text
        assert pending.json() == {"items": [resource], "next_cursor": None}
        other = client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                           params={"executor_tab_id": "tab-other"}).json()
        assert other == {"items": [], "next_cursor": None}
        assert client.get("/api/v1/capture-requests", headers=headers(SCENE3D)).status_code == 422
        hidden = client.get(body["status_path"], headers=headers(SCENE3D, dataset="real"))
        assert (hidden.status_code, hidden.json()["error"]["fields"]) == (422, {"X-Dataset-Id": "simulation이어야 합니다."})
        assert put(client, "capture-request-%00", {"expected_version": 1, "status": "cancelled"},
                   token=GIS).status_code == 404
        replay = client.post("/api/v1/capture-requests", headers=headers(key="round-1"), json=values)
        assert replay.json() == body  # 같은 재전송 키·본문은 처음 응답


def test_public_visitors_share_capture_ownership_and_idempotency_without_sessions(pg):
    """서로 다른 브라우저가 같은 공용 회차를 수령·취소한다. 실제 임시 DB에서 검사한다."""
    with api(pg, public_demo=True) as first, TestClient(first.app) as second:
        headers = {"X-Dataset-Id": "simulation", "Idempotency-Key": "shared-round"}
        values = create_body()
        created = first.post("/api/v1/capture-requests", headers=headers, json=values)
        assert created.status_code == 201, created.text
        replay = second.post("/api/v1/capture-requests", headers=headers, json=values)
        assert replay.status_code == 201 and replay.json() == created.json()
        assert "set-cookie" not in created.headers and "set-cookie" not in replay.headers
        conflict = second.post("/api/v1/capture-requests", json=create_body(),
                               headers={**headers, "Idempotency-Key": "second-round"})
        assert conflict.status_code == 409  # 데이터셋당 진행 중 회차 한 개 유지
        path = created.json()["status_path"]
        claimed = second.put(path, headers={**headers, "Idempotency-Key": "shared-claim"},
                             json=report(1, [item()]))
        assert claimed.status_code == 200, claimed.text
        with psycopg.connect(pg.admin_dsn) as admin:
            assert admin.execute("SELECT requested_by, claimed_by FROM simulation.capture_request").fetchall() == [
                ("public-demo", "public-demo")]
        cancelled = first.put(path, headers={**headers, "Idempotency-Key": "shared-cancel"},
                              json={"expected_version": 2, "status": "cancelled"})
        assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
        assert first.app.state.login_sessions._items == {}


def test_only_one_unfinished_round_per_dataset_until_cancelled(pg):
    with api(pg) as client:
        first = create(client).json()
        blocked = create(client, key="round-2")
        assert (blocked.status_code, blocked.json()["error"]["code"]) == (409, "version_conflict")
        assert blocked.json()["error"]["fields"]["capture_request_id"] == first["capture_request_id"]
        foreign = put(client, first["capture_request_id"], {"expected_version": 1, "status": "cancelled"})
        assert (foreign.status_code, foreign.json()["error"]["code"]) == (403, "forbidden")
        cancelled = put(client, first["capture_request_id"], {"expected_version": 1, "status": "cancelled"},
                        token=GIS)
        assert (cancelled.status_code, cancelled.json()["status"], cancelled.json()["version"]) == (
            200, "cancelled", 2)
        late = put(client, first["capture_request_id"], report(2, [item()]))
        assert (late.status_code, late.json()["error"]["code"]) == (409, "version_conflict")
        assert create(client, key="round-3").status_code == 201


@pytest.mark.parametrize(("values", "dataset", "status"), [
    ({"radius_m": 100}, "simulation", 422),
    ({"camera_ids": [CAMERA_ID, CAMERA_ID]}, "simulation", 422),
    ({"camera_ids": ["CCTV-not-in-catalog"]}, "simulation", 422),
    ({"camera_ids": []}, "simulation", 422),
    ({"context_id": "not-a-uuid"}, "simulation", 422),
    ({"vehicle_profile_id": "vehicle-unknown"}, "simulation", 422),
    ({"config_id": "cfg-other"}, "simulation", 422),
    ({"destination": {"lon": 181.0, "lat": 35.0}}, "simulation", 422),
    ({"road_segment_ids": []}, "simulation", 422),
    ({"road_segment_ids": [ROAD_ID, ROAD_ID]}, "simulation", 422),
    ({"road_segment_ids": ["DM-not-in-road-table"]}, "simulation", 422),
    ({}, "real", 422),
])
def test_invalid_rounds_write_nothing(pg, values, dataset, status):
    with api(pg) as client:
        response = client.post("/api/v1/capture-requests", headers=headers(key="bad", dataset=dataset),
                               json=create_body(**values))
        assert response.status_code == status, response.text
        assert client.post("/api/v1/capture-requests", headers=headers(),
                           json=create_body()).status_code == 400  # 재전송 키 없음
        viewer = client.post("/api/v1/capture-requests", headers=headers(VIEWER, key="viewer"),
                             json=create_body())
        assert viewer.status_code == 403
    with psycopg.connect(pg.readonly_dsn) as connection:
        for schema in ("real", "simulation"):
            assert connection.execute(f"SELECT count(*) FROM {schema}.capture_request").fetchone() == (0,)


def test_vehicle_missing_from_the_database_is_rejected_before_writing(pg):
    with api(pg) as client:
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("DELETE FROM simulation.road_status WHERE vehicle_profile_id = %s", (NARROW_VEHICLE_ID,))
            admin.execute("DELETE FROM simulation.vehicle_profile WHERE id = %s", (NARROW_VEHICLE_ID,))
        response = create(client, vehicle_profile_id=NARROW_VEHICLE_ID)
        assert (response.status_code, response.json()["error"]["code"]) == (422, "invalid_input")


def test_invalid_client_run_id_claim_keeps_round_unchanged(pg):
    """GIS가 읽을 수 없는 실행 ID는 수령 전에 거절하고 회차·버전을 그대로 둔다."""
    with api(pg) as client:
        created = create(client).json()
        path = created["status_path"]
        before = client.get(path, headers=headers(VIEWER)).json()
        response = put(client, created["capture_request_id"], report(1, [item(client_run_id="run-north")]))
        assert response.status_code == 422, response.text
        assert response.json()["error"]["code"] == "invalid_input"
        assert client.get(path, headers=headers(VIEWER)).json() == before
        accepted = put(client, created["capture_request_id"], report(1, [item()]))
        assert accepted.status_code == 200, accepted.text
        assert (accepted.json()["status"], accepted.json()["version"]) == ("running", 2)


def test_claim_progress_and_finish_with_registered_photos_and_results(pg):
    with api(pg) as client:
        request_id = create(client).json()["capture_request_id"]
        claim = [item("north"), item("south")]
        wrong_tab = put(client, request_id, {**report(1, claim), "executor_tab_id": "tab-other"})
        assert (wrong_tab.status_code, wrong_tab.json()["error"]["code"]) == (403, "forbidden")
        stale = put(client, request_id, report(2, claim))
        assert (stale.status_code, stale.json()["error"]["fields"]["current_version"]) == (409, 1)
        early_finish = put(client, request_id, report(1, claim, "completed"))
        assert early_finish.status_code == 409  # 수령 전에는 끝낼 수 없다
        claimed = put(client, request_id, report(1, claim))
        assert claimed.status_code == 200, claimed.text
        assert (claimed.json()["status"], claimed.json()["version"]) == ("running", 2)
        assert datetime.fromisoformat(claimed.json()["expires_at"]) > datetime.fromisoformat(
            claimed.json()["created_at"]) + timedelta(seconds=capture_requests.PENDING_TIMEOUT_SECONDS)
        assert put(client, request_id, report(2, claim)).status_code == 200  # 같은 수령 주체의 진행 보고
        twice = put(client, request_id, report(3, claim), token=GIS)
        assert (twice.status_code, twice.json()["error"]["code"]) == (403, "forbidden")  # 다른 주체

        north, south = register_photo(client), register_photo(client)
        progress = put(client, request_id, report(3, [photographed(north, "north"), photographed(south, "south")]))
        assert progress.status_code == 200, progress.text
        assert progress.json()["items"][0]["photo_id"] == north["photo_id"]
        unfinished = put(client, request_id, report(4, [photographed(north, "north"),
                                                         photographed(south, "south")], "completed"))
        assert unfinished.status_code == 422  # 분석이 남으면 running

        north_job = analyze(client, north["photo_id"], item("north")["client_run_id"])
        south_job = analyze(client, south["photo_id"], item("south")["client_run_id"])
        done = [analysed(north, north_job, "north"), analysed(south, south_job, "south")]
        wrong_outcome = put(client, request_id, report(4, done, "partial"))
        assert wrong_outcome.status_code == 422
        finished = put(client, request_id, report(4, done, "completed"))
        assert finished.status_code == 200, finished.text
        assert (finished.json()["status"], finished.json()["version"]) == ("completed", 5)
        after = put(client, request_id, report(5, done, "completed"))
        assert (after.status_code, after.json()["error"]["code"]) == (409, "version_conflict")
        assert create(client, key="round-2").status_code == 201  # 끝난 회차는 다음 회차를 막지 않는다


def test_partial_and_failed_follow_the_reported_directions(pg):
    with api(pg) as client:
        request_id = create(client, camera_ids=[CAMERA_ID, OTHER_CAMERA]).json()["capture_request_id"]
        missing = {"camera_id": OTHER_CAMERA, "direction_id": None, "road_segment_id": None,
                   "client_run_id": str(uuid.uuid4()), "analysis_status": "failed", "photo_id": None,
                   "captured_at": None, "scene_version": None, "analysis_photo_id": None, "job_id": None,
                   "analysis_result_id": None, "reason_code": "not_in_scene", "reason_message": None}
        assert put(client, request_id, report(1, [item("north")])).status_code == 422  # CCTV 하나 누락
        assert put(client, request_id, report(1, [item("north"), missing])).status_code == 200
        photo = register_photo(client)
        job = analyze(client, photo["photo_id"], item()["client_run_id"])
        done = [analysed(photo, job), missing]
        assert put(client, request_id, report(2, done, "completed")).status_code == 422
        partial = put(client, request_id, report(2, done, "partial"))
        assert (partial.status_code, partial.json()["status"]) == (200, "partial")


def test_round_with_roads_accepts_only_directions_on_those_roads(pg):
    """안전 경로의 도로만 요청한 회차(§418). 다른 도로를 찍은 방향은 수령부터 거절한다."""
    with api(pg) as client:
        created = create(client, camera_ids=[CAMERA_ID, OTHER_CAMERA], road_segment_ids=[ROAD_ID])
        assert created.status_code == 201, created.text
        request_id = created.json()["capture_request_id"]
        resource = client.get(created.json()["status_path"], headers=headers(VIEWER)).json()
        assert resource["road_segment_ids"] == [ROAD_ID]
        pending = client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                             params={"executor_tab_id": TAB, "status": "pending"}).json()
        assert pending["items"] == [resource]  # 3D가 목록에서 바로 도로 목록을 읽는다

        # 요청 도로를 찍는 방향이 없는 CCTV는 방향·도로 null의 실패 항목 하나로 보고한다.
        no_route_road = {"camera_id": OTHER_CAMERA, "direction_id": None, "road_segment_id": None,
                         "client_run_id": str(uuid.uuid4()), "analysis_status": "failed", "photo_id": None,
                         "captured_at": None, "scene_version": None, "analysis_photo_id": None,
                         "job_id": None, "analysis_result_id": None,
                         "reason_code": "no_requested_road", "reason_message": None}
        off_route = item("east", road_segment_id="DM-capture-off-route")
        before = client.get(created.json()["status_path"], headers=headers(VIEWER)).json()
        rejected = put(client, request_id, report(1, [item("north"), off_route, no_route_road]))
        assert rejected.status_code == 422, rejected.text
        assert "DM-capture-off-route" in rejected.json()["error"]["fields"]["items"]
        assert client.get(created.json()["status_path"], headers=headers(VIEWER)).json() == before

        claimed = put(client, request_id, report(1, [item("north"), no_route_road]))
        assert claimed.status_code == 200, claimed.text
        photo = register_photo(client)
        job = analyze(client, photo["photo_id"], item("north")["client_run_id"])
        done = [analysed(photo, job, "north"), no_route_road]
        finished = put(client, request_id, report(2, done, "partial"))
        assert (finished.status_code, finished.json()["status"]) == (200, "partial")
        assert finished.json()["road_segment_ids"] == [ROAD_ID]


def test_round_without_roads_replays_the_same_as_before_the_field(pg):
    """도로 목록을 빼거나 null로 보낸 재전송은 같은 본문이고, 도로를 넣으면 다른 본문이다."""
    values = create_body()
    with api(pg) as client:
        first = client.post("/api/v1/capture-requests", headers=headers(key="same-round"), json=values)
        assert first.status_code == 201, first.text
        replay = client.post("/api/v1/capture-requests", headers=headers(key="same-round"),
                             json=values | {"road_segment_ids": None})
        assert (replay.status_code, replay.json()) == (201, first.json())
        changed = client.post("/api/v1/capture-requests", headers=headers(key="same-round"),
                              json=values | {"road_segment_ids": [ROAD_ID]})
        assert changed.status_code == 409, changed.text


def test_reports_cannot_change_targets_or_borrow_other_evidence(pg):
    with api(pg) as client:
        old_photo = register_photo(client)  # 회차보다 먼저 등록한 사진
        old_job = analyze(client, old_photo["photo_id"], str(uuid.uuid4()))
        request_id = create(client).json()["capture_request_id"]
        assert put(client, request_id, report(1, [item("north")])).status_code == 200
        cases = [
            [item("south")],  # 고정한 방향과 다른 방향
            [item("north", road_segment_id="DM-other")],  # 도로 변경
            [item("north", client_run_id=str(uuid.uuid4()))],  # 실행 ID 변경
            [photographed(old_photo)],  # 회차 전 사진
            [item("north"), item("north")],  # 같은 방향 두 번
        ]
        for version, items in enumerate(cases, start=2):
            response = put(client, request_id, report(2, items))
            assert response.status_code == 422, (version, response.text)
        new_photo = register_photo(client)
        narrow_result = None
        with psycopg.connect(pg.readonly_dsn) as connection:
            narrow_result = connection.execute("""SELECT id FROM simulation.analysis_result
                WHERE analysis_job_id = %s AND vehicle_profile_id = %s""",
                (old_job["job_id"], NARROW_VEHICLE_ID)).fetchone()[0]
        borrowed = photographed(new_photo, analysis_status="reused", analysis_photo_id=old_photo["photo_id"],
                                job_id=old_job["job_id"], analysis_result_id=narrow_result)
        other_vehicle = put(client, request_id, report(2, [borrowed]))
        assert other_vehicle.status_code == 422  # 요청 차량이 아닌 결과
        reused = photographed(new_photo, analysis_status="reused", analysis_photo_id=old_photo["photo_id"],
                              job_id=old_job["job_id"], analysis_result_id=old_job["result"]["analysis_result_id"])
        accepted = put(client, request_id, report(2, [reused], "completed"))
        assert accepted.status_code == 200, accepted.text
        assert accepted.json()["items"][0]["analysis_photo_id"] == old_photo["photo_id"]


def test_succeeded_report_rejects_another_run_and_accepts_the_claimed_run(pg):
    """유효한 다른 UUID의 성공 작업으로 회차를 종료할 수 없고, 거절 후 올바른 작업을 보고한다."""
    with api(pg) as client:
        run_id, other_run_id = str(uuid.uuid4()), str(uuid.uuid4())
        request_id = create(client).json()["capture_request_id"]
        target = item(client_run_id=run_id)
        assert put(client, request_id, report(1, [target])).status_code == 200
        path = f"/api/v1/capture-requests/{request_id}"
        before = client.get(path, headers=headers(VIEWER)).json()
        photo = register_photo(client)
        other_job = analyze(client, photo["photo_id"], other_run_id)
        wrong = analysed(photo, other_job) | {"client_run_id": run_id}
        rejected = put(client, request_id, report(2, [wrong], "completed"))
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["error"]["code"] == "invalid_input"
        assert rejected.json()["error"]["fields"]["job_id"] == other_job["job_id"]
        assert client.get(path, headers=headers(VIEWER)).json() == before

        job = analyze(client, photo["photo_id"], run_id)
        correct = analysed(photo, job) | {"client_run_id": run_id}
        finished = put(client, request_id, report(2, [correct], "completed"))
        assert finished.status_code == 200, finished.text
        assert (finished.json()["status"], finished.json()["version"]) == ("completed", 3)
        assert finished.json()["items"][0]["job_id"] == job["job_id"]


def test_reused_report_rejects_another_vehicle_job_and_keeps_round(pg):
    """다른 차량 작업의 자식 결과는 보고할 수 없고, 같은 차량의 과거 실행은 재사용한다."""
    with api(pg) as client:
        old_photo = register_photo(client)
        other_job = analyze(client, old_photo["photo_id"], str(uuid.uuid4()),
                            vehicle_profile_id=NARROW_VEHICLE_ID)
        with psycopg.connect(pg.readonly_dsn) as connection:
            child_result = connection.execute("""SELECT id FROM simulation.analysis_result
                WHERE analysis_job_id = %s AND vehicle_profile_id = %s""",
                (other_job["job_id"], VEHICLE_ID)).fetchone()[0]
        assert other_job["result"]["vehicle_profile_id"] == NARROW_VEHICLE_ID
        assert other_job["result"]["analysis_result_id"] != child_result
        matching_job = analyze(client, old_photo["photo_id"], str(uuid.uuid4()))
        request_id = create(client).json()["capture_request_id"]
        target = item()
        assert put(client, request_id, report(1, [target])).status_code == 200
        path = f"/api/v1/capture-requests/{request_id}"
        before = client.get(path, headers=headers(VIEWER)).json()
        photo = register_photo(client)
        borrowed = photographed(photo, analysis_status="reused", analysis_photo_id=old_photo["photo_id"],
                                job_id=other_job["job_id"], analysis_result_id=child_result)
        rejected = put(client, request_id, report(2, [borrowed], "completed"))
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["error"]["code"] == "invalid_input"
        assert rejected.json()["error"]["fields"]["job_id"] == other_job["job_id"]
        assert client.get(path, headers=headers(VIEWER)).json() == before

        assert matching_job["client_run_id"] != target["client_run_id"]
        correct = borrowed | {"job_id": matching_job["job_id"],
                              "analysis_result_id": matching_job["result"]["analysis_result_id"]}
        finished = put(client, request_id, report(2, [correct], "completed"))
        assert finished.status_code == 200, finished.text
        assert (finished.json()["status"], finished.json()["version"]) == ("completed", 3)
        assert finished.json()["items"][0]["job_id"] == matching_job["job_id"]


def test_photo_relink_keeps_analysis_road_and_valid_reuse_works(pg):
    """기존 PostgreSQL FK가 사진 재연결을 막고, 올바른 도로의 과거 분석은 재사용한다."""
    other_road = "DM-capture-other"
    with api(pg) as client:
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("""INSERT INTO simulation.road_segment
                (id, from_node_id, to_node_id, length_m, direction, reference_width_m)
                VALUES (%s, 'cap-a', 'cap-b', 10, 'both', 6.2)""", (other_road,))
            for vehicle in TEAM_VEHICLE_WIDTHS_M:
                admin.execute("""INSERT INTO simulation.road_status
                    (road_segment_id, vehicle_profile_id, observation_state) VALUES (%s, %s, 'missing')""",
                    (other_road, vehicle))
        old_photo = register_photo(client)
        old_job = analyze(client, old_photo["photo_id"], str(uuid.uuid4()))
        run_id = str(uuid.uuid4())
        request_id = create(client).json()["capture_request_id"]
        target = item(direction_id=f"{CAMERA_ID}:{other_road}:north",
                      road_segment_id=other_road, client_run_id=run_id)
        assert put(client, request_id, report(1, [target])).status_code == 200
        path = f"/api/v1/capture-requests/{request_id}"
        before = client.get(path, headers=headers(VIEWER)).json()
        photo = register_photo(client, road_segment_id=other_road)
        borrowed = target | {"photo_id": photo["photo_id"], "captured_at": photo["captured_at"],
                             "scene_version": photo["scene_version"], "analysis_status": "reused",
                             "analysis_photo_id": old_photo["photo_id"], "job_id": old_job["job_id"],
                             "analysis_result_id": old_job["result"]["analysis_result_id"]}
        assert put(client, request_id, report(2, [borrowed], "completed")).status_code == 422
        changed = client.put(f"/api/v1/photos/{old_photo['photo_id']}",
                             headers=headers(SCENE3D, key="relink-analysis-photo"),
                             data={"metadata": json.dumps(metadata() | {
                                 "road_segment_id": other_road, "expected_version": old_photo["version"]})})
        assert changed.status_code >= 400, changed.text  # 기존 FK 보호이며 500을 정상 계약으로 고정하지 않는다.
        with psycopg.connect(pg.readonly_dsn) as connection:
            assert connection.execute("""SELECT j.road_segment_id, p.road_segment_id
                FROM simulation.analysis_job j JOIN simulation.photo p ON p.id = j.photo_id
                WHERE j.id = %s""", (old_job["job_id"],)).fetchone() == (ROAD_ID, ROAD_ID)
        rejected = put(client, request_id, report(2, [borrowed], "completed"))
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["error"]["code"] == "invalid_input"
        assert rejected.json()["error"]["fields"]["analysis_result_id"] == borrowed["analysis_result_id"]
        assert client.get(path, headers=headers(VIEWER)).json() == before

        source = register_photo(client, road_segment_id=other_road)
        source_job = analyze(client, source["photo_id"], str(uuid.uuid4()))
        assert source_job["client_run_id"] != run_id  # 이전 분석 실행 UUID와 이번 촬영 UUID는 다르다.
        correct = borrowed | {"analysis_photo_id": source["photo_id"], "job_id": source_job["job_id"],
                              "analysis_result_id": source_job["result"]["analysis_result_id"]}
        finished = put(client, request_id, report(2, [correct], "completed"))
        assert finished.status_code == 200, finished.text
        assert (finished.json()["status"], finished.json()["version"]) == ("completed", 3)
        assert finished.json()["items"][0]["analysis_photo_id"] == source["photo_id"]


def test_control_characters_are_rejected_before_reaching_the_database(pg):
    """NUL은 PostgreSQL이 거절해 500이 된다. 입력·경로·커서에서 먼저 막는다."""
    with api(pg) as client:
        body = create(client, executor_tab_id="tab\x00demo")
        assert body.status_code == 422, body.text
        assert client.get("/api/v1/capture-requests/capture-request-%00", headers=headers(VIEWER)).status_code == 404
        listed = client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                            params={"executor_tab_id": "tab\x00demo"})
        assert listed.status_code == 422
        request_id = create(client, key="round-ok").json()["capture_request_id"]
        bad_item = item(reason_message="bad\x00text", analysis_status="failed", reason_code="capture_failed")
        assert put(client, request_id, report(1, [bad_item])).status_code == 422


def test_pending_and_running_rounds_expire_and_free_the_dataset(pg):
    with api(pg) as client:
        first = create(client).json()["capture_request_id"]
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("""UPDATE simulation.capture_request SET created_at = created_at - interval '1 hour',
                updated_at = updated_at - interval '1 hour', expires_at = expires_at - interval '1 hour'""")
        assert client.get(f"/api/v1/capture-requests/{first}", headers=headers(VIEWER)).json()["status"] == "expired"
        listed = lambda status: client.get("/api/v1/capture-requests", headers=headers(SCENE3D),  # noqa: E731
                                           params={"executor_tab_id": TAB, "status": status}).json()["items"]
        assert listed("pending") == [] and [r["capture_request_id"] for r in listed("expired")] == [first]
        late = put(client, first, report(1, [item()]))
        assert (late.status_code, late.json()["error"]["fields"]["status"]) == (409, "expired")
        second = create(client, key="round-2").json()["capture_request_id"]
        assert put(client, second, report(1, [item()])).status_code == 200
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("UPDATE simulation.capture_request SET expires_at = updated_at WHERE id = %s", (second,))
        assert client.get(f"/api/v1/capture-requests/{second}", headers=headers(VIEWER)).json()["status"] == "expired"
        assert put(client, second, report(2, [item()])).status_code == 409
    with psycopg.connect(pg.readonly_dsn) as connection:
        assert connection.execute("SELECT status FROM simulation.capture_request WHERE id = %s",
                                  (first,)).fetchone() == ("expired",)  # 다음 회차를 만들 때 적었다


def test_put_replay_returns_the_first_response_and_other_body_conflicts(pg):
    with api(pg) as client:
        request_id = create(client).json()["capture_request_id"]
        first = put(client, request_id, report(1, [item()]), key="claim-1")
        assert put(client, request_id, report(1, [item()]), key="claim-1").json() == first.json()
        changed = put(client, request_id, report(1, [item("south")]), key="claim-1")
        assert (changed.status_code, changed.json()["error"]["code"]) == (409, "idempotency_conflict")


def test_tab_list_pages_oldest_first(pg):
    with api(pg) as client:
        ids = []
        for number in range(3):
            request_id = create(client, key=f"round-{number}").json()["capture_request_id"]
            assert put(client, request_id, {"expected_version": 1, "status": "cancelled"}, token=GIS).status_code == 200
            ids.append(request_id)
        params = {"executor_tab_id": TAB, "limit": 2}
        first = client.get("/api/v1/capture-requests", headers=headers(SCENE3D), params=params).json()
        assert [r["capture_request_id"] for r in first["items"]] == ids[:2] and first["next_cursor"]
        rest = client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                          params=params | {"cursor": first["next_cursor"]}).json()
        assert ([r["capture_request_id"] for r in rest["items"]], rest["next_cursor"]) == (ids[2:], None)
        assert client.get("/api/v1/capture-requests", headers=headers(SCENE3D),
                          params={"executor_tab_id": TAB, "cursor": "broken"}).status_code == 422


def test_database_keeps_one_unfinished_round(pg):
    with psycopg.connect(pg.admin_dsn) as admin:
        insert = """INSERT INTO simulation.capture_request (id, context_id, executor_tab_id, scenario_id,
            destination_lon, destination_lat, radius_m, camera_ids, vehicle_profile_id, config_id,
            requested_by, status, version, items, created_at, updated_at, expires_at)
            VALUES (%s, 'c', 't', 's', 127, 35, 150, '["x"]', 'v', 'cfg', 'a', 'pending', 1, '[]',
                    now(), now(), now() + interval '1 minute')"""
        admin.execute(insert, ("one",))
        with pytest.raises(psycopg.errors.UniqueViolation):
            admin.execute(insert, ("two",))


# ── 프레임 판정 확정(#448) ─────────────────────────────────────────────────

def _scripted_frames(client, monkeypatch, frames):
    """frames: 사진 바이트 → (합성 폭, 직전 측정 사진과 화면이 같은지). AI와 비교기를 대신한다."""
    from tests.test_api_incidents import synthetic_width

    service = client.app.state.photo_analysis_service
    monkeypatch.setattr(service, "_analyzer", lambda data, *_, **__: synthetic_width(data, frames[data][0]))
    monkeypatch.setattr(service, "_comparer", lambda _reference, data: (
        {"action": "reuse", "code": "unchanged"} if frames[data][1] else {"action": "measure", "code": "changed"}))


def _solid(color):
    """한 색으로 채운 합성 사진. 색마다 바이트가 달라 서로 다른 프레임이 된다."""
    from tests.test_api_photos import image_bytes as solid

    return solid(color=color)


def _confirmation(found):
    return found["confirmed_color"], found["confirmed_reason"], found["pending_color"], found["latest_color"]


def test_simulation_incident_confirms_a_worse_frame_only_when_the_next_frame_is_unchanged(pg, monkeypatch):
    """관제자 판단이 없는 도로. 실제 HTTP·PostgreSQL 회차 기록과 합성 폭·비교 결과."""
    incident_id = str(uuid.uuid4())
    path = f"/api/v1/incidents/{incident_id}"
    scope = create_body(context_id=incident_id, incident_id=incident_id)
    definition = {"origin": [126.925, 35.149], "destination": [DESTINATION["lon"], DESTINATION["lat"]],
                  "vehicle_profile_id": VEHICLE_ID, "scenario_id": scope["scenario_id"]}
    empty, passing, parked, cleared = (_solid(color) for color in ("green", "red", "maroon", "blue"))
    with api(pg) as client:
        _scripted_frames(client, monkeypatch, {empty: (4.2, False), passing: (2.2, False),
                                               parked: (2.2, True), cleared: (4.2, False)})
        def state():
            [found] = client.get(path, headers=headers(VIEWER)).json()["frame_confirmations"]
            assert (found["road_segment_id"], found["camera_id"], found["direction_id"]) == (
                ROAD_ID, CAMERA_ID, item()["direction_id"])
            return found
        def capture(frame, reuse=None):
            rid = create(client, key=str(uuid.uuid4()), **scope).json()["capture_request_id"]
            run = str(uuid.uuid4())
            assert put(client, rid, report(1, [item(client_run_id=run)])).status_code == 200
            photo = register_photo(client, content=frame, scenario_id=scope["scenario_id"],
                                   captured_at=datetime.now(UTC).isoformat())
            if reuse is None:
                job = analyze(client, photo["photo_id"], run)
                done = {**analysed(photo, job), "client_run_id": run}
            else:
                source, job = reuse
                done = photographed(photo, client_run_id=run, analysis_status="reused",
                                    analysis_photo_id=source["photo_id"], job_id=job["job_id"],
                                    analysis_result_id=job["result"]["analysis_result_id"])
            assert put(client, rid, report(2, [done], status="completed")).status_code == 200
            return photo, job
        assert client.put(path, json=definition, headers=headers(key="incident-create")).status_code == 200
        assert client.get(path, headers=headers(VIEWER)).json()["frame_confirmations"] == []
        first, _ = capture(empty)
        assert _confirmation(state()) == ("green", "first_frame", None, "green")
        # 불가가 처음 나온 사진: 확정 색은 그대로이고 확인 중으로만 남는다.
        blocked, blocked_job = capture(passing)
        found = state()
        assert _confirmation(found) == ("green", "first_frame", "red", "red")
        assert found["pending_photo_id"] == blocked["photo_id"] and found["confirmed_photo_id"] == first["photo_id"]
        # 다음 사진이 그대로이면 막힌 것으로 확정한다. 근거는 불가를 측정한 사진이다.
        capture(parked)
        found = state()
        assert _confirmation(found) == ("red", "unchanged_next_frame", None, "red")
        assert found["confirmed_analysis_result_id"] == blocked_job["result"]["analysis_result_id"]
        assert found["confirmed_free_width_m"] == blocked_job["result"]["free_width_m"]
        # 풀린 사진은 한 장으로 반영한다.
        opened, opened_job = capture(cleared)
        assert _confirmation(state()) == ("green", "improved", None, "green")
        # 3D가 바로 앞 사진의 분석을 다시 쓰면 그대로인 사진이다. 더 옛 사진으로 돌아가면 변화다.
        capture(_solid("navy"), reuse=(opened, opened_job))
        assert _confirmation(state()) == ("green", "improved", None, "green")
        capture(_solid("olive"), reuse=(blocked, blocked_job))
        assert _confirmation(state()) == ("green", "improved", "red", "red")
        assert state()["frame_count"] == 6


def test_real_incident_confirms_frames_of_photos_analysed_after_the_incident_was_opened(pg, monkeypatch):
    """real에는 촬영 회차가 없다. 신고 뒤 같은 CCTV·도로에 접수한 분석을 순서대로 본다."""
    path = f"/api/v1/incidents/{uuid.uuid4()}"
    real = {"road_segment_id": ROAD_ID, "camera_id": CAMERA_ID, "source_kind": "field_photo",
            "captured_at": None, "captured_date": "2026-11-11", "masking_status": "not_required",
            "privacy_review_ref": "synthetic-reviewed"}
    before, empty, passing, moved, parked, reopened = (
        _solid(color) for color in ("black", "green", "red", "maroon", "purple", "lime"))
    with api(pg) as client:
        with psycopg.connect(pg.admin_dsn) as admin:
            admin.execute("INSERT INTO real.road_node (id) VALUES ('cap-a'), ('cap-b')")
            admin.execute("""INSERT INTO real.road_segment
                (id, from_node_id, to_node_id, length_m, direction, reference_width_m, source_ref)
                VALUES (%s, 'cap-a', 'cap-b', 10, 'both', 6.2, %s)""",
                          (ROAD_ID, "segments.geojson sha256:" + "a" * 64))
            for vehicle, width in TEAM_VEHICLE_WIDTHS_M.items():
                admin.execute("""INSERT INTO real.vehicle_profile (id, name, input_width_m, width_basis, source_ref)
                    VALUES (%s, 'Synthetic pumper', %s, 'unknown', 'synthetic team profile')""", (vehicle, width))
                admin.execute("""INSERT INTO real.road_status (road_segment_id, vehicle_profile_id, observation_state)
                    VALUES (%s, %s, 'missing')""", (ROAD_ID, vehicle))
        # parked는 요청 차량의 기준 사진(moved)과, reopened는 요청 차량의 기준 사진(empty)과 화면이 같다.
        _scripted_frames(client, monkeypatch, {before: (2.2, False), empty: (4.2, False), passing: (2.2, False),
                                               moved: (2.0, False), parked: (2.0, True), reopened: (4.2, True)})
        def frame(content, vehicle=VEHICLE_ID):
            response = client.post("/api/v1/photos", headers=headers(SCENE3D, dataset="real", key=f"photo-{uuid.uuid4().hex}"),
                                   data={"metadata": json.dumps(real)}, files={"file": ("cctv.png", content, "image/png")})
            assert response.status_code == 201, response.text
            return analyse(response.json()["photo_id"], vehicle)
        def analyse(photo_id, vehicle=VEHICLE_ID):
            run = str(uuid.uuid4())
            accepted = client.post("/api/v1/analysis-jobs", headers=headers(SCENE3D, dataset="real", key=f"job-{run}"),
                                   json={"client_run_id": run, "photo_id": photo_id,
                                         "config_id": CONFIG_ID, "vehicle_profile_id": vehicle})
            assert accepted.status_code == 202, accepted.text
            job = client.get(accepted.json()["status_path"], headers=headers(SCENE3D, dataset="real")).json()
            assert job["status"] == "succeeded", job
            return photo_id, job["result"]["publication_reason_code"]
        def state():
            [found] = client.get(path, headers=headers(VIEWER, dataset="real")).json()["frame_confirmations"]
            assert (found["road_segment_id"], found["camera_id"], found["direction_id"]) == (ROAD_ID, CAMERA_ID, None)
            return found
        # 신고 전에 들어온 불가 사진은 이 신고의 프레임이 아니다.
        frame(before)
        definition = {"origin": [126.925, 35.149], "destination": [DESTINATION["lon"], DESTINATION["lat"]],
                      "vehicle_profile_id": VEHICLE_ID, "scenario_id": None}
        assert client.put(path, json=definition, headers=headers(dataset="real", key="incident-create")).status_code == 200
        assert client.get(path, headers=headers(VIEWER, dataset="real")).json()["frame_confirmations"] == []
        frame(empty)
        assert _confirmation(state()) == ("green", "first_frame", None, "green")
        # 화면이 달라지는 동안은 불가가 이어져도 확정하지 않는다. 다른 차량의 요청으로 접수한 사진이다.
        first_blocked, _ = frame(passing, NARROW_VEHICLE_ID)
        assert _confirmation(state()) == ("green", "first_frame", "red", "red")
        # 같은 사진을 다시 분석해도 새 프레임이 아니다(리뷰 1번). 여전히 두 장이다.
        analyse(first_blocked, NARROW_VEHICLE_ID)
        assert state()["frame_count"] == 2
        frame(moved, NARROW_VEHICLE_ID)
        found = state()
        assert _confirmation(found) == ("green", "first_frame", "red", "red") and found["frame_count"] == 3
        # 다음 사진이 그대로이면 확정한다.
        _, reason = frame(parked, NARROW_VEHICLE_ID)
        assert reason == "frame_unchanged"
        assert _confirmation(state()) == ("red", "unchanged_next_frame", None, "red")
        # 길이 열린 사진을 신고 차량으로 요청하면, 그 차량의 기준인 예전 초록 사진과 같아 결과를 재사용한다.
        # 바로 앞 프레임은 빨강이므로 '그대로'가 아니다. 한 장으로 초록으로 돌아온다(리뷰 2번).
        last, reason = frame(reopened)
        assert reason == "frame_unchanged"
        found = state()
        assert _confirmation(found) == ("green", "improved", None, "green")
        assert found["confirmed_photo_id"] == last and found["frame_count"] == 5
