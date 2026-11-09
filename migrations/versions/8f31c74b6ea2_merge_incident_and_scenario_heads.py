"""신고별 판단과 시나리오·도로별 판단의 마이그레이션 이력을 합친다."""
from alembic.util import CommandError

revision: str = "8f31c74b6ea2"
down_revision: tuple[str, str] = ("91d4e68c0a2f", "d2e3f4a5b6c7")
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Alembic이 적용하지 않은 부모 분기를 먼저 실행한다. 이 단계에 추가 DDL은 없다.
    pass


def downgrade() -> None:
    raise CommandError("Downgrade would split the integrated migration history; "
                       "use a reviewed recovery migration.")
