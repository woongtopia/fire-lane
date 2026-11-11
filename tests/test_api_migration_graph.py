"""갈라진 DB 이력이 실제 Alembic 실행으로 자료를 보존하며 한 head에 도달하는지 검사한다.

PostgreSQL 검사는 기존 API 검사와 같은 별도 firelane_api_test_* DB만 사용한다.
운영 migrations/env.py의 접속 설정·운영 DB에는 접근하지 않는다.
"""
from __future__ import annotations

import os
import re
import warnings
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg
import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from psycopg import sql

from firelane.db_config import ADMIN_ROLE, API_ROLE, READONLY_ROLE

ROOT = Path(__file__).resolve().parents[1]
SCHEMAS = ("real", "simulation", "firelane_meta")
ANALYSIS = "e5f6a7b8c9d0"
SCENARIO = "f6a7b8c9d0e1"
MERGE = "a7b8c9d0e1f2"
SEGMENTATION = "7c2d91e4a6b8"
CAPTURE = "bf8dfba43a6e"
MEASUREMENT = "209d16c24e17"
DACUP = "b250c46c0794"
B2 = "c361d57d1805"
INCIDENT = "91d4e68c0a2f"
JUDGMENT = "fa99c51b9ed0"
VIRTUAL = "d2e3f4a5b6c7"
INCIDENT_SCENARIO_MERGE = "8f31c74b6ea2"
CAPTURE_ROADS = "e7c41a9d3b52"
INCIDENT_FRAMES = "62d54a7c83bf"
PREVIEW = {"schema": "firelane.segmentation-preview.v1", "synthetic": "saved-preview"}
BRANCH_TABLES = {ANALYSIS: "analysis_job_vehicle", SCENARIO: "scenario"}
SNAPSHOT_TABLES = {
    ANALYSIS: ("photo", "analysis_job", "analysis_job_vehicle", "analysis_result"),
    SCENARIO: ("storage_object", "scenario"),
}


def scripts():
    return ScriptDirectory(str(ROOT / "migrations"))


def test_migration_history_has_one_head_without_rewriting_published_branches():
    # 중복 revision은 Alembic의 경고로 끝날 수 있으므로 실패로 올린다.
    # 파일별 upgrade() 직접 실행으로는 검사할 수 없는 실제 이력 그래프다.
    with warnings.catch_warnings():
        warnings.simplefilter("error", UserWarning)
        history = scripts()
        assert history.get_heads() == [INCIDENT_FRAMES]
        revisions = list(history.walk_revisions())
    assert len({item.revision for item in revisions}) == len(revisions)
    assert set(history.get_revision(MERGE).down_revision) == {ANALYSIS, SCENARIO}
    for branch in (ANALYSIS, SCENARIO):
        assert history.get_revision(branch).down_revision == "d4e5f6a7b8c9"
    assert history.get_revision(SEGMENTATION).down_revision == MERGE
    assert history.get_revision(CAPTURE).down_revision == SEGMENTATION
    assert history.get_revision(MEASUREMENT).down_revision == CAPTURE
    assert history.get_revision(DACUP).down_revision == MEASUREMENT
    assert history.get_revision(B2).down_revision == DACUP
    assert history.get_revision(INCIDENT).down_revision == B2
    assert history.get_revision(JUDGMENT).down_revision == B2
    assert history.get_revision(VIRTUAL).down_revision == JUDGMENT
    assert set(history.get_revision(INCIDENT_SCENARIO_MERGE).down_revision) == {INCIDENT, VIRTUAL}
    assert history.get_revision(CAPTURE_ROADS).down_revision == INCIDENT_SCENARIO_MERGE
    assert history.get_revision(INCIDENT_FRAMES).down_revision == CAPTURE_ROADS


@pytest.mark.parametrize("current", [ANALYSIS, SCENARIO, MERGE])
def test_upgrade_plan_reaches_capture_after_segmentation_and_merge(current):
    history = scripts()
    planned = [step.revision.revision for step in history._upgrade_revs(B2, (current,))]
    assert planned[-5:] == [SEGMENTATION, CAPTURE, MEASUREMENT, DACUP, B2]
    if current != MERGE:
        assert planned.index(MERGE) < planned.index(SEGMENTATION)


