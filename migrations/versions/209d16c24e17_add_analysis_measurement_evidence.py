"""분석 결과마다 그 실행의 폭 계산 근거(측정선)를 함께 보존한다(DECISIONS §385).

Revision ID: 209d16c24e17
Revises: bf8dfba43a6e
Create Date: 2026-10-30

- analysis_result.measurement_evidence: 폭 계산기(tools/estimate_photo_width.mjs)가 낸
  `firelane.photo-width.v2` 기록 그대로다. ROI 네 꼭짓점·검사한 마스크 행(scan)·가장 좁은 줄의
  기준선과 남은 통로 선(bottleneck)·비율·사유를 원본 사진 픽셀 좌표로 담는다. 사진 바이트·경로는 없다.
- segmentation_preview(§382)와 같은 때 넣는다. 폭을 못 구한 실행도 사유를 보이려고 넣는다.
  한 실행이 판정한 차량별 결과 행에 같은 값을 넣는다.
- 이 열 이전의 결과와 실행 오류로 끝난 결과는 null이다. 과거 결과는 채우지 않는다(화면은 재분석 필요로 표시).
- 권한: API는 analysis_result에 이미 표 단위 추가·조회 권한이 있어 새 권한이 필요 없다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "209d16c24e17"
down_revision: str | Sequence[str] | None = "bf8dfba43a6e"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
MEASUREMENT_SCHEMA = "firelane.photo-width.v2"


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.add_column("analysis_result",
                      sa.Column("measurement_evidence", postgresql.JSONB(), nullable=True),
                      schema=schema)
        op.create_check_constraint(
            "ck_analysis_result_measurement_evidence", "analysis_result",
            # segmentation_preview와 같이 포함(@>) 비교로 schema 키가 없는 객체를 막는다.
            f"measurement_evidence IS NULL OR (jsonb_typeof(measurement_evidence) = 'object' "
            f"AND measurement_evidence @> '{{\"schema\": \"{MEASUREMENT_SCHEMA}\"}}'::jsonb)",
            schema=schema,
        )


def downgrade() -> None:
    raise CommandError("Downgrade would discard stored measurement evidence; "
                       "use a reviewed recovery migration.")
