"""비공개 객체 저장소(S3)와 DB 기록을 연결하는 공통 저장 기반(#251, DECISIONS §287).

사진 바이트·실험 manifest·근거 파일은 비공개 S3에, 메타데이터와 이력은 PostgreSQL에
둔다(03 §8). 이 모듈은 기능 담당자가 파일을 직접 S3에 쓰지 않도록 다음을 맡는다.

    키      서버가 데이터셋·종류·무작위 값으로 객체 키를 만든다. 사용자 파일명·경로·URL은
            키에 쓰지 않는다. 데이터셋은 요청 헤더 문자열이 아니라 고정 대응표에서 가져온다.
    검사    실제 바이트로 형식을 판별하고(확장자·클라이언트 Content-Type을 믿지 않음)
            크기 상한과 SHA-256을 확인한다. 사진은 마스킹·비식별 확인 근거를 검증기에 묻는다.
    저장    S3 저장과 DB 트랜잭션은 함께 취소되지 않는다. 그래서 업로드 전에 storage_object
            장부에 pending을 따로 확정하고, 업무 트랜잭션 안에서 linked로 바꾼다. 업무가
            확정되면 linked, 아니면 pending이 남으므로 장부만 보고 정리 대상을 판단한다.
    보상    실패한 요청의 pending 객체는 바로 지우고 discarded로, 지우지 못하면
            cleanup_failed와 이유·시도 횟수를 남긴다. DB에 닿지 않으면 그대로 두고
            reconcile이 나중에 다시 처리한다. 운영자는 tools/storage_reconcile.py로
            대상 수를 먼저 세고(count_unresolved) 재처리를 실행한다.

기능 라우터의 사용 순서(사진 등록 예):

    storage = get_object_storage(request)
    photo = storage.prepare_photo(context, file, masking_status=..., privacy_review_ref=...)
    def save(tx, writer):
        stored = writer.put("file")            # 업로드·존재/해시 확인·장부 linked
        tx.execute(... photo 표 INSERT, stored.object_key ...)
        return StoredResponse(201, {...}, photo_id)   # 객체 키·버킷·URL은 응답에 넣지 않는다
    execute_idempotent_with_objects(request, payload=metadata, objects={"file": photo}, action=save)

같은 키의 재전송은 기존 응답을 재사용하고 업로드하지 않는다. 파일 지문은 재전송 비교
내용에 자동으로 들어가므로 같은 키에 다른 파일이면 409다.

크기 상한·마스킹 확인 근거 목록·재처리 최소 경과시간은 운영 설정이다(#243). 기본값을 두지
않고 호출자가 넘긴다. 검증기가 없으면 사진을 저장하지 않는다(policy_unresolved).

IN    인증 컨텍스트, 업로드 바이트(또는 읽기 가능한 파일 객체), 마스킹 상태·근거
OUT   PreparedObject, StoredObject, 장부 상태, 감사 사건 storage_object·storage_compensation
PARAM OBJECT_KINDS, UPLOAD_MEDIA_TYPES, READ_CHUNK_BYTES(내부 읽기 단위, 정책 아님)
"""
from __future__ import annotations

import hashlib
import io
import json
import re
import secrets
from collections import Counter
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, BinaryIO, Protocol

import psycopg
from PIL import Image, UnidentifiedImageError
from psycopg import sql
from psycopg.pq import TransactionStatus
from psycopg.rows import tuple_row
from starlette.requests import Request
from starlette.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from contracts.api_v1 import (
    DATASETS,
    MASKING_STATUSES,
    OPERATE,
    PHOTO_MEDIA_TYPES,
    READ,
    ROLE_PERMISSIONS,
    STORAGE_STATUS_ERRORS,
    STORAGE_STATUSES,
)
from firelane.db_config import API_ROLE
from firelane_api import audit
from firelane_api.auth import RequestContext, check_permission, resolve_context
from firelane_api.errors import ApiError, request_id_of
from firelane_api.idempotency import ScopedTransaction, StoredResponse, execute_idempotent
from firelane_api.validation import NonFiniteJsonNumber, parse_json_body

# 객체 종류. 키의 두 번째 부분이며 DB 장부의 object_kind와 같다.
OBJECT_KINDS = ("photo", "manifest", "evidence")

# 업로드를 받는 종류와 실제 내용 형식(09 §3.2). 근거(evidence) 파일의 업로드 형식은
# 아직 합의 전이라 받지 않는다. 조회는 OBJECT_KINDS 전체가 대상이다.
UPLOAD_MEDIA_TYPES = {
    "photo": PHOTO_MEDIA_TYPES,
    "manifest": ("application/json",),
}

# 서버가 만든 근거 파일(경로 계산에 고정한 도로 상태 스냅샷 등)의 형식. 업로드는 받지 않는다.
GENERATED_MEDIA_TYPE = "application/json"

