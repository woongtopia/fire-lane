"""PostgreSQL 공통 설정과 비밀번호 파일 읽기.

EC2 서버의 기본 python3(3.9)로 실행하는 운영 도구(tools/db_backup.py)도 이 파일을
읽으므로 표준 라이브러리만 쓰고 주석 평가를 미룬다.
"""

from __future__ import annotations

import re
from pathlib import Path

# 서비스 기록용 DB 이름(docker-compose.yml의 POSTGRES_DB)
DATABASE = "firelane"

# 실제·시뮬레이션 데이터를 담을 고정 스키마
DATA_SCHEMAS = ("real", "simulation")

# Alembic의 마이그레이션 적용 이력을 담을 스키마
MIGRATION_SCHEMA = "firelane_meta"

# 로컬 Compose DB의 관리자 계정(docker-compose.yml의 POSTGRES_USER)
ADMIN_ROLE = "firelane_admin"

# DB 구조 변경에 사용할 계정
MIGRATOR_ROLE = "firelane_migrator"

# API 서버가 저장·조회에 사용할 계정
API_ROLE = "firelane_api"

# 운영 점검 조회에 사용할 계정
READONLY_ROLE = "firelane_readonly"

# 계정별 비밀번호 파일 이름. 저장소 루트의 .secrets/ 에 둔다.
# 관리자 파일 이름은 docker-compose.yml의 secrets 설정과 같아야 한다.
PASSWORD_FILE_NAMES = {
    ADMIN_ROLE: "postgres_admin_password.txt",
    MIGRATOR_ROLE: "postgres_migration_password.txt",
    API_ROLE: "postgres_api_password.txt",
    READONLY_ROLE: "postgres_readonly_password.txt",
}


def password_file(root: Path, role_name: str) -> Path:
    """저장소 루트 기준 계정 비밀번호 파일 경로. 파일 내용은 읽지 않는다."""
    return root / ".secrets" / PASSWORD_FILE_NAMES[role_name]

def read_password_file(path: Path) -> str:
    """비밀번호 내용을 출력하지 않고 파일 형식을 확인해 읽는다."""
    try:
        raw = path.read_bytes()
    except OSError:
        raise ValueError(f"Cannot read DB password file: {path}") from None

    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError("DB password file must be UTF-8 without BOM.")

    if b"\r" in raw:
        raise ValueError("DB password file must use LF line endings.")

    if re.fullmatch(rb"[A-Za-z0-9]{32,}\n?", raw) is None:
        raise ValueError(
            "DB password must contain 32+ ASCII letters/digits on one line."
        )

    return raw.removesuffix(b"\n").decode("ascii")

def local_db_connect_args(*, user: str, password: str) -> dict[str, str | int]:
    """Windows 로컬 DB 접속 인자를 만든다. 반환값 전체를 출력하지 않는다."""
    return {
        "host": "127.0.0.1",
        "port": 15432,
        "dbname": DATABASE,
        "user": user,
        "password": password,
        "connect_timeout": 5,
        "require_auth": "scram-sha-256",
    }
