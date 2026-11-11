"""두 GIS 화면의 같은 출동 조회·버전 경합. 합성 사진과 전용 PostgreSQL만 사용한다."""
from __future__ import annotations

import hashlib
import io
import json
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from firelane_api.analysis_runtime import WidthEstimate
from firelane_api.app import create_app
from firelane_api.auth import TokenRegistry
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore
from tests.test_api_photos import CAMERA_ID, METADATA, image_bytes
from tests.test_api_postgres import executor, pg, pg_database  # noqa: F401 — 전용 DB fixture

INCIDENT = "/api/v1/incidents/" + str(uuid4())
DEFINITION = {"origin": [126.9261, 35.147], "destination": [126.9262, 35.148], "origin_road": [126.9261, 35.1471],
              "vehicle_profile_id": "small", "scenario_id": None}


def headers(role="reviewer", key=None, dataset="real"):
    return {"Authorization": f"Bearer synthetic-{role}", "X-Dataset-Id": dataset,
            **({"Idempotency-Key": key} if key else {})}


def synthetic_width(data, width):
    from tests.test_api_photo_analysis import segment_photo

    with Image.open(io.BytesIO(data)) as image:
        w, h = image.size
    source = {"sha256":hashlib.sha256(data).hexdigest(), "width":w, "height":h}
    return WidthEstimate("estimated", width, 0.5, "synthetic", segment_photo.build_preview(source, [0] * (w*h), 0.01))


@pytest.fixture
def bottleneck_scene():
    """합성 차량의 마스크로 실제 폭 계산기를 실행해 사진별 병목 근거를 만든다."""
    import numpy as np

    from tests.test_api_photo_analysis import segment_photo

    background = np.random.default_rng(450).integers(65, 173, (96, 160, 3), dtype=np.uint8)
    frames, previews = [], {}
    for blocker_y, passing in [(32, False), (58, False), (58, True), (None, True), (None, False)]:
        pixels = background.copy()
        labels = np.full((96, 160), 2, dtype=np.uint8)
        labels[4:92, 16:144] = 0  # 건물 사이에 보이는 차도
        if blocker_y is not None:
            pixels[blocker_y:blocker_y+11, 16:110] = [40, 42, 68]
            labels[blocker_y:blocker_y+11, 16:110] = 13
        if passing:
            pixels[7:25, 114:157] = [187, 132, 70]  # 병목 밖을 지나는 차량
            labels[7:25, 114:157] = 13
        stream = io.BytesIO()
        Image.fromarray(pixels).save(stream, format="PNG")
        data = stream.getvalue()
        source = {"sha256": hashlib.sha256(data).hexdigest(), "width": 160, "height": 96}
        previews[data] = segment_photo.build_preview(source, labels.ravel().tolist(), 0.01)
        frames.append(data)

    def analyze(data, reference_width_m, **_kwargs):
        preview = previews[data]
        tool = Path(__file__).resolve().parents[1] / "tools" / "estimate_photo_width.mjs"
        payload = {"preview": preview, "reference_width_m": reference_width_m}
        record = json.loads(subprocess.run(["node", str(tool)], input=json.dumps(payload).encode(),
                                           stdout=subprocess.PIPE, check=True, timeout=20).stdout)
        assert record["status"] == "estimated", record["reason"]
        return WidthEstimate("estimated", record["width_m"], record["ratio"], record["reason"], preview, record)

    return frames, analyze


