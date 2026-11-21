"""비공개 S3 객체 저장 어댑터(#251). storage.ObjectStore 계약을 boto3로 구현한다.

자격증명은 코드·설정 파일·로그에 넣지 않는다. 로컬 CLI는 명시한 AWS 프로필과 기대 계정을
대조한다. 기존 기본 자격증명 순서 호출은 유지하며 배포는 IAM 역할을 쓴다(AGENTS §7). 서명 URL은 만들지
않는다. 파일은 API가 권한을 확인한 뒤 직접 전달한다(09 §1.1).

    put     서버 발급 키에만 쓴다. SHA-256을 함께 보내 S3가 받은 내용을 검증하게 하고
            If-None-Match: * 로 같은 키의 기존 객체를 덮어쓰지 않는다.
    stat    HeadObject(체크섬 포함)로 존재·크기·SHA-256·형식·버전을 확인한다.
    open    GetObject 스트림. 크기·해시는 호출자가 DB 기록과 대조한다.
    delete  버전 ID를 알면 그 버전을, 모르면 현재 객체를 지운다.
    check_bucket  HeadBucket으로 버킷 접근만 확인한다. 객체 쓰기·삭제나 사진 승인은 별도다.

AWS 오류는 분류 코드만 담은 StorageUnavailable로 바꾼다. 없는 객체(404)는 None으로 구분한다.

IN    boto3 S3 클라이언트, 버킷 이름(서버 설정)
OUT   ObjectStore 동작
PARAM 없음. 제한시간·시도 횟수는 s3_client_from_environment 호출자가 정한다(#243 미정)
"""
from __future__ import annotations

import base64
import binascii
import math
import re
from collections.abc import Iterator
from typing import Any

from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError

from firelane_api.storage import (
    READ_CHUNK_BYTES,
    ObjectStat,
    OpenedObject,
    StorageUnavailable,
    parse_object_key,
)

# S3 범용 버킷 이름 규칙(소문자·숫자·점·하이픈 3~63자). 계정·리전 값은 담지 않는다.
_BUCKET_PATTERN = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\Z")
_SHA256_PATTERN = re.compile(r"[0-9a-f]{64}\Z")

# 없는 객체·버전을 뜻하는 S3 오류 코드
_MISSING_CODES = {"404", "NoSuchKey", "NotFound", "NoSuchVersion"}

# S3 오류 코드 → 분류. 목록에 없으면 s3_error다.
_REASONS = {
    "AccessDenied": "access_denied",
    "403": "access_denied",
    "InvalidAccessKeyId": "credentials_rejected",
    "SignatureDoesNotMatch": "credentials_rejected",
    "ExpiredToken": "credentials_rejected",
    "PreconditionFailed": "already_exists",
    "ConditionalRequestConflict": "already_exists",
    "BadDigest": "checksum_mismatch",
    "NoSuchBucket": "bucket_unavailable",
    "SlowDown": "throttled",
}


