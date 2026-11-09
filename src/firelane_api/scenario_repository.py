"""3D 장면 보관함. 저장본은 새로 추가하며 사진·분석·GIS 현재본은 바꾸지 않는다."""
from __future__ import annotations

import base64
import re
from datetime import UTC
from typing import Any

from psycopg import sql
from psycopg.types.json import Jsonb

from firelane_api.errors import ApiError
from firelane_api.idempotency import ScopedTransaction
from firelane_api.storage import StoredObjectRef

META_COLUMNS = (
    "id", "ordinal", "created_at", "scene_fingerprint", "object_count",
    "virtual_camera_count", "period", "weather",
)
FILE_COLUMNS = (
    "object_key", "object_version_id", "media_type", "size_bytes", "sha256", "storage_status",
)


def _columns(names: tuple[str, ...]) -> sql.Composed:
    return sql.SQL(", ").join(map(sql.Identifier, names))


def insert_scenario(tx: ScopedTransaction, row: dict[str, Any]) -> dict[str, Any]:
    names = tuple(name for name in META_COLUMNS if name != "ordinal") + (
        "created_by", "document", *FILE_COLUMNS,
    )
    values = tuple(Jsonb(row[name]) if name == "document" else row[name] for name in names)
    result = tx.execute(sql.SQL("INSERT INTO {} ({}) VALUES ({}) RETURNING {}").format(
        tx.table("scenario"), _columns(names),
        sql.SQL(", ").join(sql.Placeholder() for _ in names), _columns(META_COLUMNS),
    ), values).fetchone()
    return dict(zip(META_COLUMNS, result, strict=True))


def get_scenario(tx: ScopedTransaction, scenario_id: str, *, content: bool = False) -> dict[str, Any]:
    names = (*META_COLUMNS, "document") if content else (*META_COLUMNS, *FILE_COLUMNS)
    row = tx.execute(sql.SQL("SELECT {} FROM {} WHERE id = %s").format(
        _columns(names), tx.table("scenario")), (scenario_id,)).fetchone()
    if row is None:
        raise ApiError("not_found", "저장된 시나리오를 찾을 수 없습니다.")
    return dict(zip(names, row, strict=True))


def lock_scenario(tx: ScopedTransaction, scenario_id: str, *, shared: bool) -> None:
    """시나리오 삭제(배타)와 그 시나리오의 사진 등록·분석 접수(공유)를 줄 세운다(DECISIONS §412).

    API 계정은 scenario 행을 고치지 못해 FOR UPDATE를 쓸 수 없으므로 조언 잠금을 쓴다. 트랜잭션이
    끝날 때 풀리며, 잠금 뒤의 조회는 먼저 끝난 쪽의 결과를 본다(READ COMMITTED).
    """
    function = "pg_advisory_xact_lock_shared" if shared else "pg_advisory_xact_lock"
    tx.execute(sql.SQL("SELECT {}(hashtextextended(%s, 0))").format(sql.SQL(function)),
               (f"firelane:scenario:{tx.context.dataset_id}:{scenario_id}",))


def lock_for_scenario_write(tx: ScopedTransaction, scenario_id: str | None) -> None:
    """사진 등록·분석 접수·촬영 회차 접수 쪽. 삭제가 끝날 때까지 기다리고, 지운 시나리오면 거절한다.

    등록·접수끼리는 서로 막지 않는다(공유 잠금). 3D 장면 ID처럼 서버에 저장하지 않은 시나리오도
    사진에 쓸 수 있어 시나리오 행이 아니라 삭제 기록으로 판단한다(DECISIONS §412·§416).
    """
    if scenario_id is None:
        return
    lock_scenario(tx, scenario_id, shared=True)
    deleted = tx.execute(sql.SQL("SELECT 1 FROM {} WHERE scenario_id = %s LIMIT 1").format(
        tx.table("scenario_deletion")), (scenario_id,)).fetchone()
    if deleted is not None:
        raise ApiError("not_found", "삭제된 시나리오입니다. 시나리오를 다시 저장한 뒤 진행해 주세요.")


def decode_cursor(cursor: str | None) -> int | None:
    if cursor is None:
        return None
    try:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", cursor):
            raise ValueError
        text = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode("ascii")
        if not re.fullmatch(r"scenario:[1-9][0-9]{0,18}", text):
            raise ValueError
        value = int(text.removeprefix("scenario:"))
        if value > 2**63 - 1 or encode_cursor(value) != cursor:
            raise ValueError
        return value
    except (ValueError, UnicodeError):
        raise ApiError("invalid_input", "시나리오 목록 위치를 확인해 주세요.",
                       fields={"cursor": "이전 목록의 next_cursor를 사용해 주세요."}) from None