def registry():
    return TokenRegistry.from_config({"tokens": [
        {"token_id": role, "actor_id": "test-" + role, "role": role, "datasets": ["real", "simulation"],
         "token_sha256": hashlib.sha256(("synthetic-" + role).encode()).hexdigest(),
         "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat()}
        for role in ("reviewer", "operator", "viewer")
    ]})


def test_incident_permissions_and_body_validation_precede_storage():
    with TestClient(create_app(token_registry=registry())) as client:
        assert client.get(INCIDENT).status_code == 401
        assert client.put(INCIDENT, headers=headers("viewer", "create"), json=DEFINITION).status_code == 403
        assert client.post(INCIDENT + "/judgments", headers=headers("operator", "save"), json={}).status_code == 403
        assert client.put(INCIDENT, headers=headers(key="create"),
                          json={**DEFINITION, "origin": [35, 110]}).status_code == 422
        assert client.put(INCIDENT, headers=headers(key="create"),
                          json={**DEFINITION, "origin_complex_id": "has-no-apartment"}).status_code == 422


@pytest.fixture
def shared(pg):  # noqa: F811
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("INSERT INTO real.road_node(id) VALUES ('a'),('b')")
        admin.execute("INSERT INTO real.road_segment(id,from_node_id,to_node_id,length_m,direction) "
                      "VALUES ('road-photo-test','a','b',10,'both')")
        admin.execute("INSERT INTO real.vehicle_profile(id,name,width_basis,input_width_m) "
                      "VALUES ('small','synthetic','body',2.1),('large','synthetic','body',2.5)")
        admin.execute("INSERT INTO real.road_status(road_segment_id,vehicle_profile_id,observation_state) "
                      "VALUES ('road-photo-test','small','missing'),('road-photo-test','large','missing')")
    def connect():
        return psycopg.connect(pg.api_dsn)

    app = create_app(token_registry=registry(), read_executor=PostgresReadExecutor(connect),
                     idempotency_executor=executor(pg), object_storage=ObjectStorage(
                         store=MemoryObjectStore(), connection_factory=connect, max_bytes={"photo": 65536, "manifest": 65536},
                         privacy_verifier=lambda *_: True), photo_camera_ids=frozenset({CAMERA_ID}))
    with TestClient(app) as client:
        photo = client.post("/api/v1/photos", headers=headers(key="photo"), data={"metadata": json.dumps(METADATA)},
                            files={"file": ("synthetic.png", image_bytes(), "image/png")})
        assert photo.status_code == 201, photo.text
        yield client, {"photo_id": photo.json()["photo_id"], "photo_version": 1, "road_segment_id": "road-photo-test",
                       "vehicle_profile_id": "small", "decision": "passable", "reason": "사진 확인",
                       "observation_scope": "현재 사진의 입구", "observed_at": None, "expected_status_version": 0,
                       "based_on_analysis_result_id": None, "expected_judgment_id": None, "expected_version": 0,
                       "capture_request_id": None, "direction_id": None}


def test_shared_restore_update_revoke_and_other_incident_isolation(shared):
    client, body = shared
    made = client.put(INCIDENT, headers=headers("operator", "create"), json=DEFINITION)
    assert made.status_code == 200, made.text
    assert made.json()["origin_road"] == DEFINITION["origin_road"]
    other = "/api/v1/incidents/" + str(uuid4())
    assert client.put(other, headers=headers(key="second"), json=DEFINITION).status_code == 200
    changed = client.put(INCIDENT, headers=headers(key="other-definition"),
                         json={**DEFINITION, "destination": [127, 36]})
    assert changed.status_code == 409
    path = INCIDENT + "/judgments"
    first = client.post(path, headers=headers(key="save"), json=body)
    assert first.status_code == 201, first.text
    row = first.json()
    assert row["status"] == "active" and row["camera_id"] == CAMERA_ID and row["version"] == 1
    assert client.post(path, headers=headers(key="save"), json=body).json() == row
    assert client.get(INCIDENT, headers=headers("viewer")).json()["judgments"] == [row]
    assert client.get(other, headers=headers("viewer")).json()["judgments"] == []
    assert client.get(INCIDENT, headers=headers("viewer", dataset="simulation")).status_code == 404
    assert client.post(path, headers=headers(key="stale"), json=body).status_code == 409
    assert client.post(path, headers=headers(key="wrong-photo"), json={**body, "photo_version": 2,
                       "expected_judgment_id":row["judgment_id"], "expected_version":1}).status_code == 409
    assert client.post(path, headers=headers(key="other-registered-vehicle"),
                       json={**body, "vehicle_profile_id": "large"}).status_code == 422
    updated = client.post(path, headers=headers(key="replace"), json={**body, "decision": "impassable",
                          "expected_judgment_id": row["judgment_id"], "expected_version": row["version"]}).json()
    assert updated["version"] == 2 and updated["decision"] == "impassable"
    revoke = "/revocation"
    stale = client.post(path + "/" + row["judgment_id"] + revoke, headers=headers(key="stale-revoke"),
                        json={"expected_version": 2, "reason": "이전 판단"})
    assert stale.status_code == 409
    assert client.post(path + "/" + updated["judgment_id"] + "/recheck", headers=headers(key="bad-proof"),
                       json={"expected_version": 2, "candidate_request_id": "one",
                             "current_request_id": "two"}).status_code == 422
    revoked = client.post(path + "/" + updated["judgment_id"] + revoke, headers=headers(key="cancel"),
                          json={"expected_version": 2, "reason": "재확인"})
    assert revoked.status_code == 200 and revoked.json()["version"] == 3
    assert client.get(INCIDENT, headers=headers("viewer")).json()["judgments"][0]["status"] == "revoked"


def test_concurrent_decisions_cannot_silently_replace_a_newer_one(shared):
    client, body = shared
    client.put(INCIDENT, headers=headers(key="create"), json=DEFINITION).raise_for_status()
    def register(decision):
        return client.post(INCIDENT + "/judgments", headers=headers(key=decision), json={**body, "decision": decision})

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(register, ["passable", "impassable"]))
    assert sorted(response.status_code for response in responses) == [201, 409]
    [winner] = [response.json() for response in responses if response.status_code == 201]
    assert client.get(INCIDENT, headers=headers("viewer")).json()["judgments"] == [winner]