@pytest.mark.parametrize(("current", "remaining"), [
    ((INCIDENT,), [JUDGMENT, VIRTUAL, INCIDENT_SCENARIO_MERGE, CAPTURE_ROADS]),
    ((VIRTUAL,), [INCIDENT, INCIDENT_SCENARIO_MERGE, CAPTURE_ROADS]),
    ((INCIDENT, VIRTUAL), [INCIDENT_SCENARIO_MERGE, CAPTURE_ROADS]),
    ((INCIDENT_SCENARIO_MERGE,), [CAPTURE_ROADS]),
])
def test_merge_applies_only_missing_branch(current, remaining):
    planned = scripts()._upgrade_revs("head", current)
    assert [step.revision.revision for step in planned] == [*remaining, INCIDENT_FRAMES]


@pytest.fixture
def migration_database():
    names = ("FIRELANE_API_TEST_ADMIN_DSN", "FIRELANE_API_TEST_API_DSN",
             "FIRELANE_API_TEST_READONLY_DSN")
    dsns = [os.environ.get(name) for name in names]
    if not any(dsns):
        pytest.skip("별도 PostgreSQL 시험 DB DSN 미설정: migration DB 검사 미실행")
    if not all(dsns):
        pytest.fail("FIRELANE_API_TEST_ADMIN_DSN / API_DSN / READONLY_DSN을 모두 설정해야 합니다.")
    with psycopg.connect(dsns[0], autocommit=True) as admin:
        location = admin.execute(
            "SELECT current_database(), inet_server_addr(), inet_server_port()"
        ).fetchone()
        assert re.fullmatch(r"firelane_api_test_[a-z0-9_]+", location[0]), "전용 시험 DB만 허용합니다."
        assert admin.execute("SELECT current_user").fetchone() == (ADMIN_ROLE,)
        assert admin.execute("SHOW server_version_num").fetchone()[0].startswith("18")
        for role, dsn in zip((API_ROLE, READONLY_ROLE), dsns[1:], strict=True):
            with psycopg.connect(dsn) as runtime:
                assert runtime.execute(
                    "SELECT current_database(), inet_server_addr(), inet_server_port()"
                ).fetchone() == location
                assert runtime.execute("SELECT current_user").fetchone() == (role,)
        assert not admin.execute(
            "SELECT nspname FROM pg_namespace WHERE nspname = ANY(%s)", (list(SCHEMAS),)
        ).fetchall(), "시험 DB에도 기존 스키마가 있으면 덮어쓰지 않습니다."
        created = []
        engine = sa.create_engine("postgresql+psycopg://", creator=lambda: psycopg.connect(dsns[0]))
        try:
            for schema in SCHEMAS:
                admin.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
                created.append(schema)
            yield engine
        finally:
            engine.dispose()
            for schema in reversed(created):
                admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


def upgrade(engine, target):
    """Alembic의 계획·버전 행 갱신과 실제 migration 함수를 함께 실행한다."""
    history = scripts()
    with engine.begin() as connection:
        context = MigrationContext.configure(connection, opts={
            "version_table_schema": "firelane_meta",
            "fn": lambda current, _: history._upgrade_revs(target, current),
        })
        with Operations.context(context), context.begin_transaction():
            context.run_migrations()


def insert(connection, schema, table, **values):
    target = sa.Table(table, sa.MetaData(), schema=schema, autoload_with=connection)
    connection.execute(target.insert().values(**values))


def seed_analysis(connection, schema):
    now = datetime.now(UTC)
    for node in ("from", "to"):
        insert(connection, schema, "road_node", id=node)
    insert(connection, schema, "road_segment", id="road", from_node_id="from", to_node_id="to",
           length_m=10, direction="both")
    insert(connection, schema, "vehicle_profile", id="vehicle", name="합성 검사 차량",
           input_width_m=2.5, width_basis="body")
    insert(connection, schema, "photo", id="photo", version=1, road_segment_id="road",
           source_kind="field_photo", label="보존할 합성 사진", received_at=now, updated_at=now,
           created_by="test", updated_by="test", object_key=f"{schema}/photo/{'a' * 32}",
           media_type="image/png", size_bytes=10, sha256="a" * 64, image_width=1, image_height=1,
           image_orientation=1, masking_status="not_required", privacy_review_ref="synthetic",
           storage_status="available", retention_until=now + timedelta(days=1))
    insert(connection, schema, "analysis_job", id="job", client_run_id="run", requested_by="test",
           photo_id="photo", road_segment_id="road", config_id="cfg-segformer-b0-corridor-v1",
           vehicle_profile_id="vehicle", input_sequence=7, publish_base_version=3, status="queued")
    insert(connection, schema, "analysis_job_vehicle", analysis_job_id="job",
           vehicle_profile_id="vehicle", input_sequence=7, publish_base_version=3)
    columns = {column["name"] for column in sa.inspect(connection).get_columns("analysis_result", schema=schema)}
    preview = {"segmentation_preview": PREVIEW} if "segmentation_preview" in columns else {}
    insert(connection, schema, "analysis_result", id="result", analysis_job_id="job", photo_id="photo",
           config_id="cfg-segformer-b0-corridor-v1", vehicle_profile_id="vehicle", status="failed",
           publication_status="history_only", passage_deduction_state="unresolved",
           vehicle_width_state="unresolved", reason_code="synthetic_failure", finished_at=now, **preview)


def seed_scenario(connection, schema):
    now = datetime.now(UTC)
    key = f"{schema}/photo/{'b' * 32}"
    insert(connection, schema, "storage_object", object_key=key, object_kind="photo",
           media_type="image/png", size_bytes=10, sha256="b" * 64, state="linked",
           created_by="test", request_id="scenario-request", created_at=now, updated_at=now)
    insert(connection, schema, "scenario", id="saved-scene", created_at=now, created_by="test",
           scene_fingerprint="c" * 64, document={"saved": "보존할 장면", "placements": [{"id": "car"}]},
           object_count=1, virtual_camera_count=0, period="night", weather="rain", object_key=key,
           media_type="image/png", size_bytes=10, sha256="b" * 64, storage_status="available")


def seed(engine, branches):
    with engine.begin() as connection:
        for schema in ("real", "simulation"):
            if ANALYSIS in branches:
                seed_analysis(connection, schema)
            if SCENARIO in branches:
                seed_scenario(connection, schema)


def snapshot(engine, branches):
    with engine.connect() as connection:
        return {
            (schema, table): connection.exec_driver_sql(
                f"SELECT to_jsonb(t) - 'segmentation_preview' - 'measurement_evidence' - 'obstacle_mask' "
                f"- 'incident_id' - 'direction_id' FROM {schema}.{table} AS t"
            ).all()
            for schema in ("real", "simulation") for branch in branches for table in SNAPSHOT_TABLES[branch]
        }


def assert_permissions_and_constraints(engine):
    with engine.connect() as connection:
        for schema in ("real", "simulation"):
            for table in (*BRANCH_TABLES.values(), "incident", "incident_judgment", "incident_frame"):
                # 시나리오와 분석 이력은 simulation에서만 연쇄 삭제할 수 있다.
                # 신고와 관제 판단 이력에는 삭제를 허용하지 않는다.
                can_delete = schema == "simulation" and table in BRANCH_TABLES.values()
                for role, expected in ((API_ROLE, (True, True, False, can_delete)),
                                       (READONLY_ROLE, (True, False, False, False))):
                    privileges = tuple(connection.execute(sa.text(
                        "SELECT has_table_privilege(:role, :table, :operation)"
                    ), {"role": role, "table": f"{schema}.{table}", "operation": operation}).scalar_one()
                        for operation in ("SELECT", "INSERT", "UPDATE", "DELETE"))
                    assert privileges == expected, (schema, table, role)
            assert connection.execute(sa.text(
                "SELECT has_sequence_privilege(:role, :sequence, 'USAGE')"
            ), {"role": API_ROLE, "sequence": f"{schema}.scenario_ordinal_seq"}).scalar_one()
            constraints = sa.inspect(connection).get_unique_constraints("analysis_result", schema=schema)
            assert any(set(item["column_names"]) == {"analysis_job_id", "vehicle_profile_id"}
                       for item in constraints)
            assert not any(item["column_names"] == ["analysis_job_id"] for item in constraints)


@pytest.mark.parametrize("initial", [(), (ANALYSIS,), (SCENARIO,), (ANALYSIS, SCENARIO),
                                      (MERGE,), (SEGMENTATION,)],
                         ids=["fresh", "analysis-only", "scenario-only", "both-heads", "merged", "segmentation"])
def test_upgrade_to_one_head_preserves_both_branches_and_runtime_permissions(migration_database, initial):
    engine = migration_database
    for revision in initial:
        upgrade(engine, revision)
    branches = set(BRANCH_TABLES) if any(rev in (MERGE, SEGMENTATION) for rev in initial) else set(initial)
    seed(engine, branches)
    before = snapshot(engine, branches)
    if initial:
        with engine.connect() as connection:
            assert set(connection.exec_driver_sql(
                "SELECT version_num FROM firelane_meta.alembic_version"
            ).scalars()) == set(initial)

    upgrade(engine, "head")
    with engine.connect() as connection:
        assert connection.exec_driver_sql(
            "SELECT version_num FROM firelane_meta.alembic_version"
        ).scalars().all() == [INCIDENT_FRAMES]
        for schema in ("real", "simulation"):
            assert sa.inspect(connection).has_table("capture_request", schema=schema)
            assert "road_segment_ids" in {column["name"] for column in
                                          sa.inspect(connection).get_columns("capture_request", schema=schema)}
            assert sa.inspect(connection).has_table("manual_judgment", schema=schema)
            assert sa.inspect(connection).has_table("virtual_camera", schema=schema)
            assert sa.inspect(connection).has_table("scenario_deletion", schema=schema)
            configs = dict(connection.exec_driver_sql(
                f"SELECT id, algorithm_version FROM {schema}.analysis_config"
            ).all())
            assert configs["cfg-segformer-b0-corridor-v1"] == "segformer-b0-corridor-v1"
            assert configs["cfg-segformer-b2-corridor-v1"] == "segformer-b2-corridor-v1"
            assert configs["cfg-segformer-b2-dacup-corridor-v1"] == "segformer-b2-dacup-woinpaint-corridor-v1"
            if ANALYSIS in branches:
                assert tuple(connection.exec_driver_sql(
                    f"SELECT incident_id,direction_id FROM {schema}.analysis_job WHERE id='job'"
                ).one()) == (None, None)
                expected = PREVIEW if SEGMENTATION in initial else None
                assert connection.exec_driver_sql(
                    f"SELECT segmentation_preview FROM {schema}.analysis_result WHERE id = 'result'"
                ).scalar_one() == expected
    assert snapshot(engine, branches) == before
    seed(engine, set(BRANCH_TABLES) - branches)
    saved = snapshot(engine, BRANCH_TABLES)
    assert all(len(rows) == 1 for rows in saved.values())
    assert_permissions_and_constraints(engine)
    upgrade(engine, "head")
    assert snapshot(engine, BRANCH_TABLES) == saved


@pytest.mark.parametrize("initial", [(INCIDENT,), (VIRTUAL,), (INCIDENT, VIRTUAL)])
def test_merge_preserves_preexisting_judgment_and_camera_rows(migration_database, initial):
    engine = migration_database
    for revision in initial:
        upgrade(engine, revision)
    now = datetime.now(UTC)
    with engine.begin() as connection:
        for schema in ("real", "simulation"):
            if INCIDENT in initial:
                insert(connection, schema, "incident", id="incident", definition={}, created_by="test")
                document = {"version": 1, "judgment_id": "judgment", "road_segment_id": "road",
                            "vehicle_profile_id": "vehicle", "decision": "impassable", "status": "active"}
                insert(connection, schema, "incident_judgment", incident_id="incident", document=document,
                       **{key: document[key] for key in ("judgment_id", "road_segment_id", "vehicle_profile_id", "version")})
            if VIRTUAL in initial:
                seed_scenario(connection, schema)
                insert(connection, schema, "virtual_camera", scenario_id="saved-scene", id="virtual-cctv-test-1",
                       display_number=1, longitude=126.9, latitude=35.1, heading_deg=0, created_at=now, created_by="test")

    upgrade(engine, "head")
    with engine.connect() as connection:
        assert connection.exec_driver_sql(
            "SELECT version_num FROM firelane_meta.alembic_version"
        ).scalars().all() == [INCIDENT_FRAMES]
        for schema in ("real", "simulation"):
            judgments = connection.exec_driver_sql(
                f"SELECT document->>'decision' FROM {schema}.incident_judgment WHERE incident_id='incident'"
            ).scalars().all()
            cameras = connection.exec_driver_sql(
                f"SELECT id FROM {schema}.virtual_camera WHERE scenario_id='saved-scene'"
            ).scalars().all()
            assert judgments == (["impassable"] if INCIDENT in initial else [])
            assert cameras == (["virtual-cctv-test-1"] if VIRTUAL in initial else [])


