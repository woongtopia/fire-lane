"""로컬 PostgreSQL 실행 계정의 허용·거부 권한을 실제 접속으로 확인한다.

Windows에서 127.0.0.1:15432로 각 계정의 비밀번호(SCRAM)를 써서 접속한다.
계정마다 트랜잭션 하나 안에서 시험하고 마지막에 모두 취소한다. 수정·삭제 시험은
같은 트랜잭션에서 추가한 임시 행에만 하며, 보존 중인 자료는 개수만 조회한다.

결과는 한 줄에 한 사건(key=value)으로 출력한다. 비밀번호·SQL 원문·DB 오류 상세는
출력하지 않는다. 마이그레이션을 적용한 뒤 사람이 실행한다.

    uv run --no-sync python tools/db_check_privileges.py
"""

from pathlib import Path

import psycopg
from console_output import safe_stdout

from firelane.db_config import (
    API_ROLE,
    READONLY_ROLE,
    local_db_connect_args,
    password_file,
    read_password_file,
)

# PostgreSQL 권한 부족 오류(insufficient_privilege)
DENIED = "42501"

# 시험 트랜잭션 안에서만 존재하는 임시 행의 기본 키
PROBE_KEY = ("privilege-check", "POST /privilege-check", "privilege-check-001")
PROBE_WHERE = " WHERE actor_id = %s AND operation = %s AND request_key = %s"

SELECT_REAL = "SELECT count(*) FROM real.api_request"
SELECT_SIMULATION = "SELECT count(*) FROM simulation.api_request"
SELECT_MIGRATION_HISTORY = "SELECT version_num FROM firelane_meta.alembic_version"
INSERT_PROBE = (
    "INSERT INTO simulation.api_request "
    "(actor_id, operation, request_key, request_fingerprint, state, created_at) "
    "VALUES (%s, %s, %s, 'privilege-check', 'processing', now())"
)
UPDATE_RESULT = (
    "UPDATE simulation.api_request SET state = 'completed', response_status = 201"
    + PROBE_WHERE
)
UPDATE_CREATED_AT = "UPDATE simulation.api_request SET created_at = now()" + PROBE_WHERE
UPDATE_FINGERPRINT = (
    "UPDATE simulation.api_request SET request_fingerprint = 'changed'" + PROBE_WHERE
)
DELETE_PROBE = "DELETE FROM simulation.api_request" + PROBE_WHERE
CREATE_TABLE = "CREATE TABLE simulation.privilege_check_probe (id integer)"
COUNT_PROBE = "SELECT count(*) FROM simulation.api_request" + PROBE_WHERE

# 계정별 (검사 이름, 기대 결과, SQL, 매개변수). 이 순서대로 실행한다.
# 허용 검사는 오류 없이 정확히 한 행을 읽거나 바꿔야 통과한다.
CHECKS = {
    API_ROLE: (
        ("select_real", "allow", SELECT_REAL, None),
        ("select_simulation", "allow", SELECT_SIMULATION, None),
        ("insert_probe", "allow", INSERT_PROBE, PROBE_KEY),
        ("update_result_columns", "allow", UPDATE_RESULT, PROBE_KEY),
        ("update_created_at", "deny", UPDATE_CREATED_AT, PROBE_KEY),
        ("update_fingerprint", "deny", UPDATE_FINGERPRINT, PROBE_KEY),
        ("delete_probe", "deny", DELETE_PROBE, PROBE_KEY),
        ("create_table", "deny", CREATE_TABLE, None),
        ("select_migration_history", "deny", SELECT_MIGRATION_HISTORY, None),
    ),
    READONLY_ROLE: (
        ("select_real", "allow", SELECT_REAL, None),
        ("select_simulation", "allow", SELECT_SIMULATION, None),
        ("select_migration_history", "allow", SELECT_MIGRATION_HISTORY, None),
        ("insert_probe", "deny", INSERT_PROBE, PROBE_KEY),
        ("update_result_columns", "deny", UPDATE_RESULT, PROBE_KEY),
        ("create_table", "deny", CREATE_TABLE, None),
    ),
}


def run_check(
    connection: psycopg.Connection, statement: str, params: tuple | None
) -> tuple[str, int]:
    """savepoint 안에서 실행하고 ('ok', 행 수) 또는 (SQLSTATE, -1)을 돌려준다."""
    try:
        with connection.transaction():
            cursor = connection.execute(statement, params)
    except psycopg.Error as exc:
        return exc.sqlstate or "unknown", -1
    return "ok", cursor.rowcount


def report(role_name: str, check: str, expect: str, passed: bool, result: str) -> None:
    """검사 결과 한 건을 key=value 한 줄로 출력한다."""
    status = "PASS" if passed else "FAIL"
    print(f"{status} role={role_name} check={check} expect={expect} result={result}")


def check_role(role_name: str, password: str) -> tuple[int, int]:
    """한 계정의 검사를 실행하고 (통과 수, 실패 수)를 돌려준다."""
    passed = failed = 0
    stage = "connect"

    try:
        with psycopg.connect(
            **local_db_connect_args(user=role_name, password=password),
            options=(
                "-c search_path=pg_catalog "
                "-c statement_timeout=10000 "
                "-c lock_timeout=5000"
            ),
            autocommit=True,
        ) as connection:
            stage = "validate_target"
            target = connection.execute(
                "SELECT current_database(), current_user"
            ).fetchone()
            ok = target == ("firelane", role_name)
            report(role_name, "login", "allow", ok, "ok" if ok else "unexpected_target")
            if not ok:
                return passed, failed + 1
            passed += 1

            # 바깥 트랜잭션은 항상 취소한다. 각 검사는 그 안의 savepoint에서 실행한다.
            stage = "checks"
            with connection.transaction(force_rollback=True):
                for check, expect, statement, params in CHECKS[role_name]:
                    result, rows = run_check(connection, statement, params)
                    if expect == "allow":
                        ok = result == "ok" and rows == 1
                        shown = f"{result} rows={rows}" if result == "ok" else result
                    else:
                        ok = result == DENIED
                        shown = result
                    report(role_name, check, expect, ok, shown)
                    passed, failed = (passed + 1, failed) if ok else (passed, failed + 1)

            # 취소 뒤 임시 행이 남지 않았는지 새 트랜잭션에서 확인한다.
            stage = "verify_rollback"
            leftover = connection.execute(COUNT_PROBE, PROBE_KEY).fetchone()[0]
            ok = leftover == 0
            report(role_name, "probe_rolled_back", "absent", ok, f"rows={leftover}")
            passed, failed = (passed + 1, failed) if ok else (passed, failed + 1)

    except psycopg.Error as exc:
        # DB 오류의 상세 내용에는 SQL이 포함될 수 있어 출력하지 않는다.
        print(
            f"FAIL role={role_name} stage={stage} "
            f"error={type(exc).__name__} sqlstate={exc.sqlstate or 'unknown'}"
        )
        failed += 1

    return passed, failed


def main() -> int:
    """실행 계정마다 권한을 확인하고 실패가 하나라도 있으면 1을 돌려준다."""
    safe_stdout()
    root = Path(__file__).resolve().parents[1]
    passed = failed = 0

    for role_name in CHECKS:
        try:
            password = read_password_file(password_file(root, role_name))
        except ValueError as exc:
            print(f"FAIL role={role_name} stage=password_file detail={exc}")
            failed += 1
            continue

        role_passed, role_failed = check_role(role_name, password)
        passed += role_passed
        failed += role_failed

    print(f"SUMMARY passed={passed} failed={failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