@pytest.mark.parametrize("first", ["analysis", "judgment"])
def test_analysis_admission_and_incident_judgment_share_photo_then_road_lock_order(
        pg, monkeypatch, first):  # noqa: F811
    """같은 사진의 분석 접수와 판단 저장은 어느 쪽이 사진을 먼저 잠가도 둘 다 끝난다."""
    from firelane_api import incident_judgments, photo_analysis_service
    from firelane_api.photo_analysis_service import PhotoAnalysisService
    from tests import test_api_capture_requests as capture
    from tests.test_api_scenarios import upload

    with capture.api(pg, public_demo=True) as client:
        scenario = upload(client, headers=capture.headers(), key="lock-order-scenario").json()["scenario_id"]
        incident_id = str(uuid4())
        path = "/api/v1/incidents/" + incident_id
        scope = capture.create_body(incident_id=incident_id, scenario_id=scenario)
        definition = {**DEFINITION, "scenario_id": scenario, "vehicle_profile_id": scope["vehicle_profile_id"],
                      "destination": [scope["destination"]["lon"], scope["destination"]["lat"]]}
        client.put(path, json=definition, headers=capture.headers(key="lock-order-incident")).raise_for_status()
        request_id = capture.create(client, **scope).json()["capture_request_id"]
        direction = capture.item(client_run_id=str(uuid4()))
        capture.put(client, request_id, capture.report(1, [direction])).raise_for_status()
        photo = capture.register_photo(client, scenario_id=scenario, captured_at=datetime.now(UTC).isoformat())
        completed = capture.analyze(client, photo["photo_id"], direction["client_run_id"])
        result = completed["result"]
        analysed = {**capture.analysed(photo, completed), "client_run_id": direction["client_run_id"]}
        capture.put(client, request_id, capture.report(2, [analysed], "completed")).raise_for_status()
        body = {"road_segment_id": capture.ROAD_ID, "vehicle_profile_id": scope["vehicle_profile_id"],
                "photo_id": photo["photo_id"], "photo_version": photo["version"],
                "expected_status_version": result["road_status_version"],
                "based_on_analysis_result_id": result["analysis_result_id"],
                "expected_judgment_id": None, "expected_version": 0, "decision": "passable",
                "reason": "합성 사진 확인", "observation_scope": "북향", "observed_at": None,
                "direction_id": direction["direction_id"], "capture_request_id": request_id}
        service = client.app.state.photo_analysis_service
        monkeypatch.setattr(service, "run_job", lambda *_args, **_kwargs: None)

        analysis_ready, judgment_ready = threading.Event(), threading.Event()
        if first == "analysis":
            original_retire = PhotoAnalysisService._retire_jobs
            original_photo = incident_judgments.get_photo

            def analysis_holds_photo(tx, *, job_id=None):
                if job_id is None:
                    analysis_ready.set()
                    assert judgment_ready.wait(10)
                return original_retire(tx, job_id=job_id)

            def judgment_before_photo(*args, **kwargs):
                if kwargs.get("lock"):
                    judgment_ready.set()
                    assert analysis_ready.wait(10)
                return original_photo(*args, **kwargs)

            monkeypatch.setattr(PhotoAnalysisService, "_retire_jobs", staticmethod(analysis_holds_photo))
            monkeypatch.setattr(incident_judgments, "get_photo", judgment_before_photo)
        else:
            original_photo = incident_judgments.get_photo
            original_scenario_lock = photo_analysis_service.lock_for_scenario_write

            def judgment_holds_photo(*args, **kwargs):
                row = original_photo(*args, **kwargs)
                if kwargs.get("lock"):
                    judgment_ready.set()
                    assert analysis_ready.wait(10)
                return row

            def analysis_before_photo(tx, scenario_id):
                result = original_scenario_lock(tx, scenario_id)
                analysis_ready.set()
                assert judgment_ready.wait(10)
                return result

            monkeypatch.setattr(incident_judgments, "get_photo", judgment_holds_photo)
            monkeypatch.setattr(photo_analysis_service, "lock_for_scenario_write", analysis_before_photo)

        def analyze():
            run_id = str(uuid4())
            return client.post("/api/v1/analysis-jobs", headers=capture.headers(capture.SCENE3D, key="lock-order-job"),
                               json={"client_run_id": run_id, "photo_id": photo["photo_id"],
                                     "config_id": capture.CONFIG_ID,
                                     "vehicle_profile_id": scope["vehicle_profile_id"]})

        def judge():
            return client.post(path + "/judgments", json=body,
                               headers={"X-Dataset-Id": "simulation", "Idempotency-Key": "lock-order-judgment"})

        actions = (analyze, judge) if first == "analysis" else (judge, analyze)
        first_ready = analysis_ready if first == "analysis" else judgment_ready
        with ThreadPoolExecutor(max_workers=2) as pool:
            first_call = pool.submit(actions[0])
            assert first_ready.wait(10)
            second_call = pool.submit(actions[1])
            responses = first_call.result(timeout=20), second_call.result(timeout=20)
        analysis, judgment = responses if first == "analysis" else responses[::-1]
        assert analysis.status_code == 202, analysis.text
        assert judgment.status_code == 201, judgment.text


def test_previous_review_rows_without_ai_details_return_null_without_overwriting_history(shared, pg):  # noqa: F811
    from psycopg.types.json import Jsonb

    client, body = shared
    client.put(INCIDENT, headers=headers(key="create"), json=DEFINITION).raise_for_status()
    saved = client.post(INCIDENT + "/judgments", headers=headers(key="save"), json=body).json()
    missing = ("review_analysis_result_id", "review_ai_color", "review_free_width_m")
    old_review = {key: value for key, value in saved.items() if key not in missing}
    old_review.update(status="needs_review", version=2)
    with psycopg.connect(pg.admin_dsn) as admin:
        admin.execute("""INSERT INTO real.incident_judgment
            (incident_id,road_segment_id,vehicle_profile_id,version,judgment_id,document)
            VALUES (%s,%s,%s,2,%s,%s)""",
            (INCIDENT.rsplit("/", 1)[-1], saved["road_segment_id"], saved["vehicle_profile_id"], saved["judgment_id"], Jsonb(old_review)))
    [found] = client.get(INCIDENT, headers=headers("viewer")).json()["judgments"]
    assert found == {**old_review, **dict.fromkeys(missing)}


@pytest.mark.parametrize(("status", "decision", "before", "color", "expected"), [
    ("active", "passable", True, "green", True),
    ("needs_review", "passable", True, "yellow", True),
    ("needs_review", "impassable", False, "green", True),
    ("revoked", "impassable", True, "yellow", False),
    ("revoked", "passable", True, None, None),
    ("revoked", "passable", True, "red", True),
    ("active", "passable", False, "yellow", False),
])
def test_reconfirmation_preserves_why_the_road_was_reopened_until_revoked(status, decision, before, color, expected):
    from firelane_api.incident_judgments import _was_blocked

    previous = {"status":status, "decision":decision, "was_blocked":before}
    assert _was_blocked(previous, color) is expected


