"""시험 전용 객체 저장소. 기능 담당자의 API 시험이 같은 가짜 S3를 재사용한다.

storage.ObjectStore 계약을 메모리로 구현하고 단계별 장애를 주입할 수 있다. 실제 S3의
공개 차단·IAM 허용/거부·암호화·버전 동작을 검증하지 않는다. create_app과 실행 명령은
이 저장소를 자동으로 연결하지 않으며, 이 저장소로 통과한 시험을 실제 S3 검증으로 보고하지
않는다.

    store = MemoryObjectStore()
    store.fail("put", "s3_error")                    # 다음 put 한 번을 저장 전에 실패
    store.fail("put", "connection_failed", after=True)   # 저장은 됐지만 응답이 유실된 상황
    store.fail("delete", "access_denied", times=2)   # 정리 실패 두 번

IN    ObjectStore 호출
OUT   메모리의 객체, calls(호출 기록: 동작·키)
PARAM 없음
"""
from __future__ import annotations

import hashlib
import itertools
from dataclasses import dataclass, field

from firelane_api.storage import ObjectStat, OpenedObject, StorageUnavailable, parse_object_key


@dataclass
class _Failure:
    reason: str
    times: int
    after: bool


@dataclass
class _Object:
    content: bytes = field(repr=False)
    media_type: str
    version_id: str | None


class MemoryObjectStore:
    """같은 키 덮어쓰기 금지·해시 검증·없는 객체 None 같은 계약을 메모리로 흉내 낸다."""

    def __init__(self, *, versioned: bool = False) -> None:
        self.versioned = versioned
        self.objects: dict[str, _Object] = {}
        self.calls: list[tuple[str, str]] = []
        self._failures: dict[str, list[_Failure]] = {}
        self._versions = itertools.count(1)

    def fail(self, operation: str, reason: str = "s3_error", *, times: int = 1, after: bool = False) -> None:
        """다음 operation 호출을 reason으로 실패시킨다. after=True면 효과를 낸 뒤 실패한다."""
        if operation not in {"put", "stat", "open", "delete"} or times < 1:
            raise ValueError("unknown operation or invalid count")
        self._failures.setdefault(operation, []).append(_Failure(reason, times, after))

    def _failure(self, operation: str) -> _Failure | None:
        queue = self._failures.get(operation)
        if not queue:
            return None
        failure = queue[0]
        failure.times -= 1
        if failure.times == 0:
            queue.pop(0)
        return failure

    def _call(self, operation: str, key: str) -> _Failure | None:
        parse_object_key(key)
        self.calls.append((operation, key))
        failure = self._failure(operation)
        if failure is not None and not failure.after:
            raise StorageUnavailable(failure.reason)
        return failure

    def _matches(self, key: str, version_id: str | None) -> _Object | None:
        item = self.objects.get(key)
        if item is None or (version_id is not None and item.version_id != version_id):
            return None
        return item

    def put(self, key: str, content: bytes, *, media_type: str, sha256: str) -> str | None:
        failure = self._call("put", key)
        if key in self.objects:
            raise StorageUnavailable("already_exists")
        if hashlib.sha256(content).hexdigest() != sha256:
            raise StorageUnavailable("checksum_mismatch")
        version_id = f"v{next(self._versions)}" if self.versioned else None
        self.objects[key] = _Object(bytes(content), media_type, version_id)
        if failure is not None:
            raise StorageUnavailable(failure.reason)
        return version_id

    def stat(self, key: str, *, version_id: str | None = None) -> ObjectStat | None:
        self._call("stat", key)
        item = self._matches(key, version_id)
        if item is None:
            return None
        return ObjectStat(len(item.content), hashlib.sha256(item.content).hexdigest(),
                          item.media_type, item.version_id)

    def open(self, key: str, *, version_id: str | None = None) -> OpenedObject | None:
        self._call("open", key)
        item = self._matches(key, version_id)
        if item is None:
            return None
        stat = ObjectStat(len(item.content), hashlib.sha256(item.content).hexdigest(),
                          item.media_type, item.version_id)
        return OpenedObject(stat=stat, chunks=iter([item.content]), close=lambda: None)

    def delete(self, key: str, *, version_id: str | None = None) -> None:
        failure = self._call("delete", key)
        if self._matches(key, version_id) is not None:
            del self.objects[key]
        if failure is not None:
            raise StorageUnavailable(failure.reason)

    def replace_content(self, key: str, content: bytes) -> None:
        """DB 기록과 다른 내용으로 바뀐 객체(불일치)를 만든다."""
        self.objects[key].content = bytes(content)
