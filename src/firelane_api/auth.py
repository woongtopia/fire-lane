"""주체별 Bearer 인증과 고정 데이터셋 접근 경계(09 §1.1·§9).

토큰 원문 대신 SHA-256 지문을 비밀 설정 파일에 둔다. 운영자가 정한 UTC 만료
시각을 반드시 받으며 임의 만료기간을 만들지 않는다. FileTokenRegistry는 요청마다
파일을 다시 읽으므로 회수·권한 변경이 다음 요청에 반영되고 읽기 실패 시 닫힌다.
기능 저장 코드는 클라이언트 actor_id 대신 RequestContext.actor_id를 사용한다.
"""
from __future__ import annotations

import hashlib
import hmac
import inspect
import json
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Protocol

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request

from contracts.api_v1 import DATASET_HEADER, DATASETS, READ, ROLE_PERMISSIONS, WORK
from firelane_api import audit
from firelane_api.errors import ApiError

AUTH_SCOPE_KEY = "firelane.auth"
_CONFIG_ERROR = "API token configuration is invalid or unreadable."
_BEARER = re.compile(r"(?i:Bearer) +([A-Za-z0-9._~+/-]+=*)", flags=re.ASCII)
_DIGEST = re.compile(r"[0-9a-f]{64}", flags=re.ASCII)


def _authentication_required() -> ApiError:
    return ApiError(
        "authentication_required", "유효한 인증이 필요합니다.",
        headers={"WWW-Authenticate": "Bearer"},
    )


def _utc_datetime(value: object) -> datetime:
    if not isinstance(value, str) or "T" not in value:
        raise ValueError(_CONFIG_ERROR)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(_CONFIG_ERROR) from None
    if parsed.utcoffset() != timedelta(0):
        raise ValueError(_CONFIG_ERROR)
    return parsed.astimezone(UTC)


def _identifier(value: object) -> str:
    if (
        not isinstance(value, str) or not value or len(value) > 128
        or value.strip() != value or any(ord(char) < 32 or ord(char) == 127 for char in value)
    ):
        raise ValueError(_CONFIG_ERROR)
    return value


@dataclass(frozen=True)
class Principal:
    """인증으로 확인한 주체. 토큰 원문과 지문은 포함하지 않는다."""

    actor_id: str
    role: str
    datasets: frozenset[str]
    expires_at: datetime
    token_id: str

    def __post_init__(self) -> None:
        _identifier(self.actor_id)
        _identifier(self.token_id)
        if self.role not in ROLE_PERMISSIONS:
            raise ValueError(_CONFIG_ERROR)
        if not self.datasets or not all(isinstance(item, str) for item in self.datasets):
            raise ValueError(_CONFIG_ERROR)
        if not set(self.datasets) <= DATASETS.keys():
            raise ValueError(_CONFIG_ERROR)
        if not isinstance(self.expires_at, datetime) or self.expires_at.utcoffset() != timedelta(0):
            raise ValueError(_CONFIG_ERROR)
        object.__setattr__(self, "datasets", frozenset(self.datasets))


@dataclass(frozen=True)
class RequestContext:
    """해당 요청이 사용할 주체·데이터셋. 헤더 문자열을 저장 경로로 쓰지 않는다."""

    principal: Principal
    dataset_id: str

    def __post_init__(self) -> None:
        if not isinstance(self.principal, Principal):
            raise ValueError("Authenticated principal is required.")
        if self.dataset_id not in DATASETS or self.dataset_id not in self.principal.datasets:
            raise ApiError("forbidden", "이 데이터셋에 접근할 권한이 없습니다.")

    @property
    def actor_id(self) -> str:
        return self.principal.actor_id

    @property
    def schema_name(self) -> str:
        # DATASETS는 요청 값이 아닌 서버의 고정 대응표다.
        return DATASETS[self.dataset_id]


@dataclass(frozen=True)
class _TokenRecord:
    principal: Principal
    digest: str = field(repr=False)
    revoked: bool = False
    disabled: bool = False


class TokenProvider(Protocol):
    def authenticate(self, authorization: str | None) -> Principal: ...


