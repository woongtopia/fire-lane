"""세션 잠금. 같은 세션에 두 작업이 동시에 들어오지 못하게 한다.

S3 조건부 PUT(`IfNoneMatch="*"`) 하나로 직렬화한다. 적재와 게시가 **같은
잠금을 공유**하므로, 게시 도중에 RAW 가 다시 유입되는 경쟁이 성립하지 않는다.

── ★ 만료돼도 자동으로 뺏지 않는다 ─────────────────────────────
15분이 지난 잠금도 새 작업을 계속 막는다. 의도한 것이다 — "만료됐으니
지운다" 와 "지우는 사이에 새로 걸렸다" 가 겹치면 **남의 작업 중에 잠금을
지우게 된다.** 운영자가 실행 로그로 owner 를 확인하고 `lock_admin` 으로
푼다. 그 대가는 운영 부담이고, 반대쪽 대가는 데이터 사고다.
"""

from __future__ import annotations

import sys
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode

from api.obs import log
from api.obs.s3io import (
    PRECONDITION_CODES,
    get_json_with_etag,
    json_bytes,
    write_args,
)

LOCK_TTL_MINUTES = 15

_log = log.get_logger("locks")


def acquire_session_lock(s3: Any, *, bucket: str, key: str, purpose: str) -> str:
    """잠금을 걸고 owner 를 돌려준다. 이미 있으면 거절한다."""
    from botocore.exceptions import ClientError

    owner = str(uuid.uuid4())
    now = datetime.now(UTC)
    body = {
        "owner": owner,
        "purpose": purpose,
        "acquired_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "expires_at": (now + timedelta(minutes=LOCK_TTL_MINUTES))
        .isoformat(timespec="seconds").replace("+00:00", "Z"),
    }
    args = write_args("application/json", raw=False)
    args["Tagging"] = urlencode({"role": "session-lock"})
    try:
        s3.put_object(Bucket=bucket, Key=key, Body=json_bytes(body),
                      IfNoneMatch="*", **args)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in PRECONDITION_CODES:
            _log.warning("세션 잠금 경합: s3://%s/%s (purpose=%s)", bucket, key, purpose)
            raise RuntimeError(
                f"다른 작업이 같은 세션을 처리 중이다: s3://{bucket}/{key}"
            ) from exc
        raise
    log.audit("obs.lock.acquired", key=key, purpose=purpose, ttl_min=LOCK_TTL_MINUTES)
    return owner


def release_session_lock(s3: Any, *, bucket: str, key: str, owner: str) -> None:
    """본인이 건 동일 ETag 의 잠금만 조건부로 해제한다."""
    from botocore.exceptions import ClientError

    current, etag = get_json_with_etag(s3, bucket=bucket, key=key)
    if current.get("owner") != owner:
        raise RuntimeError("세션 잠금 소유자가 달라 해제하지 않았다.")
    try:
        s3.delete_object(Bucket=bucket, Key=key, IfMatch=etag)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in PRECONDITION_CODES | {"NoSuchKey", "404"}:
            raise RuntimeError("세션 잠금이 바뀌어 조건부 해제하지 않았다.") from exc
        raise
    log.audit("obs.lock.released", key=key)


def release_session_lock_quietly(s3: Any, *, bucket: str, key: str, owner: str) -> bool:
    """`finally` 전용. 해제 실패가 본문의 예외를 덮지 않는다.

    ★ `finally: release_session_lock(...)` 이면 해제 실패가 본문 실패를
      **대체한다**(파이썬 사양). 그러면 RAW 삭제가 왜 실패했는지는 사라지고
      "잠금 소유자가 다르다" 만 남는다. 반대로 게시가 성공했는데 해제만
      실패해도 사용자에겐 실패로 보인다.

      잠금은 15분이면 만료되고 `lock_admin` 이 있으므로 해제 실패는 경고로
      충분하다. **덮으면 안 되는 것은 원인이다.**
    """
    from botocore.exceptions import ClientError

    try:
        release_session_lock(s3, bucket=bucket, key=key, owner=owner)
    except (RuntimeError, ValueError, OSError, ClientError) as exc:
        _log.warning("세션 잠금 해제 실패 s3://%s/%s: %s", bucket, key, exc)
        log.audit("obs.lock.release_failed", key=key, error=type(exc).__name__)
        print(
            f"경고: 세션 잠금을 해제하지 못했다 | s3://{bucket}/{key}: {exc}\n"
            f"  {LOCK_TTL_MINUTES}분 뒤 만료된다. 그전에 지우려면"
            " fire-lane-obs-lock 으로 owner 를 확인하고 정리할 것.",
            file=sys.stderr,
        )
        return False
    return True
