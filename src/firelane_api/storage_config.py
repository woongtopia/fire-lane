"""API의 파일 저장 설정(S3 또는 로컬 폴더)을 읽고 기존 공통 저장 서비스를 연결한다.

S3 설정(기본, "backend" 항목 없음)
    비밀 키는 받지 않는다. PC는 AWS 프로필, EC2는 명시적인 null로 기본 인증 순서를 쓴다.
    대상 계정과 시험/운영 제한값도 명시해야 하며, 설정 주입만으로 준비 완료가 되지 않는다.
    CLI는 health 요청 때 버킷 접근을 확인한다.

로컬 설정("backend": "local", DECISIONS §318)
    S3를 쓰기 전 로컬 시연용으로 이미 있는 절대 경로 폴더(root)에 파일을 둔다. 크기 상한은
    S3와 같이 운영자가 정한다. health는 폴더 쓰기 가능 여부를 확인한다.

사진 마스킹 확인(privacy_review)은 생략하면 근거 목록 정책이 정해지지 않은 것이므로
사진을 저장하지 않는다(409 policy_unresolved). 시험 설정에서만 "trial_accept_all"로
시험 기간 예외(DECISIONS §316)를 켠다. 그때는 real·simulation의 모든 사진을 통과시키되
요청의 masking_status·privacy_review_ref 형식 검사와 기록은 그대로 두고, 통과마다
감사 사건을 남긴다. 정식 기준으로 돌아갈 때는 근거 목록 검증기를 새 값으로 추가한다(#243).
"""
from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from firelane_api import audit
from firelane_api.auth import RequestContext
from firelane_api.local_store import LocalObjectStore
from firelane_api.s3 import S3ObjectStore, s3_client_from_environment, validate_bucket_name
from firelane_api.storage import UPLOAD_MEDIA_TYPES, ObjectStorage, PrivacyReviewVerifier

# 시험 기간 마스킹 예외(DECISIONS §316)를 켜는 설정 값
TRIAL_ACCEPT_ALL = "trial_accept_all"


class _StorageSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    bucket: str
    expected_account_id: str = Field(pattern=r"^[0-9]{12}$")
    # 필드 누락은 계속 오류다. EC2 역할 인증을 쓸 때만 null을 명시한다.
    profile_name: str | None = Field(min_length=1)
    region: str
    connect_timeout_s: float = Field(gt=0)
    read_timeout_s: float = Field(gt=0)
    total_attempts: int = Field(gt=0)
    max_bytes: dict[str, Annotated[int, Field(gt=0)]]
    # 생략하면 사진 저장이 409다. 시험 설정에서만 TRIAL_ACCEPT_ALL을 적는다.
    privacy_review: Literal["trial_accept_all"] | None = None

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


class _LocalStorageSettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    backend: Literal["local"]
    root: str
    max_bytes: dict[str, Annotated[int, Field(gt=0)]]
    privacy_review: Literal["trial_accept_all"] | None = None

    @field_validator("max_bytes")
    @classmethod
    def check_upload_kinds(cls, value):
        if set(value) != set(UPLOAD_MEDIA_TYPES):
            raise ValueError("Set a byte limit for each upload kind")
        return value

    @field_validator("root")
    @classmethod
    def check_root(cls, value):
        # 설정을 읽는 PC(Windows)와 실행할 컨테이너(Linux)의 경로 형식을 모두 받는다.
        # 실제 폴더 확인은 실행하는 곳에서 LocalObjectStore가 한다.
        if not (PurePosixPath(value).is_absolute() or PureWindowsPath(value).is_absolute()):
            raise ValueError("Use an absolute folder outside the repository")
        return value


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate storage setting")
        result[key] = value
    return result


def read_storage_settings(path: Path) -> _StorageSettings | _LocalStorageSettings:
    """설정 파일 형식만 확인한다. AWS·폴더에 접근하지 않으므로 실행 전 점검에도 쓴다."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_object)
    except (OSError, ValueError, TypeError, RecursionError):
        raise ValueError("S3 connection settings are invalid") from None
    local = isinstance(raw, dict) and "backend" in raw
    try:
        return (_LocalStorageSettings if local else _StorageSettings).model_validate(raw)
    except (ValueError, TypeError):
        # Pydantic 오류는 입력값을 포함할 수 있어 설정 원문을 CLI에 내보내지 않는다.
        raise ValueError(
            "Local storage settings are invalid" if local else "S3 connection settings are invalid"
        ) from None


def trial_accept_all(context: RequestContext, masking_status: str, privacy_review_ref: str) -> bool:
    """시험 기간 예외(DECISIONS §316): 모든 사진을 통과시키고 그 사실을 감사 사건으로 남긴다."""
    audit.emit("privacy_review", dataset=context.dataset_id, outcome="trial_accepted",
               reason=masking_status)
    return True


def privacy_verifier(setting: str | None) -> PrivacyReviewVerifier | None:
    """설정 값 → 사진 승인 검증기. 생략하면 None이라 사진 저장이 409로 막힌다."""
    return trial_accept_all if setting == TRIAL_ACCEPT_ALL else None


def load_object_storage(path: Path, connection_factory: Callable) -> ObjectStorage:
    """설정이 불완전하면 시작하지 않는다. 사진 승인은 privacy_review 설정만 따른다."""
    settings = read_storage_settings(path)
    verifier = privacy_verifier(settings.privacy_review)
    if isinstance(settings, _LocalStorageSettings):
        # 폴더나 표시 파일이 없으면 ValueError로 시작을 멈춘다(CLI의 storage_config 단계).
        return ObjectStorage(
            store=LocalObjectStore(settings.root), connection_factory=connection_factory,
            max_bytes=settings.max_bytes, privacy_verifier=verifier,
        )
    client = s3_client_from_environment(
        region=settings.region, profile_name=settings.profile_name,
        expected_account_id=settings.expected_account_id,
        connect_timeout_s=settings.connect_timeout_s, read_timeout_s=settings.read_timeout_s,
        total_attempts=settings.total_attempts,
    )
    return ObjectStorage(
        store=S3ObjectStore(client, settings.bucket, expected_bucket_owner=settings.expected_account_id),
        connection_factory=connection_factory, max_bytes=settings.max_bytes,
        privacy_verifier=verifier,
    )