def _error_code(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code", ""))


def _unavailable(exc: Exception) -> StorageUnavailable:
    if isinstance(exc, ClientError):
        return StorageUnavailable(_REASONS.get(_error_code(exc), "s3_error"))
    if isinstance(exc, NoCredentialsError):
        return StorageUnavailable("credentials_unavailable")
    return StorageUnavailable("connection_failed")


def _hex_checksum(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        digest = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        return None
    return digest.hex() if len(digest) == 32 else None


def _stat(response: dict[str, Any]) -> ObjectStat:
    return ObjectStat(
        size_bytes=int(response["ContentLength"]),
        sha256=_hex_checksum(response.get("ChecksumSHA256")),
        media_type=response.get("ContentType"),
        version_id=response.get("VersionId"),
    )


def validate_bucket_name(bucket: str) -> str:
    """설정 파일과 저장 어댑터에서 같은 버킷 이름 검사를 쓴다."""
    if not isinstance(bucket, str) or _BUCKET_PATTERN.fullmatch(bucket) is None:
        raise ValueError("S3 bucket name is invalid")
    return bucket


class S3ObjectStore:
    """한 비공개 버킷의 서버 발급 키만 다룬다. 버킷 이름은 응답·로그에 내보내지 않는다."""

    def __init__(
        self, client: Any, bucket: str, *, expected_bucket_owner: str | None = None,
    ) -> None:
        validate_bucket_name(bucket)
        _account_id(expected_bucket_owner)
        self._client = client
        self._bucket = bucket
        self._expected_bucket_owner = expected_bucket_owner

    def check_bucket(self) -> str:
        """기존 클라이언트의 인증·시간 제한으로 매번 버킷 접근을 확인한다(09 §8).

        HeadBucket은 s3:ListBucket 권한이 필요하며 객체를 읽거나 바꾸지 않는다.
        성공은 버킷 접근만 뜻한다. 업로드·삭제 권한과 마스킹 정책은 검증하지 않는다.
        """
        target = {"Bucket": self._bucket}
        if self._expected_bucket_owner is not None:
            target["ExpectedBucketOwner"] = self._expected_bucket_owner
        try:
            self._client.head_bucket(**target)
        except (ClientError, BotoCoreError) as exc:
            # 객체의 404와 달리, 버킷 확인의 404도 준비 실패다.
            raise _unavailable(exc) from None
        return "ready"

    def _target(self, key: str, version_id: str | None) -> dict[str, str]:
        parse_object_key(key)
        target = {"Bucket": self._bucket, "Key": key}
        if self._expected_bucket_owner is not None:
            target["ExpectedBucketOwner"] = self._expected_bucket_owner
        if version_id is not None:
            if not isinstance(version_id, str) or not version_id:
                raise ValueError("version_id must be a non-empty string")
            target["VersionId"] = version_id
        return target

    def put(self, key: str, content: bytes, *, media_type: str, sha256: str) -> str | None:
        target = self._target(key, None)
        if not isinstance(sha256, str) or _SHA256_PATTERN.fullmatch(sha256) is None:
            raise ValueError("sha256 must be a lowercase hex digest")
        try:
            response = self._client.put_object(
                **target, Body=content, ContentType=media_type,
                ChecksumSHA256=base64.b64encode(bytes.fromhex(sha256)).decode("ascii"),
                IfNoneMatch="*",
            )
        except (ClientError, BotoCoreError) as exc:
            raise _unavailable(exc) from None
        return response.get("VersionId")

    def stat(self, key: str, *, version_id: str | None = None) -> ObjectStat | None:
        target = self._target(key, version_id)
        try:
            response = self._client.head_object(**target, ChecksumMode="ENABLED")
        except ClientError as exc:
            if _error_code(exc) in _MISSING_CODES:
                return None
            raise _unavailable(exc) from None
        except BotoCoreError as exc:
            raise _unavailable(exc) from None
        return _stat(response)

    def open(self, key: str, *, version_id: str | None = None) -> OpenedObject | None:
        target = self._target(key, version_id)
        try:
            response = self._client.get_object(**target, ChecksumMode="ENABLED")
        except ClientError as exc:
            if _error_code(exc) in _MISSING_CODES:
                return None
            raise _unavailable(exc) from None
        except BotoCoreError as exc:
            raise _unavailable(exc) from None
        body = response["Body"]

        def chunks() -> Iterator[bytes]:
            try:
                yield from body.iter_chunks(chunk_size=READ_CHUNK_BYTES)
            except (ClientError, BotoCoreError) as exc:
                # 전송 중 끊김·체크섬 불일치. 이미 보낸 응답은 바꿀 수 없어 예외로 중단한다.
                raise _unavailable(exc) from None

        return OpenedObject(stat=_stat(response), chunks=chunks(), close=body.close)

    def delete(self, key: str, *, version_id: str | None = None) -> None:
        target = self._target(key, version_id)
        try:
            self._client.delete_object(**target)
        except (ClientError, BotoCoreError) as exc:
            raise _unavailable(exc) from None


def _positive_number(value: object, name: str) -> None:
    if type(value) not in {int, float} or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a positive number from the operating settings")


def _account_id(value: str | None) -> None:
    if value is not None and (not isinstance(value, str) or re.fullmatch(r"[0-9]{12}", value) is None):
        raise ValueError("Expected AWS account must be a 12-digit string")


def s3_client_from_environment(
    *, region: str, connect_timeout_s: float, read_timeout_s: float, total_attempts: int,
    profile_name: str | None = None, expected_account_id: str | None = None,
):
    """boto3 기본 자격증명 순서로 S3 클라이언트를 만든다. 접근 키 인자는 받지 않는다.

    제한시간·시도 횟수는 운영 설정(#243)이라 기본값을 두지 않는다. total_attempts는 최초
    요청을 포함한 전체 시도 횟수다. botocore의 max_attempts는 재시도만 세므로 쓰지 않는다.
    로컬 연결 설정은 프로필을 명시하고 STS 계정을 대조한다. 이 조회는 버킷 접근 검사가 아니다.
    """
    import boto3
    from botocore.config import Config

    if not isinstance(region, str) or re.fullmatch(r"[a-z]{2}(-[a-z]+)+-\d+", region) is None:
        raise ValueError("AWS region is invalid")
    _positive_number(connect_timeout_s, "connect_timeout_s")
    _positive_number(read_timeout_s, "read_timeout_s")
    if type(total_attempts) is not int or total_attempts < 1:
        raise ValueError("total_attempts must be a positive integer from the operating settings")
    if profile_name is not None and (
        not isinstance(profile_name, str) or not profile_name.strip()
        or profile_name != profile_name.strip()
    ):
        raise ValueError("AWS profile must be a non-empty profile name")
    _account_id(expected_account_id)
    config = Config(
        connect_timeout=connect_timeout_s, read_timeout=read_timeout_s,
        retries={"mode": "standard", "total_max_attempts": total_attempts},
    )
    session = boto3.session.Session(profile_name=profile_name)
    if expected_account_id is not None:
        sts = session.client("sts", region_name=region, config=config)
        try:
            identity = sts.get_caller_identity()
        except (ClientError, BotoCoreError) as exc:
            raise _unavailable(exc) from None
        finally:
            sts.close()
        if identity.get("Account") != expected_account_id:
            raise StorageUnavailable("account_mismatch")
    return session.client(
        "s3", region_name=region, config=config.merge(Config(signature_version="s3v4")),
    )
