"""로컬 PostgreSQL의 초기 계정 설정."""

from pathlib import Path

import psycopg
from console_output import safe_stdout
from psycopg import sql

from firelane.db_config import (
    DATA_SCHEMAS,
    MIGRATION_SCHEMA,
    MIGRATOR_ROLE,
    local_db_connect_args,
    read_password_file,
)


def ensure_migrator(connection: psycopg.Connection, password: str) -> bool:
    """새 계정을 만들면 True, 기존 계정의 기본 속성이 같으면 False."""
    existing = connection.execute(
        "SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, "
        "rolreplication, rolbypassrls, rolinherit "
        "FROM pg_roles WHERE rolname = %s",
        (MIGRATOR_ROLE,),
    ).fetchone()

    expected = (True, False, False, False, False, False, False)

    if existing is not None:
        if existing != expected:
            raise ValueError(
                "Existing migration role has unexpected attributes; review required."
            )

        # 이 계정이 다른 역할을 받았거나, 다른 계정에 부여됐는지 확인한다.
        membership = connection.execute(
            "SELECT 1 "
            "FROM pg_auth_members AS m "
            "JOIN pg_roles AS r "
            "ON (r.oid = m.member OR r.oid = m.roleid) "
            "WHERE r.rolname = %s "
            "LIMIT 1",
            (MIGRATOR_ROLE,),
        ).fetchone()

        if membership is not None:
            raise ValueError(
                "Existing migration role has role memberships; review required."
            )

        return False

    # 원문 비밀번호 대신 SCRAM 검증값을 생성 SQL에 사용한다.
    verifier = connection.pgconn.encrypt_password(
        password.encode("ascii"),
        MIGRATOR_ROLE.encode("ascii"),
        b"scram-sha-256",
    )

    connection.execute(
        sql.SQL(
            "CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE "
            "NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD {}"
        ).format(
            sql.Identifier(MIGRATOR_ROLE),
            sql.Literal(verifier.decode("ascii")),
        )
    )

    return True

def ensure_schemas(connection: psycopg.Connection) -> list[str]:
    """고정 스키마를 준비하고 새로 만든 이름을 반환한다."""
    created: list[str] = []

    check_sql = (
        "SELECT pg_get_userbyid(nspowner), "
        "has_schema_privilege(%s, oid, 'USAGE'), "
        "has_schema_privilege(%s, oid, 'CREATE'), "
        "has_schema_privilege('public', oid, 'USAGE'), "
        "has_schema_privilege('public', oid, 'CREATE') "
        "FROM pg_namespace WHERE nspname = %s"
    )

    # 소유자, migrator 사용·생성 권한, PUBLIC 사용·생성 권한
    expected = (MIGRATOR_ROLE, True, True, False, False)

    for schema_name in (*DATA_SCHEMAS, MIGRATION_SCHEMA):
        parameters = (MIGRATOR_ROLE, MIGRATOR_ROLE, schema_name)
        existing = connection.execute(check_sql, parameters).fetchone()

        if existing is None:
            connection.execute(
                sql.SQL("CREATE SCHEMA {} AUTHORIZATION {}").format(
                    sql.Identifier(schema_name),
                    sql.Identifier(MIGRATOR_ROLE),
                )
            )
            created.append(schema_name)

            # 새로 만든 스키마도 실제 소유자와 권한을 확인한다.
            existing = connection.execute(check_sql, parameters).fetchone()

        if existing != expected:
            raise ValueError(
                f"Schema {schema_name} has unexpected ownership or privileges; "
                "review required."
            )

    return created

def main() -> int:
    """현재 로컬 Compose DB에 마이그레이션 계정을 준비한다."""
    safe_stdout()
    root = Path(__file__).resolve().parents[1]
    stage = "password_files"

    try:
        admin_password = read_password_file(
            root / ".secrets" / "postgres_admin_password.txt"
        )
        migration_password = read_password_file(
            root / ".secrets" / "postgres_migration_password.txt"
        )

        if admin_password == migration_password:
            raise ValueError("Admin and migration passwords must be different.")

        stage = "connect"
        with psycopg.connect(
            **local_db_connect_args(
                user="firelane_admin",
                password=admin_password,
            ),
            options=(
                "-c search_path=pg_catalog "
                "-c statement_timeout=10000 "
                "-c lock_timeout=5000"
            ),
        ) as connection:
            stage = "validate_target"

            if connection.info.server_version // 10000 != 18:
                raise ValueError("This local bootstrap expects PostgreSQL 18.")

            target = connection.execute(
                "SELECT current_database(), current_user, rolsuper "
                "FROM pg_roles WHERE rolname = current_user"
            ).fetchone()

            if target != ("firelane", "firelane_admin", True):
                raise ValueError("Unexpected database or bootstrap account.")

            stage = "ensure_migrator"
            created = ensure_migrator(connection, migration_password)

            stage = "ensure_schemas"
            created_schemas = ensure_schemas(connection)

            # with 블록을 정상적으로 벗어날 때 DB 변경이 확정된다.
            stage = "commit"

    except ValueError as exc:
        print(f"FAIL: stage={stage}: {exc}")
        return 1
    except psycopg.Error as exc:
        # DB 오류의 상세 내용에는 SQL이 포함될 수 있어 출력하지 않는다.
        print(
            f"FAIL: stage={stage} "
            f"error={type(exc).__name__} sqlstate={exc.sqlstate or 'unknown'}"
        )
        return 1
    except KeyboardInterrupt:
        print(f"FAIL: interrupted during {stage}; check DB state before retry.")
        return 130

    if created:
        print("PASS: migration role created")
    else:
        print("PASS: existing migration role checks passed (password unchanged)")

    if created_schemas:
        print(f"PASS: schemas created: {', '.join(created_schemas)}")
    else:
        print("PASS: existing schema checks passed")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