@pytest.mark.parametrize("steps", [
    pytest.param([
        ("green", "unavailable", "green", False),
        ("red", "changed", "green", False),
        ("red", "changed", "green", False),
        ("red", "changed", "green", False),
        ("red", "unchanged", "red", False),
        ("green", "changed", "red", False),
        ("green", "changed", "green", False),
    ], id="moving-vehicles-then-stationary-obstruction"),
    pytest.param([
        ("red", "unavailable", None, True),
        ("red", "changed", None, True),
        ("red", "changed", None, True),
        ("red", "unavailable", None, True),
        ("red", "unchanged", "red", False),
    ], id="first-red-needs-an-unchanged-red-to-confirm"),
    pytest.param([
        ("red", "unavailable", None, True),
        ("green", "changed", None, True),
        (None, "unavailable", None, True),
        ("green", "changed", None, True),
        ("yellow", "changed", None, True),
        ("yellow", "unchanged", None, True),
        ("green", "changed", None, True),
        ("green", "changed", "green", False),
    ], id="first-red-needs-consecutive-green-to-open"),
    pytest.param([
        ("yellow", "unavailable", "yellow", False),
        ("red", "changed", "yellow", False),
        (None, "unavailable", "yellow", False),
        ("red", "unchanged", "yellow", False),
        ("red", "unchanged", "red", False),
        ("yellow", "changed", "red", False),
        ("yellow", "unchanged", "red", False),
        ("green", "changed", "red", False),
        ("red", "changed", "red", False),
        ("green", "changed", "red", False),
        ("green", "unchanged", "green", False),
    ], id="failed-evidence-breaks-adjacency-and-yellow-cannot-reopen"),
    pytest.param([
        (None, "unavailable", None, False),
        ("green", "unavailable", "green", False),
        ("yellow", "changed", "green", False),
        ("yellow", "unchanged", "yellow", False),
    ], id="first-valid-green-and-confirmed-caution"),
])
def test_incident_observations_require_consecutive_direction_evidence(steps):
    from firelane_api.incident_frames import advance

    confirmed, temporarily_excluded, previous = None, False, None
    for color, comparison, expected_color, expected_exclusion in steps:
        confirmed, temporarily_excluded = advance(confirmed, temporarily_excluded, previous, color, comparison)
        assert (confirmed, temporarily_excluded) == (expected_color, expected_exclusion)
        previous = color


def test_real_incident_observations_follow_capture_order_across_retries_and_directions(shared, pg, bottleneck_scene):  # noqa: F811
    from contracts.analysis_models import CONFIG_ID
    from contracts.navigation import TEAM_VEHICLE_WIDTHS_M
    from firelane_api.photo_analysis_service import PhotoAnalysisService

    client, template = shared
    vehicle, width = next(iter(TEAM_VEHICLE_WIDTHS_M.items()))
    road = template["road_segment_id"]
    with psycopg.connect(pg.admin_dsn) as db:
        db.execute("UPDATE real.road_segment SET reference_width_m=6.0 WHERE id=%s", (road,))
        db.execute("""INSERT INTO real.vehicle_profile(id,name,input_width_m,width_basis)
            VALUES (%s,'team',%s,'body')""", (vehicle, width))
        db.execute("""INSERT INTO real.road_status(road_segment_id,vehicle_profile_id,observation_state)
            VALUES (%s,%s,'missing')""", (road, vehicle))
    green, red, unknown = image_bytes(color="green"), image_bytes(color="red"), image_bytes(color="blue")
    scene_frames, measure_scene = bottleneck_scene
    recovered = False
    def analyze(data, ref_width, **kwargs):
        if data in scene_frames:
            return measure_scene(data, ref_width, **kwargs)
        if data == unknown and not recovered:
            return WidthEstimate("unavailable", None, None, "합성 관측 실패", None)
        return synthetic_width(data, 4.5 if data == green else 1.8)
    service = PhotoAnalysisService(lambda: psycopg.connect(pg.api_dsn), client.app.state.object_storage,
        analyzer=analyze,
        comparer=lambda a, b: {"action": "reuse", "code": "identical"} if a == b else {"action": "measure", "code": "changed"})
    client.app.state.photo_analysis_service = service
    incident_id = INCIDENT.rsplit("/", 1)[1]
    definition = {**DEFINITION, "vehicle_profile_id": vehicle}
    client.put(INCIDENT, headers=headers(key="create-incident"), json=definition).raise_for_status()
    other = "/api/v1/incidents/" + str(uuid4())
    client.put(other, headers=headers(key="other-incident"), json=definition).raise_for_status()
    start = datetime.now(UTC) - timedelta(hours=1)

    def submit(photo_id, direction, status):
        key = str(uuid4())
        body = {"client_run_id": key, "photo_id": photo_id, "config_id": CONFIG_ID,
                "vehicle_profile_id": vehicle, "incident_id": incident_id, "direction_id": direction}
        accepted = client.post("/api/v1/analysis-jobs", headers=headers(key=key), json=body)
        accepted.raise_for_status()
        assert client.post("/api/v1/analysis-jobs", headers=headers(key=key), json=body).json() == accepted.json()
        job = client.get(accepted.json()["status_path"], headers=headers()).json()
        assert job["status"] == status, job
        return client.get(INCIDENT, headers=headers()).json()

    def frame(seconds, contents, direction, status="succeeded"):
        metadata = {**METADATA, "captured_at": (start + timedelta(seconds=seconds)).isoformat(), "captured_date": None}
        photo = client.post("/api/v1/photos", headers=headers(key=str(uuid4())), data={"metadata": json.dumps(metadata)},
                            files={"file": ("nature.png", contents, "image/png")})
        photo.raise_for_status()
        return submit(photo.json()["photo_id"], direction, status)

    def mark_passable(snapshot, evidence):
        [state] = client.get("/api/v1/roads/status", headers=headers(), params={
            "vehicle_profile_id": vehicle, "road_segment_id": road}).json()["items"]
        previous = next(iter(snapshot["judgments"]), {})
        manual = {**template, "vehicle_profile_id": vehicle, "photo_id": evidence["photo_id"],
                  "direction_id": evidence["direction_id"], "based_on_analysis_result_id": evidence["analysis_result_id"],
                  "expected_status_version": state["version"], "expected_version": previous.get("version", 0),
                  "expected_judgment_id": previous.get("judgment_id")}
        client.post(INCIDENT + "/judgments", headers=headers(key=str(uuid4())), json=manual).raise_for_status()

    no_color = frame(0, unknown, "north", "failed")
    assert not no_color["confirmed_roads"]
    assert no_color["direction_observations"][0]["analysis_result_id"] is None
    first = frame(1, green, "north")
    assert first["confirmed_roads"] == [{"road_segment_id": road, "color": "green"}]
    [evidence] = first["direction_observations"]
    mark_passable(first, evidence)
    pending = frame(3, red, "north")
    assert pending["direction_observations"][0]["ai_color"] == "red"
    assert pending["confirmed_roads"] == first["confirmed_roads"]
    assert pending["pending_blocked_road_ids"] == []
    assert pending["judgments"][0]["status"] == "active"
    # 늦게 접수된 2번째 사진은 첫 빨강이다. 3번째 사진에서야 막힘을 확정한다.
    blocked = frame(2, red, "north")
    assert blocked["direction_observations"] == pending["direction_observations"]
    assert blocked["confirmed_roads"] == [{"road_segment_id": road, "color": "red"}]
    assert blocked["judgments"][0]["status"] == "needs_review"
    second_direction = frame(4, green, "south")
    assert second_direction["confirmed_roads"] == blocked["confirmed_roads"]
    assert len(second_direction["direction_observations"]) == 2
    first_clear = frame(5, green, "north")
    assert first_clear["confirmed_roads"] == blocked["confirmed_roads"]
    clear_photo = next(d["photo_id"] for d in first_clear["direction_observations"] if d["direction_id"] == "north")
    assert submit(clear_photo, "north", "succeeded")["confirmed_roads"] == blocked["confirmed_roads"]
    assert frame(6, green, "north")["confirmed_roads"] == first["confirmed_roads"]
    failed = frame(7, unknown, "north", "failed")
    latest = next(d for d in failed["direction_observations"] if d["direction_id"] == "north")
    assert [latest[k] for k in ("ai_color", "analysis_result_id", "free_width_m")] == [None] * 3
    assert failed["confirmed_roads"] == first["confirmed_roads"]
    recovered = True
    retry = submit(latest["photo_id"], "north", "succeeded")
    assert retry["confirmed_roads"] == first["confirmed_roads"]
    assert next(d for d in retry["direction_observations"] if d["direction_id"] == "north")["ai_color"] == "red"
    # 다른 곳에 나타난 차량은 확정하지 않고, 같은 자리에 남은 차는 주변 차량이 움직여도 확정한다.
    expected = [("red", "green", True), ("red", "green", True), ("red", "red", False),
                ("green", "red", False), ("green", "green", False)]
    for seconds, (contents, (observed, confirmed, exclude)) in enumerate(zip(scene_frames, expected, strict=True), 8):
        snapshot = frame(seconds, contents, "west")
        west = next(d for d in snapshot["direction_observations"] if d["direction_id"] == "west")
        assert west["ai_color"] == observed
        assert snapshot["confirmed_roads"] == [{"road_segment_id": road, "color": confirmed}]
        assert snapshot["pending_blocked_road_ids"] == ([road] if exclude else [])
        if seconds == 8:
            mark_passable(snapshot, west)
        else:
            # 병목만 그대로여도 경로 AI는 빨강을 확정한다. 관제자 재검토는 전체 장면 무변화가 필요하다.
            assert snapshot["judgments"][0]["status"] == "active"
    separate = client.get(other, headers=headers()).json()
    assert separate["direction_observations"] == separate["confirmed_roads"] == separate["pending_blocked_road_ids"] == []


