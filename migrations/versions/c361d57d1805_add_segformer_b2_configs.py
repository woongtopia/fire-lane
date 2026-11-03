"""Add B2 analysis configurations without relabeling B0 history.

Revision ID: c361d57d1805
Revises: b250c46c0794
"""
from collections.abc import Sequence

from alembic import op
from alembic.util import CommandError

revision: str = "c361d57d1805"
down_revision: str | Sequence[str] | None = "b250c46c0794"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    for schema in ("real", "simulation"):
        for config_id, algorithm in (
            ("cfg-segformer-b2-corridor-v1", "segformer-b2-corridor-v1"),
            ("cfg-segformer-b2-dacup-corridor-v1", "segformer-b2-dacup-woinpaint-corridor-v1"),
        ):
            op.execute(
                f"INSERT INTO {schema}.analysis_config "
                "(id, algorithm_version, passage_deduction_m, vehicle_width_rule, "
                "yellow_upper_m, passage_rule) VALUES "
                f"('{config_id}', '{algorithm}', 0.3, "
                "'vehicle_profile.input_width_m', 0.3, 'raw_free_width_m_minus_0.3m_once')"
            )


def downgrade() -> None:
    raise CommandError("Downgrade would discard B2 configuration history; "
                       "use a reviewed recovery migration.")
