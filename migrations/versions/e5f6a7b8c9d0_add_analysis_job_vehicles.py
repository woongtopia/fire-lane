"""한 분석 작업이 등록된 팀 차량 모두의 도로 상태를 기록하게 한다(DECISIONS §373).

Revision ID: e5f6a7b8c9d0
Revises: d4e5f6a7b8c9
Create Date: 2026-10-28

통행 폭은 사진에서 한 번 나오고 차량별 판정은 같은 폭에서 0.3m를 빼고 차 폭과 비교할 뿐이다.
모델을 한 번 돌려 요청 차량 밖의 등록 차량(중형·경형)도 함께 판정한다.

- analysis_job_vehicle: 요청 차량(analysis_job.vehicle_profile_id) 밖에 같은 작업이 함께 판정하는
  차량과 그 차량 도로 상태의 접수 순번·게시 기준 버전. 요청 차량은 지금처럼 analysis_job에 있다.
  이 표가 없던 작업은 요청 차량만 판정한다.
- analysis_result: 작업당 결과 하나(uq_analysis_result_job)를 작업·차량당 하나로 바꾼다.
- 권한: API는 analysis_job_vehicle을 추가·조회만, 조회 계정은 조회만 한다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError

revision: str = "e5f6a7b8c9d0"
down_revision: str | Sequence[str] | None = "d4e5f6a7b8c9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.create_table(
            "analysis_job_vehicle",
            sa.Column("analysis_job_id", sa.Text(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("input_sequence", sa.BigInteger(), nullable=False),
            sa.Column("publish_base_version", sa.BigInteger(), nullable=False),
            sa.PrimaryKeyConstraint("analysis_job_id", "vehicle_profile_id",
                                    name="pk_analysis_job_vehicle"),
            sa.ForeignKeyConstraint(["analysis_job_id"], [f"{schema}.analysis_job.id"],
                                    name="fk_analysis_job_vehicle_job"),
            sa.ForeignKeyConstraint(["vehicle_profile_id"], [f"{schema}.vehicle_profile.id"],
                                    name="fk_analysis_job_vehicle_vehicle"),
            sa.CheckConstraint("input_sequence > 0 AND publish_base_version >= 0",
                               name="ck_analysis_job_vehicle_sequence"),
            schema=schema,
        )
        op.drop_constraint("uq_analysis_result_job", "analysis_result", type_="unique", schema=schema)
        op.create_unique_constraint("uq_analysis_result_job_vehicle", "analysis_result",
                                    ["analysis_job_id", "vehicle_profile_id"], schema=schema)
        op.execute(f"GRANT SELECT, INSERT ON {schema}.analysis_job_vehicle TO {API_ROLE}")
        op.execute(f"GRANT SELECT ON {schema}.analysis_job_vehicle TO {READONLY_ROLE}")


def downgrade() -> None:
    raise CommandError("Downgrade would drop per-vehicle analysis results; "
                       "use a reviewed recovery migration.")
