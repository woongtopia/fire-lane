"""create route query tables

Revision ID: 1196c86d82e2
Revises: 08cd76afdc45
Create Date: 2026-10-22 18:00:00.000000

경로 API(09 §4.2~§4.4)를 DB에 연결하는 표 4개다(DECISIONS §336). 열과 제약은 03 §3.9~§3.12를
따른다. 분석 작업·분석 결과·사람 판단을 가리키는 열(route_query의 analysis_request_id·
client_run_id·analysis_requested_at·deadline_at, route_segment의 analysis_result_id·
manual_judgment_id)은 그 표가 생길 때 외래키와 함께 추가한다(§315와 같은 이유). 그때까지
route_segment는 성공 분석(succeeded)을 받지 않는다.

03에 없는 열: route_query.requested_by(요청 주체), claim_token·claimed_at(계산 실행 소유).
고정한 도로 상태 스냅샷은 비공개 저장소의 근거 파일이며 state_snapshot_key가 장부를 가리킨다.
실행 계정에는 추가·조회와 계산 결과 확정에 필요한 열의 수정만 허용하고 삭제는 주지 않는다.
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError

# revision identifiers, used by Alembic.
revision: str = "1196c86d82e2"
down_revision: str | Sequence[str] | None = "08cd76afdc45"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 마이그레이션은 이력이므로 작성 당시 이름을 고정한다.
DATA_SCHEMAS = ("real", "simulation")
API_ROLE = "firelane_api"
READONLY_ROLE = "firelane_readonly"
TABLES = ("control_session", "route_query", "route_candidate", "route_segment")
# 실행 계정의 권한. 수정은 계산 결과 확정(route_query)에 쓰는 열만 연다.
API_GRANTS = {
    "control_session": "SELECT, INSERT",
    "route_query": "SELECT, INSERT, UPDATE (job_status, route_status, reason_code, claim_token, claimed_at)",
    "route_candidate": "SELECT, INSERT",
    "route_segment": "SELECT, INSERT",
}


def _finite_non_negative(column: str) -> str:
    # PostgreSQL의 NaN은 모든 수보다 크게 비교되므로 상한도 함께 둬야 NaN·Infinity가 막힌다.
    return f"{column} >= 0 AND {column} < 'Infinity'::double precision"


def upgrade() -> None:
    """두 고정 데이터셋에 같은 구조를 만들고 실행 계정에 최소 권한을 준다."""
    for schema_name in DATA_SCHEMAS:
        op.create_table(
            "control_session",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("created_by", sa.Text(), nullable=False),
            sa.Column("selection_version", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("selection_status", sa.Text(), nullable=False, server_default="unselected"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("id", name="pk_control_session"),
            sa.CheckConstraint("selection_version >= 0", name="ck_control_session_version"),
            sa.CheckConstraint(
                "selection_status IN ('unselected', 'selected', 'needs_refresh')",
                name="ck_control_session_status",
            ),
            schema=schema_name,
        )
        op.create_table(
            "route_query",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("control_session_id", sa.Text(), nullable=False),
            sa.Column("request_key", sa.Text(), nullable=False),
            sa.Column("request_fingerprint", sa.Text(), nullable=False),
            sa.Column("state_snapshot_key", sa.Text(), nullable=True),
            sa.Column("road_graph_version", sa.Text(), nullable=False),
            sa.Column("route_status", sa.Text(), nullable=True),
            sa.Column("origin_node_id", sa.Text(), nullable=False),
            sa.Column("destination_node_id", sa.Text(), nullable=False),
            sa.Column("vehicle_profile_id", sa.Text(), nullable=False),
            sa.Column("job_status", sa.Text(), nullable=False),
            sa.Column("requested_by", sa.Text(), nullable=False),
            sa.Column("requested_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("gis_displayed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("retry_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("elapsed_ms", sa.Double(), nullable=True),
            sa.Column("reason_code", sa.Text(), nullable=True),
            sa.Column("claim_token", sa.Text(), nullable=True),
            sa.Column("claimed_at", sa.DateTime(timezone=True), nullable=True),
            sa.PrimaryKeyConstraint("id", name="pk_route_query"),
            sa.UniqueConstraint("control_session_id", "request_key", name="uq_route_query_session_key"),
            sa.UniqueConstraint("id", "control_session_id", name="uq_route_query_id_session"),
            sa.ForeignKeyConstraint(["control_session_id"], [f"{schema_name}.control_session.id"],
                                    name="fk_route_query_control_session"),
            sa.ForeignKeyConstraint(["state_snapshot_key"], [f"{schema_name}.storage_object.object_key"],
                                    name="fk_route_query_state_snapshot"),
            sa.ForeignKeyConstraint(["origin_node_id"], [f"{schema_name}.road_node.id"],
                                    name="fk_route_query_origin_node"),
            sa.ForeignKeyConstraint(["destination_node_id"], [f"{schema_name}.road_node.id"],
                                    name="fk_route_query_destination_node"),
            sa.ForeignKeyConstraint(["vehicle_profile_id"], [f"{schema_name}.vehicle_profile.id"],
                                    name="fk_route_query_vehicle_profile"),
            sa.CheckConstraint(
                "job_status IN ('queued', 'running', 'retrying', 'completed', 'stopped', 'failed')",
                name="ck_route_query_job_status",
            ),
            sa.CheckConstraint(
                "route_status IS NULL OR route_status IN ('available', 'unreachable')",
                name="ck_route_query_route_status",
            ),
            # 09 §4.4: 경로 결과는 정상 완료에만 있고, 진행 중·실패에는 없다.
            sa.CheckConstraint(
                "(job_status = 'completed') = (route_status IS NOT NULL)",
                name="ck_route_query_completed_status",
            ),
            # 03 §3.10: 완료한 조회는 계산에 고정한 스냅샷 근거가 있어야 한다.
            sa.CheckConstraint(
                "job_status <> 'completed' OR state_snapshot_key IS NOT NULL",
                name="ck_route_query_snapshot",
            ),
            sa.CheckConstraint("retry_count BETWEEN 0 AND 2", name="ck_route_query_retry_count"),
            sa.CheckConstraint(_finite_non_negative("elapsed_ms"), name="ck_route_query_elapsed"),
            # 계산 실행 소유는 running일 때만 있다.
            sa.CheckConstraint(
                "(job_status = 'running') = (claim_token IS NOT NULL)",
                name="ck_route_query_claim",
            ),
            schema=schema_name,
        )
        op.create_table(
            "route_candidate",
            sa.Column("id", sa.Text(), nullable=False),
            sa.Column("query_id", sa.Text(), nullable=False),
            sa.Column("route_type", sa.Text(), nullable=False),
            sa.Column("status", sa.Text(), nullable=False),
            sa.Column("guidance_end_node_id", sa.Text(), nullable=False),
            sa.Column("distance_m", sa.Double(), nullable=False),
            sa.Column("duration_s", sa.Double(), nullable=True),
            sa.Column("time_basis", sa.Text(), nullable=True),
            sa.Column("policy_version", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("id", name="pk_route_candidate"),
            sa.UniqueConstraint("id", "query_id", name="uq_route_candidate_id_query"),
            # 현재 MVP는 조회당 후보 최대 1개다(03 §4.1).
            sa.UniqueConstraint("query_id", name="uq_route_candidate_query"),
            sa.ForeignKeyConstraint(["query_id"], [f"{schema_name}.route_query.id"],
                                    name="fk_route_candidate_query"),
            sa.ForeignKeyConstraint(["guidance_end_node_id"], [f"{schema_name}.road_node.id"],
                                    name="fk_route_candidate_end_node"),
            sa.CheckConstraint("route_type IN ('fast', 'safe')", name="ck_route_candidate_type"),
            sa.CheckConstraint("status IN ('draft', 'ready', 'stale')", name="ck_route_candidate_status"),
            sa.CheckConstraint(_finite_non_negative("distance_m"), name="ck_route_candidate_distance"),
            sa.CheckConstraint(_finite_non_negative("duration_s"), name="ck_route_candidate_duration"),
            sa.CheckConstraint("duration_s IS NULL OR time_basis IS NOT NULL",
                               name="ck_route_candidate_time_basis"),
            schema=schema_name,
        )
        op.create_table(
            "route_segment",
            sa.Column("route_candidate_id", sa.Text(), nullable=False),
            sa.Column("sequence_no", sa.Integer(), nullable=False),
            sa.Column("road_segment_id", sa.Text(), nullable=False),
            sa.Column("direction", sa.Text(), nullable=False),
            sa.Column("snapshot_color", sa.Text(), nullable=True),
            sa.Column("has_cctv", sa.Boolean(), nullable=False),
            sa.Column("road_status_version", sa.BigInteger(), nullable=False),
            sa.Column("effective_passability", sa.Text(), nullable=False),
            sa.Column("analysis_state", sa.Text(), nullable=False),
            sa.PrimaryKeyConstraint("route_candidate_id", "sequence_no", name="pk_route_segment"),
            sa.ForeignKeyConstraint(["route_candidate_id"], [f"{schema_name}.route_candidate.id"],
                                    name="fk_route_segment_candidate"),
            sa.ForeignKeyConstraint(["road_segment_id"], [f"{schema_name}.road_segment.id"],
                                    name="fk_route_segment_road_segment"),
            sa.CheckConstraint("sequence_no >= 1", name="ck_route_segment_sequence"),
            sa.CheckConstraint("direction IN ('forward', 'reverse')", name="ck_route_segment_direction"),
            sa.CheckConstraint(
                "snapshot_color IS NULL OR snapshot_color IN ('red', 'yellow', 'green')",
                name="ck_route_segment_color",
            ),
            sa.CheckConstraint("road_status_version >= 0", name="ck_route_segment_status_version"),
            sa.CheckConstraint(
                "effective_passability IN ('passable', 'impassable', 'review_required')",
                name="ck_route_segment_passability",
            ),
            sa.CheckConstraint(
                "analysis_state IN ('succeeded', 'no_observation', 'failed', 'pending')",
                name="ck_route_segment_analysis_state",
            ),
            # 03 §4.3: 성공 분석만 색이 있다. 성공 행은 analysis_result_id 열이 생길 때 받는다.
            sa.CheckConstraint("snapshot_color IS NULL", name="ck_route_segment_color_without_result"),
            sa.CheckConstraint("analysis_state <> 'succeeded'", name="ck_route_segment_no_analysis_yet"),
            schema=schema_name,
        )
        # 진행 중 조회만 다시 찾는다(재시작 복구·운영 확인).
        op.create_index("ix_route_query_job_status", "route_query", ["job_status", "requested_at"],
                        schema=schema_name)

        for table in TABLES:
            op.execute(f"GRANT {API_GRANTS[table]} ON {schema_name}.{table} TO {API_ROLE}")
            op.execute(f"GRANT SELECT ON {schema_name}.{table} TO {READONLY_ROLE}")


def downgrade() -> None:
    """경로 기록이 하나도 없을 때만 표를 지운다. 기록이 있으면 보존을 위해 중단한다."""
    connection = op.get_bind()
    for schema_name in DATA_SCHEMAS:
        for table in TABLES:
            rows = connection.execute(sa.text(f"SELECT count(*) FROM {schema_name}.{table}")).scalar_one()
            if rows:
                raise CommandError(
                    f"{schema_name}.{table} has route records; use a reviewed recovery migration."
                )
    for schema_name in DATA_SCHEMAS:
        for table in reversed(TABLES):
            op.drop_table(table, schema=schema_name)
