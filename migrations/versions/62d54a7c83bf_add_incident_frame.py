"""출동별 사진 관측과 같은 방향의 확정 통행 상태(#448)."""
from itertools import groupby
from operator import itemgetter

import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError

revision: str = "62d54a7c83bf"
down_revision: str | None = "e7c41a9d3b52"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for schema in ("real", "simulation"):
        op.add_column("analysis_job", sa.Column("incident_id", sa.Text), schema=schema)
        op.add_column("analysis_job", sa.Column("direction_id", sa.Text), schema=schema)
        op.create_check_constraint("ck_job_incident_direction", "analysis_job",
                                   "(incident_id IS NULL) = (direction_id IS NULL)", schema=schema)
        op.create_foreign_key("fk_job_incident", "analysis_job", "incident", ["incident_id"], ["id"],
                              source_schema=schema, referent_schema=schema)
        op.create_table(
            "incident_frame",
            sa.Column("incident_id", sa.Text, nullable=False),
            sa.Column("photo_id", sa.Text, nullable=False),
            sa.Column("photo_version", sa.BigInteger, nullable=False),
            sa.Column("camera_id", sa.Text, nullable=False),
            sa.Column("direction_id", sa.Text, nullable=False),
            sa.Column("road_segment_id", sa.Text, nullable=False),
            sa.Column("frame_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("result_id", sa.Text),
            sa.Column("free_width_m", sa.Float),
            sa.Column("ai_color", sa.Text),
            sa.Column("comparison", sa.Text, nullable=False),
            sa.Column("confirmed_color", sa.Text),
            sa.Column("temporarily_excluded", sa.Boolean, nullable=False),
            sa.PrimaryKeyConstraint("incident_id", "photo_id"),
            sa.ForeignKeyConstraint(["incident_id"], [f"{schema}.incident.id"]),
            sa.ForeignKeyConstraint(["photo_id"], [f"{schema}.photo.id"], ondelete="CASCADE"),
            sa.CheckConstraint("ai_color IN ('red','yellow','green') AND "
                               "confirmed_color IN ('red','yellow','green')"),
            sa.CheckConstraint("(result_id IS NULL) = (ai_color IS NULL)"),
            sa.CheckConstraint("comparison IN ('changed','unchanged','unavailable')"),
            schema=schema,
        )
        op.create_index("ix_incident_frame_direction", "incident_frame",
                        ["incident_id", "camera_id", "direction_id", "road_segment_id", "frame_at", "photo_id"],
                        schema=schema)
        op.execute(f"GRANT SELECT, INSERT, UPDATE(ai_color,result_id,free_width_m,comparison,confirmed_color,temporarily_excluded) "
                   f"ON {schema}.incident_frame TO firelane_api")
        op.execute(f"GRANT SELECT ON {schema}.incident_frame TO firelane_readonly")

    restore_simulation_frames()


def _advance(confirmed, excluded, previous, color, comparison):
    """이 마이그레이션 시점의 확정 규칙. 이전 회차의 바이트가 같을 때만 무변화를 증명한다."""
    stable = previous == color and comparison == "unchanged"
    if excluded or confirmed == "red":
        if previous == color == "green":
            return "green", False
        if color == "red" and stable:
            return "red", False
        return confirmed, excluded
    if color is None:
        return confirmed, False
    if confirmed is None and color == "red":
        return None, True
    if confirmed is None or color == "green" or stable:
        return color, False
    return confirmed, False


def restore_simulation_frames() -> None:
    # 이전 회차에 명시된 방향·원본 측정 근거가 일치하는 사진만 AI 색을 복원한다.
    connection = op.get_bind()
    frames = connection.execute(sa.text("""
        WITH frames AS (
            SELECT c.incident_id,c.vehicle_profile_id,c.config_id,c.scenario_id,p.id AS photo_id,
                   c.updated_at AS reported_at,c.id AS capture_id,
                   p.camera_id,p.road_segment_id,i->>'direction_id' AS direction_id,p.captured_at,p.sha256,
                   i->>'analysis_status' AS status,i->>'job_id' AS job_id,i->>'analysis_result_id' AS result_id,
                   i->>'analysis_photo_id' AS source_id,i->>'client_run_id' AS run_id
            FROM simulation.capture_request c JOIN simulation.incident incident ON incident.id=c.incident_id
            CROSS JOIN LATERAL jsonb_array_elements(c.items) i JOIN simulation.photo p ON p.id=i->>'photo_id'
            WHERE c.status IN ('completed','partial','failed') AND p.version=1 AND p.source_kind='simulation'
              AND p.scenario_id=c.scenario_id AND c.scenario_id=incident.definition->>'scenario_id'
              AND c.vehicle_profile_id=incident.definition->>'vehicle_profile_id'
              AND p.road_segment_id=i->>'road_segment_id' AND p.camera_id=i->>'camera_id'
              AND p.scene_version=i->>'scene_version' AND p.captured_at=(i->>'captured_at')::timestamptz
              AND p.received_at>=c.created_at AND p.updated_at<=c.updated_at AND i->>'direction_id' IS NOT NULL
        ), measured AS (
            SELECT f.*,r.color,r.free_width_m FROM frames f
            JOIN simulation.analysis_job j ON j.id=f.job_id AND j.photo_id=f.photo_id AND j.client_run_id=f.run_id
            JOIN simulation.analysis_result r ON r.id=f.result_id AND r.analysis_job_id=j.id AND r.photo_id=f.photo_id
            WHERE f.status='succeeded' AND f.source_id=f.photo_id AND j.status='succeeded' AND r.status='succeeded'
              AND j.road_segment_id=f.road_segment_id AND r.vehicle_profile_id=f.vehicle_profile_id
              AND j.vehicle_profile_id=f.vehicle_profile_id AND r.config_id=f.config_id
              AND r.vehicle_width_state='confirmed' AND r.passage_deduction_state='applied'
              AND (r.publication_status='published' OR
                   (r.publication_status='history_only' AND r.publication_reason_code='superseded_input'))
              AND r.color IN ('red','yellow','green')
        ), observations AS (
            SELECT f.*,m.color,m.free_width_m FROM frames f LEFT JOIN measured m
              ON m.photo_id=f.source_id AND m.result_id=f.result_id AND m.job_id=f.job_id
             AND ((f.status='succeeded' AND f.photo_id=m.photo_id AND f.run_id=m.run_id) OR
                  (f.status='reused' AND f.sha256=m.sha256 AND m.captured_at<f.captured_at))
             AND (f.camera_id,f.direction_id,f.road_segment_id,f.vehicle_profile_id,f.scenario_id,f.config_id)=
                 (m.camera_id,m.direction_id,m.road_segment_id,m.vehicle_profile_id,m.scenario_id,m.config_id)
        ), photos AS (
            SELECT DISTINCT ON (incident_id,photo_id) * FROM observations
            ORDER BY incident_id,photo_id,(color IS NULL),reported_at,capture_id,direction_id
        )
        SELECT incident_id,camera_id,direction_id,road_segment_id,photo_id,captured_at,sha256,color,free_width_m,
               CASE WHEN color IS NOT NULL THEN result_id END AS result_id FROM photos
        ORDER BY incident_id,camera_id,direction_id,road_segment_id,captured_at,photo_id
    """)).mappings()
    insert = sa.text("""
        INSERT INTO simulation.incident_frame (incident_id,camera_id,direction_id,road_segment_id,photo_id,
            photo_version,frame_at,result_id,free_width_m,ai_color,confirmed_color,comparison,temporarily_excluded)
        VALUES (:incident_id,:camera_id,:direction_id,:road_segment_id,:photo_id,1,:captured_at,:result_id,
                :free_width_m,:color,:confirmed,:comparison,:excluded)
        ON CONFLICT (incident_id,photo_id) DO NOTHING
    """)
    direction = itemgetter("incident_id", "camera_id", "direction_id", "road_segment_id")
    for _, history in groupby(frames, key=direction):
        previous_sha = previous_color = confirmed = None
        excluded = False
        restored = []
        for photo in history:
            color, sha = photo["color"], photo["sha256"]
            comparison = "unchanged" if sha is not None and sha == previous_sha else "unavailable"
            confirmed, excluded = _advance(confirmed, excluded, previous_color, color, comparison)
            restored.append({**photo, "confirmed": confirmed, "excluded": excluded, "comparison": comparison})
            previous_sha, previous_color = sha, color
        connection.execute(insert, restored)


def downgrade() -> None:
    raise CommandError("Downgrade would delete incident observation history; use a reviewed recovery migration.")
