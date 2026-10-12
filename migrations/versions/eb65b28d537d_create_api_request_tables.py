"""create api_request tables

Revision ID: eb65b28d537d
Revises:
Create Date: 2026-10-12 16:31:34.817887

"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "eb65b28d537d"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """실제·시뮬레이션 영역에 공통 요청 기록 테이블을 만든다."""
    for schema_name in ("real", "simulation"):
        op.create_table(
            "api_request",
            sa.Column("actor_id", sa.Text(), nullable=False),
            sa.Column("operation", sa.Text(), nullable=False),
            sa.Column("request_key", sa.Text(), nullable=False),
            sa.Column("request_fingerprint", sa.Text(), nullable=False),
            sa.Column("resource_id", sa.Text(), nullable=True),
            sa.Column("response_status", sa.Integer(), nullable=True),
            sa.Column("response_body", postgresql.JSONB(), nullable=True),
            sa.Column("state", sa.Text(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint(
                "actor_id",
                "operation",
                "request_key",
                name="pk_api_request",
            ),
            sa.CheckConstraint(
                "state IN ('processing', 'completed', 'failed')",
                name="ck_api_request_state",
            ),
            schema=schema_name,
        )


def downgrade() -> None:
    """요청 기록 보존을 위해 자동 테이블 삭제를 중단한다."""
    raise CommandError(
        "Automatic downgrade would remove api_request tables; "
        "use a reviewed recovery migration."
    )
