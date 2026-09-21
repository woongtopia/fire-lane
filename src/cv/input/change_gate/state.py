from __future__ import annotations

import hashlib
import json
import os
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Protocol

from .models import FrameInput, FrameMetadata, ReferenceSnapshot


class ReferenceStoreError(RuntimeError):
    """기준 상태를 안전하게 저장하거나 읽지 못했을 때 발생한다."""


class ReferenceStore(Protocol):
    """ChangeGate가 기준을 읽는 데 필요한 최소 저장소 계약."""

    def load(self, observation_id: str) -> ReferenceSnapshot | None: ...


class InMemoryReferenceStore:
    """단독 테스트 화면처럼 영속 저장이 필요 없는 세션용 기준 저장소."""

    def __init__(self) -> None:
        self._snapshots: dict[str, ReferenceSnapshot] = {}

    def promote_after_full_cv(
        self,
        frame: FrameInput,
        *,
        completed_at: datetime,
        params_version: str,
        reference_id: str | None = None,
    ) -> ReferenceSnapshot:
        snapshot = _make_snapshot(
            frame,
            completed_at=completed_at,
            params_version=params_version,
            reference_id=reference_id,
        )
        self._snapshots[frame.metadata.observation_id] = snapshot
        return snapshot

    def load(self, observation_id: str) -> ReferenceSnapshot | None:
        return self._snapshots.get(observation_id)


class FileReferenceStore:
    """마스킹된 마지막 성공 전체-CV 기준을 원자적으로 저장한다.

    ``root``는 Git 저장소 밖의 작업공간을 주입해야 한다. 저장소는 비마스킹
    입력을 거부하며 기준 승격은 전체 CV 성공을 확인한 호출자가 명시적으로 한다.
    """

    def __init__(self, root: str | Path):
        self.root = Path(root).expanduser().resolve()

    def promote_after_full_cv(
        self,
        frame: FrameInput,
        *,
        completed_at: datetime,
        params_version: str,
        reference_id: str | None = None,
    ) -> ReferenceSnapshot:
        snapshot = _make_snapshot(
            frame,
            completed_at=completed_at,
            params_version=params_version,
            reference_id=reference_id,
        )
        image_hash = hashlib.sha256(frame.image_bytes).hexdigest()
        resolved_reference_id = snapshot.reference_id
        directory = self._observation_directory(frame.metadata.observation_id)
        directory.mkdir(parents=True, exist_ok=True)
        image_path = directory / "reference.image"
        metadata_path = directory / "reference.json"

        payload = {
            "schema_version": 1,
            "reference_id": resolved_reference_id,
            "params_version": params_version,
            "last_full_cv_at": completed_at.isoformat(),
            "image_sha256": image_hash,
            "frame": _metadata_to_dict(frame.metadata),
        }
        token = uuid.uuid4().hex
        image_temp = directory / f"reference.image.{token}.tmp"
        metadata_temp = directory / f"reference.json.{token}.tmp"
        try:
            image_temp.write_bytes(frame.image_bytes)
            metadata_temp.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(image_temp, image_path)
            os.replace(metadata_temp, metadata_path)
        except OSError as exc:
            _remove_if_present(image_temp)
            _remove_if_present(metadata_temp)
            raise ReferenceStoreError("기준 상태를 저장하지 못했습니다.") from exc
        return snapshot

    def load(self, observation_id: str) -> ReferenceSnapshot | None:
        directory = self._observation_directory(observation_id)
        metadata_path = directory / "reference.json"
        image_path = directory / "reference.image"
        if not metadata_path.exists():
            return None
        try:
            payload = json.loads(metadata_path.read_text(encoding="utf-8"))
            image_bytes = image_path.read_bytes()
            if payload.get("schema_version") != 1:
                raise ValueError("지원하지 않는 기준 상태 버전")
            if hashlib.sha256(image_bytes).hexdigest() != payload["image_sha256"]:
                raise ValueError("기준 이미지 해시 불일치")
            metadata = _metadata_from_dict(payload["frame"])
            if metadata.observation_id != observation_id:
                raise ValueError("관측점 식별자 불일치")
            if not metadata.masked:
                raise ValueError("비마스킹 기준 상태")
            return ReferenceSnapshot(
                reference_id=str(payload["reference_id"]),
                frame=FrameInput(metadata=metadata, image_bytes=image_bytes),
                last_full_cv_at=datetime.fromisoformat(payload["last_full_cv_at"]),
                params_version=str(payload["params_version"]),
            )
        except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise ReferenceStoreError("기준 상태를 읽거나 검증하지 못했습니다.") from exc

    def _observation_directory(self, observation_id: str) -> Path:
        if not isinstance(observation_id, str) or not observation_id.strip():
            raise ReferenceStoreError("observation_id가 필요합니다.")
        # 사용자 제공 식별자를 경로로 직접 사용하지 않아 경로 이탈을 막는다.
        key = hashlib.sha256(observation_id.encode("utf-8")).hexdigest()[:24]
        return self.root / key


def _metadata_to_dict(metadata: FrameMetadata) -> dict[str, Any]:
    return {
        "frame_id": metadata.frame_id,
        "observation_id": metadata.observation_id,
        "camera_id": metadata.camera_id,
        "lens_id": metadata.lens_id,
        "capture_mode": metadata.capture_mode,
        "capture_session_id": metadata.capture_session_id,
        "captured_at": metadata.captured_at.isoformat(),
        "image_size": [metadata.image_size[0], metadata.image_size[1]],
        "masked": metadata.masked,
        "quality_passed": metadata.quality_passed,
    }


def _make_snapshot(
    frame: FrameInput,
    *,
    completed_at: datetime,
    params_version: str,
    reference_id: str | None,
) -> ReferenceSnapshot:
    if not frame.metadata.masked:
        raise ReferenceStoreError("비마스킹 입력은 기준 상태로 저장할 수 없습니다.")
    if not frame.metadata.quality_passed:
        raise ReferenceStoreError("품질 검사를 통과하지 않은 입력은 기준으로 승격할 수 없습니다.")
    if completed_at.tzinfo is None or completed_at.utcoffset() is None:
        raise ReferenceStoreError("completed_at에는 시간대 오프셋이 필요합니다.")
    if not params_version.strip():
        raise ReferenceStoreError("params_version이 필요합니다.")
    image_hash = hashlib.sha256(frame.image_bytes).hexdigest()
    resolved_reference_id = reference_id or f"REF-{image_hash[:12].upper()}"
    return ReferenceSnapshot(
        reference_id=resolved_reference_id,
        frame=frame,
        last_full_cv_at=completed_at,
        params_version=params_version,
    )


def _metadata_from_dict(payload: dict[str, Any]) -> FrameMetadata:
    size = payload["image_size"]
    masked = payload["masked"]
    quality_passed = payload["quality_passed"]
    if type(masked) is not bool or type(quality_passed) is not bool:
        raise ValueError("마스킹·품질 상태는 bool이어야 합니다.")
    return FrameMetadata(
        frame_id=str(payload["frame_id"]),
        observation_id=str(payload["observation_id"]),
        camera_id=str(payload["camera_id"]),
        lens_id=str(payload["lens_id"]),
        capture_mode=str(payload["capture_mode"]),
        capture_session_id=str(payload["capture_session_id"]),
        captured_at=datetime.fromisoformat(str(payload["captured_at"])),
        image_size=(int(size[0]), int(size[1])),
        masked=masked,
        quality_passed=quality_passed,
    )


def _remove_if_present(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass
