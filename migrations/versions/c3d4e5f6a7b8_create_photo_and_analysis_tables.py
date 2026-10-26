"""사진 표 하나와 분석 작업·결과 표를 두 데이터셋에 만든다.

Revision ID: c3d4e5f6a7b8
Revises: 0d7afd4c24c8
Create Date: 2026-10-25

#328(가연, part/frame-change)과 #335(지혜, part/nav)가 같은 부모에서 각자 photo 표를 만들어
head가 둘이 됐다(DECISIONS §346). 이 마이그레이션이 둘을 하나로 합친다.

- photo·photo_revision: #335의 열(버전·label·촬영일·치수·보관기간·source_photo_ref)에
  #328의 3D 열(scenario_id·scene_version·experiment_manifest_key)을 더한다. source_kind는
  field_photo·saved_video_frame·simulation 셋이며, simulation은 세 3D 열이 모두 있어야 한다.
  camera_id는 GIS cctv_site_id 문자열이고 null을 허용하되 3D 등록은 API에서 필수로 받는다.
- analysis_config·analysis_job·analysis_result와 road_status·route_segment 연결은 #328 그대로.
  09 §3.3·§3.4·§4.1의 주소를 구현하는 표다. #335의 photo_analysis_job(자동 초안)은 만들지 않는다.
- 권한: photo는 추가·조회와 지정 열 수정, photo_revision은 추가·조회만, 분석 표는 #328과 같다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "c3d4e5f6a7b8"
down_revision: str | Sequence[str] | None = "0d7afd4c24c8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
CONFIG_ID = "cfg-segformer-b0-corridor-v1"
PHOTO_UPDATE = (
    "version, road_segment_id, camera_id, source_kind, label, captured_at, captured_date, "
    "updated_at, updated_by, object_key, object_version_id, media_type, size_bytes, sha256, "
    "image_width, image_height, image_orientation, reference_width_m, masking_status, "
    "privacy_review_ref, storage_status, retention_until, scenario_id, scene_version, "
    "experiment_manifest_key"
)
JOB_RESULT_COLUMNS = (
    "status, started_at, finished_at, reason_code, attempt_no, "
    "worker_id, lease_until, claim_token_hash"
)
ROAD_STATUS_RESULT_COLUMNS = (
    "latest_input_sequence, version, analysis_result_id, observation_state, updated_at"
)


def _finite_nonnegative(column: str) -> str:
    return f"{column} >= 0 AND {column} < 'Infinity'::double precision"


def _finite(column: str) -> str:
    return (
        f"{column} > '-Infinity'::double precision "
        f"AND {column} < 'Infinity'::double precision"
    )


def _snapshot_columns() -> list:
    return [
        sa.Column("version", sa.BigInteger(), nullable=False),
        sa.Column("road_segment_id", sa.Text(), nullable=False),
        sa.Column("camera_id", sa.Text(), nullable=True),
        sa.Column("source_kind", sa.Text(), nullable=False),
        sa.Column("label", sa.Text(), nullable=False),
        sa.Column("captured_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("captured_date", sa.Date(), nullable=True),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_by", sa.Text(), nullable=False),
        sa.Column("updated_by", sa.Text(), nullable=False),
        sa.Column("object_key", sa.Text(), nullable=False),
        sa.Column("object_version_id", sa.Text(), nullable=True),
        sa.Column("media_type", sa.Text(), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("sha256", sa.Text(), nullable=False),
        sa.Column("image_width", sa.Integer(), nullable=False),
        sa.Column("image_height", sa.Integer(), nullable=False),
        sa.Column("image_orientation", sa.SmallInteger(), nullable=False),
        sa.Column("reference_width_m", sa.Double(), nullable=True),
        sa.Column("masking_status", sa.Text(), nullable=False),
        sa.Column("privacy_review_ref", sa.Text(), nullable=False),
        sa.Column("storage_status", sa.Text(), nullable=False),
        sa.Column("retention_until", sa.DateTime(timezone=True), nullable=False),
        sa.Column("source_photo_ref", sa.Text(), nullable=True),
        # 3D 가상 장면 사진(#328). simulation이 아니면 null이다.
        sa.Column("scenario_id", sa.Text(), nullable=True),
        sa.Column("scene_version", sa.Text(), nullable=True),
        sa.Column("experiment_manifest_key", sa.Text(), nullable=True),
    ]


def _snapshot_constraints(schema: str, name: str) -> list:
    return [
        sa.ForeignKeyConstraint(["road_segment_id"], [f"{schema}.road_segment.id"],
                                name=f"fk_{name}_road"),
        sa.CheckConstraint("version >= 1", name=f"ck_{name}_version"),
        sa.CheckConstraint("source_kind IN ('field_photo', 'saved_video_frame', 'simulation')",
                           name=f"ck_{name}_source"),
        sa.CheckConstraint("length(label) <= 2000", name=f"ck_{name}_label"),
        sa.CheckConstraint("media_type IN ('image/jpeg', 'image/png', 'image/webp')",
                           name=f"ck_{name}_media"),
        sa.CheckConstraint("size_bytes > 0 AND image_width > 0 AND image_height > 0 "
                           "AND image_orientation BETWEEN 1 AND 8", name=f"ck_{name}_dimensions"),
        sa.CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name=f"ck_{name}_sha256"),
        sa.CheckConstraint("reference_width_m > 0 AND reference_width_m < 'Infinity'::float8",
                           name=f"ck_{name}_width"),
        sa.CheckConstraint("masking_status IN ('masked', 'not_required') "
                           "AND length(privacy_review_ref) > 0", name=f"ck_{name}_privacy"),
        sa.CheckConstraint("storage_status IN ('available', 'deletion_pending', "
                           "'deletion_failed', 'deleted')", name=f"ck_{name}_storage"),
        sa.CheckConstraint("retention_until > received_at", name=f"ck_{name}_retention"),
        sa.CheckConstraint(
            "(source_kind = 'simulation') = (scenario_id IS NOT NULL "
            "AND scene_version IS NOT NULL AND experiment_manifest_key IS NOT NULL)",
            name=f"ck_{name}_simulation_manifest",
        ),
    ]


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.create_table(
            "photo", sa.Column("id", sa.Text(), primary_key=True),
            *_snapshot_columns(), *_snapshot_constraints(schema, "photo"),
            # analysis_job이 (photo_id, road_segment_id)로 참조한다(#328).
            sa.UniqueConstraint("id", "road_segment_id", name="uq_photo_id_road"),
            # 객체 장부(storage_object)와의 일치는 FK 대신 tools/storage_reconcile.py가 대조한다.
            sa.UniqueConstraint("object_key", name="uq_photo_object_key"),
            schema=schema,
        )
        op.create_index("ix_photo_camera_id", "photo", ["camera_id", "id"], schema=schema)
        op.create_index("ix_photo_road_received", "photo", ["road_segment_id", "received_at"],
                        schema=schema)
        op.create_index("uq_photo_source_ref", "photo", ["source_photo_ref"], unique=True,
                        schema=schema, postgresql_where=sa.text("source_photo_ref IS NOT NULL"))
        op.create_table(
            "photo_revision", sa.Column("photo_id", sa.Text(), nullable=False),
            *_snapshot_columns(), *_snapshot_constraints(schema, "photo_revision"),
            sa.PrimaryKeyConstraint("photo_id", "version", name="pk_photo_revision"),
            sa.ForeignKeyConstraint(["photo_id"], [f"{schema}.photo.id"], name="fk_photo_revision_photo"),
            schema=schema,
        )

        op.create_table(
            "analysis_config",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("algorithm_version", sa.Text(), nullable=False),
            sa.Column("passage_deduction_m", sa.Double(), nullable=False),
            sa.Column("vehicle_width_rule", sa.Text(), nullable=False),
            sa.Column("yellow_upper_m", sa.Double(), nullable=False),
            sa.Column("passage_rule", sa.Text(), nullable=False),
            sa.Column("uncertainty_rule", sa.Text(), nullable=True),
            sa.Column("roi_json", JSONB(), nullable=True),
            sa.Column(
                "created_at", sa.DateTime(timezone=True), nullable=False,
                server_default=sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.PrimaryKeyConstraint("id", name="pk_analysis_config"),
            sa.CheckConstraint("passage_deduction_m = 0.3", name="ck_analysis_config_deduction"),
            sa.CheckConstraint("yellow_upper_m = 0.3", name="ck_analysis_config_yellow"),
            schema=schema,
        )
        # 설정은 마이그레이션이 넣고 API 계정은 읽기만 한다.
        op.execute(
            f"INSERT INTO {schema}.analysis_config "
            "(id, algorithm_version, passage_deduction_m, vehicle_width_rule, "
            "yellow_upper_m, passage_rule) VALUES "
            f"('{CONFIG_ID}', 'segformer-b0-corridor-v1', 0.3, "
            "'vehicle_profile.input_width_m', 0.3, "
            "'raw_free_width_m_minus_0.3m_once')"
        )

        op.create_table(
            "analysis_job",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("client_run_id", sa.Text(), nullable=False),
            sa.Column("requested_by", sa.Text(), nullable=False),
            sa.Column("photo_id", sa.Text(), nullable=False),
            sa.Column("road_segment_id", sa.Text(), nullable=False),
            sa.Column("config_id", sa.Text(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("input_sequence", sa.BigInteger(), nullable=False),
            sa.Column("publish_base_version", sa.BigInteger(), nullable=False),
            sa.Column("status", sa.Text(), nullable=False),
            sa.Column(
                "requested_at", sa.DateTime(timezone=True), nullable=False,
                server_default=sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("reason_code", sa.Text(), nullable=True),
            sa.Column("attempt_no", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("worker_id", sa.Text(), nullable=True),
            sa.Column("lease_until", sa.DateTime(timezone=True), nullable=True),
            sa.Column("claim_token_hash", sa.Text(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_analysis_job"),
            sa.UniqueConstraint("requested_by", "client_run_id", name="uq_analysis_job_run"),
            sa.ForeignKeyConstraint(
                ["photo_id", "road_segment_id"],
                [f"{schema}.photo.id", f"{schema}.photo.road_segment_id"],
                name="fk_analysis_job_photo_road",
            ),
            sa.ForeignKeyConstraint(
                ["config_id"], [f"{schema}.analysis_config.id"], name="fk_analysis_job_config",
            ),
            sa.ForeignKeyConstraint(
                ["vehicle_profile_id"], [f"{schema}.vehicle_profile.id"],
                name="fk_analysis_job_vehicle",
            ),
            sa.CheckConstraint(
                "status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')",
                name="ck_analysis_job_status",
            ),
            sa.CheckConstraint(
                "input_sequence > 0 AND publish_base_version >= 0",
                name="ck_analysis_job_publish_sequence",
            ),
            sa.CheckConstraint("attempt_no BETWEEN 1 AND 3", name="ck_analysis_job_attempt"),
            schema=schema,
        )
        op.create_index("ix_analysis_job_queue", "analysis_job", ["status", "requested_at"],
                        schema=schema)

        op.create_table(
            "analysis_result",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("analysis_job_id", sa.Text(), nullable=False),
            sa.Column("photo_id", sa.Text(), nullable=False),
            sa.Column("config_id", sa.Text(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("status", sa.Text(), nullable=False),
            sa.Column("publication_status", sa.Text(), nullable=False),
            sa.Column("publication_reason_code", sa.Text(), nullable=True),
            sa.Column("raw_free_width_m", sa.Double(), nullable=True),
            sa.Column("free_width_m", sa.Double(), nullable=True),
            sa.Column("vehicle_width_m", sa.Double(), nullable=True),
            sa.Column("margin_m", sa.Double(), nullable=True),
            sa.Column("color", sa.Text(), nullable=True),
            sa.Column("passage_deduction_state", sa.Text(), nullable=False),
            sa.Column("vehicle_width_state", sa.Text(), nullable=False),
            sa.Column("reason_code", sa.Text(), nullable=True),
            sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("road_status_version", sa.BigInteger(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_analysis_result"),
            sa.UniqueConstraint("analysis_job_id", name="uq_analysis_result_job"),
            sa.ForeignKeyConstraint(["analysis_job_id"], [f"{schema}.analysis_job.id"],
                                    name="fk_analysis_result_job"),
            sa.ForeignKeyConstraint(["photo_id"], [f"{schema}.photo.id"],
                                    name="fk_analysis_result_photo"),
            sa.ForeignKeyConstraint(["config_id"], [f"{schema}.analysis_config.id"],
                                    name="fk_analysis_result_config"),
            sa.ForeignKeyConstraint(["vehicle_profile_id"], [f"{schema}.vehicle_profile.id"],
                                    name="fk_analysis_result_vehicle"),
            sa.CheckConstraint("status IN ('pending', 'succeeded', 'failed')",
                               name="ck_analysis_result_status"),
            sa.CheckConstraint("publication_status IN ('pending', 'published', 'history_only')",
                               name="ck_analysis_result_publication"),
            sa.CheckConstraint("passage_deduction_state IN ('applied', 'unresolved')",
                               name="ck_analysis_result_deduction_state"),
            sa.CheckConstraint("vehicle_width_state IN ('confirmed', 'unresolved')",
                               name="ck_analysis_result_vehicle_state"),
            sa.CheckConstraint("color IN ('red', 'yellow', 'green')", name="ck_analysis_result_color"),
            sa.CheckConstraint(_finite_nonnegative("raw_free_width_m"), name="ck_analysis_result_raw"),
            sa.CheckConstraint(_finite("free_width_m"), name="ck_analysis_result_free"),
            sa.CheckConstraint(
                "vehicle_width_m > 0 AND vehicle_width_m < 'Infinity'::double precision",
                name="ck_analysis_result_vehicle_width",
            ),
            sa.CheckConstraint(_finite("margin_m"), name="ck_analysis_result_margin"),
            sa.CheckConstraint(
                "status <> 'succeeded' OR "
                "(raw_free_width_m IS NOT NULL AND free_width_m IS NOT NULL "
                "AND vehicle_width_m IS NOT NULL AND margin_m IS NOT NULL "
                "AND color IS NOT NULL AND passage_deduction_state = 'applied' "
                "AND vehicle_width_state = 'confirmed')",
                name="ck_analysis_result_success_fields",
            ),
            sa.CheckConstraint(
                "status = 'succeeded' OR (color IS NULL AND margin_m IS NULL)",
                name="ck_analysis_result_failed_color",
            ),
            sa.CheckConstraint(
                "free_width_m IS NULL OR raw_free_width_m IS NULL OR "
                "abs(free_width_m - (raw_free_width_m - 0.3)) < 0.000000001",
                name="ck_analysis_result_deduction",
            ),
            sa.CheckConstraint(
                "margin_m IS NULL OR free_width_m IS NULL OR vehicle_width_m IS NULL "
                "OR abs(margin_m - (free_width_m - vehicle_width_m)) < 0.000000001",
                name="ck_analysis_result_margin_math",
            ),
            sa.CheckConstraint(
                "color IS NULL OR "
                "(color = 'red' AND margin_m < 0) OR "
                "(color = 'yellow' AND margin_m >= 0 AND margin_m <= 0.3) OR "
                "(color = 'green' AND margin_m > 0.3)",
                name="ck_analysis_result_color_margin",
            ),
            sa.CheckConstraint(
                "(publication_status = 'published' AND status = 'succeeded' "
                "AND road_status_version IS NOT NULL) OR "
                "(publication_status <> 'published' AND road_status_version IS NULL)",
                name="ck_analysis_result_published_version",
            ),
            schema=schema,
        )
        op.create_index("ix_analysis_result_photo_status", "analysis_result",
                        ["photo_id", "status"], schema=schema)
        op.add_column("road_status", sa.Column("analysis_result_id", sa.Text(), nullable=True),
                      schema=schema)
        op.create_foreign_key(
            "fk_road_status_analysis_result", "road_status", "analysis_result",
            ["analysis_result_id"], ["id"], source_schema=schema, referent_schema=schema,
        )

        # 경로 표는 분석 표보다 먼저 생겼다. 완료된 분석이 고정 경로 구간의 근거와 색을 준다.
        op.add_column("route_segment", sa.Column("analysis_result_id", sa.Text(), nullable=True),
                      schema=schema)
        op.create_foreign_key(
            "fk_route_segment_analysis_result", "route_segment", "analysis_result",
            ["analysis_result_id"], ["id"], source_schema=schema, referent_schema=schema,
        )
        op.drop_constraint("ck_route_segment_color_without_result", "route_segment",
                           type_="check", schema=schema)
        op.drop_constraint("ck_route_segment_no_analysis_yet", "route_segment",
                           type_="check", schema=schema)
        op.create_check_constraint(
            "ck_route_segment_success_result", "route_segment",
            "(analysis_state = 'succeeded') = (analysis_result_id IS NOT NULL)", schema=schema,
        )
        op.create_check_constraint(
            "ck_route_segment_success_color", "route_segment",
            "(analysis_state = 'succeeded') = (snapshot_color IS NOT NULL)", schema=schema,
        )

        op.execute(f'GRANT SELECT, INSERT, UPDATE ({PHOTO_UPDATE}) ON "{schema}"."photo" TO {API_ROLE}')
        op.execute(f'GRANT SELECT, INSERT ON "{schema}"."photo_revision" TO {API_ROLE}')
        for table in ("photo", "photo_revision"):
            op.execute(f'GRANT SELECT ON "{schema}"."{table}" TO {READONLY_ROLE}')
        for table in ("analysis_job", "analysis_result"):
            op.execute(f"GRANT SELECT, INSERT ON {schema}.{table} TO {API_ROLE}")
            op.execute(f"GRANT SELECT ON {schema}.{table} TO {READONLY_ROLE}")
        op.execute(f"GRANT UPDATE ({JOB_RESULT_COLUMNS}) ON {schema}.analysis_job TO {API_ROLE}")
        op.execute(
            f"GRANT UPDATE ({ROAD_STATUS_RESULT_COLUMNS}) ON {schema}.road_status TO {API_ROLE}"
        )
        op.execute(f"GRANT SELECT ON {schema}.analysis_config TO {API_ROLE}, {READONLY_ROLE}")


def downgrade() -> None:
    """사진·분석 이력을 지우지 않는다. 검토한 복구 마이그레이션으로만 되돌린다."""
    raise CommandError(
        "Automatic downgrade would remove photo and analysis records; "
        "use a reviewed recovery migration."
    )