def test_simulation_confirms_the_obstruction_at_the_previous_bottleneck(pg, bottleneck_scene, monkeypatch):  # noqa: F811
    from tests import test_api_capture_requests as capture

    frames, analyze = bottleneck_scene
    scope = capture.create_body(incident_id=str(uuid4()))
    path = "/api/v1/incidents/" + scope["incident_id"]
    definition = {**DEFINITION, "vehicle_profile_id": scope["vehicle_profile_id"], "scenario_id": scope["scenario_id"],
                  "destination": [scope["destination"]["lon"], scope["destination"]["lat"]]}
    with capture.api(pg, public_demo=True) as client:
        service = client.app.state.photo_analysis_service
        monkeypatch.setattr(service, "_analyzer", analyze)
        client.put(path, headers=capture.headers(key="incident"), json=definition).raise_for_status()
        # 최초 불가 / 다른 위치의 불가 / 같은 위치 + 다른 곳 움직임 / 통행폭 회복 두 장
        expected = [("red", None, True), ("red", None, True), ("red", "red", False),
                    ("green", "red", False), ("green", "green", False)]
        for index, (contents, (color, confirmed, exclude)) in enumerate(zip(frames, expected, strict=True)):
            rid = capture.create(client, key=f"round-{index}", **scope).json()["capture_request_id"]
            target = capture.item(client_run_id=str(uuid4()))
            capture.put(client, rid, capture.report(1, [target])).raise_for_status()
            photo = capture.register_photo(client, content=contents, scenario_id=scope["scenario_id"],
                                           captured_at=datetime.now(UTC).isoformat())
            job = capture.analyze(client, photo["photo_id"], target["client_run_id"])
            done = {**capture.analysed(photo, job), "client_run_id": target["client_run_id"]}
            capture.put(client, rid, capture.report(2, [done], "completed")).raise_for_status()
            snapshot = client.get(path, headers=capture.headers(capture.VIEWER)).json()
            [direction] = snapshot["direction_observations"]
            assert direction["ai_color"] == color
            assert snapshot["confirmed_roads"] == ([{"road_segment_id": capture.ROAD_ID, "color": confirmed}]
                                                   if confirmed else [])
            assert snapshot["pending_blocked_road_ids"] == ([capture.ROAD_ID] if exclude else [])


