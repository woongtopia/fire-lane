"""가상 CCTV 표와 시나리오 삭제 기록 표를 두 데이터셋에 만든다(09 §2.1, #370).

Revision ID: d2e3f4a5b6c7
Revises: fa99c51b9ed0
Create Date: 2026-11-05

- virtual_camera: 3D가 설치 때 만든 ID·위경도·방향·연결 도로를 simulation 시나리오에 연결한다.
  같은 ID는 한 시나리오 안에서만 유일하다. 장면을 다시 저장하면 새 시나리오가 같은 카메라
  ID를 다시 등록하므로 (scenario_id, id)가 기본키다. real 스키마에도 같은 표를 두지만
  HTTP 기능은 simulation만 허용한다.
- scenario_deletion: 시나리오 전체 삭제의 기록. 한 트랜잭션에서 DB 행 삭제와 함께 남기므로
  실패한 삭제는 기록도 남지 않고, 기록이 있으면 DB 삭제는 끝난 것이다. 파일 정리 결과는
  storage_object 장부(discarded·cleanup_failed)와 감사 사건이 보여 준다.
- 권한: API 계정에 시나리오 연쇄 삭제에 필요한 DELETE를 simulation 표에만 준다. real에는
  시나리오 삭제가 없으므로 DELETE를 주지 않는다. route 표는 DELETE를 주지 않는다(참조가 있으면
  삭제 거부). 이 revision은 dev 반영 전에 범위를 simulation으로 좁혔다(DECISIONS §412).
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "d2e3f4a5b6c7"
down_revision: str | Sequence[str] | None = "fa99c51b9ed0"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
# 3D virtual-camera-state.js가 만드는 ID 형식: virtual-cctv-<설치 세션>-<번호>.
VIRTUAL_CAMERA_ID_PATTERN = r"^virtual-cctv-[A-Za-z0-9_.-]{1,128}-[1-9][0-9]{0,5}$"
# 시나리오 삭제가 지우는 표. 사진·분석 이력을 지우는 권한이므로 HTTP 기능 밖에서 쓰지 않는다.
# 시나리오 삭제는 simulation에만 있으므로 이 스키마에만 준다.
CASCADE_DELETE_SCHEMA = "simulation"
CASCADE_DELETE_TABLES = (
    "scenario", "virtual_camera", "photo", "photo_revision",
    "analysis_job", "analysis_job_vehicle", "analysis_result",
)


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.create_table(
            "virtual_camera",
            sa.Column("scenario_id", sa.Text(), nullable=False),
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("display_number", sa.Integer(), nullable=False),
            sa.Column("longitude", sa.Double(), nullable=False),
            sa.Column("latitude", sa.Double(), nullable=False),
            sa.Column("heading_deg", sa.Double(), nullable=False),
            sa.Column("road_segment_id", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("created_by", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("scenario_id", "id", name="pk_virtual_camera"),
            sa.UniqueConstraint("scenario_id", "display_number", name="uq_virtual_camera_display"),
            sa.ForeignKeyConstraint(["scenario_id"], [f"{schema}.scenario.id"],
                                    name="fk_virtual_camera_scenario"),
            sa.ForeignKeyConstraint(["road_segment_id"], [f"{schema}.road_segment.id"],
                                    name="fk_virtual_camera_road"),
            sa.CheckConstraint(f"id ~ '{VIRTUAL_CAMERA_ID_PATTERN}'", name="ck_virtual_camera_id"),
            sa.CheckConstraint("display_number BETWEEN 1 AND 999999", name="ck_virtual_camera_display"),
            sa.CheckConstraint("longitude BETWEEN -180 AND 180 AND latitude BETWEEN -90 AND 90",
                               name="ck_virtual_camera_position"),
            sa.CheckConstraint("heading_deg >= 0 AND heading_deg < 360", name="ck_virtual_camera_heading"),
            schema=schema,
        )
        op.create_table(
            "scenario_deletion",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("scenario_id", sa.Text(), nullable=False),
            sa.Column("scenario_name", sa.Text(), nullable=False),
            sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("deleted_by", sa.Text(), nullable=False),
            sa.Column("virtual_camera_count", sa.Integer(), nullable=False),
            sa.Column("photo_count", sa.Integer(), nullable=False),
            sa.Column("analysis_job_count", sa.Integer(), nullable=False),
            sa.Column("analysis_result_count", sa.Integer(), nullable=False),
            sa.Column("object_count", sa.Integer(), nullable=False),
            sa.Column("changed_roads", JSONB(), nullable=False),
            sa.PrimaryKeyConstraint("id", name="pk_scenario_deletion"),
            sa.CheckConstraint(
                "virtual_camera_count >= 0 AND photo_count >= 0 AND analysis_job_count >= 0 "
                "AND analysis_result_count >= 0 AND object_count >= 0",
                name="ck_scenario_deletion_counts",
            ),
            sa.CheckConstraint("jsonb_typeof(changed_roads) = 'array'",
                               name="ck_scenario_deletion_changed_roads"),
            schema=schema,
        )
        op.execute(f"GRANT SELECT, INSERT ON {schema}.virtual_camera TO {API_ROLE}")
        op.execute(f"GRANT SELECT, INSERT ON {schema}.scenario_deletion TO {API_ROLE}")
        for table in ("virtual_camera", "scenario_deletion"):
            op.execute(f"GRANT SELECT ON {schema}.{table} TO {READONLY_ROLE}")
    for table in CASCADE_DELETE_TABLES:
        op.execute(f"GRANT DELETE ON {CASCADE_DELETE_SCHEMA}.{table} TO {API_ROLE}")


def downgrade() -> None:
    raise CommandError("Downgrade would drop virtual cameras and deletion records; "
                       "use a reviewed recovery migration.")
