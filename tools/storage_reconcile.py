#!/usr/bin/env python3
"""공통 저장 장부의 남은 파일 재처리(#251·#255, DECISIONS §287·§306).

    uv run --no-sync python tools/storage_reconcile.py --dataset simulation \
        --older-than-minutes 60 --limit 50 --dry-run
    uv run --no-sync python tools/storage_reconcile.py --dataset simulation \
        --older-than-minutes 60 --limit 50 --storage-config .secrets/storage.json

업로드 뒤 DB 등록이 실패하거나 서버가 멈춰 장부에 pending·cleanup_failed·discarded로 남은
객체를 기존 ObjectStorage.reconcile()로 다시 정리한다. 업무가 확정된 linked 객체와
처리 중인 요청이 잠근 행은 지우지 않는다(storage.compensate). 사진 보관기간 만료 삭제와는
다른 작업이며 자동 예약 실행을 만들지 않는다.

기준 경과시간과 처리 개수는 운영자가 매번 정한다(#243 운영값 미정, 기본값 없음).
--dry-run은 DB만 읽어 대상 수를 상태별로 보여 주고 S3에 접속하지 않는다. 실제 실행은
API와 같은 S3 설정과 API 계정 비밀번호 파일을 쓴다. 객체 키·비밀번호·예외 원문은
출력하지 않는다.

IN    API 계정 DB 연결, (실행 때) S3 설정
OUT   key=value 사건(stdout)과 안내(stderr). 개별 정리 결과는 공통 감사 사건으로 남는다.
PARAM 없음
"""
from __future__ import annotations

import argparse
import logging
import os
import sys
from datetime import timedelta
from pathlib import Path

import psycopg
from botocore.exceptions import BotoCoreError
from console_output import safe_stdout

from contracts.api_v1 import DATASETS
from firelane_api.__main__ import local_connection_factory
from firelane_api.storage import StorageUnavailable, count_unresolved
from firelane_api.storage_config import load_object_storage


def say(message: str) -> None:
    try:
        print(message, file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def emit(**fields: object) -> None:
    parts = ["event=storage_reconcile_run"] + [f"{key}={value}" for key, value in fields.items()]
    try:
        print(" ".join(parts), flush=True)
    except (OSError, ValueError):
        pass


def positive(text: str) -> int:
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("1 이상의 정수여야 합니다")
    return value


def main(argv: list[str] | None = None) -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description="공통 저장 장부의 남은 파일 재처리")
    parser.add_argument("--dataset", required=True, choices=sorted(DATASETS))
    parser.add_argument("--older-than-minutes", required=True, type=positive,
                        help="이보다 오래 갱신되지 않은 장부 행만 본다. 정상 업로드 시간보다 길게")
    parser.add_argument("--limit", required=True, type=positive, help="한 번에 처리할 최대 행 수")
    parser.add_argument("--dry-run", action="store_true", help="DB만 읽어 대상 수를 센다")
    parser.add_argument("--storage-config", type=Path,
                        default=os.environ.get("FIRELANE_STORAGE_CONFIG") or None,
                        help="실제 실행에 쓸 S3 설정 JSON(API와 같은 형식)")
    parser.add_argument("--db-host", default="127.0.0.1")
    parser.add_argument("--db-port", type=int, default=15432)
    parser.add_argument("--db-password-file", type=Path, help="기본: .secrets/postgres_api_password.txt")
    args = parser.parse_args(argv)
    if not args.dry_run and args.storage_config is None:
        parser.error("실제 재처리에는 --storage-config가 필요합니다(먼저 --dry-run으로 대상 수를 확인하세요)")
    older_than = timedelta(minutes=args.older_than_minutes)
    common = {"dataset": args.dataset, "older_than_minutes": args.older_than_minutes}
    # 비밀번호 파일은 장부에 연결할 때 읽으므로 그 실패도 ledger 단계로 보고한다.
    stage = "ledger"
    try:
        factory = local_connection_factory(
            host=args.db_host, port=args.db_port, password_path=args.db_password_file)
        if args.dry_run:
            counts = count_unresolved(factory, args.dataset, older_than=older_than)
            emit(outcome="dry_run", **common, total=sum(counts.values()),
                 **{state: counts.get(state, 0) for state in ("pending", "cleanup_failed", "discarded")})
            return 0
        stage = "storage_config"
        storage = load_object_storage(args.storage_config, factory)
        stage = "reconcile"
        logging.basicConfig(level=logging.INFO, format="%(message)s")
        outcomes = storage.reconcile(args.dataset, older_than=older_than, limit=args.limit)
    except (ValueError, OSError, BotoCoreError, StorageUnavailable, psycopg.Error, RuntimeError):
        emit(outcome="failed", **common, stage=stage)
        say(f"재처리를 시작하지 못했거나 중단했습니다({stage}). DB 실행·API 계정 비밀번호 파일·"
            "S3 설정과 AWS 로그인을 확인하세요. 앞서 끝난 파일의 결과는 감사 사건에 남아 있습니다.")
        return 1
    # compensate()는 S3 정리 실패를 예외 대신 cleanup_failed로 돌려준다. 한 건이라도 있으면
    # 성공으로 끝내지 않는다. deferred는 처리 중인 요청이 잡은 행이라 다음 실행에서 다시 본다.
    failed = outcomes.get("cleanup_failed", 0)
    emit(outcome="partial" if failed else "completed", **common, limit=args.limit,
         processed=sum(outcomes.values()), **{key: value for key, value in sorted(outcomes.items())})
    if failed:
        say(f"{failed}건은 S3에서 지우지 못했습니다(cleanup_failed). AWS 로그인·S3 권한을 확인한 뒤 "
            "같은 명령을 다시 실행하세요. 다른 파일의 결과는 감사 사건에 남아 있습니다.")
        return 1
    if outcomes.get("deferred"):
        say(f"{outcomes['deferred']}건은 처리 중인 요청이 사용 중이거나 장부에 연결하지 못해 미뤘습니다(deferred). "
            "다음 실행에서 다시 확인합니다.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
