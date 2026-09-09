"""마스킹 성공물만 받는 명시적·기본 비활성 S3 업로드 어댑터."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
from typing import Any

from .models import MaskedArtifact, S3UploadResult
from .timing import measured_call, timed_result


@dataclass(frozen=True)
class S3UploadConfig:
    s3_upload_enabled: bool = False
    bucket: str | None = None
    key_prefix: str = "masked"
    region_name: str | None = None
    profile_name: str | None = None


def _default_client_factory(config: S3UploadConfig) -> Any:
    # 지연 import로 비활성 상태에서는 boto3 로딩과 자격증명 탐색도 발생하지 않는다.
    import boto3

    session = boto3.Session(profile_name=config.profile_name, region_name=config.region_name)
    return session.client("s3")


@timed_result("s3_upload", [("s3_initialize", "other"),
                           ("s3_transfer", "s3_transfer")])
def upload_masked_artifact(
    artifact: MaskedArtifact,
    config: S3UploadConfig | None = None,
    *,
    client_factory: Callable[[S3UploadConfig], Any] | None = None,
) -> S3UploadResult:
    """명시적으로 호출됐을 때만 업로드하며 원본 식별자는 object key에 쓰지 않는다."""

    config = config or S3UploadConfig()
    if not config.s3_upload_enabled:
        return S3UploadResult(upload_status="disabled")
    if (
        not artifact.can_persist
        or artifact.media_type not in {"image/jpeg", "image/png"}
        or not artifact.masked_sha256
        or sha256(artifact.image_bytes).hexdigest() != artifact.masked_sha256
    ):
        return S3UploadResult(upload_status="failed", failure_code="artifact_not_masked")
    if not config.bucket or not config.bucket.strip():
        return S3UploadResult(upload_status="failed", failure_code="bucket_not_configured")

    extension = ".jpg" if artifact.media_type == "image/jpeg" else ".png"
    prefix = config.key_prefix.strip("/")
    object_key = f"{prefix}/{artifact.masked_sha256}{extension}" if prefix else f"{artifact.masked_sha256}{extension}"
    try:
        factory = client_factory or _default_client_factory
        client = measured_call("s3_initialize", "other", factory, config)
        measured_call("s3_transfer", "s3_transfer", client.put_object,
            Bucket=config.bucket,
            Key=object_key,
            Body=artifact.image_bytes,
            ContentType=artifact.media_type,
            ServerSideEncryption="AES256",
        )
    except Exception:  # AWS 예외·자격증명·endpoint 문자열은 결과나 로그에 싣지 않는다.
        return S3UploadResult(upload_status="failed", failure_code="s3_upload_failed")
    return S3UploadResult(
        upload_status="uploaded",
        object_key=object_key,
        uri=f"s3://{config.bucket}/{object_key}",
    )
