"""갈라진 DB 이력이 실제 Alembic 실행으로 자료를 보존하며 한 head에 도달하는지 검사한다.

PostgreSQL 검사는 기존 API 검사와 같은 별도 firelane_api_test_* DB만 사용한다.
운영 migrations/env.py의 접속 설정·운영 DB에는 접근하지 않는다.
"""
from __future__ import annotations

import os
import re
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
BRANCH_TABLES = {ANALYSIS: "analysis_job_vehicle", SCENARIO: "scenario"}


def scripts():
    return ScriptDirectory(str(ROOT / "migrations"))


def test_migration_history_has_one_head_without_rewriting_published_branches():
    history = scripts()
    assert len(history.get_heads()) == 1
    assert set(history.get_revision(MERGE).down_revision) == {ANALYSIS, SCENARIO}
    for branch in (ANALYSIS, SCENARIO):
        assert history.get_revision(branch).down_revision == "d4e5f6a7b8c9"
    assert MERGE in {item.revision for item in history.walk_revisions()}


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
            (schema, branch): connection.exec_driver_sql(
                f"SELECT to_jsonb(t) FROM {schema}.{BRANCH_TABLES[branch]} AS t"
            ).all()
            for schema in ("real", "simulation") for branch in branches
        }


def assert_permissions_and_constraints(engine):
    with engine.connect() as connection:
        for schema in ("real", "simulation"):
            for table in BRANCH_TABLES.values():
                for role, expected in ((API_ROLE, (True, True, False, False)),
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


@pytest.mark.parametrize("initial", [(), (ANALYSIS,), (SCENARIO,), (ANALYSIS, SCENARIO)],
                         ids=["fresh", "analysis-only", "scenario-only", "both-heads"])
def test_upgrade_to_one_head_preserves_both_branches_and_runtime_permissions(migration_database, initial):
    engine = migration_database
    for branch in initial:
        upgrade(engine, branch)
    seed(engine, initial)
    before = snapshot(engine, initial)
    if initial:
        with engine.connect() as connection:
            assert set(connection.exec_driver_sql(
                "SELECT version_num FROM firelane_meta.alembic_version"
            ).scalars()) == set(initial)

    upgrade(engine, "head")
    with engine.connect() as connection:
        assert connection.exec_driver_sql(
            "SELECT version_num FROM firelane_meta.alembic_version"
        ).scalars().all() == [scripts().get_current_head()]
    assert snapshot(engine, initial) == before
    seed(engine, set(BRANCH_TABLES) - set(initial))
    saved = snapshot(engine, BRANCH_TABLES)
    assert all(len(rows) == 1 for rows in saved.values())
    assert_permissions_and_constraints(engine)
    upgrade(engine, "head")
    assert snapshot(engine, BRANCH_TABLES) == saved
