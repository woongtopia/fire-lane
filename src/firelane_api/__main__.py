"""공통 API 실행. 로컬 PC와 Compose의 연결 설정은 README를 따른다."""
from __future__ import annotations

import argparse
import logging
import os
from pathlib import Path

from botocore.exceptions import BotoCoreError

from firelane_api.app import create_app
from firelane_api.auth import FileTokenRegistry
from firelane_api.health import HealthService, postgres_probe
from firelane_api.idempotency import PostgresIdempotencyExecutor
from firelane_api.storage import StorageUnavailable
from firelane_api.storage_config import load_object_storage


def local_connection_factory(
    *, host: str = "127.0.0.1", port: int = 15432, password_path: Path | None = None,
):
    """기존 #244의 API 계정만 사용한다. 비밀번호와 연결 문자열은 출력하지 않는다."""
    import psycopg

    from firelane.db_config import (
        API_ROLE,
        local_db_connect_args,
        password_file,
        read_password_file,
    )

    root = Path(__file__).resolve().parents[2]
    path = password_path if password_path is not None else password_file(root, API_ROLE)

    def connect():
        password = read_password_file(path)
        options = local_db_connect_args(user=API_ROLE, password=password)
        options.update(host=host, port=port)
        return psycopg.connect(**options)

    return connect


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FireLane 공통 API (기본: 로컬 PC 전용)")
    parser.add_argument("--token-file", required=True, type=Path, help="운영자가 준비한 토큰 해시 설정")
    parser.add_argument(
        "--storage-config", type=Path,
        default=os.environ.get("FIRELANE_STORAGE_CONFIG") or None,
        help="S3 연결 JSON. FIRELANE_STORAGE_CONFIG보다 우선; 둘 다 없으면 API/DB만 실행",
    )
    parser.add_argument(
        "--host", choices=("127.0.0.1", "0.0.0.0"), default="127.0.0.1",
        help="Compose 안에서는 0.0.0.0. PC의 공개 포트는 Compose에서 loopback으로 제한",
    )
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument("--db-host", default="127.0.0.1", help="Compose에서는 db")
    parser.add_argument("--db-port", type=int, default=15432, help="Compose에서는 5432")
    parser.add_argument(
        "--db-password-file", type=Path,
        help="API 계정 비밀번호 파일. 기본: 저장소 .secrets/postgres_api_password.txt",
    )
    parser.add_argument(
        "--idempotency-wait-ms", required=True, type=int,
        help="요청 기록 확보 SQL의 대기 상한(ms). 운영자가 정한 양의 정수",
    )
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    if not 1 <= args.db_port <= 65535:
        parser.error("db-port must be between 1 and 65535")
    if not args.db_host.strip():
        parser.error("db-host must not be empty")
    try:
        if args.storage_config is not None and not str(args.storage_config).strip():
            raise ValueError("S3 configuration path must not be blank")
        registry = FileTokenRegistry(args.token_file)
        factory = local_connection_factory(
            host=args.db_host, port=args.db_port, password_path=args.db_password_file,
        )
        storage = load_object_storage(args.storage_config, factory) if args.storage_config else None
        app = create_app(
            token_registry=registry,
            health_service=HealthService({"db": postgres_probe(factory)}),
            idempotency_executor=PostgresIdempotencyExecutor(
                factory, claim_timeout_ms=args.idempotency_wait_ms,
            ),
            object_storage=storage,
        )
    except (ValueError, OSError, BotoCoreError, StorageUnavailable):
        parser.exit(2, "API 설정을 확인해 주세요. 토큰·DB·S3 설정과 AWS 프로필 로그인/대상 계정을 확인하세요.\n")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    import uvicorn

    # 기본 access log는 원본 URL/query를 기록하므로 공통 감사 사건만 사용한다.
    uvicorn.run(app, host=args.host, port=args.port, access_log=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
