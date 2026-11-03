"""#247·#251의 실제 PostgreSQL 회귀 검사. 임시 DB에서 API·조회 계정을 확인한다.

기존 #244 로컬 서버·계정·비밀번호 파일을 사용하지만 firelane DB의 표는 수정하지 않는다.
이 도구가 방금 만든 firelane_api_test_<UUID> DB만 정리한다. Docker 엔진과 DB는 먼저
실행해야 한다. 비밀번호·DSN은 인자나 출력에 넣지 않는다.

    uv run python tools/test_api_postgres.py                       # tests/test_api_postgres.py
    uv run python tools/test_api_postgres.py tests/test_api_photo_analysis.py -k login

인자를 주면 기본 파일 대신 그 pytest 인자로 실행한다(CI의 실제 DB 검사 파일들도 같은 방식).

IN    .secrets의 기존 DB 계정 파일, 로컬 PostgreSQL, 선택 pytest 인자
OUT   pytest 결과 (실제 DB 검사), 생성한 임시 DB는 종료 시 제거
PARAM 없음
"""
from __future__ import annotations

import os
import subprocess
import sys
import uuid
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from firelane.db_config import (
    ADMIN_ROLE,
    API_ROLE,
    READONLY_ROLE,
    local_db_connect_args,
    password_file,
    read_password_file,
)

ROOT = Path(__file__).resolve().parents[1]


def main(argv: list[str] | None = None) -> int:
    targets = list(sys.argv[1:] if argv is None else argv) or ["tests/test_api_postgres.py"]
    database = f"firelane_api_test_{uuid.uuid4().hex}"
    created = False
    try:
        admin_args = local_db_connect_args(
            user=ADMIN_ROLE, password=read_password_file(password_file(ROOT, ADMIN_ROLE))
        )
        api_args = local_db_connect_args(
            user=API_ROLE, password=read_password_file(password_file(ROOT, API_ROLE))
        )
        readonly_args = local_db_connect_args(
            user=READONLY_ROLE, password=read_password_file(password_file(ROOT, READONLY_ROLE))
        )
        with psycopg.connect(**admin_args, autocommit=True) as admin:
            if admin.execute("SELECT current_database(), current_user").fetchone() != ("firelane", ADMIN_ROLE):
                raise ValueError("unexpected local database")
            # 이미 있는 DB는 CREATE가 실패한다. 그 경우 finally에서도 삭제하지 않는다.
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(database)))
            created = True
            try:
                environment = dict(os.environ)
                environment["PYTHONUTF8"] = "1"
                environment["FIRELANE_API_TEST_ADMIN_DSN"] = make_conninfo(**{**admin_args, "dbname": database})
                environment["FIRELANE_API_TEST_API_DSN"] = make_conninfo(**{**api_args, "dbname": database})
                environment["FIRELANE_API_TEST_READONLY_DSN"] = make_conninfo(
                    **{**readonly_args, "dbname": database}
                )
                return subprocess.run(
                    [sys.executable, "-m", "pytest", *targets, "-q", "--tb=short"],
                    cwd=ROOT, env=environment, check=False,
                ).returncode
            finally:
                if created and database.startswith("firelane_api_test_"):
                    admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(database)))
                    print("event=api_test_database_cleanup outcome=succeeded")
    except (psycopg.Error, ValueError, OSError) as exc:
        print(f"event=api_test_database outcome=failed error={type(exc).__name__}", file=sys.stderr)
        print("Docker/DB 상태와 기존 .secrets 설정을 확인하세요. 비밀값은 출력하지 않습니다.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
