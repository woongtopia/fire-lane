"""Keep the published photo reference when a photo is registered or replaced.

Revision ID: 6b7d9f30c2a1
Revises: 4e91a6b7c201
"""
import sqlalchemy as sa
from alembic import op

revision = "6b7d9f30c2a1"
down_revision = "4e91a6b7c201"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for schema in ("real", "simulation"):
        for table in ("photo", "photo_revision"):
            op.add_column(table, sa.Column("source_photo_ref", sa.Text(), nullable=True), schema=schema)
        op.create_index("uq_photo_source_ref", "photo", ["source_photo_ref"], unique=True,
                        schema=schema, postgresql_where=sa.text("source_photo_ref IS NOT NULL"))
        # 최초 원본 연결은 수정하지 않는다. 기존 SELECT/INSERT 테이블 권한을 사용한다.


def downgrade() -> None:
    for schema in ("real", "simulation"):
        op.drop_index("uq_photo_source_ref", table_name="photo", schema=schema)
        for table in ("photo_revision", "photo"):
            op.drop_column(table, "source_photo_ref", schema=schema)
