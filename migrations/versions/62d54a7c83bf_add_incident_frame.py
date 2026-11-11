"""출동별 사진 관측과 같은 방향의 확정 통행 상태(#448)."""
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
            sa.Column("red_streak", sa.Integer, nullable=False),
            sa.PrimaryKeyConstraint("incident_id", "photo_id"),
            sa.ForeignKeyConstraint(["incident_id"], [f"{schema}.incident.id"]),
            sa.ForeignKeyConstraint(["photo_id"], [f"{schema}.photo.id"], ondelete="CASCADE"),
            sa.CheckConstraint("ai_color IN ('red','yellow','green') AND "
                               "confirmed_color IN ('red','yellow','green')"),
            sa.CheckConstraint("(result_id IS NULL) = (ai_color IS NULL)"),
            sa.CheckConstraint("comparison IN ('changed','unchanged','unavailable') AND red_streak BETWEEN 0 AND 3"),
            schema=schema,
        )
        op.create_index("ix_incident_frame_direction", "incident_frame",
                        ["incident_id", "camera_id", "direction_id", "road_segment_id", "frame_at", "photo_id"],
                        schema=schema)
        op.execute(f"GRANT SELECT, INSERT, UPDATE(ai_color,result_id,free_width_m,comparison,confirmed_color,red_streak) "
                   f"ON {schema}.incident_frame TO firelane_api")
        op.execute(f"GRANT SELECT ON {schema}.incident_frame TO firelane_readonly")

    restore_simulation_frames()


def restore_simulation_frames() -> None:
    # 이전 3D 회차에 명시된 방향만 복원한다. 바이트가 다른 재사용 사진은 배포 중에
    # 저장소·모델로 다시 검사할 수 없으므로 최신 사진과 직전의 검증된 확정을 구분한다.
    op.execute("""
        WITH frames AS (
            SELECT c.incident_id,c.vehicle_profile_id,c.config_id,c.scenario_id,p.id AS photo_id,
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
              AND (r.publication_status='published' OR r.publication_reason_code='superseded_input')
              AND r.color IN ('red','yellow','green')
        ), observations AS (
            SELECT f.*,m.color,m.free_width_m FROM frames f LEFT JOIN measured m
              ON m.photo_id=f.source_id AND m.result_id=f.result_id AND m.job_id=f.job_id
             AND (f.status='succeeded' OR (f.status='reused' AND f.sha256=m.sha256 AND m.captured_at<f.captured_at))
             AND (f.camera_id,f.direction_id,f.road_segment_id,f.vehicle_profile_id,f.scenario_id,f.config_id)=
                 (m.camera_id,m.direction_id,m.road_segment_id,m.vehicle_profile_id,m.scenario_id,m.config_id)
        ), latest AS (
            SELECT DISTINCT ON (incident_id,camera_id,direction_id,road_segment_id) * FROM observations
            ORDER BY incident_id,camera_id,direction_id,road_segment_id,captured_at DESC,photo_id DESC
        ), confirmed AS (
            SELECT DISTINCT ON (incident_id,camera_id,direction_id,road_segment_id) * FROM observations
            WHERE color IS NOT NULL
            ORDER BY incident_id,camera_id,direction_id,road_segment_id,captured_at DESC,photo_id DESC
        )
        INSERT INTO simulation.incident_frame (incident_id,camera_id,direction_id,road_segment_id,photo_id,
            photo_version,frame_at,result_id,free_width_m,ai_color,confirmed_color,comparison,red_streak)
        SELECT l.incident_id,l.camera_id,l.direction_id,l.road_segment_id,l.photo_id,1,l.captured_at,
               CASE WHEN l.color IS NOT NULL THEN l.result_id END,l.free_width_m,l.color,c.color,'unavailable',
               CASE WHEN l.color='red' THEN 1 ELSE 0 END
        FROM latest l LEFT JOIN confirmed c USING(incident_id,camera_id,direction_id,road_segment_id)
        UNION ALL
        SELECT c.incident_id,c.camera_id,c.direction_id,c.road_segment_id,c.photo_id,1,c.captured_at,
               c.result_id,c.free_width_m,c.color,c.color,'unavailable',CASE WHEN c.color='red' THEN 1 ELSE 0 END
        FROM confirmed c JOIN latest l USING(incident_id,camera_id,direction_id,road_segment_id)
        WHERE c.photo_id<>l.photo_id
        ON CONFLICT (incident_id,photo_id) DO NOTHING
    """)


def downgrade() -> None:
    raise CommandError("Downgrade would delete incident observation history; use a reviewed recovery migration.")
