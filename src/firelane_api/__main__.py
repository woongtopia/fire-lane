"""로컬 공통 API. 토큰 파일과 요청 기록 대기 제한을 지정하는 명령은 README를 따른다."""
from __future__ import annotations

import argparse
import logging
from pathlib import Path

from firelane_api.app import create_app
from firelane_api.auth import FileTokenRegistry
from firelane_api.health import HealthService, postgres_probe
from firelane_api.idempotency import PostgresIdempotencyExecutor


def local_connection_factory():
    """기존 #244의 API 계정만 사용한다. 비밀번호와 연결 문자열은 출력하지 않는다."""
    import psycopg

    from firelane.db_config import (
        API_ROLE,
        local_db_connect_args,
        password_file,
        read_password_file,
    )

    root = Path(__file__).resolve().parents[2]

    def connect():
        password = read_password_file(password_file(root, API_ROLE))
        return psycopg.connect(**local_db_connect_args(user=API_ROLE, password=password))

    return connect


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FireLane 로컬 공통 API (loopback 전용)")
    parser.add_argument("--token-file", required=True, type=Path, help="운영자가 준비한 토큰 해시 설정")
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument(
        "--idempotency-wait-ms", required=True, type=int,
        help="요청 기록 확보 SQL의 대기 상한(ms). 운영자가 정한 양의 정수",
    )
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    try:
        registry = FileTokenRegistry(args.token_file)
        factory = local_connection_factory()
        app = create_app(
            token_registry=registry,
            health_service=HealthService({"db": postgres_probe(factory)}),
            idempotency_executor=PostgresIdempotencyExecutor(
                factory, claim_timeout_ms=args.idempotency_wait_ms,
            ),
        )
    except (ValueError, OSError):
        parser.exit(2, "API 설정을 확인해 주세요. 토큰 파일과 요청 기록 대기 제한 설정을 확인하세요.\n")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    import uvicorn

    # 기본 access log는 원본 URL/query를 기록하므로 공통 감사 사건만 사용한다.
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