@dataclass(frozen=True)
class TokenRegistry:
    """검증한 불변 토큰 목록. 시험에서는 from_config로 명시적 시험값을 주입한다."""

    _records: tuple[_TokenRecord, ...] = field(repr=False)

    @classmethod
    def from_config(cls, config: object) -> TokenRegistry:
        if not isinstance(config, Mapping) or set(config) != {"tokens"}:
            raise ValueError(_CONFIG_ERROR)
        entries = config["tokens"]
        if not isinstance(entries, list):
            raise ValueError(_CONFIG_ERROR)
        records = []
        digests: set[str] = set()
        token_ids: set[str] = set()
        required = {"token_id", "token_sha256", "actor_id", "role", "datasets", "expires_at"}
        for entry in entries:
            if not isinstance(entry, Mapping) or not required <= entry.keys():
                raise ValueError(_CONFIG_ERROR)
            if not entry.keys() <= required | {"revoked", "disabled"}:
                raise ValueError(_CONFIG_ERROR)
            digest = entry["token_sha256"]
            if not isinstance(digest, str) or _DIGEST.fullmatch(digest) is None:
                raise ValueError(_CONFIG_ERROR)
            datasets = entry["datasets"]
            if not isinstance(datasets, list) or not all(isinstance(x, str) for x in datasets):
                raise ValueError(_CONFIG_ERROR)
            if len(datasets) != len(set(datasets)):
                raise ValueError(_CONFIG_ERROR)
            role = entry["role"]
            if not isinstance(role, str):
                raise ValueError(_CONFIG_ERROR)
            principal = Principal(
                actor_id=_identifier(entry["actor_id"]), role=role,
                datasets=frozenset(datasets), expires_at=_utc_datetime(entry["expires_at"]),
                token_id=_identifier(entry["token_id"]),
            )
            revoked, disabled = entry.get("revoked", False), entry.get("disabled", False)
            if type(revoked) is not bool or type(disabled) is not bool:
                raise ValueError(_CONFIG_ERROR)
            if digest in digests or principal.token_id in token_ids:
                raise ValueError(_CONFIG_ERROR)
            digests.add(digest)
            token_ids.add(principal.token_id)
            records.append(_TokenRecord(principal, digest, revoked, disabled))
        return cls(tuple(records))

    @classmethod
    def from_file(cls, path: str | Path) -> TokenRegistry:
        def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
            result: dict[str, Any] = {}
            for key, value in pairs:
                if key in result:
                    raise ValueError(_CONFIG_ERROR)
                result[key] = value
            return result

        def invalid_constant(value: str) -> None:
            raise ValueError(_CONFIG_ERROR)

        try:
            config = json.loads(
                Path(path).read_text(encoding="utf-8"),
                object_pairs_hook=unique_object, parse_constant=invalid_constant,
            )
            return cls.from_config(config)
        except (OSError, ValueError, TypeError, RecursionError):
            raise ValueError(_CONFIG_ERROR) from None

    def authenticate(self, authorization: str | None, *, now: datetime | None = None) -> Principal:
        match = _BEARER.fullmatch(authorization or "")
        if match is None:
            raise _authentication_required()
        digest = hashlib.sha256(match[1].encode("ascii")).hexdigest()
        current = now or datetime.now(UTC)
        if current.utcoffset() != timedelta(0):
            raise ValueError("Authentication clock must use UTC.")
        matched = None
        for record in self._records:
            if hmac.compare_digest(record.digest, digest):
                matched = record
        if (
            matched is None or matched.revoked or matched.disabled
            or matched.principal.expires_at <= current
        ):
            raise _authentication_required()
        return matched.principal


@dataclass(frozen=True)
class FileTokenRegistry:
    """파일 갱신·회수를 다음 요청부터 적용한다. 마지막 정상 설정으로 후퇴하지 않는다."""

    path: Path = field(repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "path", Path(self.path))
        TokenRegistry.from_file(self.path)

    def authenticate(self, authorization: str | None) -> Principal:
        try:
            registry = TokenRegistry.from_file(self.path)
        except ValueError:
            raise ApiError("dependency_unavailable", "인증 설정을 확인할 수 없습니다.") from None
        return registry.authenticate(authorization)


