"""Immutable 3D scene documents and private preview references.

Revision ID: f6a7b8c9d0e1
Revises: d4e5f6a7b8c9
Create Date: 2026-10-29

두 고정 스키마 구조는 같게 유지한다. HTTP 기능은 simulation만 허용한다.
새 저장은 새 순번이며 실패한 저장의 번호 공백은 재사용하지 않는다.
"""
import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "f6a7b8c9d0e1"
down_revision: str | None = "d4e5f6a7b8c9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for schema in ("real", "simulation"):
        op.create_table(
            "scenario",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("ordinal", sa.BigInteger(), sa.Identity(always=True), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("created_by", sa.Text(), nullable=False),
            sa.Column("scene_fingerprint", sa.Text(), nullable=False),
            sa.Column("document", JSONB(), nullable=False),
            sa.Column("object_count", sa.Integer(), nullable=False),
            sa.Column("virtual_camera_count", sa.Integer(), nullable=False),
            sa.Column("period", sa.Text(), nullable=False),
            sa.Column("weather", sa.Text(), nullable=False),
            sa.Column("object_key", sa.Text(), nullable=False),
            sa.Column("object_version_id", sa.Text(), nullable=True),
            sa.Column("media_type", sa.Text(), nullable=False),
            sa.Column("size_bytes", sa.BigInteger(), nullable=False),
            sa.Column("sha256", sa.Text(), nullable=False),
            sa.Column("storage_status", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("id", name="pk_scenario"),
            sa.UniqueConstraint("ordinal", name="uq_scenario_ordinal"),
            sa.ForeignKeyConstraint(["object_key"], [f"{schema}.storage_object.object_key"],
                                    name="fk_scenario_thumbnail"),
            sa.CheckConstraint("ordinal > 0", name="ck_scenario_ordinal"),
            sa.CheckConstraint("scene_fingerprint ~ '^[0-9a-f]{64}$'", name="ck_scenario_fingerprint"),
            sa.CheckConstraint("jsonb_typeof(document) = 'object'", name="ck_scenario_document"),
            sa.CheckConstraint("object_count BETWEEN 0 AND 1000 AND virtual_camera_count BETWEEN 0 AND 1000",
                               name="ck_scenario_counts"),
            sa.CheckConstraint("period IN ('morning','day','evening','night')", name="ck_scenario_period"),
            sa.CheckConstraint("weather IN ('clear','overcast','rain','snow','fog')", name="ck_scenario_weather"),
            sa.CheckConstraint(f"object_key ~ '^{schema}/photo/[0-9a-f]{{32}}$'", name="ck_scenario_thumbnail_key"),
            sa.CheckConstraint("media_type = 'image/png' AND size_bytes > 0 AND size_bytes <= 524288",
                               name="ck_scenario_thumbnail_size"),
            sa.CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name="ck_scenario_thumbnail_hash"),
            sa.CheckConstraint("storage_status = 'available'", name="ck_scenario_storage_status"),
            schema=schema,
        )
        op.execute(f"GRANT SELECT, INSERT ON {schema}.scenario TO firelane_api")
        op.execute(f"GRANT SELECT ON {schema}.scenario TO firelane_readonly")
        op.execute(f"GRANT USAGE ON SEQUENCE {schema}.scenario_ordinal_seq TO firelane_api")


def downgrade() -> None:
    raise CommandError("Downgrade would discard saved 3D scenes; use a reviewed recovery migration.")
