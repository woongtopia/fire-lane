"""촬영 회차에 이번에 찍을 도로 목록을 선택으로 둔다(09 §2.2, DECISIONS §418).

Revision ID: e7c41a9d3b52
Revises: 8f31c74b6ea2
Create Date: 2026-11-05

- capture_request.road_segment_ids: GIS가 안전 경로에서 고른 도로 ID 배열. 값이 있으면 3D는
  요청 CCTV의 방향 중 이 도로를 찍는 방향만 촬영·분석한다. null이면 지금처럼 모든 방향이다.
  이 열 이전의 회차는 null이다(전체 방향으로 진행한 기록).
- 회차를 만든 뒤에는 바꾸지 않는다. API의 열 단위 UPDATE 권한에 넣지 않는다.
- 권한: API는 capture_request에 이미 표 단위 추가·조회, 조회 계정은 표 단위 조회 권한이 있어
  새 권한이 필요 없다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "e7c41a9d3b52"
down_revision: str | Sequence[str] | None = "8f31c74b6ea2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.add_column("capture_request",
                      sa.Column("road_segment_ids", postgresql.JSONB(), nullable=True),
                      schema=schema)
        op.create_check_constraint(
            "ck_capture_request_roads", "capture_request",
            "road_segment_ids IS NULL OR (jsonb_typeof(road_segment_ids) = 'array' "
            "AND jsonb_array_length(road_segment_ids) > 0)",
            schema=schema,
        )


def downgrade() -> None:
    raise CommandError("Downgrade would discard the roads requested by capture rounds; "
                       "use a reviewed recovery migration.")