@pytest.mark.parametrize("first", ["delete", "judgment"])
def test_scenario_deletion_and_first_incident_judgment_preserve_evidence(pg, monkeypatch, first):  # noqa: F811
    from firelane_api import capture_requests, incident_judgments
    from tests import test_api_capture_requests as capture
    from tests.test_api_scenarios import upload
    from tests.test_api_scenarios_postgres import pause_once, run_both

    with capture.api(pg, public_demo=True) as client:
        saved = upload(client, headers=capture.headers(), key="scenario")
        saved.raise_for_status()
        scenario = saved.json()["scenario_id"]
        incident_id = str(uuid4())
        path = "/api/v1/incidents/" + incident_id
        scope = capture.create_body(incident_id=incident_id, scenario_id=scenario)
        definition = {**DEFINITION, "scenario_id": scenario, "vehicle_profile_id": scope["vehicle_profile_id"],
                      "destination": [scope["destination"]["lon"], scope["destination"]["lat"]]}
        client.put(path, json=definition, headers=capture.headers(key="incident")).raise_for_status()
        rid = capture.create(client, **scope).json()["capture_request_id"]
        direction = capture.item()
        capture.put(client, rid, capture.report(1, [direction])).raise_for_status()
        png = capture.image_bytes()
        photo = capture.register_photo(client, content=png, scenario_id=scenario, captured_at=datetime.now(UTC).isoformat())
        job = capture.analyze(client, photo["photo_id"], direction["client_run_id"])
        result = job["result"]
        capture.put(client, rid, capture.report(2, [capture.analysed(photo, job)], "completed")).raise_for_status()
        body = {"road_segment_id": capture.ROAD_ID, "vehicle_profile_id": scope["vehicle_profile_id"],
                "photo_id": photo["photo_id"], "photo_version": photo["version"], "expected_status_version": result["road_status_version"],
                "based_on_analysis_result_id": result["analysis_result_id"], "expected_judgment_id": None, "expected_version": 0,
                "decision": "passable", "reason": "합성 사진 확인", "observation_scope": "북향", "observed_at": None,
                "direction_id": direction["direction_id"], "capture_request_id": rid}

        def delete(key="delete"):
            return client.delete(f"/api/v1/scenarios/{scenario}", headers=capture.headers(key=key))

        def judge():
            return client.post(path + "/judgments", json=body,
                               headers={"X-Dataset-Id": "simulation", "Idempotency-Key": "decision"})

        # 각 요청이 공유·배타 시나리오 잠금을 얻은 다음 정지시켜 상대 요청이 실제 잠금에서 기다리게 한다.
        entered, waited = threading.Event(), []
        if first == "delete":
            monkeypatch.setattr(capture_requests, "count_active_for_scenario", pause_once(
                capture_requests.count_active_for_scenario, entered, waited, pg))
            deleting, judging = run_both(first, delete, judge, entered)
        else:
            monkeypatch.setattr(incident_judgments, "_latest", pause_once(incident_judgments._latest, entered, waited, pg))
            judging, deleting = run_both(first, judge, delete, entered)
        removed, decision = deleting.result(timeout=30), judging.result(timeout=30)
        assert waited == [True]
        if first == "delete":
            assert removed.status_code == 200, removed.text
            assert (decision.status_code, decision.json()["error"]["code"]) == (404, "not_found")
            snapshot = client.get(path, headers=capture.headers(capture.VIEWER)).json()
            assert snapshot["incident_id"] == incident_id and snapshot["judgments"] == []
            another = client.put("/api/v1/incidents/" + str(uuid4()), json=definition, headers=capture.headers(key="new"))
            assert (another.status_code, another.json()["error"]["code"]) == (404, "not_found")
        else:
            assert decision.status_code == 201, decision.text
            assert (removed.status_code, removed.json()["error"]["code"]) == (409, "policy_unresolved")
            record = decision.json()
            revoked = client.post(path + "/judgments/" + record["judgment_id"] + "/revocation",
                                  json={"expected_version": record["version"], "reason": "판단 철회"},
                                  headers={"X-Dataset-Id": "simulation", "Idempotency-Key": "revoke"})
            revoked.raise_for_status()
            refused = delete("delete-after-revocation")
            assert (refused.status_code, refused.json()["error"]["fields"]) == (409, {"incident_judgments": 1})
            [history] = client.get(path, headers=capture.headers(capture.VIEWER)).json()["judgments"]
            assert history["status"] == "revoked" and history["based_on_analysis_result_id"] == result["analysis_result_id"]
            evidence = client.get(f"/api/v1/photos/{photo['photo_id']}/content", params={"version": photo["version"]},
                                  headers=capture.headers(capture.VIEWER))
            assert evidence.status_code == 200 and evidence.content == png
            assert client.get(f"/api/v1/analysis-jobs/{job['job_id']}", headers=capture.headers(capture.VIEWER)).json()["result"] == result


