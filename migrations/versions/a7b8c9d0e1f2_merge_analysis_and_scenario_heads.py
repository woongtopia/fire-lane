"""차량별 분석과 시나리오 저장의 적용 이력을 하나로 합친다.

Revision ID: a7b8c9d0e1f2
Revises: e5f6a7b8c9d0, f6a7b8c9d0e1
Create Date: 2026-10-29

두 기존 revision은 보존한다. Alembic이 아직 적용하지 않은 부모 분기를
먼저 실행하며, 이 단계는 표나 데이터를 바꾸지 않고 버전 이력만 합친다.
"""
from collections.abc import Sequence

from alembic.util import CommandError

revision: str = "a7b8c9d0e1f2"
down_revision: str | Sequence[str] | None = ("e5f6a7b8c9d0", "f6a7b8c9d0e1")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    raise CommandError("Downgrade would split the integrated migration history; "
                       "use a reviewed recovery migration.")
