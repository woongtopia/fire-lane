"""사진의 현재 버전과 보존 이력. 파일은 공통 비공개 저장소가 관리한다."""
from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any

from psycopg import sql

from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.storage import StoredObjectRef

# 같은 순서를 SELECT/INSERT에 사용한다. 공개 응답에는 객체 키와 작성 주체를 내보내지 않는다.
PHOTO_COLUMNS = (
    "version", "road_segment_id", "camera_id", "source_kind", "label", "captured_at",
    "captured_date", "received_at", "updated_at", "created_by", "updated_by", "object_key",
    "object_version_id", "media_type", "size_bytes", "sha256", "image_width", "image_height",
    "image_orientation", "reference_width_m", "masking_status", "privacy_review_ref",
    "storage_status", "retention_until", "source_photo_ref",
    "scenario_id", "scene_version", "experiment_manifest_key",
)


def _columns(names: tuple[str, ...]) -> sql.Composed:
    return sql.SQL(", ").join(map(sql.Identifier, names))


def get_photo(tx: ScopedTransaction, photo_id: str, *, lock: bool = False) -> dict[str, Any]:
    row = tx.execute(sql.SQL("SELECT {} FROM {} WHERE id = %s{}").format(
        _columns(("id", *PHOTO_COLUMNS)), tx.table("photo"),
        sql.SQL(" FOR UPDATE" if lock else ""),
    ), (photo_id,)).fetchone()
    if row is None:
        raise ApiError("not_found", "사진을 찾을 수 없습니다.")
    return dict(zip(("id", *PHOTO_COLUMNS), row, strict=True))


def get_photo_revision(tx: ScopedTransaction, photo_id: str, version: int) -> dict[str, Any]:
    row = tx.execute(sql.SQL("SELECT {} FROM {} WHERE photo_id = %s AND version = %s").format(
        _columns(("photo_id", *PHOTO_COLUMNS)), tx.table("photo_revision"),
    ), (photo_id, version)).fetchone()
    if row is None:
        raise ApiError("not_found", "사진 버전을 찾을 수 없습니다.")
    return dict(zip(("id", *PHOTO_COLUMNS), row, strict=True))


def insert_photo(tx: ScopedTransaction, row: dict[str, Any]) -> None:
    names = ("id", *PHOTO_COLUMNS)
    tx.execute(sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
        tx.table("photo"), _columns(names), sql.SQL(", ").join(sql.Placeholder() for _ in names),
    ), tuple(row[name] for name in names))
    _insert_revision(tx, row)


def update_photo(tx: ScopedTransaction, row: dict[str, Any]) -> None:
    # 호출자가 현재 행을 FOR UPDATE로 잠그고 expected_version을 확인했다.
    # 최초 등록 시각·주체는 수정 권한도 주지 않는다.
    names = tuple(name for name in PHOTO_COLUMNS if name not in {"received_at", "created_by", "source_photo_ref"})
    tx.execute(sql.SQL("UPDATE {} SET {} WHERE id = %s").format(
        tx.table("photo"), sql.SQL(", ").join(
            sql.SQL("{} = %s").format(sql.Identifier(name)) for name in names),
    ), (*tuple(row[name] for name in names), row["id"]))
    _insert_revision(tx, row)


def _insert_revision(tx: ScopedTransaction, row: dict[str, Any]) -> None:
    names = ("photo_id", *PHOTO_COLUMNS)
    tx.execute(sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
        tx.table("photo_revision"), _columns(names),
        sql.SQL(", ").join(sql.Placeholder() for _ in names),
    ), (row["id"], *tuple(row[name] for name in PHOTO_COLUMNS)))


def photo_ref(row: dict[str, Any]) -> StoredObjectRef:
    return StoredObjectRef(**{name: row[name] for name in (
        "object_key", "object_version_id", "media_type", "size_bytes", "sha256", "storage_status",
    )})


def public_photo(row: dict[str, Any]) -> dict[str, Any]:
    hidden = {"object_key", "object_version_id", "created_by", "updated_by", "experiment_manifest_key"}
    result = {name: row[name] for name in PHOTO_COLUMNS if name not in hidden}
    for name, value in result.items():
        if isinstance(value, datetime):
            result[name] = value.astimezone(UTC).isoformat().replace("+00:00", "Z")
        elif isinstance(value, date):
            result[name] = value.isoformat()
    result["photo_id"] = row["id"]
    result["has_experiment_manifest"] = row["experiment_manifest_key"] is not None
    result["content_path"] = f"/api/v1/photos/{row['id']}/content?version={row['version']}"
    return result


def published_photo_analysis(tx: ScopedTransaction, photo: dict[str, Any], vehicle_id: str) -> dict | None:
    # 분석 표에는 photo_version이 없다. 최초본은 ID로 특정된다. 수정본은 분석 원본 체크섬이
    # 현재본과 일치하고, 이전 어떤 버전에도 같은 체크섬이 없을 때만 그 버전으로 특정한다.
    row = tx.execute(sql.SQL("""SELECT r.id FROM {} p
        JOIN {} s ON s.road_segment_id = p.road_segment_id
        JOIN {} r ON r.id = s.analysis_result_id AND r.photo_id = p.id
            AND r.vehicle_profile_id = s.vehicle_profile_id
        JOIN {} j ON j.id = r.analysis_job_id AND j.photo_id = p.id AND j.road_segment_id = p.road_segment_id
        WHERE p.id = %s AND p.version = %s AND s.vehicle_profile_id = %s
            AND s.observation_state = 'current' AND r.status = 'succeeded'
            AND r.publication_status = 'published' AND j.status = 'succeeded'
            AND (p.version = 1 OR (r.segmentation_preview->'source'->>'sha256' = p.sha256
                AND NOT EXISTS (SELECT 1 FROM {} prior WHERE prior.photo_id = p.id
                    AND prior.version < p.version AND prior.sha256 = p.sha256)))""").format(
        tx.table("photo"), tx.table("road_status"), tx.table("analysis_result"),
        tx.table("analysis_job"), tx.table("photo_revision")),
        (photo["id"], photo["version"], vehicle_id)).fetchone()
    if row is None:
        return None
    return {"analysis_result_id": row[0], "photo_id": photo["id"], "photo_version": photo["version"],
            "road_segment_id": photo["road_segment_id"], "vehicle_profile_id": vehicle_id}
