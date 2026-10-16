"""create storage object ledger tables

Revision ID: f27a539f0009
Revises: afc9f701b31e
Create Date: 2026-10-16 09:35:55.000000

S3 업로드 전에 의도를 확정해 두는 공통 장부다(#251, DECISIONS §287). 업무 트랜잭션이
확정되면 linked, 확정되지 않은 객체는 pending으로 남아 보상 처리·재처리 대상이 된다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError

# revision identifiers, used by Alembic.
revision: str = "f27a539f0009"
down_revision: str | Sequence[str] | None = "afc9f701b31e"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 마이그레이션은 이력이므로 작성 당시 이름을 고정한다.
DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"

# 처리 결과로만 바뀌는 열. 키·종류·형식·크기·해시·생성 주체·요청 번호·생성 시각은 고정이다.
STORAGE_OBJECT_RESULT_COLUMNS = (
    "state, object_version_id, reason_code, cleanup_attempts, updated_at"
)


def upgrade() -> None:
    """두 고정 데이터셋에 객체 장부를 만들고 실행 계정에 최소 권한을 준다."""
    for schema_name in DATA_SCHEMAS:
        op.create_table(
            "storage_object",
            sa.Column("object_key", sa.Text(), nullable=False),
            sa.Column("object_kind", sa.Text(), nullable=False),
            sa.Column("media_type", sa.Text(), nullable=False),
            sa.Column("size_bytes", sa.BigInteger(), nullable=False),
            sa.Column("sha256", sa.Text(), nullable=False),
            sa.Column("object_version_id", sa.Text(), nullable=True),
            sa.Column("state", sa.Text(), nullable=False),
            sa.Column("reason_code", sa.Text(), nullable=True),
            sa.Column("cleanup_attempts", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_by", sa.Text(), nullable=False),
            sa.Column("request_id", sa.Text(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("object_key", name="pk_storage_object"),
            # 서버 발급 키만 허용하고 키의 데이터셋은 이 스키마와 같아야 한다.
            sa.CheckConstraint(
                f"object_key ~ '^{schema_name}/(photo|manifest|evidence)/[0-9a-f]{{32}}$'",
                name="ck_storage_object_key",
            ),
            sa.CheckConstraint(
                "object_kind = split_part(object_key, '/', 2)",
                name="ck_storage_object_kind",
            ),
            sa.CheckConstraint("size_bytes > 0", name="ck_storage_object_size"),
            sa.CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name="ck_storage_object_sha256"),
            sa.CheckConstraint(
                "state IN ('pending', 'linked', 'discarded', 'cleanup_failed')",
                name="ck_storage_object_state",
            ),
            sa.CheckConstraint("cleanup_attempts >= 0", name="ck_storage_object_attempts"),
            # 정리했거나 정리에 실패한 행은 이유가 있어야 재처리·감사에 쓸 수 있다.
            sa.CheckConstraint(
                "state NOT IN ('discarded', 'cleanup_failed') OR reason_code IS NOT NULL",
                name="ck_storage_object_reason",
            ),
            schema=schema_name,
        )
        # 정리 뒤 늦게 끝난 업로드도 재확인하며, 제한 배치를 조회 순서대로 가져온다.
        op.create_index(
            "ix_storage_object_unresolved",
            "storage_object",
            ["updated_at", "object_key"],
            schema=schema_name,
            postgresql_where=sa.text("state IN ('pending', 'cleanup_failed', 'discarded')"),
        )

        table = f"{schema_name}.storage_object"
        op.execute(f"GRANT SELECT, INSERT ON {table} TO {API_ROLE}")
        op.execute(f"GRANT UPDATE ({STORAGE_OBJECT_RESULT_COLUMNS}) ON {table} TO {API_ROLE}")
        op.execute(f"GRANT SELECT ON {table} TO {READONLY_ROLE}")


def downgrade() -> None:
    """정리·재처리 근거를 보존하기 위해 자동 테이블 삭제를 중단한다."""
    raise CommandError(
        "Automatic downgrade would remove storage_object ledgers; "
        "use a reviewed recovery migration."
    )