@pytest.mark.parametrize("publication", ["previously_published", "superseded_input", "status_version_changed"])
def test_selects_exact_evidence_of_one_of_two_directions_in_the_latest_incident_round(pg, publication, monkeypatch):  # noqa: F811
    from tests import test_api_capture_requests as capture

    incident_id = str(uuid4())
    path = "/api/v1/incidents/" + incident_id
    scope = capture.create_body(incident_id=incident_id)
    definition = {"origin": [126.925, 35.149], "destination": list(capture.DESTINATION.values()),
                  "vehicle_profile_id": scope["vehicle_profile_id"], "scenario_id": scope["scenario_id"]}
    public_headers = {"X-Dataset-Id": "simulation", "Idempotency-Key": "review-direction"}
    with capture.api(pg, public_demo=True, measured_width=2.2) as client:
        # 다른 두 방향의 사진에 다른 합성 폭을 부여한다. 북쪽은 빨강이고 나중에 게시하는 남쪽은 초록이다.
        images = {"north": image_bytes(color="red"), "south": image_bytes(color="blue")}
        analyzer = client.app.state.photo_analysis_service
        monkeypatch.setattr(analyzer, "_analyzer", lambda data,*_,**__:synthetic_width(data, 2.2 if data == images["north"] else 4.2))
        monkeypatch.setattr(analyzer, "_comparer", lambda *_: {"action":"measure", "code":"changed"})
        client.put(path, headers=capture.headers(key="create-incident"), json=definition).raise_for_status()
        rid = capture.create(client, **scope).json()["capture_request_id"]
        directions = [capture.item(name, client_run_id=str(uuid4())) for name in ("north", "south")]
        capture.put(client, rid, capture.report(1, directions)).raise_for_status()
        done = []
        for direction, name in zip(directions, ("north", "south"), strict=True):
            photo = capture.register_photo(client, content=images[name], scenario_id=scope["scenario_id"],
                                           captured_at=datetime.now(UTC).isoformat())
            job = capture.analyze(client, photo["photo_id"], direction["client_run_id"])
            assert job["result"]["color"] == ("red" if name == "north" else "green")
            done.append({**capture.analysed(photo, job, name), "client_run_id":direction["client_run_id"]})
        if publication != "previously_published":
            # 두 분석 실행의 완료 순서에 따라 저장되는 서로 다른 서버 이력 상태를 만든다.
            with psycopg.connect(pg.admin_dsn) as admin:
                admin.execute("""UPDATE simulation.analysis_result SET publication_status='history_only',
                    publication_reason_code=%s, road_status_version=NULL WHERE id=%s""",
                    (publication, done[0]["analysis_result_id"]))
        capture.put(client, rid, capture.report(2, done, "completed")).raise_for_status()
        snapshot = client.get(path, headers=capture.headers(capture.VIEWER)).json()
        expected_colors = {None, "green"} if publication == "status_version_changed" else {"red", "green"}
        assert {entry["ai_color"] for entry in snapshot["direction_observations"]} == expected_colors
        # 북향 첫 빨강은 도로를 임시 제외하지만, 남향에서 확정한 초록은 그대로 기록한다.
        assert snapshot["confirmed_roads"] == [{"road_segment_id": capture.ROAD_ID, "color": "green"}]
        assert snapshot["pending_blocked_road_ids"] == ([capture.ROAD_ID] if "red" in expected_colors else [])
        # 출동·방향·근거가 남은 구버전 회차를 새 배포에서 같은 첫 기준으로 복원한다.
        import runpy
        from pathlib import Path

        import sqlalchemy as sa
        from alembic.migration import MigrationContext
        from alembic.operations import Operations

        script = Path(__file__).resolve().parents[1] / "migrations/versions/62d54a7c83bf_add_incident_frame.py"
        engine = sa.create_engine("postgresql+psycopg://", creator=lambda: psycopg.connect(pg.admin_dsn))
        try:
            with engine.begin() as connection:
                connection.execute(sa.text("DELETE FROM simulation.incident_frame WHERE incident_id=:id"), {"id": incident_id})
                with Operations.context(MigrationContext.configure(connection)):
                    runpy.run_path(str(script))["restore_simulation_frames"]()
        finally:
            engine.dispose()
        assert client.get(path, headers=capture.headers(capture.VIEWER)).json() == snapshot
        query = {"vehicle_profile_id": scope["vehicle_profile_id"], "road_segment_id": capture.ROAD_ID}
        [status] = client.get("/api/v1/roads/status", headers=capture.headers(), params=query).json()["items"]
        assert status["analysis_result_id"] == done[1]["analysis_result_id"] and status["ai_color"] == "green"
        first = done[0]
        body = {**query, "photo_id": first["photo_id"], "photo_version": 1, "expected_status_version":status["version"],
                "based_on_analysis_result_id":first["analysis_result_id"], "decision":"passable", "reason":"진입 확인",
                "observation_scope":"북쪽 사진", "observed_at":None, "expected_judgment_id":None, "expected_version":0,
                "capture_request_id":rid, "direction_id":first["direction_id"]}
        wrong_direction = client.post(path + "/judgments", headers={**public_headers, "Idempotency-Key":"wrong-direction"},
                                     json={**body, "based_on_analysis_result_id":done[1]["analysis_result_id"]})
        assert wrong_direction.status_code == 409
        response = client.post(path + "/judgments", headers=public_headers, json=body)
        if publication == "status_version_changed":
            assert response.status_code == 409
            return
        assert response.status_code == 201, response.text
        previous = response.json()
        assert previous["was_blocked"] is True and previous["based_on_analysis_result_id"] == first["analysis_result_id"]
        if publication == "previously_published":
            south = done[1]
            green = {**body, "photo_id":south["photo_id"], "direction_id":south["direction_id"],
                     "based_on_analysis_result_id":south["analysis_result_id"], "reason":"반대편에서 입구 재확인"}
            def confirm_green(prior, key):
                confirmed = client.post(path + "/judgments", headers={**public_headers, "Idempotency-Key":key},
                                        json={**green, "expected_judgment_id":prior["judgment_id"], "expected_version":prior["version"]})
                assert confirmed.status_code == 201, confirmed.text
                return confirmed.json()
            previous = confirm_green(previous, "reaffirm-green")
            assert previous["was_blocked"] is True
            cancelled = client.post(path + "/judgments/" + previous["judgment_id"] + "/revocation",
                                    headers={**public_headers, "Idempotency-Key":"clear-reopened"},
                                    json={"reason":"판단 초기화", "expected_version":previous["version"]})
            cancelled.raise_for_status()
            previous = confirm_green(cancelled.json(), "new-green")
            assert previous["was_blocked"] is False
            assert client.get(path, headers=capture.headers(capture.VIEWER)).json()["judgments"] == [previous]
        replacement = {**body, "expected_judgment_id":previous["judgment_id"], "expected_version":previous["version"]}
        # 다른 작업이 같은 도로·차량의 최신 입력이 되면 기존 회차의 먼저 완료된 근거는 다시 쓸 수 없다.
        outside = capture.register_photo(client, content=image_bytes(color="yellow"), scenario_id=scope["scenario_id"])
        latest_job = capture.analyze(client, outside["photo_id"], str(uuid4()))
        replacement["expected_status_version"] = latest_job["result"]["road_status_version"]
        external = client.post(path + "/judgments", headers={**public_headers, "Idempotency-Key":"outside-round"},
                               json=replacement)
        assert external.status_code == 409
        capture.create(client, key="next-round", **scope).raise_for_status()
        old = client.post(path + "/judgments", headers={**public_headers, "Idempotency-Key":"stale-direction"},
                          json=replacement)
        assert old.status_code == 422