# 업로드를 나눠 읽는 단위. 메모리 사용을 제한하는 내부 값이며 업로드 정책이 아니다.
READ_CHUNK_BYTES = 1024 * 1024

_DATASET_KINDS = "|".join(re.escape(kind) for kind in sorted(set(DATASETS.values())))
_KEY_PATTERN = re.compile(rf"({_DATASET_KINDS})/({'|'.join(OBJECT_KINDS)})/([0-9a-f]{{32}})\Z")
_PILLOW_FORMATS = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp"}

# (context, masking_status, privacy_review_ref) → 확인된 근거면 True
PrivacyReviewVerifier = Callable[[RequestContext, str, str], bool]


def new_object_key(context: RequestContext, kind: str) -> str:
    """서버가 발급하는 객체 키. 예: real/photo/<32자리 16진수>."""
    if kind not in OBJECT_KINDS:
        raise ValueError("unknown object kind")
    # DATASETS는 요청 값이 아닌 서버의 고정 대응표다(RequestContext가 허용 여부를 확인했다).
    return f"{DATASETS[context.dataset_id]}/{kind}/{secrets.token_hex(16)}"


def parse_object_key(key: object) -> tuple[str, str]:
    """서버 형식의 키만 (데이터셋 종류, 객체 종류)로 해석한다. 다른 값은 ValueError."""
    match = _KEY_PATTERN.fullmatch(key) if isinstance(key, str) else None
    if match is None:
        raise ValueError("not a server-issued object key")
    return match[1], match[2]


@dataclass(frozen=True)
class PreparedObject:
    """검사를 통과한 업로드. 바이트는 repr·로그에 나오지 않게 숨긴다."""

    kind: str
    media_type: str
    size_bytes: int
    sha256: str
    content: bytes = field(repr=False)

    def fingerprint(self) -> dict[str, Any]:
        """재전송 비교에 넣는 파일 지문. 같은 키에 다른 파일이면 409가 된다."""
        return {
            "kind": self.kind,
            "media_type": self.media_type,
            "size_bytes": self.size_bytes,
            "sha256": self.sha256,
        }


def _read_limited(source: bytes | BinaryIO, max_bytes: int, field_name: str) -> bytes:
    if isinstance(source, (bytes, bytearray, memoryview)):
        data = bytes(source)
        if len(data) > max_bytes:
            raise _too_large(field_name)
        return data
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = source.read(min(READ_CHUNK_BYTES, max_bytes + 1 - total))
        if not chunk:
            return b"".join(chunks)
        total += len(chunk)
        if total > max_bytes:
            raise _too_large(field_name)
        chunks.append(chunk)


def _too_large(field_name: str) -> ApiError:
    return ApiError("payload_too_large", "파일이 허용 크기를 넘었습니다.",
                    fields={field_name: "설정된 최대 크기를 넘었습니다."})


def _unsupported(field_name: str) -> ApiError:
    allowed = ", ".join(UPLOAD_MEDIA_TYPES["photo"])
    return ApiError("unsupported_media_type", f"지원하지 않는 사진 형식입니다. 허용: {allowed}",
                    fields={field_name: "파일 내용이 허용 형식이 아닙니다."})


def sniff_image_type(content: bytes) -> str | None:
    """파일 앞부분의 고유 표식으로 JPEG·PNG·WebP를 판별한다. 모르면 None."""
    if content.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "image/webp"
    return None


def _image_media_type(content: bytes, field_name: str) -> str:
    sniffed = sniff_image_type(content)
    if sniffed is None:
        raise _unsupported(field_name)
    try:
        # 머리 정보와 구조만 확인한다. 해상도·방향 검사는 사진 기능(#254)의 몫이다.
        with Image.open(io.BytesIO(content)) as image:
            detected = _PILLOW_FORMATS.get(image.format or "")
            image.verify()
    except Image.DecompressionBombError:
        raise ApiError("payload_too_large", "이미지 해상도가 처리 한도를 넘었습니다.",
                       fields={field_name: "이미지 픽셀 수가 너무 큽니다."}) from None
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        raise _unsupported(field_name) from None
    if detected != sniffed:
        raise _unsupported(field_name)
    return sniffed


def _manifest_media_type(content: bytes, field_name: str) -> str:
    # 요청 자체(multipart)는 정상이고 첨부 파일 내용이 틀린 경우이므로 422로 구분한다.
    try:
        value = parse_json_body(content)
    except NonFiniteJsonNumber:
        raise ApiError("invalid_input", "manifest JSON 숫자는 유한해야 합니다.",
                       fields={field_name: "NaN·Infinity를 쓸 수 없습니다."}) from None
    except json.JSONDecodeError:
        raise ApiError("invalid_input", "manifest는 UTF-8 JSON이어야 합니다.",
                       fields={field_name: "JSON 형식이 올바르지 않습니다."}) from None
    if not isinstance(value, dict):
        raise ApiError("invalid_input", "manifest는 JSON 객체여야 합니다.",
                       fields={field_name: "JSON 객체가 필요합니다."})
    return "application/json"


