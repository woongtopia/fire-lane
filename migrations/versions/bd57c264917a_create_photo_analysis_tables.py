"""Create the first stored-photo analysis tables in both fixed datasets.

Revision ID: bd57c264917a
Revises: 0d7afd4c24c8
Create Date: 2026-10-23

The road-status base migration deliberately grants the API role only SELECT.
This migration adds the result link and the column-scoped UPDATE privileges
needed to accept and publish photo analysis without granting writes to road
geometry or vehicle reference data.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "bd57c264917a"
down_revision: str | Sequence[str] | None = "0d7afd4c24c8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
CONFIG_ID = "cfg-segformer-b0-corridor-v1"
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


def upgrade() -> None:
    for schema_name in DATA_SCHEMAS:
        op.create_table(
            "photo",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("road_segment_id", sa.Text(), nullable=False),
            # The camera table is not implemented yet. The 3D caller sends null.
            sa.Column("camera_id", sa.Text(), nullable=True),
            sa.Column("source_kind", sa.Text(), nullable=False),
            sa.Column("object_key", sa.Text(), nullable=False),
            sa.Column("object_version_id", sa.Text(), nullable=True),
            sa.Column("media_type", sa.Text(), nullable=False),
            sa.Column("size_bytes", sa.BigInteger(), nullable=False),
            sa.Column("sha256", sa.Text(), nullable=False),
            sa.Column("masking_status", sa.Text(), nullable=False),
            sa.Column("privacy_review_ref", sa.Text(), nullable=False),
            sa.Column("scenario_id", sa.Text(), nullable=True),
            sa.Column("scene_version", sa.Text(), nullable=True),
            sa.Column("experiment_manifest_key", sa.Text(), nullable=True),
            sa.Column("storage_status", sa.Text(), nullable=False),
            sa.Column("captured_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column(
                "received_at", sa.DateTime(timezone=True), nullable=False,
                server_default=sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.PrimaryKeyConstraint("id", name="pk_photo"),
            sa.UniqueConstraint("object_key", name="uq_photo_object_key"),
            sa.UniqueConstraint("id", "road_segment_id", name="uq_photo_id_road"),
            sa.ForeignKeyConstraint(
                ["road_segment_id"], [f"{schema_name}.road_segment.id"],
                name="fk_photo_road_segment",
            ),
            sa.CheckConstraint(
                "source_kind IN ('field_photo', 'saved_video_frame', 'simulation')",
                name="ck_photo_source_kind",
            ),
            sa.CheckConstraint(
                "masking_status IN ('masked', 'not_required')",
                name="ck_photo_masking_status",
            ),
            sa.CheckConstraint(
                "storage_status IN ('available', 'deletion_pending', 'deleted', 'deletion_failed')",
                name="ck_photo_storage_status",
            ),
            sa.CheckConstraint("size_bytes > 0", name="ck_photo_size"),
            sa.CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name="ck_photo_sha256"),
            sa.CheckConstraint(
                "source_kind <> 'simulation' OR "
                "(scenario_id IS NOT NULL AND scene_version IS NOT NULL "
                "AND experiment_manifest_key IS NOT NULL)",
                name="ck_photo_simulation_manifest",
            ),
            schema=schema_name,
        )
        op.create_index(
            "ix_photo_road_received", "photo", ["road_segment_id", "received_at"],
            schema=schema_name,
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
            sa.CheckConstraint(
                "passage_deduction_m = 0.3", name="ck_analysis_config_deduction"
            ),
            sa.CheckConstraint(
                "yellow_upper_m = 0.3", name="ck_analysis_config_yellow"
            ),
            schema=schema_name,
        )
        # Settings are issued by a migration and remain immutable to the API role.
        op.execute(
            f"INSERT INTO {schema_name}.analysis_config "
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
            sa.UniqueConstraint(
                "requested_by", "client_run_id", name="uq_analysis_job_run"
            ),
            sa.ForeignKeyConstraint(
                ["photo_id", "road_segment_id"],
                [f"{schema_name}.photo.id", f"{schema_name}.photo.road_segment_id"],
                name="fk_analysis_job_photo_road",
            ),
            sa.ForeignKeyConstraint(
                ["config_id"], [f"{schema_name}.analysis_config.id"],
                name="fk_analysis_job_config",
            ),
            sa.ForeignKeyConstraint(
                ["vehicle_profile_id"], [f"{schema_name}.vehicle_profile.id"],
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
            sa.CheckConstraint(
                "attempt_no BETWEEN 1 AND 3", name="ck_analysis_job_attempt"
            ),
            schema=schema_name,
        )
        op.create_index(
            "ix_analysis_job_queue", "analysis_job", ["status", "requested_at"],
            schema=schema_name,
        )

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
            sa.ForeignKeyConstraint(
                ["analysis_job_id"], [f"{schema_name}.analysis_job.id"],
                name="fk_analysis_result_job",
            ),
            sa.ForeignKeyConstraint(
                ["photo_id"], [f"{schema_name}.photo.id"],
                name="fk_analysis_result_photo",
            ),
            sa.ForeignKeyConstraint(
                ["config_id"], [f"{schema_name}.analysis_config.id"],
                name="fk_analysis_result_config",
            ),
            sa.ForeignKeyConstraint(
                ["vehicle_profile_id"], [f"{schema_name}.vehicle_profile.id"],
                name="fk_analysis_result_vehicle",
            ),
            sa.CheckConstraint(
                "status IN ('pending', 'succeeded', 'failed')",
                name="ck_analysis_result_status",
            ),
            sa.CheckConstraint(
                "publication_status IN ('pending', 'published', 'history_only')",
                name="ck_analysis_result_publication",
            ),
            sa.CheckConstraint(
                "passage_deduction_state IN ('applied', 'unresolved')",
                name="ck_analysis_result_deduction_state",
            ),
            sa.CheckConstraint(
                "vehicle_width_state IN ('confirmed', 'unresolved')",
                name="ck_analysis_result_vehicle_state",
            ),
            sa.CheckConstraint(
                "color IN ('red', 'yellow', 'green')",
                name="ck_analysis_result_color",
            ),
            sa.CheckConstraint(
                _finite_nonnegative("raw_free_width_m"), name="ck_analysis_result_raw"
            ),
            sa.CheckConstraint(
                _finite("free_width_m"), name="ck_analysis_result_free"
            ),
            sa.CheckConstraint(
                "vehicle_width_m > 0 AND vehicle_width_m < 'Infinity'::double precision",
                name="ck_analysis_result_vehicle_width",
            ),
            sa.CheckConstraint(
                _finite("margin_m"), name="ck_analysis_result_margin"
            ),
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
            schema=schema_name,
        )
        op.create_index(
            "ix_analysis_result_photo_status", "analysis_result",
            ["photo_id", "status"], schema=schema_name,
        )
        op.add_column(
            "road_status", sa.Column("analysis_result_id", sa.Text(), nullable=True),
            schema=schema_name,
        )
        op.create_foreign_key(
            "fk_road_status_analysis_result", "road_status", "analysis_result",
            ["analysis_result_id"], ["id"],
            source_schema=schema_name, referent_schema=schema_name,
        )

        # The route tables precede stored analysis. A completed analysis now
        # supplies the evidence and colour for each frozen route segment.
        op.add_column(
            "route_segment", sa.Column("analysis_result_id", sa.Text(), nullable=True),
            schema=schema_name,
        )
        op.create_foreign_key(
            "fk_route_segment_analysis_result", "route_segment", "analysis_result",
            ["analysis_result_id"], ["id"],
            source_schema=schema_name, referent_schema=schema_name,
        )
        op.drop_constraint(
            "ck_route_segment_color_without_result", "route_segment",
            type_="check", schema=schema_name,
        )
        op.drop_constraint(
            "ck_route_segment_no_analysis_yet", "route_segment",
            type_="check", schema=schema_name,
        )
        op.create_check_constraint(
            "ck_route_segment_success_result", "route_segment",
            "(analysis_state = 'succeeded') = (analysis_result_id IS NOT NULL)",
            schema=schema_name,
        )
        op.create_check_constraint(
            "ck_route_segment_success_color", "route_segment",
            "(analysis_state = 'succeeded') = (snapshot_color IS NOT NULL)",
            schema=schema_name,
        )

        for table in ("photo", "analysis_job", "analysis_result"):
            op.execute(f"GRANT SELECT, INSERT ON {schema_name}.{table} TO {API_ROLE}")
            op.execute(f"GRANT SELECT ON {schema_name}.{table} TO {READONLY_ROLE}")
        op.execute(
            f"GRANT UPDATE ({JOB_RESULT_COLUMNS}) "
            f"ON {schema_name}.analysis_job TO {API_ROLE}"
        )
        op.execute(
            f"GRANT UPDATE ({ROAD_STATUS_RESULT_COLUMNS}) "
            f"ON {schema_name}.road_status TO {API_ROLE}"
        )
        op.execute(
            f"GRANT SELECT ON {schema_name}.analysis_config "
            f"TO {API_ROLE}, {READONLY_ROLE}"
        )


def downgrade() -> None:
    """Retain stored photo and analysis history; use a reviewed recovery migration."""
    raise CommandError(
        "Automatic downgrade would remove photo and analysis records; "
        "use a reviewed recovery migration."
    )
