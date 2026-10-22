"""create road status base tables

Revision ID: 08cd76afdc45
Revises: f27a539f0009
Create Date: 2026-10-22 11:00:00.000000

도로 상태 조회의 기준 표 4개다(#250 1단계, DECISIONS §315). 열과 제약은 03 §3.1·§3.2·
§3.4·§3.19를 따른다. road_status에서 분석 결과·기준 사진·사람 판단을 가리키는 열은 해당
표(photo·analysis_result·manual_judgment)가 생길 때 외래키와 함께 추가한다. 실행 계정에는
조회만 허용하고, 자료는 표 소유 계정으로 tools/db_load_roads.py가 넣는다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError
from sqlalchemy.dialects.postgresql import JSONB

# revision identifiers, used by Alembic.
revision: str = "08cd76afdc45"
down_revision: str | Sequence[str] | None = "f27a539f0009"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 마이그레이션은 이력이므로 작성 당시 이름을 고정한다.
DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
TABLES = ("road_node", "road_segment", "vehicle_profile", "road_status")


def _finite_positive(column: str) -> str:
    # PostgreSQL의 NaN은 모든 수보다 크게 비교되므로 상한도 함께 둬야 NaN·Infinity가 막힌다.
    return f"{column} > 0 AND {column} < 'Infinity'::double precision"


def upgrade() -> None:
    """두 고정 데이터셋에 같은 구조를 만들고 실행·조회 계정에 조회만 허용한다."""
    for schema_name in DATA_SCHEMAS:
        op.create_table(
            "road_node",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("label", sa.Text(), nullable=True),
            sa.Column("longitude", sa.Double(), nullable=True),
            sa.Column("latitude", sa.Double(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_road_node"),
            sa.CheckConstraint("longitude BETWEEN -180 AND 180", name="ck_road_node_longitude"),
            sa.CheckConstraint("latitude BETWEEN -90 AND 90", name="ck_road_node_latitude"),
            schema=schema_name,
        )
        op.create_table(
            "road_segment",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("name", sa.Text(), nullable=True),
            sa.Column("from_node_id", sa.Text(), nullable=False),
            sa.Column("to_node_id", sa.Text(), nullable=False),
            sa.Column("length_m", sa.Double(), nullable=False),
            sa.Column("direction", sa.Text(), nullable=False),
            sa.Column("geometry_json", JSONB(), nullable=True),
            sa.Column("reference_width_m", sa.Double(), nullable=True),
            sa.Column("source_ref", sa.Text(), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_road_segment"),
            sa.ForeignKeyConstraint(["from_node_id"], [f"{schema_name}.road_node.id"],
                                    name="fk_road_segment_from_node"),
            sa.ForeignKeyConstraint(["to_node_id"], [f"{schema_name}.road_node.id"],
                                    name="fk_road_segment_to_node"),
            sa.CheckConstraint(_finite_positive("length_m"), name="ck_road_segment_length"),
            sa.CheckConstraint("direction IN ('forward', 'both')", name="ck_road_segment_direction"),
            sa.CheckConstraint(_finite_positive("reference_width_m"), name="ck_road_segment_width"),
            sa.CheckConstraint("from_node_id <> to_node_id", name="ck_road_segment_ends"),
            schema=schema_name,
        )
        op.create_table(
            "vehicle_profile",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("name", sa.Text(), nullable=False),
            sa.Column("input_width_m", sa.Double(), nullable=True),
            sa.Column("width_basis", sa.Text(), nullable=False),
            sa.Column("source_ref", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                      server_default=sa.text("CURRENT_TIMESTAMP")),
            sa.PrimaryKeyConstraint("id", name="pk_vehicle_profile"),
            sa.CheckConstraint(_finite_positive("input_width_m"), name="ck_vehicle_profile_width"),
            sa.CheckConstraint(
                "width_basis IN ('body', 'mirror_included', 'unknown')",
                name="ck_vehicle_profile_width_basis",
            ),
            schema=schema_name,
        )
        op.create_table(
            "road_status",
            sa.Column("road_segment_id", sa.Text(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("version", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("latest_input_sequence", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("observation_state", sa.Text(), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False,
                      server_default=sa.text("CURRENT_TIMESTAMP")),
            sa.PrimaryKeyConstraint("road_segment_id", "vehicle_profile_id", name="pk_road_status"),
            sa.ForeignKeyConstraint(["road_segment_id"], [f"{schema_name}.road_segment.id"],
                                    name="fk_road_status_road_segment"),
            sa.ForeignKeyConstraint(["vehicle_profile_id"], [f"{schema_name}.vehicle_profile.id"],
                                    name="fk_road_status_vehicle_profile"),
            sa.CheckConstraint("version >= 0", name="ck_road_status_version"),
            sa.CheckConstraint("latest_input_sequence >= 0", name="ck_road_status_input_sequence"),
            sa.CheckConstraint(
                "observation_state IN ('current', 'review_required', 'missing')",
                name="ck_road_status_observation_state",
            ),
            schema=schema_name,
        )
        # 차량 하나의 상태를 도로 ID 순서로 나눠 읽는다(GET /roads/status).
        op.create_index(
            "ix_road_status_vehicle_road", "road_status",
            ["vehicle_profile_id", "road_segment_id"], schema=schema_name,
        )

        for table in TABLES:
            op.execute(f"GRANT SELECT ON {schema_name}.{table} TO {API_ROLE}")
            op.execute(f"GRANT SELECT ON {schema_name}.{table} TO {READONLY_ROLE}")


def downgrade() -> None:
    """GIS·프로필에서 다시 넣을 수 있는 기준 자료만 있을 때 표를 지운다.

    도로 상태가 한 번이라도 바뀌었으면(version > 0) 기록 보존을 위해 중단한다.
    """
    connection = op.get_bind()
    for schema_name in DATA_SCHEMAS:
        changed = connection.execute(
            sa.text(f"SELECT count(*) FROM {schema_name}.road_status WHERE version > 0")
        ).scalar_one()
        if changed:
            raise CommandError(
                f"{schema_name}.road_status has recorded changes; "
                "use a reviewed recovery migration."
            )
    for schema_name in DATA_SCHEMAS:
        for table in reversed(TABLES):
            op.drop_table(table, schema=schema_name)
