"""도착지 촬영 요청의 한 회차를 데이터셋별로 저장한다(09 §2.2, DECISIONS §377).

Revision ID: bf8dfba43a6e
Revises: 7c2d91e4a6b8
Create Date: 2026-10-29

- capture_request: GIS가 도착지 반경 안 CCTV로 만든 촬영 한 회차. 지정 3D 탭이 수령해 방향별
  사진·분석 진행을 items로 보고한다. 같은 데이터셋에는 미종료(pending·running) 회차가 하나뿐이다.
- 상태: pending → running → completed·partial·failed, 또는 cancelled. 시간 초과는 expired다.
  만료는 조회 때 expires_at으로 판정하고, 다음 회차를 만들 때 expired로 적는다.
- 권한: API는 추가·조회와 진행 열(status, version, items, claimed_by, claimed_at, updated_at,
  expires_at) 수정만, 조회 계정은 조회만 한다. 삭제는 누구에게도 주지 않는다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "bf8dfba43a6e"
down_revision: str | Sequence[str] | None = "7c2d91e4a6b8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
UPDATABLE = "status, version, items, claimed_by, claimed_at, updated_at, expires_at"


def upgrade() -> None:
    for schema in DATA_SCHEMAS:
        op.create_table(
            "capture_request",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("context_id", sa.Text(), nullable=False),
            sa.Column("executor_tab_id", sa.Text(), nullable=False),
            sa.Column("scenario_id", sa.Text(), nullable=False),
            sa.Column("destination_lon", sa.Double(), nullable=False),
            sa.Column("destination_lat", sa.Double(), nullable=False),
            sa.Column("radius_m", sa.Double(), nullable=False),
            sa.Column("camera_ids", postgresql.JSONB(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("config_id", sa.Text(), nullable=False),
            sa.Column("requested_by", sa.Text(), nullable=False),
            sa.Column("status", sa.Text(), nullable=False),
            sa.Column("version", sa.BigInteger(), nullable=False),
            sa.Column("items", postgresql.JSONB(), nullable=False),
            sa.Column("claimed_by", sa.Text(), nullable=True),
            sa.Column("claimed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            # 차량·분석 설정은 만들 때 서비스가 확인한다. 외래키를 두지 않아 다른 표의 정리·재적재와
            # 묶이지 않는다(차량·설정 행은 지우지 않는다).
            sa.PrimaryKeyConstraint("id", name="pk_capture_request"),
            sa.CheckConstraint(
                "destination_lon BETWEEN -180 AND 180 AND destination_lat BETWEEN -90 AND 90",
                name="ck_capture_request_destination",
            ),
            sa.CheckConstraint("radius_m > 0 AND radius_m < 'Infinity'::float8",
                               name="ck_capture_request_radius"),
            sa.CheckConstraint("jsonb_typeof(camera_ids) = 'array' AND jsonb_array_length(camera_ids) > 0",
                               name="ck_capture_request_cameras"),
            sa.CheckConstraint("jsonb_typeof(items) = 'array'", name="ck_capture_request_items"),
            sa.CheckConstraint(
                "status IN ('pending', 'running', 'completed', 'partial', 'failed', 'cancelled', 'expired')",
                name="ck_capture_request_status",
            ),
            sa.CheckConstraint("version >= 1", name="ck_capture_request_version"),
            sa.CheckConstraint("(claimed_by IS NULL) = (claimed_at IS NULL)",
                               name="ck_capture_request_claim_pair"),
            sa.CheckConstraint(
                "status NOT IN ('running', 'completed', 'partial', 'failed') OR claimed_by IS NOT NULL",
                name="ck_capture_request_claimed",
            ),
            sa.CheckConstraint("expires_at > created_at AND updated_at >= created_at",
                               name="ck_capture_request_times"),
            schema=schema,
        )
        # 같은 데이터셋의 미종료 회차는 하나뿐이다. 동시에 두 요청이 와도 DB가 하나만 남긴다.
        op.execute(f"CREATE UNIQUE INDEX uq_capture_request_active ON {schema}.capture_request "
                   "((true)) WHERE status IN ('pending', 'running')")
        op.create_index("ix_capture_request_tab", "capture_request",
                        ["executor_tab_id", "created_at"], schema=schema)
        op.execute(f"GRANT SELECT, INSERT, UPDATE ({UPDATABLE}) ON {schema}.capture_request TO {API_ROLE}")
        op.execute(f"GRANT SELECT ON {schema}.capture_request TO {READONLY_ROLE}")


def downgrade() -> None:
    raise CommandError("Downgrade would drop capture request history; "
                       "use a reviewed recovery migration.")
