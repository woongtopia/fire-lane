"""S3 대신 이 컴퓨터의 폴더에 사진·manifest를 두는 로컬 시연용 저장소(DECISIONS §318).

storage.ObjectStore 계약(put·stat·open·delete)을 그대로 따른다. 장부·실패 보상·권한 있는
파일 전달은 S3와 같은 ObjectStorage 코드가 맡고, 이 클래스는 파일을 쓰고·확인하고·읽고·지우는
일만 한다. S3의 공개 차단·암호화·IAM·버전 보존을 대신하지 않으며, 여기서 확인한 결과를 S3
검증으로 보고하지 않는다.

    위치   <root>/<서버 발급 키>. 키 형식(real/photo/<32자리 16진수>)만 받으므로 사용자
           파일명·경로가 위치에 들어가지 않는다. root는 저장소 밖의 이미 있는 절대 경로이고,
           설정할 때 한 번 만든 표시 파일(MARKER_NAME)이 있어야 한다.
    쓰기   같은 키의 파일이 있으면 덮어쓰지 않는다. 받은 해시를 먼저 확인하고, 쓰다가 실패한
           조각은 지운다. 지우지 못한 조각은 장부의 pending과 기존 재처리 도구가 다시 본다.
    형식   저장한 바이트로 다시 판별한다(사진 JPEG·PNG·WebP, manifest·서버 근거 JSON).
    버전   관리하지 않는다. version_id를 주면 그 판은 없는 것으로 본다.

IN    서버 발급 객체 키, 검사를 마친 바이트
OUT   <root> 아래 파일, ObjectStat·OpenedObject
PARAM READ_CHUNK_BYTES(storage의 내부 읽기 단위)
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import BinaryIO

from firelane_api.storage import (
    READ_CHUNK_BYTES,
    ObjectStat,
    OpenedObject,
    StorageUnavailable,
    parse_object_key,
    sniff_image_type,
)

# 객체 종류별로 저장한 바이트에서 형식을 정하는 방법. 근거(evidence)는 업로드를 받지 않고
# 서버가 만든 JSON만 있다.
_MANIFEST_MEDIA_TYPE = "application/json"

# 의도한 사진 폴더라는 표시. Docker Desktop은 bind.create_host_path: false여도 없는 경로에
# 빈 폴더를 만들어(2026-10-22 확인) 폴더가 있다는 것만으로는 경로 오타를 알 수 없다.
MARKER_NAME = ".firelane-local-objects"


def _measure(handle: BinaryIO, kind: str) -> ObjectStat:
    """처음부터 끝까지 나눠 읽어 크기·SHA-256·형식을 구한다."""
    digest = hashlib.sha256()
    size = 0
    head = b""
    while chunk := handle.read(READ_CHUNK_BYTES):
        if len(head) < 16:
            head += chunk[:16 - len(head)]
        digest.update(chunk)
        size += len(chunk)
    if kind == "photo":
        media_type = sniff_image_type(head)
    else:
        # 근거(evidence)는 서버가 만든 JSON만 저장한다(storage.GENERATED_MEDIA_TYPE).
        media_type = _MANIFEST_MEDIA_TYPE
    return ObjectStat(size, digest.hexdigest(), media_type, None)


class LocalObjectStore:
    """폴더 하나를 비공개 객체 저장소로 쓴다. 장애는 StorageUnavailable(분류 코드)로 알린다."""

    def __init__(self, root: str | Path) -> None:
        path = Path(root)
        if not path.is_absolute():
            raise ValueError("local storage root must be an absolute path")
        if not path.is_dir():
            raise ValueError("local storage root must be an existing folder")
        if not (path / MARKER_NAME).is_file():
            raise ValueError(f"local storage root must contain the {MARKER_NAME} marker file")
        self.root = path

    def _path(self, key: str) -> tuple[Path, str]:
        _, kind = parse_object_key(key)
        return self.root.joinpath(*key.split("/")), kind

    def check_bucket(self) -> str:
        """health.storage 확인. S3의 버킷 확인과 같은 자리에서 표시 파일과 쓰기 가능 여부를 본다."""
        if (not self.root.is_dir() or not (self.root / MARKER_NAME).is_file()
                or not os.access(self.root, os.W_OK)):
            raise StorageUnavailable("local_root_unavailable")
        return "ready"

    def put(self, key: str, content: bytes, *, media_type: str, sha256: str) -> str | None:
        path, _ = self._path(key)
        if hashlib.sha256(content).hexdigest() != sha256:
            raise StorageUnavailable("checksum_mismatch")
        created = False
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as handle:  # 없을 때만 만든다
                created = True
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
        except FileExistsError:
            raise StorageUnavailable("already_exists") from None
        except OSError:
            if created:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
            raise StorageUnavailable("write_failed") from None
        return None

    def stat(self, key: str, *, version_id: str | None = None) -> ObjectStat | None:
        path, kind = self._path(key)
        if version_id is not None:
            return None
        try:
            with path.open("rb") as handle:
                return _measure(handle, kind)
        except FileNotFoundError:
            return None
        except OSError:
            raise StorageUnavailable("read_failed") from None

    def open(self, key: str, *, version_id: str | None = None) -> OpenedObject | None:
        path, kind = self._path(key)
        if version_id is not None:
            return None
        try:
            handle = path.open("rb")
        except FileNotFoundError:
            return None
        except OSError:
            raise StorageUnavailable("read_failed") from None
        try:
            stat = _measure(handle, kind)
            handle.seek(0)
        except OSError:
            handle.close()
            raise StorageUnavailable("read_failed") from None

        def chunks():
            # 확인 값을 구한 같은 파일 핸들로 전달한다. 끝까지 읽거나 close로 닫는다.
            try:
                while chunk := handle.read(READ_CHUNK_BYTES):
                    yield chunk
            except OSError:
                raise StorageUnavailable("read_failed") from None
            finally:
                handle.close()

        return OpenedObject(stat=stat, chunks=chunks(), close=handle.close)

    def delete(self, key: str, *, version_id: str | None = None) -> None:
        path, _ = self._path(key)
        if version_id is not None:
            return
        try:
            path.unlink(missing_ok=True)
        except OSError:
            raise StorageUnavailable("delete_failed") from None
