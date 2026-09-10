"""미마스킹 원본의 파기. **이 모듈의 단일 책임은 "정말 지워졌는가" 다.**

지우는 것보다 **지워졌음을 확인하는 것**이 어렵다. 버전 관리가 켜진 버킷에서
`delete_object` 는 객체를 지우지 않고 삭제 마커를 얹는다 — 콘솔에서는
사라진 것처럼 보이고 이전 버전은 그대로 남는다. 그 상태로 게시하면
"원본을 지웠다" 는 기록이 거짓이 된다.

    ① 프레임을 먼저, manifest 를 마지막에
    ② 버전 관리가 켜져 있으면 모든 버전과 삭제 마커까지
    ③ 다시 세어서 0 인지 확인            ← 이것이 없으면 ①② 는 주장일 뿐이다

★ 실패는 예외다. 조용히 0 을 돌려주지 않는다.
★ 결과는 반드시 audit 로그에 남는다. S3 의 `raw-delete.json` 은 성공 경로에만
  쓰이므로, 실패·부분 진행의 유일한 흔적이 로그다.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from api.obs import log

_log = log.get_logger("purge")

# S3 DeleteObjects 한 번의 상한.
DELETE_BATCH = 1000


def _chunks(values: list[dict[str, str]], size: int = DELETE_BATCH
            ) -> Iterable[list[dict[str, str]]]:
    for start in range(0, len(values), size):
        yield values[start : start + size]


def _delete_batch(s3: Any, bucket: str, objects: list[dict[str, str]]) -> int:
    deleted = 0
    for chunk in _chunks(objects):
        response = s3.delete_objects(Bucket=bucket,
                                     Delete={"Objects": chunk, "Quiet": False})
        errors = response.get("Errors", [])
        if errors:
            details = ", ".join(f"{item.get('Key')}:{item.get('Code')}" for item in errors[:5])
            raise RuntimeError(f"RAW 객체 삭제가 일부 실패했다: {details}")
        deleted += len(response.get("Deleted", []))
    return deleted


def list_active_objects(s3: Any, bucket: str, prefix: str) -> list[dict[str, str]]:
    objects: list[dict[str, str]] = []
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
        objects.extend({"Key": item["Key"]} for item in page.get("Contents", []))
    return objects


def list_versions(s3: Any, bucket: str, prefix: str) -> list[dict[str, str]]:
    """버전과 삭제 마커 전부. 마커를 빼면 '지워졌다' 가 거짓이 된다."""
    values: list[dict[str, str]] = []
    paginator = s3.get_paginator("list_object_versions")
    for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
        values.extend({"Key": item["Key"], "VersionId": item["VersionId"]}
                      for item in page.get("Versions", []))
        values.extend({"Key": item["Key"], "VersionId": item["VersionId"]}
                      for item in page.get("DeleteMarkers", []))
    return values


def _versioned(s3: Any, bucket: str) -> bool:
    return s3.get_bucket_versioning(Bucket=bucket).get("Status") in {"Enabled", "Suspended"}


def raw_remaining_count(s3: Any, *, bucket: str, prefix: str) -> int:
    """남아 있는 객체 + 버전 수. 게시 전에 이것이 0 이어야 한다."""
    active = list_active_objects(s3, bucket, prefix)
    versions = list_versions(s3, bucket, prefix) if _versioned(s3, bucket) else []
    return len(active) + len(versions)


def delete_raw_prefix(s3: Any, *, bucket: str, prefix: str, marker_key: str) -> int:
    """manifest 를 마지막에 지우고 잔존 0건을 확인한다.

    ★ manifest 를 마지막에 지우는 이유 — 중간에 죽으면 manifest 가 남아
      "완료된 적재" 로 보인다. 프레임만 사라진 채 완료 마커가 남는 것보다
      프레임이 남은 채 마커가 남는 편이 복구 가능하다.
    """
    with log.step(_log, "RAW 파기", bucket=bucket, prefix=prefix) as done:
        active = list_active_objects(s3, bucket, prefix)
        marker = [item for item in active if item["Key"] == marker_key]
        others = [item for item in active if item["Key"] != marker_key]
        deleted = _delete_batch(s3, bucket, others)
        deleted += _delete_batch(s3, bucket, marker)

        if _versioned(s3, bucket):
            versions = list_versions(s3, bucket, prefix)
            marker_versions = [item for item in versions if item["Key"] == marker_key]
            other_versions = [item for item in versions if item["Key"] != marker_key]
            deleted += _delete_batch(s3, bucket, other_versions)
            deleted += _delete_batch(s3, bucket, marker_versions)

        remaining = list_active_objects(s3, bucket, prefix)
        remaining_versions = list_versions(s3, bucket, prefix) if _versioned(s3, bucket) else []
        if remaining or remaining_versions:
            raise RuntimeError(
                f"RAW 삭제 확인 실패: active={len(remaining)}, versions={len(remaining_versions)}"
            )
        done["deleted"] = deleted
    return deleted
