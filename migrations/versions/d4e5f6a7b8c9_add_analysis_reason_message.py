"""Preserve the client-safe ROI failure explanation without changing existing results."""
import sqlalchemy as sa
from alembic import op
from alembic.util import CommandError

revision: str = "d4e5f6a7b8c9"
down_revision: str | None = "c3d4e5f6a7b8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for schema in ("real", "simulation"):
        op.add_column("analysis_result", sa.Column("reason_message", sa.Text(), nullable=True),
                      schema=schema)


def downgrade() -> None:
    raise CommandError("Downgrade would discard analysis explanations; use a reviewed recovery migration.")
