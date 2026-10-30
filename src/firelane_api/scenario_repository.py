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
