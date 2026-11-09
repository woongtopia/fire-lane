"""출동 신고와 신고별 도로·차량 관제 판단 이력."""
import sqlalchemy as sa
from alembic import op
from alembic.util.exc import CommandError
from sqlalchemy.dialects import postgresql

revision: str = "91d4e68c0a2f"
down_revision: str | None = "c361d57d1805"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for schema in ("real", "simulation"):
        op.create_table("incident", sa.Column("id", sa.Text, primary_key=True),
                        sa.Column("definition", postgresql.JSONB, nullable=False),
                        sa.Column("created_by", sa.Text, nullable=False),
                        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False,
                                  server_default=sa.func.now()), schema=schema)
        op.create_table(
            "incident_judgment", sa.Column("incident_id", sa.Text, nullable=False),
            sa.Column("road_segment_id", sa.Text, nullable=False), sa.Column("vehicle_profile_id", sa.Text, nullable=False),
            sa.Column("version", sa.BigInteger, nullable=False), sa.Column("judgment_id", sa.Text, nullable=False),
            sa.Column("document", postgresql.JSONB, nullable=False),
            sa.PrimaryKeyConstraint("incident_id", "road_segment_id", "vehicle_profile_id", "version"),
            sa.ForeignKeyConstraint(["incident_id"], [f"{schema}.incident.id"]),
            sa.CheckConstraint("version > 0"),
            sa.CheckConstraint("document ?& ARRAY['status','decision','judgment_id','version','road_segment_id','vehicle_profile_id']"
                               " AND document->>'status' IN ('active','needs_review','revoked')"
                               " AND document->>'decision' IN ('passable','impassable')"
                               " AND document->>'judgment_id' = judgment_id AND (document->>'version')::bigint = version"
                               " AND document->>'road_segment_id' = road_segment_id"
                               " AND document->>'vehicle_profile_id' = vehicle_profile_id"),
            schema=schema,
        )
        op.create_index("ix_incident_judgment_id", "incident_judgment", ["incident_id", "judgment_id"], schema=schema)
        op.add_column("capture_request", sa.Column("incident_id", sa.Text, nullable=True), schema=schema)
        op.create_foreign_key("fk_capture_incident", "capture_request", "incident", ["incident_id"], ["id"],
                              source_schema=schema, referent_schema=schema)
        op.create_index("ix_capture_incident_context", "capture_request",
                        ["incident_id", "context_id", "created_at", "id"], schema=schema)
        for name in ("incident", "incident_judgment"):
            op.execute(f"GRANT SELECT, INSERT ON {schema}.{name} TO firelane_api")
            op.execute(f"GRANT SELECT ON {schema}.{name} TO firelane_readonly")


def downgrade() -> None:
    raise CommandError("Downgrade would drop incident and judgment history; use a reviewed recovery migration.")
