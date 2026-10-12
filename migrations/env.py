from logging.config import fileConfig
from pathlib import Path

from alembic import context
from alembic.util import CommandError
from sqlalchemy import Connection, create_engine, pool, text
from sqlalchemy.exc import SQLAlchemyError

from firelane.db_config import (
    DATA_SCHEMAS,
    MIGRATION_SCHEMA,
    MIGRATOR_ROLE,
    local_db_connect_args,
    read_password_file,
)

# this is the Alembic Config object, which provides
# access to the values within the .ini file in use.
config = context.config

# Interpret the config file for Python logging.
# This line sets up loggers basically.
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

# add your model's MetaData object here
# for 'autogenerate' support
# from myapp import mymodel
# target_metadata = mymodel.Base.metadata
target_metadata = None

# other values from the config, defined by the needs of env.py,
# can be acquired:
# my_important_option = config.get_main_option("my_important_option")
# ... etc.

def get_migration_connect_args() -> dict[str, str | int]:
    """마이그레이션용 접속 정보를 준비한다. 반환값 전체를 출력하지 않는다."""
    root = Path(__file__).resolve().parents[1]
    password = read_password_file(
        root / ".secrets" / "postgres_migration_password.txt"
    )
    return local_db_connect_args(
        user=MIGRATOR_ROLE,
        password=password,
    )

def validate_migration_target(connection: Connection) -> None:
    """접속 대상과 고정 스키마의 준비 상태를 조회해 확인한다."""
    dbname, username, version, is_superuser = connection.execute(
        text(
            "SELECT current_database(), current_user, "
            "current_setting('server_version_num')::integer, rolsuper "
            "FROM pg_catalog.pg_roles WHERE rolname = current_user"
        )
    ).one()

    if (
        dbname != "firelane"
        or username != MIGRATOR_ROLE
        or version // 10000 != 18
        or is_superuser
    ):
        raise CommandError("Unexpected migration database, account, or PostgreSQL version.")

    schema_query = text(
        "SELECT pg_get_userbyid(nspowner), "
        "has_schema_privilege(current_user, oid, 'USAGE'), "
        "has_schema_privilege(current_user, oid, 'CREATE'), "
        "has_schema_privilege('public', oid, 'USAGE'), "
        "has_schema_privilege('public', oid, 'CREATE') "
        "FROM pg_catalog.pg_namespace WHERE nspname = :schema_name"
    )

    # 소유자, 접속 계정의 사용·생성 권한, PUBLIC의 사용·생성 권한
    expected = (MIGRATOR_ROLE, True, True, False, False)

    for schema_name in (*DATA_SCHEMAS, MIGRATION_SCHEMA):
        row = connection.execute(
            schema_query,
            {"schema_name": schema_name},
        ).one_or_none()

        if row is None or tuple(row) != expected:
            raise CommandError(
                f"Schema {schema_name} is missing or has unexpected ownership "
                "or privileges; review bootstrap state."
            )

def run_migrations_online() -> None:
    """전용 계정으로 연결하고 검사한 뒤 마이그레이션을 실행한다."""
    connectable = None
    stage = "password_file"

    try:
        connect_args = get_migration_connect_args()
        connect_args["options"] = (
            "-c search_path=pg_catalog "
            "-c lock_timeout=5000"
        )

        stage = "connect"
        connectable = create_engine(
            "postgresql+psycopg://",
            connect_args=connect_args,
            poolclass=pool.NullPool,
            hide_parameters=True,
        )

        with connectable.begin() as connection:
            stage = "validate_target"
            validate_migration_target(connection)

            stage = "migrations"
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
                version_table_schema=MIGRATION_SCHEMA,
            )

            with context.begin_transaction():
                context.run_migrations()

            stage = "commit"

    except (ValueError, SQLAlchemyError) as exc:
        original = getattr(exc, "orig", exc)
        sqlstate = getattr(original, "sqlstate", None) or "unknown"
        raise CommandError(
            f"FAIL: stage={stage} "
            f"error={type(original).__name__} sqlstate={sqlstate}"
        ) from None

    finally:
        if connectable is not None:
            connectable.dispose()

def run_migrations_offline() -> None:
    """현재 로컬 구성에서는 DB 연결을 통한 실행만 지원한다."""
    raise CommandError(
        "Offline SQL generation is not supported; use the local DB connection."
    )

if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