def encode_cursor(ordinal: int) -> str:
    return base64.urlsafe_b64encode(f"scenario:{ordinal}".encode("ascii")).decode("ascii").rstrip("=")


def list_scenarios(tx: ScopedTransaction, *, limit: int, before: int | None) -> dict[str, Any]:
    condition = sql.SQL("") if before is None else sql.SQL(" WHERE ordinal < %s")
    params = (limit + 1,) if before is None else (before, limit + 1)
    rows = tx.execute(sql.SQL("SELECT {} FROM {}{} ORDER BY ordinal DESC LIMIT %s").format(
        _columns(META_COLUMNS), tx.table("scenario"), condition), params).fetchall()
    items = [dict(zip(META_COLUMNS, row, strict=True)) for row in rows[:limit]]
    return {"items": [public_scenario(row) for row in items],
            "next_cursor": encode_cursor(items[-1]["ordinal"]) if len(rows) > limit else None}


def public_scenario(row: dict[str, Any]) -> dict[str, Any]:
    scenario_id = row["id"]
    return {
        "scenario_id": scenario_id, "name": f"시나리오 {row['ordinal']}",
        "created_at": row["created_at"].astimezone(UTC).isoformat().replace("+00:00", "Z"),
        "scene_fingerprint": row["scene_fingerprint"],
        "summary": {name: row[name] for name in (
            "object_count", "virtual_camera_count", "period", "weather",
        )},
        "content_path": f"/api/v1/scenarios/{scenario_id}/content",
        "thumbnail_path": f"/api/v1/scenarios/{scenario_id}/thumbnail",
    }


def thumbnail_ref(row: dict[str, Any]) -> StoredObjectRef:
    return StoredObjectRef(**{name: row[name] for name in FILE_COLUMNS})


# ── 가상 CCTV(09 §2.1) ───────────────────────────────────────────────────────
# 3D virtual-camera-state.js가 만드는 ID 형식. DB CHECK(ck_virtual_camera_id)와 같다.
VIRTUAL_CAMERA_ID = re.compile(r"virtual-cctv-[A-Za-z0-9_.-]{1,128}-[1-9][0-9]{0,5}")
CAMERA_COLUMNS = (
    "scenario_id", "id", "display_number", "longitude", "latitude", "heading_deg",
    "road_segment_id", "created_at", "created_by",
)
CAMERA_VALUES = ("display_number", "longitude", "latitude", "heading_deg", "road_segment_id")


def is_virtual_camera_id(value: object) -> bool:
    return isinstance(value, str) and VIRTUAL_CAMERA_ID.fullmatch(value) is not None


def get_virtual_camera(tx: ScopedTransaction, scenario_id: str, camera_id: str) -> dict[str, Any] | None:
    row = tx.execute(sql.SQL("SELECT {} FROM {} WHERE scenario_id = %s AND id = %s").format(
        _columns(CAMERA_COLUMNS), tx.table("virtual_camera")), (scenario_id, camera_id)).fetchone()
    return None if row is None else dict(zip(CAMERA_COLUMNS, row, strict=True))


def insert_virtual_camera(tx: ScopedTransaction, row: dict[str, Any]) -> dict[str, Any]:
    result = tx.execute(sql.SQL("INSERT INTO {} ({}) VALUES ({}) RETURNING {}").format(
        tx.table("virtual_camera"), _columns(CAMERA_COLUMNS),
        sql.SQL(", ").join(sql.Placeholder() for _ in CAMERA_COLUMNS), _columns(CAMERA_COLUMNS),
    ), tuple(row[name] for name in CAMERA_COLUMNS)).fetchone()
    return dict(zip(CAMERA_COLUMNS, result, strict=True))


def list_virtual_cameras(tx: ScopedTransaction, scenario_id: str) -> list[dict[str, Any]]:
    rows = tx.execute(sql.SQL("SELECT {} FROM {} WHERE scenario_id = %s ORDER BY display_number").format(
        _columns(CAMERA_COLUMNS), tx.table("virtual_camera")), (scenario_id,)).fetchall()
    return [dict(zip(CAMERA_COLUMNS, row, strict=True)) for row in rows]


def public_virtual_camera(row: dict[str, Any]) -> dict[str, Any]:
    """화면 이름 `가상 CCTV n`은 표시용이고 ID와 구분한다. 작성 주체는 내보내지 않는다."""
    return {
        "camera_id": row["id"], "scenario_id": row["scenario_id"],
        "display_name": f"가상 CCTV {row['display_number']}",
        **{name: row[name] for name in CAMERA_VALUES},
        "created_at": row["created_at"].astimezone(UTC).isoformat().replace("+00:00", "Z"),
    }