def test_incident_frame_migration_replays_direction_history_in_capture_order(migration_database):
    engine = migration_database
    upgrade(engine, CAPTURE_ROADS)
    start = datetime.now(UTC)
    config = "cfg-segformer-b2-corridor-v1"
    definition = {"scenario_id": "scene", "vehicle_profile_id": "vehicle"}
    # 방향, 사진 지문의 첫 글자, 관측 색, 확정 색, 임시 제외. 북향 4번은 3번의 원본 결과를 재사용한다.
    observations = [
        ("north", "a", "red", None, True),
        ("south", "b", "green", "green", False),
        ("north", "c", "red", None, True),
        ("north", "c", "red", "red", False),
        ("north", "d", "green", "red", False),
        ("north", "e", None, "red", False),
        ("north", "f", "green", "red", False),
        ("north", "0", "green", "green", False),
        ("north", "1", "red", "green", False),
    ]
    with engine.begin() as connection:
        seed_analysis(connection, "simulation")
        insert(connection, "simulation", "incident", id="incident", definition=definition, created_by="test")
        # DB 입력 순서를 뒤집어도 실제 촬영 순서대로 계산해야 한다.
        for number in range(len(observations), 0, -1):
            direction, digest, color, _, _ = observations[number - 1]
            at = start + timedelta(seconds=number)
            photo = f"frame-{number}"
            insert(connection, "simulation", "photo", id=photo, version=1, road_segment_id="road",
                   camera_id="camera", source_kind="simulation", label=photo, captured_at=at, received_at=at,
                   updated_at=at, created_by="test", updated_by="test", object_key=f"simulation/photo/{number:032x}",
                   media_type="image/png", size_bytes=10, sha256=digest * 64, image_width=1, image_height=1,
                   image_orientation=1, masking_status="not_required", privacy_review_ref="synthetic",
                   storage_status="available", retention_until=at + timedelta(days=1), scenario_id="scene",
                   scene_version="v1", experiment_manifest_key=f"manifest-{number}")
            source = 3 if number == 4 else number
            item = {"photo_id": photo, "camera_id": "camera", "direction_id": direction, "road_segment_id": "road",
                    "captured_at": at.isoformat(), "scene_version": "v1", "client_run_id": f"run-{number}",
                    "analysis_status": "failed", "analysis_photo_id": None, "job_id": None, "analysis_result_id": None}
            if color is not None:
                item.update(analysis_status="succeeded" if source == number else "reused",
                            analysis_photo_id=f"frame-{source}", job_id=f"job-{source}",
                            analysis_result_id=f"result-{source}")
                if source == number:
                    insert(connection, "simulation", "analysis_job", id=item["job_id"], photo_id=photo,
                           client_run_id=item["client_run_id"], requested_by="test", road_segment_id="road",
                           config_id=config, vehicle_profile_id="vehicle", input_sequence=number,
                           publish_base_version=0, status="succeeded")
                    width = 2.0 if color == "red" else 4.0
                    insert(connection, "simulation", "analysis_result", id=item["analysis_result_id"],
                           analysis_job_id=item["job_id"], photo_id=photo, config_id=config, vehicle_profile_id="vehicle",
                           status="succeeded", publication_status="published", road_status_version=number,
                           raw_free_width_m=width+0.3, free_width_m=width, vehicle_width_m=2.5, margin_m=width-2.5,
                           color=color, vehicle_width_state="confirmed", passage_deduction_state="applied", finished_at=at)
            report = dict(context_id="context", executor_tab_id="tab", **definition, config_id=config,
                          destination_lon=127, destination_lat=35, radius_m=150, camera_ids=["camera"],
                          requested_by="test", claimed_by="test", claimed_at=at, created_at=at, updated_at=at,
                          expires_at=at + timedelta(minutes=1), status="completed" if color else "failed",
                          version=2, incident_id="incident", items=[item])
            insert(connection, "simulation", "capture_request", id=f"capture-{number}", **report)
            if number == 1:
                insert(connection, "simulation", "capture_request", id="repeat-report", **report)

    upgrade(engine, INCIDENT_FRAMES)
    expected = [(f"frame-{n}", color, confirmed, excluded, "unchanged" if n == 4 else "unavailable")
                for n, (_, _, color, confirmed, excluded) in enumerate(observations, start=1)]
    with engine.begin() as connection:
        query = sa.text("""SELECT photo_id,ai_color,confirmed_color,temporarily_excluded,comparison
                           FROM simulation.incident_frame ORDER BY frame_at,photo_id""")
        assert connection.execute(query).all() == expected
        with Operations.context(MigrationContext.configure(connection)):
            scripts().get_revision(INCIDENT_FRAMES).module.restore_simulation_frames()
        assert connection.execute(query).all() == expected
