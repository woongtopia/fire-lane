"""grant route retry count

Revision ID: 0d7afd4c24c8
Revises: 1196c86d82e2
Create Date: 2026-10-22 19:00:00.000000

멈춘 경로 계산을 되살릴 때 재시도 수를 올린다(DECISIONS §337). 실행 계정에 route_query.
retry_count 수정만 더 허용한다. 재시도 수의 범위(0~2)는 표의 CHECK가 지킨다(03 §3.10).
"""
from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0d7afd4c24c8"
down_revision: str | Sequence[str] | None = "1196c86d82e2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 마이그레이션은 이력이므로 작성 당시 이름을 고정한다.
DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"


def upgrade() -> None:
    for schema_name in DATA_SCHEMAS:
        op.execute(f"GRANT UPDATE (retry_count) ON {schema_name}.route_query TO {API_ROLE}")


def downgrade() -> None:
    for schema_name in DATA_SCHEMAS:
        op.execute(f"REVOKE UPDATE (retry_count) ON {schema_name}.route_query FROM {API_ROLE}")
