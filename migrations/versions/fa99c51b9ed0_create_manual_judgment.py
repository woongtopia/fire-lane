"""관제자(사람)의 통행 판단을 데이터셋별로 저장하고 도로 상태 현재본에 연결한다(09 §6, DECISIONS §410).

Revision ID: fa99c51b9ed0
Revises: c361d57d1805
Create Date: 2026-11-05

- manual_judgment: 03 §3.18의 열 그대로. 원본 AI 결과와 별도 이력이며 행을 지우지 않는다.
  상태는 active / needs_review / superseded / revoked이고, active는 도로·차량별 한 행뿐이다.
- road_status.active_manual_judgment_id: 지금 적용하는 판단 하나(03 §3.19). 같은 도로·차량의
  판단만 가리키도록 (id, 도로, 차량) 복합 외래키를 둔다.
- based_on_analysis_result_id에는 외래키를 두지 않는다. 확인한 분석 번호를 이력으로 남기는 값이며,
  분석 결과를 정리하는 작업(시나리오 삭제 등)과 판단 이력을 묶지 않기 위해서다. 등록할 때
  서비스가 현재 도로 상태의 분석과 같은지 확인한다.
- 권한: API는 추가·조회와 상태 열(status, review_reason, revoked_at, revoke_reason, revoked_by)
  수정, road_status의 active_manual_judgment_id 수정만, 조회 계정은 조회만 한다. 삭제는 없다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError

revision: str = "fa99c51b9ed0"
down_revision: str | Sequence[str] | None = "c361d57d1805"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 마이그레이션은 이력이므로 작성 당시 이름을 고정한다.
DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
UPDATABLE = "status, review_reason, revoked_at, revoke_reason, revoked_by"


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.create_table(
            "manual_judgment",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("road_segment_id", sa.Text(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("based_on_analysis_result_id", sa.Text(), nullable=True),
            sa.Column("based_on_status_version", sa.BigInteger(), nullable=False),
            sa.Column("decision", sa.Text(), nullable=False),
            sa.Column("reason", sa.Text(), nullable=False),
            sa.Column("evidence_ref", sa.Text(), nullable=False),
            sa.Column("observation_scope", sa.Text(), nullable=False),
            sa.Column("observed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("review_reason", sa.Text(), nullable=True),
            sa.Column("actor_id", sa.Text(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("status", sa.Text(), nullable=False),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("revoke_reason", sa.Text(), nullable=True),
            sa.Column("revoked_by", sa.Text(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_manual_judgment"),
            # 도로·차량의 현재본 행이 있는 쌍에만 판단을 남긴다(도로·차량 외래키 F36·F37을 겸함).
            sa.ForeignKeyConstraint(
                ["road_segment_id", "vehicle_profile_id"],
                [f"{schema}.road_status.road_segment_id", f"{schema}.road_status.vehicle_profile_id"],
                name="fk_manual_judgment_road_status",
            ),
            sa.UniqueConstraint("id", "road_segment_id", "vehicle_profile_id",
                                name="uq_manual_judgment_id_road_vehicle"),
            sa.CheckConstraint("decision IN ('passable', 'impassable')", name="ck_manual_judgment_decision"),
            sa.CheckConstraint("status IN ('active', 'needs_review', 'superseded', 'revoked')",
                               name="ck_manual_judgment_status"),
            sa.CheckConstraint(
                "btrim(reason) <> '' AND btrim(observation_scope) <> '' AND btrim(evidence_ref) <> ''",
                name="ck_manual_judgment_text",
            ),
            sa.CheckConstraint("based_on_status_version >= 0", name="ck_manual_judgment_version"),
            # 기한 미정(NULL)은 active가 될 수 없다(03 §641, 09 §6.1).
            sa.CheckConstraint("status <> 'active' OR expires_at IS NOT NULL",
                               name="ck_manual_judgment_active_expiry"),
            sa.CheckConstraint("status <> 'needs_review' OR review_reason IS NOT NULL",
                               name="ck_manual_judgment_review_reason"),
            # 취소 세 값은 함께 있거나 함께 없다. 취소된 판단에는 셋 모두 필요하다.
            sa.CheckConstraint(
                "(revoked_at IS NULL) = (revoke_reason IS NULL) AND (revoked_at IS NULL) = (revoked_by IS NULL)"
                " AND (status = 'revoked') = (revoked_at IS NOT NULL)",
                name="ck_manual_judgment_revocation",
            ),
            schema=schema,
        )
        # 도로·차량마다 적용 중인 판단은 하나뿐이다(03 §641 부분 UNIQUE).
        op.execute(f"CREATE UNIQUE INDEX uq_manual_judgment_active ON {schema}.manual_judgment "
                   "(road_segment_id, vehicle_profile_id) WHERE status = 'active'")
        op.create_index("ix_manual_judgment_history", "manual_judgment",
                        ["road_segment_id", "vehicle_profile_id", "created_at", "id"], schema=schema)
        op.add_column("road_status", sa.Column("active_manual_judgment_id", sa.Text(), nullable=True),
                      schema=schema)
        # 같은 도로·차량의 판단만 가리킨다. NULL이면 검사하지 않는다(MATCH SIMPLE).
        op.create_foreign_key(
            "fk_road_status_active_manual_judgment", "road_status", "manual_judgment",
            ["active_manual_judgment_id", "road_segment_id", "vehicle_profile_id"],
            ["id", "road_segment_id", "vehicle_profile_id"],
            source_schema=schema, referent_schema=schema,
        )
        op.execute(f"GRANT SELECT, INSERT, UPDATE ({UPDATABLE}) ON {schema}.manual_judgment TO {API_ROLE}")
        op.execute(f"GRANT SELECT ON {schema}.manual_judgment TO {READONLY_ROLE}")
        op.execute(f"GRANT UPDATE (active_manual_judgment_id) ON {schema}.road_status TO {API_ROLE}")


def downgrade() -> None:
    raise CommandError("Downgrade would drop manual judgment history; "
                       "use a reviewed recovery migration.")
