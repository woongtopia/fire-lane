"""grant runtime role privileges

Revision ID: afc9f701b31e
Revises: eb65b28d537d
Create Date: 2026-10-13 11:21:48.151244

"""
from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "afc9f701b31e"
down_revision: str | Sequence[str] | None = "eb65b28d537d"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 마이그레이션은 이력이므로 작성 당시 이름을 고정한다. db_config.py의 현재 설정이
# 바뀌어도 이 파일의 적용·취소 대상은 바뀌지 않는다.
DATA_SCHEMAS = ("real", "simulation")
MIGRATION_SCHEMA = "firelane_meta"
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"

# 처리 결과로만 바뀌는 열. 기본 키·요청 지문·최초 접수 시각은 수정 대상에서 뺀다.
API_REQUEST_RESULT_COLUMNS = "state, response_status, response_body, resource_id"


def upgrade() -> None:
    """실행 계정에 현재 표의 최소 권한을 준다. 계정은 bootstrap이 먼저 만든다."""
    for schema_name in DATA_SCHEMAS:
        table = f"{schema_name}.api_request"
        op.execute(f"GRANT USAGE ON SCHEMA {schema_name} TO {API_ROLE}, {READONLY_ROLE}")
        op.execute(f"GRANT SELECT, INSERT ON {table} TO {API_ROLE}")
        op.execute(f"GRANT UPDATE ({API_REQUEST_RESULT_COLUMNS}) ON {table} TO {API_ROLE}")
        op.execute(f"GRANT SELECT ON {table} TO {READONLY_ROLE}")

    op.execute(f"GRANT USAGE ON SCHEMA {MIGRATION_SCHEMA} TO {READONLY_ROLE}")
    op.execute(f"GRANT SELECT ON {MIGRATION_SCHEMA}.alembic_version TO {READONLY_ROLE}")


def downgrade() -> None:
    """이 마이그레이션이 준 권한만 회수한다. 표와 자료는 건드리지 않는다."""
    op.execute(f"REVOKE SELECT ON {MIGRATION_SCHEMA}.alembic_version FROM {READONLY_ROLE}")
    op.execute(f"REVOKE USAGE ON SCHEMA {MIGRATION_SCHEMA} FROM {READONLY_ROLE}")

    for schema_name in DATA_SCHEMAS:
        table = f"{schema_name}.api_request"
        op.execute(f"REVOKE SELECT ON {table} FROM {READONLY_ROLE}")
        op.execute(f"REVOKE UPDATE ({API_REQUEST_RESULT_COLUMNS}) ON {table} FROM {API_ROLE}")
        op.execute(f"REVOKE SELECT, INSERT ON {table} FROM {API_ROLE}")
        op.execute(f"REVOKE USAGE ON SCHEMA {schema_name} FROM {API_ROLE}, {READONLY_ROLE}")
