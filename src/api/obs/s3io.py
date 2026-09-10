"""S3 객체 하나를 읽고 쓰는 원자 연산. **암호화와 태그를 빠뜨릴 수 없게** 한다.

── 왜 모았나 ───────────────────────────────────────────────────
`put_object` 를 부르는 곳마다 `ServerSideEncryption` 과 `Tagging` 을 손으로
붙이면 언젠가 한 곳이 빠진다. 빠진 그 객체가 미마스킹 원본이면
lifecycle 의 `privacy=raw-temp` 태그 필터에 안 걸려 **영원히 남는다.**

그래서 쓰기 인자는 `write_args()` 하나가 만든다. 부르는 쪽은 raw 인지
masked 인지만 말한다.

── 조건부 쓰기 ─────────────────────────────────────────────────
    put_json_if_absent   IfNoneMatch="*"   이미 있으면 덮지 않는다
    get_json_with_etag   ETag 를 같이      조건부 삭제에 쓴다

세션 종결 기록(verification · raw-delete · published)은 전부 전자로 쓴다.
덮어쓸 수 있으면 "한 번 판단하고 끝" 이라는 성질이 사라진다.
"""

from __future__ import annotations

import json
import os
from typing import Any
from urllib.parse import urlencode

from api.obs.log import get_logger

_log = get_logger("s3io")

# ★ 조건부 요청이 이미 만족돼 실패한 경우들. 보토코어·S3·moto 가 서로 다른
#   코드를 내므로 전부 받는다. 하나라도 빠지면 정상 거절이 예외로 샌다.
PRECONDITION_CODES = {
    "PreconditionFailed", "412", "ConditionalRequestConflict", "409",
}
NOT_FOUND_CODES = {"404", "NoSuchKey", "NotFound"}


def write_args(content_type: str, *, raw: bool = False) -> dict[str, str]:
    """업로드마다 암호화와 개인정보 구분 태그를 명시한다."""
    algorithm = os.environ.get("FIRE_LANE_S3_SSE", "AES256")
    result = {
        "ContentType": content_type,
        "ServerSideEncryption": algorithm,
        "Tagging": urlencode({"privacy": "raw-temp" if raw else "masked-verified"}),
    }
    if algorithm == "aws:kms":
        key_id = os.environ.get("FIRE_LANE_S3_KMS_KEY_ID")
        if not key_id:
            raise ValueError("FIRE_LANE_S3_SSE=aws:kms이면 FIRE_LANE_S3_KMS_KEY_ID가 필요하다.")
        result["SSEKMSKeyId"] = key_id
    return result


def json_bytes(value: dict[str, Any]) -> bytes:
    return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8")


def put_json(s3: Any, *, bucket: str, key: str, value: dict[str, Any],
             raw: bool = False) -> None:
    s3.put_object(Bucket=bucket, Key=key, Body=json_bytes(value),
                  **write_args("application/json", raw=raw))
    _log.debug("put s3://%s/%s", bucket, key)


def put_json_if_absent(s3: Any, *, bucket: str, key: str, value: dict[str, Any],
                       raw: bool = False) -> None:
    """READY 같은 단일 커밋 객체가 기존 값을 덮어쓰지 못하게 한다."""
    from botocore.exceptions import ClientError

    try:
        s3.put_object(Bucket=bucket, Key=key, Body=json_bytes(value),
                      IfNoneMatch="*", **write_args("application/json", raw=raw))
    except ClientError as exc:
        if exc.response["Error"]["Code"] in PRECONDITION_CODES:
            raise RuntimeError(
                f"커밋 객체가 이미 존재해 덮어쓰지 않았다: s3://{bucket}/{key}"
            ) from exc
        raise
    _log.debug("put(if-absent) s3://%s/%s", bucket, key)


def get_json(s3: Any, *, bucket: str, key: str) -> dict[str, Any]:
    body = s3.get_object(Bucket=bucket, Key=key)["Body"].read()
    value = json.loads(body)
    if not isinstance(value, dict):
        raise ValueError(f"S3 JSON 최상위 값이 객체가 아니다: s3://{bucket}/{key}")
    return value


def get_json_optional(s3: Any, *, bucket: str, key: str) -> dict[str, Any] | None:
    """없으면 None. **있는데 못 읽는 것과 없는 것을 가른다.**"""
    from botocore.exceptions import ClientError

    try:
        return get_json(s3, bucket=bucket, key=key)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in NOT_FOUND_CODES:
            return None
        raise


def get_json_with_etag(s3: Any, *, bucket: str, key: str) -> tuple[dict[str, Any], str]:
    """JSON 과 현재 ETag 를 함께. 조건부 삭제에 쓴다."""
    response = s3.get_object(Bucket=bucket, Key=key)
    value = json.loads(response["Body"].read())
    if not isinstance(value, dict):
        raise ValueError(f"S3 JSON 최상위 값이 객체가 아니다: s3://{bucket}/{key}")
    etag = response.get("ETag")
    if not isinstance(etag, str) or not etag:
        raise RuntimeError(f"조건부 삭제에 필요한 ETag가 없다: s3://{bucket}/{key}")
    return value, etag
