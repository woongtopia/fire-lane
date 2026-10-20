"""로컬 API의 S3 연결 설정을 읽고 기존 공통 저장 서비스를 연결한다.

비밀 키는 받지 않는다. AWS 프로필·대상 계정과 시험/운영 제한값을 명시해야 하며,
마스킹 승인 정책과 storage health는 이 설정만으로 준비 완료가 되지 않는다.
"""
from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator

from firelane_api.s3 import S3ObjectStore, s3_client_from_environment, validate_bucket_name
from firelane_api.storage import UPLOAD_MEDIA_TYPES, ObjectStorage


class _StorageSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    bucket: str
    expected_account_id: str = Field(pattern=r"^[0-9]{12}$")
    profile_name: str = Field(min_length=1)
    region: str
    connect_timeout_s: float = Field(gt=0)
    read_timeout_s: float = Field(gt=0)
    total_attempts: int = Field(gt=0)
    max_bytes: dict[str, Annotated[int, Field(gt=0)]]

    @field_validator("max_bytes")
    @classmethod
    def check_upload_kinds(cls, value):
        if set(value) != set(UPLOAD_MEDIA_TYPES):
            raise ValueError("Set a byte limit for each upload kind")
        return value

    @field_validator("bucket")
    @classmethod
    def check_bucket(cls, value):
        return validate_bucket_name(value)


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate storage setting")
        result[key] = value
    return result


def load_object_storage(path: Path, connection_factory: Callable) -> ObjectStorage:
    """설정이 불완전하면 시작하지 않는다. 미합의 사진 승인 검증기는 넘기지 않는다."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_object)
        settings = _StorageSettings.model_validate(raw)
    except (OSError, ValueError, TypeError, RecursionError):
        # Pydantic 오류는 입력값을 포함할 수 있어 설정 원문을 CLI에 내보내지 않는다.
        raise ValueError("S3 connection settings are invalid") from None
    client = s3_client_from_environment(
        region=settings.region, profile_name=settings.profile_name,
        expected_account_id=settings.expected_account_id,
        connect_timeout_s=settings.connect_timeout_s, read_timeout_s=settings.read_timeout_s,
        total_attempts=settings.total_attempts,
    )
    return ObjectStorage(
        store=S3ObjectStore(client, settings.bucket, expected_bucket_owner=settings.expected_account_id),
        connection_factory=connection_factory, max_bytes=settings.max_bytes,
    )