def resolve_context(request: Request) -> RequestContext:
    """본문을 읽기 전에 호출한다. 인증과 데이터셋은 요청마다 한 번만 확인한다."""
    cached = request.scope.get(AUTH_SCOPE_KEY)
    if isinstance(cached, RequestContext):
        return cached
    authorization = request.headers.getlist("authorization")
    if len(authorization) != 1:
        raise _authentication_required()
    provider = getattr(request.app.state, "token_registry", None)
    if provider is None:
        raise ApiError("dependency_unavailable", "인증 설정이 준비되지 않았습니다.")
    principal = provider.authenticate(authorization[0])
    datasets = request.headers.getlist(DATASET_HEADER)
    if len(datasets) != 1 or not datasets[0] or datasets[0].strip() != datasets[0]:
        raise ApiError(
            "malformed_request", "X-Dataset-Id 헤더 하나가 필요합니다.",
            fields={DATASET_HEADER: "데이터셋 하나를 지정해 주세요."},
        )
    context = RequestContext(principal, datasets[0])
    request.scope[AUTH_SCOPE_KEY] = context
    request.scope.setdefault(audit.AUDIT_SCOPE_KEY, {}).update(
        role=principal.role, dataset=context.dataset_id,
    )
    return context


def check_permission(context: RequestContext, permission: str) -> None:
    if permission not in {item for values in ROLE_PERMISSIONS.values() for item in values}:
        raise ValueError("Unknown API permission.")
    if permission not in ROLE_PERMISSIONS[context.principal.role]:
        raise ApiError("forbidden", "이 요청을 수행할 권한이 없습니다.")


def require_permission(permission: str) -> Callable[[Request], RequestContext]:
    """FastAPI Depends에 사용한다. ApiRoute는 본문 검사 전 check_permission도 호출한다."""
    if permission not in {item for values in ROLE_PERMISSIONS.values() for item in values}:
        raise ValueError("Unknown API permission.")

    def dependency(request: Request) -> RequestContext:
        context = resolve_context(request)
        check_permission(context, permission)
        return context

    return dependency


def check_resource_dataset(context: RequestContext, dataset_id: str) -> None:
    """자원 조회는 먼저 선택 데이터셋으로 제한한다. 다른 영역의 존재도 노출하지 않는다."""
    if dataset_id != context.dataset_id:
        raise ApiError("not_found", "요청한 자원을 찾을 수 없습니다.")


def check_resource_owner(context: RequestContext, actor_id: str) -> None:
    """본인 실행의 표시 이벤트처럼 소유자 제한이 있는 작업에 사용한다."""
    if actor_id != context.actor_id:
        raise ApiError("not_found", "요청한 자원을 찾을 수 없습니다.")


@dataclass(frozen=True)
class WorkerPhotoGrant:
    """기능 모듈이 DB의 현재 작업·임대를 조회해 반환하는 서버 측 허가 근거."""

    actor_id: str
    dataset_id: str
    photo_id: str
    job_id: str
    attempt_no: int
    lease_until: datetime
    running: bool


async def require_owned_photo(request: Request, photo_id: str) -> RequestContext:
    """일반 읽기 또는 현재 worker 소유 작업 사진만 허용한다. 미연결이면 404로 닫힌다."""
    context = resolve_context(request)
    if READ in ROLE_PERMISSIONS[context.principal.role]:
        return context
    check_permission(context, WORK)
    authorizer = getattr(request.app.state, "worker_photo_authorizer", None)
    grant = None
    if authorizer is not None:
        try:
            # 동기 DB 어댑터의 연결·잠금 대기가 다른 HTTP 요청을 멈추지 않게 한다.
            grant = await run_in_threadpool(authorizer, context, photo_id)
            if inspect.isawaitable(grant):
                grant = await grant
        except Exception:
            raise ApiError("dependency_unavailable", "작업의 접근 권한을 확인할 수 없습니다.") from None
    if not (
        isinstance(grant, WorkerPhotoGrant)
        and grant.actor_id == context.actor_id and grant.dataset_id == context.dataset_id
        and grant.photo_id == photo_id and isinstance(grant.job_id, str) and grant.job_id
        and type(grant.attempt_no) is int and grant.attempt_no >= 1 and grant.running is True
        and isinstance(grant.lease_until, datetime)
        and grant.lease_until.utcoffset() == timedelta(0)
        and grant.lease_until > datetime.now(UTC)
    ):
        raise ApiError("not_found", "요청한 자원을 찾을 수 없습니다.")
    return context
