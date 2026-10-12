"""PostgreSQL 공통 설정과 비밀번호 파일 읽기."""

import re
from pathlib import Path

# 실제·시뮬레이션 데이터를 담을 고정 스키마
DATA_SCHEMAS = ("real", "simulation")

# Alembic의 마이그레이션 적용 이력을 담을 스키마
MIGRATION_SCHEMA = "firelane_meta"

# DB 구조 변경에 사용할 계정
MIGRATOR_ROLE = "firelane_migrator"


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
        "dbname": "firelane",
        "user": user,
        "password": password,
        "connect_timeout": 5,
        "require_auth": "scram-sha-256",
    }