def inspect_upload(
    kind: str, source: bytes | BinaryIO, *, max_bytes: int, field_name: str = "file",
) -> PreparedObject:
    """크기 상한 → 실제 형식 → SHA-256 순서로 확인한다. 받은 값은 오류에 넣지 않는다."""
    if kind not in UPLOAD_MEDIA_TYPES:
        raise ValueError("this object kind does not accept uploads")
    if type(max_bytes) is not int or max_bytes < 1:
        raise ValueError("max_bytes must be a positive integer from the operating settings")
    content = _read_limited(source, max_bytes, field_name)
    if not content:
        raise ApiError("invalid_input", "빈 파일은 저장할 수 없습니다.",
                       fields={field_name: "내용이 없습니다."})
    if kind == "photo":
        media_type = _image_media_type(content, field_name)
    else:
        media_type = _manifest_media_type(content, field_name)
    return PreparedObject(
        kind=kind, media_type=media_type, size_bytes=len(content),
        sha256=hashlib.sha256(content).hexdigest(), content=content,
    )


# ── 저장소 어댑터 계약 ────────────────────────────────────────────────
# 실제 구현은 s3.S3ObjectStore다. 시험은 같은 계약의 가짜 저장소를 쓴다.


class StorageUnavailable(Exception):
    """저장소 의존성 실패. reason은 분류 코드만 담는다(예외 원문·버킷·키·자격증명 없음)."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class ObjectStat:
    """저장소가 확인해 준 객체 정보. sha256은 저장소가 체크섬을 주지 않으면 None."""

    size_bytes: int
    sha256: str | None
    media_type: str | None
    version_id: str | None


@dataclass(frozen=True)
class OpenedObject:
    """읽기 시작한 객체. chunks를 끝까지 읽거나 close를 호출해 연결을 돌려준다."""

    stat: ObjectStat
    chunks: Iterator[bytes]
    close: Callable[[], None]


class _ObjectStreamingResponse(StreamingResponse):
    """본문을 읽기 전에 끊겨도 응답이 소유한 저장소 연결을 닫는다."""

    def __init__(
        self, content: Iterator[bytes], *, close: Callable[[], None],
        media_type: str, headers: Mapping[str, str],
    ) -> None:
        try:
            super().__init__(content, media_type=media_type, headers=headers)
        except BaseException:
            close()
            raise
        self._close = close

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # 반복자가 시작되지 않으면 그 안의 finally는 실행되지 않는다.
            self._close()


class ObjectStore(Protocol):
    """서버 발급 키만 다루는 비공개 객체 저장소. 없는 객체는 None, 장애는 StorageUnavailable."""

    def put(self, key: str, content: bytes, *, media_type: str, sha256: str) -> str | None:
        """새 키에만 쓴다(덮어쓰기 금지). 반환값은 버전 관리를 쓸 때의 버전 ID."""

    def stat(self, key: str, *, version_id: str | None = None) -> ObjectStat | None: ...

    def open(self, key: str, *, version_id: str | None = None) -> OpenedObject | None: ...

    def delete(self, key: str, *, version_id: str | None = None) -> None:
        """없는 객체를 지워도 성공이다. 삭제 확인은 호출자가 stat으로 한다."""


def confirm_privacy_review(
    context: RequestContext,
    verifier: PrivacyReviewVerifier | None,
    *,
    masking_status: object,
    privacy_review_ref: object,
) -> None:
    """마스킹·비식별 확인 근거를 서버 검증기로 확인한다(09 §1.1). 저장 권한도 확인한다.

    not_required 선언만으로는 통과하지 않는다. 검증기가 확인해야 한다. 검증기가 없으면
    근거 목록 정책이 정해지지 않은 것이므로 409 policy_unresolved로 저장을 막는다.
    """
    check_permission(context, OPERATE)
    if masking_status not in MASKING_STATUSES:
        raise ApiError("invalid_input", "입력값을 확인해 주세요.",
                       fields={"masking_status": "허용되지 않은 값입니다."})
    if not isinstance(privacy_review_ref, str) or not privacy_review_ref:
        raise ApiError("invalid_input", "입력값을 확인해 주세요.",
                       fields={"privacy_review_ref": "확인 근거가 필요합니다."})
    if verifier is None:
        raise ApiError("policy_unresolved",
                       "마스킹·비식별 확인 근거 목록이 설정되지 않아 사진을 저장할 수 없습니다.")
    try:
        confirmed = verifier(context, masking_status, privacy_review_ref)
    except Exception:
        raise ApiError("dependency_unavailable", "마스킹 확인 근거를 조회할 수 없습니다.") from None
    if confirmed is not True:
        raise ApiError("masking_unverified", "확인된 마스킹·비식별 근거가 아닙니다.",
                       fields={"privacy_review_ref": "확인된 근거 목록에 없습니다."})


# ── 객체 장부와 저장 실행 ──────────────────────────────────────────────

LEDGER_TABLE = "storage_object"
LEDGER_STATES = ("pending", "linked", "discarded", "cleanup_failed")


def _ledger_table(dataset_id: str) -> sql.Identifier:
    if dataset_id not in DATASETS:
        raise ValueError("unknown dataset")
    return sql.Identifier(DATASETS[dataset_id], LEDGER_TABLE)


# 재처리 대상. 확정 전(pending)·정리 실패(cleanup_failed)와, 정리 뒤 늦게 끝난 업로드를 다시
# 볼 discarded다. 부분 인덱스 ix_storage_object_unresolved의 조건과 같아야 한다.
# 경과시간 매개변수는 운영자가 정한다(기본값 없음).
_UNRESOLVED_CONDITION = sql.SQL(
    "state IN ('pending', 'cleanup_failed', 'discarded') "
    "AND updated_at < statement_timestamp() - %s"
)


def _check_older_than(older_than: object) -> None:
    if not isinstance(older_than, timedelta) or older_than <= timedelta(0):
        raise ValueError("older_than must be a positive operator-chosen interval")


def count_unresolved(
    connection_factory: Callable[[], psycopg.Connection], dataset_id: str, *, older_than: timedelta,
) -> dict[str, int]:
    """reconcile()이 다시 볼 장부 행 수를 상태별로 센다. 파일·장부를 바꾸지 않는다."""
    _check_older_than(older_than)
    with connection_factory() as connection, connection.transaction():
        rows = connection.execute(
            sql.SQL("SELECT state, count(*) FROM {} WHERE {} GROUP BY state").format(
                _ledger_table(dataset_id), _UNRESOLVED_CONDITION),
            (older_than,),
        ).fetchall()
    return {state: int(count) for state, count in rows}


@dataclass(frozen=True)
class StoredObject:
    """업무 트랜잭션 안에서 저장·확인을 마친 객체. 기능 표에 키·버전·해시를 저장한다.

    객체 키·버킷·버전은 응답 본문과 로그에 넣지 않는다(09 §1.1).
    """

    object_key: str
    object_version_id: str | None
    kind: str
    media_type: str
    size_bytes: int
    sha256: str


def _storage_failure(context: RequestContext, exc: StorageUnavailable) -> ApiError:
    audit.emit("storage_object", dataset=context.dataset_id, outcome="failed", reason=exc.reason)
    return ApiError("dependency_unavailable", "파일 저장소를 사용할 수 없습니다. 같은 키로 다시 시도해 주세요.")


class ObjectWriter:
    """업무 callback이 받는 저장 도구. execute에 넘긴 검사 완료 파일만 한 번씩 저장한다."""

    def __init__(
        self,
        storage: ObjectStorage,
        tx: ScopedTransaction,
        context: RequestContext,
        request_id: str,
        objects: Mapping[str, PreparedObject],
    ) -> None:
        self._storage = storage
        self._tx = tx
        self._context = context
        self._request_id = request_id
        self._objects = dict(objects)
        self._used: set[str] = set()
        # 장부에 기록한 키 → 저장소가 알려 준 버전. 실패 시 보상 대상이다.
        self.started: dict[str, str | None] = {}
        self.linked: set[str] = set()
        self._failure: Exception | None = None

    def put(self, name: str) -> StoredObject:
        # 기능 코드가 예외를 잡아도 실패 사실은 남긴다. 일부 저장만 성공한 요청을
        # 완료로 확정하지 않으며, 이미 실패한 writer로 추가 업로드하지 않는다.
        if self._failure is not None:
            raise self._failure
        try:
            return self._put(name)
        except Exception as exc:
            self._failure = exc
            raise

    def _check_complete(self) -> None:
        """업무 트랜잭션을 확정하기 전에 모든 준비 파일의 저장 성공을 확인한다."""
        if self._failure is not None:
            raise self._failure
        if self._used != set(self._objects) or len(self.linked) != len(self._objects):
            raise RuntimeError("All prepared objects must be stored before completing the request.")

    def _put(self, name: str) -> StoredObject:
        prepared = self._objects.get(name) if isinstance(name, str) else None
        if prepared is None:
            raise ValueError("only objects passed to execute_idempotent_with_objects can be stored")
        if name in self._used:
            raise ValueError("each prepared object can be stored only once")
        self._used.add(name)
        key = new_object_key(self._context, prepared.kind)
        # ① 업로드 전에 pending을 별도 트랜잭션으로 확정한다. 서버가 멈춰도 찾을 수 있다.
        self._storage._record_intent(self._context, key, prepared, self._request_id)
        self.started[key] = None
        table = self._tx.table(LEDGER_TABLE)
        # ② 업무 트랜잭션이 행을 잠가, 처리 중인 객체를 재처리 도구가 지우지 못하게 한다.
        row = self._tx.execute(
            sql.SQL("SELECT state FROM {} WHERE object_key = %s FOR UPDATE").format(table), (key,),
        ).fetchone()
        if row != ("pending",):
            raise RuntimeError("The storage intent is not pending.")
        store = self._storage.store
        try:
            # ③ 업로드 뒤 존재·크기·해시·형식을 다시 확인한다.
            version_id = store.put(
                key, prepared.content, media_type=prepared.media_type, sha256=prepared.sha256,
            )
            self.started[key] = version_id
            stat = store.stat(key, version_id=version_id)
            if stat is None or (stat.size_bytes, stat.sha256, stat.media_type) != (
                prepared.size_bytes, prepared.sha256, prepared.media_type,
            ):
                raise StorageUnavailable("verification_failed")
        except StorageUnavailable as exc:
            raise _storage_failure(self._context, exc) from None
        # ④ 업무 저장과 같은 트랜잭션에서 linked로 바꾼다. 함께 확정되거나 함께 취소된다.
        cursor = self._tx.execute(
            sql.SQL("""UPDATE {} SET state = 'linked', object_version_id = %s,
                updated_at = clock_timestamp()
                WHERE object_key = %s AND state = 'pending'""").format(table),
            (version_id, key),
        )
        if cursor.rowcount != 1:
            raise RuntimeError("The storage intent changed before linking.")
        self.linked.add(key)
        return StoredObject(
            object_key=key, object_version_id=version_id, kind=prepared.kind,
            media_type=prepared.media_type, size_bytes=prepared.size_bytes, sha256=prepared.sha256,
        )


class ObjectStorage:
    """앱에 하나 연결하는 공통 저장 서비스(app.state.object_storage).

    connection_factory는 idempotency와 같은 firelane_api 계정의 새 연결을 돌려줘야 한다.
    max_bytes는 업로드 종류별 운영 상한이며 기본값이 없다(#243).
    """

    def __init__(
        self,
        *,
        store: ObjectStore,
        connection_factory: Callable[[], psycopg.Connection],
        max_bytes: Mapping[str, int],
        privacy_verifier: PrivacyReviewVerifier | None = None,
    ) -> None:
        if not all(callable(getattr(store, name, None)) for name in ("put", "stat", "open", "delete")):
            raise ValueError("store must implement ObjectStore")
        if not callable(connection_factory):
            raise ValueError("connection_factory must be callable")
        limits = dict(max_bytes) if isinstance(max_bytes, Mapping) else {}
        if set(limits) != set(UPLOAD_MEDIA_TYPES) or any(
            type(value) is not int or value < 1 for value in limits.values()
        ):
            raise ValueError("max_bytes must give a positive integer for each upload kind")
        if privacy_verifier is not None and not callable(privacy_verifier):
            raise ValueError("privacy_verifier must be callable")
        self.store = store
        self._connection_factory = connection_factory
        self._max_bytes = limits
        self._privacy_verifier = privacy_verifier

    # 업로드 검사

    def prepare_photo(
        self, context: RequestContext, source: bytes | BinaryIO, *,
        masking_status: object, privacy_review_ref: object, field_name: str = "file",
    ) -> PreparedObject:
        confirm_privacy_review(context, self._privacy_verifier,
                               masking_status=masking_status, privacy_review_ref=privacy_review_ref)
        return inspect_upload("photo", source, max_bytes=self._max_bytes["photo"],
                              field_name=field_name)

    def prepare_manifest(
        self, context: RequestContext, source: bytes | BinaryIO, *,
        field_name: str = "experiment_manifest",
    ) -> PreparedObject:
        check_permission(context, OPERATE)
        return inspect_upload("manifest", source, max_bytes=self._max_bytes["manifest"],
                              field_name=field_name)

    # 장부

    @contextmanager
    def _ledger(self) -> Iterator[psycopg.Cursor]:
        with self._connection_factory() as connection:
            if connection.info.transaction_status != TransactionStatus.IDLE:
                raise RuntimeError("A fresh connection without an active transaction is required.")
            with connection.transaction():
                cursor = connection.cursor(row_factory=tuple_row)
                cursor.execute("SELECT current_user")
                if cursor.fetchone() != (API_ROLE,):
                    raise RuntimeError("The object ledger requires the firelane_api DB role.")
                yield cursor

    def _record_intent(
        self, context: RequestContext, key: str, prepared: PreparedObject, request_id: str,
    ) -> None:
        try:
            with self._ledger() as cursor:
                cursor.execute(
                    sql.SQL("""INSERT INTO {} (
                        object_key, object_kind, media_type, size_bytes, sha256, state,
                        created_by, request_id, created_at, updated_at
                    ) VALUES (%s, %s, %s, %s, %s, 'pending', %s, %s,
                        clock_timestamp(), clock_timestamp())""").format(
                        _ledger_table(context.dataset_id)),
                    (key, prepared.kind, prepared.media_type, prepared.size_bytes,
                     prepared.sha256, context.actor_id, request_id),
                )
        except (psycopg.OperationalError, psycopg.InterfaceError):
            audit.emit("storage_object", dataset=context.dataset_id, outcome="failed",
                       reason="ledger_unavailable")
            raise ApiError("dependency_unavailable",
                           "파일 저장 기록을 남길 수 없습니다. 같은 키로 다시 시도해 주세요.") from None

    # 저장 실행

    def execute(
        self,
        request: Request,
        *,
        payload: Any,
        objects: Mapping[str, PreparedObject],
        action: Callable[[ScopedTransaction, ObjectWriter], StoredResponse],
    ) -> StoredResponse:
        """execute_idempotent에 파일 저장과 실패 보상을 더한다. 동기 경로에서 호출한다."""
        context = resolve_context(request)
        check_permission(context, OPERATE)
        if not isinstance(objects, Mapping) or not objects or not all(
            isinstance(name, str) and name and isinstance(item, PreparedObject)
            for name, item in objects.items()
        ):
            raise ValueError("objects must map names to PreparedObject values")
        request_id = request_id_of(request)
        writers: list[ObjectWriter] = []

        def run(tx: ScopedTransaction) -> StoredResponse:
            writer = ObjectWriter(self, tx, context, request_id, objects)
            writers.append(writer)
            result = action(tx, writer)
            writer._check_complete()
            return result

        fingerprinted = {
            "request": payload,
            "objects": {name: item.fingerprint() for name, item in objects.items()},
        }
        try:
            result = execute_idempotent(request, payload=fingerprinted, action=run)
        except Exception:
            # 업무 트랜잭션이 확정되지 않았다. 장부를 다시 확인하고 남은 객체를 정리한다.
            self._compensate_all(context, writers, "registration_failed")
            raise
        return result

    # 서버가 만든 근거 파일(경로 스냅샷 등)

    def store_generated(
        self, tx: ScopedTransaction, context: RequestContext, content: bytes, *,
        media_type: str = GENERATED_MEDIA_TYPE,
    ) -> StoredObject:
        """업무 트랜잭션 안에서 서버가 만든 근거(evidence) 파일을 업로드와 같은 장부 순서로 저장한다.

        사용자가 올린 파일이 아니므로 재전송 지문에 넣지 않는다. 같은 요청의 재전송은 기존 응답을
        재사용하므로 다시 만들지 않는다. 이 함수가 돌아온 뒤 업무 트랜잭션이 취소되면 장부에
        pending이 남고, 기존 재처리 도구(tools/storage_reconcile.py)가 정리한다.
        """
        if not isinstance(content, bytes) or not content:
            raise ValueError("generated evidence must be non-empty bytes")
        if media_type != GENERATED_MEDIA_TYPE:
            raise ValueError("generated evidence must be JSON")
        request_id = audit.CURRENT_REQUEST_ID.get()
        if request_id is None:
            raise RuntimeError("Generated evidence must belong to an HTTP request.")
        prepared = PreparedObject(
            "evidence", media_type, len(content), hashlib.sha256(content).hexdigest(), content,
        )
        return ObjectWriter(self, tx, context, request_id, {"evidence": prepared}).put("evidence")

    def read_linked(self, dataset_id: str, key: str, *, expected_kind: str = "evidence",
                    expected_photo_size: int | None = None) -> bytes:
        """장부에서 확정(linked)된 근거 파일을 읽고 크기·해시를 장부와 대조한다(내부 작업용).

        사용자에게 파일을 전달하는 경로가 아니다. 확인하지 못하면 StorageUnavailable(분류 코드).
        """
        dataset_kind, kind = parse_object_key(key)
        if (expected_kind not in {"evidence", "photo"} or dataset_id not in DATASETS
                or dataset_kind != DATASETS[dataset_id] or kind != expected_kind):
            raise ValueError("object key does not belong to the dataset and expected kind")
        try:
            with self._ledger() as cursor:
                cursor.execute(
                    sql.SQL("""SELECT state, object_version_id, media_type, size_bytes, sha256
                        FROM {} WHERE object_key = %s""").format(_ledger_table(dataset_id)), (key,),
                )
                row = cursor.fetchone()
        except (psycopg.OperationalError, psycopg.InterfaceError):
            raise StorageUnavailable("ledger_unavailable") from None
        if row is None or row[0] != "linked":
            raise StorageUnavailable("evidence_not_linked")
        _, version_id, media_type, size_bytes, sha256 = row
        if expected_photo_size is not None and (kind != "photo" or expected_photo_size != size_bytes
                                                or not 0 < size_bytes <= self._max_bytes["photo"]):
            raise StorageUnavailable("photo_size_mismatch")
        opened = self.store.open(key, version_id=version_id)
        if opened is None:
            raise StorageUnavailable("object_missing")
        try:
            if (opened.stat.size_bytes, opened.stat.media_type) != (size_bytes, media_type):
                raise StorageUnavailable("object_mismatch")
            content = b"".join(opened.chunks)
        finally:
            opened.close()
        if len(content) != size_bytes or hashlib.sha256(content).hexdigest() != sha256:
            raise StorageUnavailable("object_mismatch")
        return content

    def _compensate_all(
        self, context: RequestContext, writers: list[ObjectWriter], reason: str,
    ) -> None:
        for writer in writers:
            for key, version in writer.started.items():
                try:
                    self.compensate(context.dataset_id, key, reason=reason, version_hint=version)
                except Exception:
                    # 보상 실패가 원래 오류를 가리지 않게 한다. 장부의 pending이 근거로 남는다.
                    audit.emit("storage_compensation", dataset=context.dataset_id,
                               outcome="deferred", reason="compensation_error")

    # 보상 처리·재처리

    def compensate(
        self, dataset_id: str, key: str, *, reason: str, version_hint: str | None = None,
    ) -> str:
        """확정된 참조가 없는 객체만 지운다. 결과: discarded·cleanup_failed·linked·deferred 등.

        장부 행을 NOWAIT으로 잠근다. 처리 중인 업무 트랜잭션이 잡고 있으면 판단을 미루고
        (deferred) 지우지 않는다. linked는 업무가 확정된 객체이므로 지우지 않는다.
        HTTP 밖에서 실행하면 장부의 원래 request_id로 감사 사건을 연결한다.
        """
        dataset_kind, _ = parse_object_key(key)
        if dataset_id not in DATASETS or dataset_kind != DATASETS[dataset_id]:
            raise ValueError("object key does not belong to the dataset")
        table = _ledger_table(dataset_id)
        request_id = audit.CURRENT_REQUEST_ID.get()
        try:
            with self._ledger() as cursor:
                cursor.execute(
                    sql.SQL("""SELECT state, object_version_id, request_id FROM {}
                        WHERE object_key = %s FOR UPDATE NOWAIT""").format(table), (key,),
                )
                row = cursor.fetchone()
                # 현재 HTTP 요청은 그대로 추적한다. 요청 밖 재정리는 최초 등록 요청에 연결한다.
                if request_id is None and row is not None:
                    request_id = row[2]
                if row is None:
                    outcome, detail = "missing_record", reason
                elif row[0] == "linked":
                    outcome, detail = row[0], None
                else:
                    version_id = row[1] or version_hint
                    delete_attempts = 0
                    try:
                        # 정리 뒤 늦게 끝난 업로드도 확인하되, 이미 없는 객체는 다시 삭제하지 않는다.
                        if row[0] != "discarded" or self.store.stat(key, version_id=version_id) is not None:
                            delete_attempts = 1
                            self.store.delete(key, version_id=version_id)
                            if self.store.stat(key, version_id=version_id) is not None:
                                raise StorageUnavailable("delete_not_confirmed")
                    except StorageUnavailable as exc:
                        outcome, detail = "cleanup_failed", exc.reason
                    else:
                        outcome, detail = "discarded", reason
                    cursor.execute(
                        sql.SQL("""UPDATE {} SET state = %s, reason_code = %s,
                            object_version_id = COALESCE(object_version_id, %s),
                            cleanup_attempts = cleanup_attempts + %s,
                            updated_at = clock_timestamp()
                            WHERE object_key = %s""").format(table),
                        (outcome, detail, version_id, delete_attempts, key),
                    )
        except psycopg.errors.LockNotAvailable:
            outcome, detail = "deferred", "ledger_locked"
        except (psycopg.OperationalError, psycopg.InterfaceError):
            outcome, detail = "deferred", "ledger_unavailable"
        audit.emit("storage_compensation", request_id=request_id,
                   dataset=dataset_id, outcome=outcome, reason=detail)
        return outcome

    def reconcile(self, dataset_id: str, *, older_than: timedelta, limit: int) -> dict[str, int]:
        """오래된 미확정·정리 기록을 다시 확인한다. 기준 시간·개수는 운영자가 정한다.

        older_than은 정상 요청의 업로드가 끝날 시간보다 길게 정한다. 처리 중인 행은 잠금으로
        한 번 더 보호하지만, 장부 기록과 잠금 사이의 아주 짧은 순간은 이 시간이 보호한다.
        DB 연결이 끊긴 뒤에도 업로드는 끝날 수 있으므로 discarded도 다시 확인한다.
        """
        _check_older_than(older_than)
        if type(limit) is not int or limit < 1:
            raise ValueError("limit must be a positive integer")
        try:
            with self._ledger() as cursor:
                cursor.execute(
                    sql.SQL("SELECT object_key FROM {} WHERE {} "
                            "ORDER BY updated_at, object_key LIMIT %s").format(
                        _ledger_table(dataset_id), _UNRESOLVED_CONDITION),
                    (older_than, limit),
                )
                keys = [row[0] for row in cursor.fetchall()]
            outcomes = Counter(
                self.compensate(dataset_id, key, reason="orphan_reconciled") for key in keys
            )
        except Exception as exc:
            # HTTP 밖에서도 최초 조회·일부 정리 뒤 중단을 남긴다. 앞선 개별 사건은 유지한다.
            reason = "ledger_unavailable" if isinstance(
                exc, (psycopg.OperationalError, psycopg.InterfaceError),
            ) else "reconciliation_failed"
            audit.emit("storage_reconciliation", dataset=dataset_id, outcome="failed", reason=reason)
            raise
        return dict(outcomes)

    # 권한 있는 파일 전달

    def content_response(self, request: Request, ref: StoredObjectRef) -> StreamingResponse:
        """권한·데이터셋·저장 상태를 확인한 뒤 파일을 전달한다. 공개·서명 URL을 만들지 않는다.

        라우트가 먼저 READ 또는 worker의 현재 작업 소유권을 확인해야 한다(api_router).
        worker는 사진만 받는다. 실험 manifest·근거 파일은 분석 입력이 아니다(09 §9).
        """
        context = resolve_context(request)
        if not isinstance(ref, StoredObjectRef):
            raise TypeError("A StoredObjectRef from the feature table is required.")
        try:
            dataset_kind, kind = parse_object_key(ref.object_key)
        except ValueError:
            raise RuntimeError("The feature table holds an invalid object key.") from None
        if ref.storage_status not in STORAGE_STATUSES:
            raise RuntimeError("The feature table holds an unknown storage status.")
        # 다른 데이터셋이나 worker에게 허용하지 않은 종류는 존재도 드러내지 않는다.
        worker_only = READ not in ROLE_PERMISSIONS[context.principal.role]
        if dataset_kind != DATASETS[context.dataset_id] or (worker_only and kind != "photo"):
            raise ApiError("not_found", "요청한 자원을 찾을 수 없습니다.")
        status_error = STORAGE_STATUS_ERRORS.get(ref.storage_status)
        if status_error == "photo_deleted":
            raise ApiError("photo_deleted", "파기가 확인된 파일입니다.")
        if status_error is not None:
            raise ApiError(status_error, "파기 진행 중이거나 파기에 실패한 파일이라 사용할 수 없습니다.")
        try:
            opened = self.store.open(ref.object_key, version_id=ref.object_version_id)
        except StorageUnavailable as exc:
            raise _storage_failure(context, exc) from None
        if opened is None or (opened.stat.size_bytes, opened.stat.sha256, opened.stat.media_type) != (
            ref.size_bytes, ref.sha256, ref.media_type,
        ):
            if opened is not None:
                opened.close()
            # 기록은 available인데 객체가 없거나 다르다. 재시도로 해결되지 않는 불일치다.
            audit.emit("storage_object", dataset=context.dataset_id, outcome="failed",
                       reason="object_missing" if opened is None else "object_mismatch")
            raise ApiError("internal_error",
                           "저장된 파일과 기록이 일치하지 않습니다. request_id로 문의해 주세요.")

        def body() -> Iterator[bytes]:
            try:
                yield from opened.chunks
            except StorageUnavailable as exc:
                audit.emit("storage_object", dataset=context.dataset_id, outcome="failed",
                           reason=exc.reason)
                raise

        return _ObjectStreamingResponse(body(), close=opened.close, media_type=ref.media_type, headers={
            "Cache-Control": "private, no-store",
            "Content-Length": str(ref.size_bytes),
        })


@dataclass(frozen=True)
class StoredObjectRef:
    """기능 표(photo·evidence)의 한 행에서 파일 전달에 필요한 값. 기능 담당자가 채운다."""

    object_key: str
    object_version_id: str | None
    media_type: str
    size_bytes: int
    sha256: str
    storage_status: str


def get_object_storage(request: Request) -> ObjectStorage:
    """앱에 연결한 저장 서비스를 가져온다. 미설정이면 저장 성공을 가장하지 않는다."""
    storage = getattr(request.app.state, "object_storage", None)
    if not isinstance(storage, ObjectStorage):
        raise ApiError("dependency_unavailable", "파일 저장소가 준비되지 않았습니다.")
    return storage


def execute_idempotent_with_objects(
    request: Request,
    *,
    payload: Any,
    objects: Mapping[str, PreparedObject],
    action: Callable[[ScopedTransaction, ObjectWriter], StoredResponse],
) -> StoredResponse:
    """파일을 함께 저장하는 공개 POST/PUT용. FastAPI의 def 라우터 또는 threadpool에서 호출한다."""
    return get_object_storage(request).execute(
        request, payload=payload, objects=objects, action=action,
    )


def object_content_response(request: Request, ref: StoredObjectRef) -> StreamingResponse:
    """GET .../content 라우트용. photo_id·evidence_id로 찾은 기능 행을 ref로 넘긴다."""
    return get_object_storage(request).content_response(request, ref)
