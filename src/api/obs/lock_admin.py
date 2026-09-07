#!/usr/bin/env python3
"""만료된 FireLane 세션 잠금을 운영자가 명시적으로 정리한다.

처리 워커와 RAW 업로더를 중지한 뒤, 로그에서 확인한 owner를 직접 입력해야 한다.
활성 잠금이나 owner가 다른 잠금은 삭제하지 않는다.
"""

from __future__ import annotations

import argparse
import json
import os
import uuid
from datetime import UTC, datetime
from typing import Any

from api.obs import log
from api.obs.clock import parse_observed_at, parse_utc_timestamp, utc_now_iso
from api.obs.keys import lock_cleanup_prefix, session_lock_key, validate_stamp
from api.obs.s3io import get_json_with_etag, put_json_if_absent

_log = log.get_logger("lock_admin")


def clear_expired_lock(
    s3: Any,
    *,
    bucket: str,
    obs_id: str,
    stamp: str,
    expected_owner: str,
    confirmed: bool,
) -> dict[str, Any]:
    """정확한 세션·owner의 만료 잠금 하나만 지우고 감사 JSON을 남긴다."""
    if not confirmed:
        raise ValueError("--confirm 없이 잠금을 삭제하지 않는다.")
    if not expected_owner.strip():
        raise ValueError("--owner에 실행 로그에서 확인한 잠금 owner가 필요하다.")

    key = session_lock_key(obs_id, stamp)
    first, first_etag = get_json_with_etag(s3, bucket=bucket, key=key)
    if first.get("owner") != expected_owner:
        raise ValueError("현재 잠금 owner가 --owner와 달라 삭제하지 않았다.")
    expires_at = parse_utc_timestamp(
        first.get("expires_at"), field_name="세션 잠금의 expires_at"
    )
    if expires_at >= datetime.now(UTC):
        raise ValueError("아직 만료되지 않은 활성 잠금은 삭제할 수 없다.")

    # 확인과 삭제 사이에 다른 작업이 잠금을 바꿨는지 한 번 더 확인한다.
    current, current_etag = get_json_with_etag(s3, bucket=bucket, key=key)
    if (
        current != first
        or current_etag != first_etag
        or current.get("owner") != expected_owner
    ):
        raise RuntimeError("확인 중 잠금 내용이 변경되어 삭제하지 않았다.")

    requested_at = utc_now_iso()
    audit_prefix = lock_cleanup_prefix(
        obs_id, stamp,
        f"{requested_at.replace('-', '').replace(':', '')}-{uuid.uuid4()}",
    )
    intent_key = f"{audit_prefix}/intent.json"
    intent = {
        "schema_version": "firelane.lock-cleanup-intent.v1",
        "status": "INTENT_RECORDED",
        "obs_id": obs_id,
        "session_stamp": stamp,
        "lock_key": key,
        "lock_etag": current_etag,
        "owner": expected_owner,
        "purpose": first.get("purpose"),
        "acquired_at": first.get("acquired_at"),
        "expires_at": first.get("expires_at"),
        "requested_at": requested_at,
        "reason": "OPERATOR_CONFIRMED_EXPIRED_LOCK",
    }
    put_json_if_absent(s3, bucket=bucket, key=intent_key, value=intent)

    from botocore.exceptions import ClientError

    try:
        s3.delete_object(Bucket=bucket, Key=key, IfMatch=current_etag)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in {
            "PreconditionFailed",
            "412",
            "ConditionalRequestConflict",
            "409",
            "NoSuchKey",
            "404",
        }:
            raise RuntimeError("잠금이 바뀌어 조건부 삭제하지 않았다.") from exc
        raise
    completed_at = utc_now_iso()
    completion_key = f"{audit_prefix}/completed.json"
    completion = {
        "schema_version": "firelane.lock-cleanup-completion.v1",
        "status": "COMPLETED",
        "obs_id": obs_id,
        "session_stamp": stamp,
        "lock_key": key,
        "lock_etag": current_etag,
        "owner": expected_owner,
        "purpose": first.get("purpose"),
        "acquired_at": first.get("acquired_at"),
        "expires_at": first.get("expires_at"),
        "requested_at": requested_at,
        "completed_at": completed_at,
        "reason": "OPERATOR_CONFIRMED_EXPIRED_LOCK",
        "intent_audit_key": intent_key,
    }
    put_json_if_absent(s3, bucket=bucket, key=completion_key, value=completion)
    _log.warning("만료 잠금을 운영자 승인으로 정리했다: %s", key)
    log.audit("obs.lock.cleaned", key=key, owner_confirmed=True,
              expires_at=first.get("expires_at"), purpose=first.get("purpose"))
    return {
        **completion,
        "intent_audit_key": intent_key,
        "completion_audit_key": completion_key,
        "audit_key": completion_key,
    }


def _run(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--obs-id", required=True)
    stamp_group = parser.add_mutually_exclusive_group(required=True)
    stamp_group.add_argument("--observed-at", help="예: 2026-09-01T14:00 (KST)")
    stamp_group.add_argument("--session-stamp", help="예: 20260901T1400")
    parser.add_argument("--owner", required=True, help="실행 로그·lock.json에서 확인한 owner")
    parser.add_argument(
        "--masked-bucket",
        default=os.environ.get("FIRE_LANE_S3_MASKED_BUCKET"),
    )
    parser.add_argument(
        "--confirm",
        action="store_true",
        help="관련 업로더·워커가 중지됐고 owner·세션을 확인했음을 승인",
    )
    args = parser.parse_args(argv)
    log.configure()
    if not args.masked_bucket:
        raise ValueError("--masked-bucket 또는 FIRE_LANE_S3_MASKED_BUCKET이 필요하다.")
    stamp = (
        parse_observed_at(args.observed_at)[1]
        if args.observed_at
        else validate_stamp(args.session_stamp)
    )

    import boto3

    result = clear_expired_lock(
        boto3.client("s3"),
        bucket=args.masked_bucket,
        obs_id=args.obs_id,
        stamp=stamp,
        expected_owner=args.owner,
        confirmed=args.confirm,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))


def main(argv: list[str] | None = None) -> None:
    # ★ RuntimeError 도 잡는다. 조건부 삭제 실패는 정상적인 거절이지
    #   버그가 아니다 — 트레이스백을 뿌리면 사람이 놀라서 --confirm 을
    #   더 세게 쓴다. obs/process.py 의 main 과 같은 폭으로 맞춘다.
    try:
        _run(argv)
    except (ValueError, RuntimeError, OSError) as exc:
        raise SystemExit(str(exc)) from exc


if __name__ == "__main__":
    main()
