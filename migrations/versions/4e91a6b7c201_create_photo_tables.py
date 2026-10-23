"""사진 버전 이력과 자동 추정 초안 작업. 정식 analysis_job을 대신하지 않는다.

Revision ID: 4e91a6b7c201
Revises: 0d7afd4c24c8

09 §3.2/03 §3.6의 사진 등록 기반에 CCTV 편집용 label/version/촬영일과 원본 영상 치수를
추가한다. 파일을 교체해도 이전 객체와 revision을 덮어쓰지 않는다. 초안 작업은 그 버전과
SHA-256에 고정된다. 보관 기한은 PRD §6의 5일이며 실제 파기 작업은 별도 운영 기능이다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "4e91a6b7c201"
down_revision: str | Sequence[str] | None = "0d7afd4c24c8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None
DATA_SCHEMAS = ("real", "simulation")
TABLES = ("photo", "photo_revision", "photo_analysis_job")
PHOTO_UPDATE = (
    "version, road_segment_id, camera_id, source_kind, label, captured_at, captured_date, "
    "updated_at, updated_by, object_key, object_version_id, media_type, size_bytes, sha256, "
    "image_width, image_height, image_orientation, reference_width_m, masking_status, "
    "privacy_review_ref, storage_status, retention_until"
)
JOB_UPDATE = (
    "status, attempts, claim_token, updated_at, started_at, finished_at, reason, reason_code, result_json"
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
    ]


def _snapshot_constraints(schema: str, name: str) -> list:
    return [
        sa.ForeignKeyConstraint(["road_segment_id"], [f"{schema}.road_segment.id"],
                                name=f"fk_{name}_road"),
        sa.ForeignKeyConstraint(["object_key"], [f"{schema}.storage_object.object_key"],
                                name=f"fk_{name}_object"),
        sa.CheckConstraint("version >= 1", name=f"ck_{name}_version"),
        sa.CheckConstraint("source_kind IN ('field_photo', 'saved_video_frame')",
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
    ]


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.create_table("photo", sa.Column("id", sa.Text(), primary_key=True),
                        *_snapshot_columns(), *_snapshot_constraints(schema, "photo"), schema=schema)
        op.create_index("ix_photo_camera_id", "photo", ["camera_id", "id"], schema=schema)
        op.create_table(
            "photo_revision", sa.Column("photo_id", sa.Text(), nullable=False),
            *_snapshot_columns(), *_snapshot_constraints(schema, "photo_revision"),
            sa.PrimaryKeyConstraint("photo_id", "version", name="pk_photo_revision"),
            sa.ForeignKeyConstraint(["photo_id"], [f"{schema}.photo.id"], name="fk_photo_revision_photo"),
            schema=schema,
        )
        op.create_table(
            "photo_analysis_job",
            sa.Column("id", sa.Text(), primary_key=True),
            sa.Column("photo_id", sa.Text(), nullable=False),
            sa.Column("photo_version", sa.BigInteger(), nullable=False),
            sa.Column("source_sha256", sa.Text(), nullable=False),
            sa.Column("reference_width_m", sa.Double(), nullable=True),
            sa.Column("client_run_id", sa.Text(), nullable=False),
            sa.Column("status", sa.Text(), nullable=False),
            sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("claim_token", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                      server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                      server_default=sa.func.now()),
            sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("reason", sa.Text(), nullable=False),
            sa.Column("reason_code", sa.Text(), nullable=True),
            sa.Column("result_json", postgresql.JSONB(), nullable=True),
            sa.Column("created_by", sa.Text(), nullable=False),
            sa.UniqueConstraint("photo_id", "photo_version", name="uq_photo_analysis_revision"),
            sa.ForeignKeyConstraint(["photo_id", "photo_version"],
                                    [f"{schema}.photo_revision.photo_id",
                                     f"{schema}.photo_revision.version"],
                                    name="fk_photo_analysis_revision"),
            sa.CheckConstraint("status IN ('queued', 'running', 'succeeded', 'failed')",
                               name="ck_photo_analysis_status"),
            sa.CheckConstraint("attempts BETWEEN 0 AND 3", name="ck_photo_analysis_attempts"),
            sa.CheckConstraint("source_sha256 ~ '^[0-9a-f]{64}$'", name="ck_photo_analysis_sha"),
            sa.CheckConstraint("reference_width_m > 0 AND reference_width_m < 'Infinity'::float8",
                               name="ck_photo_analysis_width"),
            schema=schema,
        )
        op.create_index("ix_photo_analysis_status", "photo_analysis_job",
                        ["status", "updated_at"], schema=schema)
        for table in TABLES:
            update = PHOTO_UPDATE if table == "photo" else JOB_UPDATE
            grant = "SELECT, INSERT" + (f", UPDATE ({update})" if table != "photo_revision" else "")
            op.execute(f'GRANT {grant} ON "{schema}"."{table}" TO firelane_api')
            op.execute(f'GRANT SELECT ON "{schema}"."{table}" TO firelane_readonly')


def downgrade() -> None:
    connection = op.get_bind()
    for schema in DATA_SCHEMAS:
        for table in TABLES:
            if connection.execute(sa.text(f'SELECT count(*) FROM "{schema}"."{table}"')).scalar():
                raise CommandError("사진·분석 이력이 있는 표는 삭제할 수 없습니다.")
    for schema in DATA_SCHEMAS:
        for table in reversed(TABLES):
            op.drop_table(table, schema=schema)
