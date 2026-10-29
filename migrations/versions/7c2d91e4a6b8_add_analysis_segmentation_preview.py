"""분석 결과마다 그 실행의 SegFormer 결과를 함께 보존한다(DECISIONS §380).

Revision ID: 7c2d91e4a6b8
Revises: a7b8c9d0e1f2
Create Date: 2026-10-29

- analysis_result.segmentation_preview: 폭을 계산한 `firelane.segmentation-preview.v1` 기록.
  화소마다 Cityscapes 19개 분류(도로·보도·사람·차량 등)를 적은 RLE 라벨 지도(긴 변 최대 1024px)와
  라벨·모델 정보다. 사진 바이트·EXIF·경로는 없지만 사람·차량이 찍힌 자리는 분류로 남는다.
  real·simulation 모두 저장하며 real에서 숨기는 것은 화면의 일이다.
- 한 실행이 판정한 차량별 결과 행에 같은 값을 넣는다. 결과 ID 하나로 바로 찾게 하기 위해서다.
- 이 열 이전의 결과와 실행 오류로 끝난 결과(SegFormer·폭 계산 도구 실패, 의존성 없음 등)는 null이다.
  과거 결과는 채우지 않는다.
- 권한: API는 analysis_result에 이미 표 단위 추가·조회 권한이 있어 새 권한이 필요 없다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "7c2d91e4a6b8"
down_revision: str | Sequence[str] | None = "a7b8c9d0e1f2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
PREVIEW_SCHEMA = "firelane.segmentation-preview.v1"


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.add_column("analysis_result",
                      sa.Column("segmentation_preview", postgresql.JSONB(), nullable=True),
                      schema=schema)
        op.create_check_constraint(
            "ck_analysis_result_segmentation_preview", "analysis_result",
            # ->> 비교는 schema 키가 없으면 NULL이 되어 CHECK를 통과한다. 포함(@>) 비교로 막는다.
            f"segmentation_preview IS NULL OR (jsonb_typeof(segmentation_preview) = 'object' "
            f"AND segmentation_preview @> '{{\"schema\": \"{PREVIEW_SCHEMA}\"}}'::jsonb)",
            schema=schema,
        )


def downgrade() -> None:
    raise CommandError("Downgrade would discard stored segmentation results; "
                       "use a reviewed recovery migration.")