@pytest.mark.parametrize(("source_direction", "difference", "publication", "expected"), [
    (None, "identical", "published", 201),
    ("north", "noise", "superseded_input", 201),
    ("south", "identical", "published", 409),
    ("north", "changed", "published", 409),
    (None, "noise", "published", 409),
])
def test_reused_direction_proves_its_analysis_photo_before_overriding_latest_color(
        pg, monkeypatch, source_direction, difference, publication, expected):  # noqa: F811
    import numpy as np

    from tests import test_api_capture_requests as c

    def png(pixels):
        stream = io.BytesIO()
        Image.fromarray(pixels).save(stream, "PNG")
        return stream.getvalue()

    pixels = np.random.default_rng(31).integers(60, 175, (84, 156, 3), dtype=np.uint8)
    original = png(pixels)
    if difference == "noise":
        pixels[5, 5, 0] ^= 1
    elif difference == "changed":
        pixels[27:48, 40:80] = [38, 45, 63]
    actual = png(pixels)
    incident_id = str(uuid4())
    scope = c.create_body(incident_id=incident_id)
    path = "/api/v1/incidents/" + incident_id
    with c.api(pg, public_demo=True) as client:
        analyzer = client.app.state.photo_analysis_service
        monkeypatch.setattr(analyzer, "_analyzer", lambda data,*_,**__:synthetic_width(data, 2.2 if data == original else 4.2))
        monkeypatch.setattr(analyzer, "_comparer", lambda *_: {"action":"measure", "code":"changed"})
        source_run = str(uuid4())
        if source_direction is not None:
            old = c.create(client, key="old-round", scenario_id=scope["scenario_id"]).json()["capture_request_id"]
            original_item = c.item(source_direction, client_run_id=source_run)
            c.put(client, old, c.report(1, [original_item])).raise_for_status()
        source = c.register_photo(client, content=original, scenario_id=scope["scenario_id"], captured_at=datetime.now(UTC).isoformat())
        source_job = c.analyze(client, source["photo_id"], source_run)
        if source_direction is not None:
            source_item = {**c.analysed(source, source_job, source_direction), "client_run_id":source_run}
            c.put(client, old, c.report(2, [source_item], "completed")).raise_for_status()
        definition = {**DEFINITION, "vehicle_profile_id":scope["vehicle_profile_id"], "scenario_id":scope["scenario_id"],
                      "destination":[scope["destination"]["lon"], scope["destination"]["lat"]]}
        client.put(path, headers=c.headers(key="create"), json=definition).raise_for_status()
        rid = c.create(client, key="new-round", **scope).json()["capture_request_id"]
        north, south = [c.item(direction, client_run_id=str(uuid4())) for direction in ("north", "south")]
        c.put(client, rid, c.report(1, [north, south])).raise_for_status()
        current = c.register_photo(client, content=actual, scenario_id=scope["scenario_id"], captured_at=datetime.now(UTC).isoformat())
        other = c.register_photo(client, content=image_bytes(color="blue"), scenario_id=scope["scenario_id"], captured_at=datetime.now(UTC).isoformat())
        other_job = c.analyze(client, other["photo_id"], south["client_run_id"])
        assert source_job["result"]["color"] == "red" and other_job["result"]["color"] == "green"
        if publication != "published":
            with psycopg.connect(pg.admin_dsn) as admin:
                admin.execute("""UPDATE simulation.analysis_result SET publication_status='history_only',
                    publication_reason_code=%s, road_status_version=NULL WHERE id=%s""", (publication, source_job["result"]["analysis_result_id"]))
        reused = c.photographed(current, analysis_status="reused", analysis_photo_id=source["photo_id"], job_id=source_job["job_id"],
                                analysis_result_id=source_job["result"]["analysis_result_id"], client_run_id=north["client_run_id"])
        done = {**c.analysed(other, other_job, "south"), "client_run_id":south["client_run_id"]}
        c.put(client, rid, c.report(2, [reused, done], "completed")).raise_for_status()
        body = {"photo_id":current["photo_id"], "photo_version":1, "road_segment_id":c.ROAD_ID, "vehicle_profile_id":scope["vehicle_profile_id"],
                "expected_status_version":other_job["result"]["road_status_version"], "based_on_analysis_result_id":reused["analysis_result_id"],
                "expected_judgment_id":None, "expected_version":0, "decision":"passable", "reason":"현재 사진 확인", "observation_scope":"북쪽",
                "observed_at":None, "direction_id":north["direction_id"], "capture_request_id":rid}
        response = client.post(path + "/judgments", headers={"X-Dataset-Id":"simulation", "Idempotency-Key":"review-reuse"}, json=body)
        assert response.status_code == expected, response.text
        if expected == 201:
            assert response.json()["was_blocked"] is True
            assert (response.json()["photo_id"], response.json()["based_on_analysis_result_id"]) == (current["photo_id"], reused["analysis_result_id"])
        else:
            assert client.get(path, headers=c.headers(c.VIEWER)).json()["judgments"] == []
