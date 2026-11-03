"""SegFormer + DaCUP 분석 설정을 새 config_id로 더하고 그 장애물 마스크를 보존한다(DECISIONS §396).

Revision ID: b250c46c0794
Revises: 209d16c24e17
Create Date: 2026-10-30

- analysis_config `cfg-segformer-dacup-corridor-v1`: SegFormer 분할에 DaCUP w/o-inpaint 장애물 마스크
  (score > 0.5 픽셀은 통로에서 제외)를 더해 폭을 계산한다. 차감 0.3m·노랑 상한 0.3m는 기존 설정과 같다.
  기존 `cfg-segformer-b0-corridor-v1`과 그 결과는 바꾸지 않는다. 계산 방식이 다르므로 새 ID로 나눈다.
- analysis_result.obstacle_mask: 새 설정 실행이 폭 계산에 쓴 `firelane.obstacle-mask.v1` 기록 그대로다.
  SegFormer 마스크와 같은 격자의 0/1 RLE이며 사진 바이트·경로는 없다. 기존 설정 결과는 null이다.
- 권한: API는 analysis_config 조회, analysis_result 표 단위 추가·조회 권한이 이미 있다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "b250c46c0794"
down_revision: str | Sequence[str] | None = "209d16c24e17"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
CONFIG_ID = "cfg-segformer-dacup-corridor-v1"
OBSTACLE_SCHEMA = "firelane.obstacle-mask.v1"


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        # 설정은 마이그레이션이 넣고 API 계정은 읽기만 한다(c3d4e5f6a7b8과 같은 방식).
        op.execute(
            f"INSERT INTO {schema}.analysis_config "
            "(id, algorithm_version, passage_deduction_m, vehicle_width_rule, "
            "yellow_upper_m, passage_rule) VALUES "
            f"('{CONFIG_ID}', 'segformer-b0-dacup-woinpaint-corridor-v1', 0.3, "
            "'vehicle_profile.input_width_m', 0.3, "
            "'raw_free_width_m_minus_0.3m_once')"
        )
        op.add_column("analysis_result",
                      sa.Column("obstacle_mask", postgresql.JSONB(), nullable=True),
                      schema=schema)
        op.create_check_constraint(
            "ck_analysis_result_obstacle_mask", "analysis_result",
            f"obstacle_mask IS NULL OR (jsonb_typeof(obstacle_mask) = 'object' "
            f"AND obstacle_mask @> '{{\"schema\": \"{OBSTACLE_SCHEMA}\"}}'::jsonb)",
            schema=schema,
        )


def downgrade() -> None:
    raise CommandError("Downgrade would discard DaCUP results and their config; "
                       "use a reviewed recovery migration.")
