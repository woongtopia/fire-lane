"""RAW 반입. **가져온 것이 올린 그것인가**를 확인하는 단계다.

manifest 의 자기 지문과 프레임마다의 크기·해시를 대조한다. 여기서 통과한
것만 분석·마스킹으로 넘어간다 — 반입에서 조용히 깨진 프레임이 넘어가면
마스킹이 그것을 "빈 프레임" 으로 처리하고 아무도 모른다.

★ 이 모듈은 게시를 모른다. 파기도 모른다. 읽고 대조하는 것만 한다.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from botocore.exceptions import ClientError

from api.obs import log
from api.obs.clock import require_tz_aware_iso
from api.obs.frames import digest_of, file_sha256
from api.obs.keys import FRAME_PAD, obs_key, raw_manifest_key, raw_root
from api.obs.s3io import NOT_FOUND_CODES, get_json

_log = log.get_logger("intake")


class RawManifestMissing(ValueError):
    """RAW 는 없지만 비공개 처리 기록으로 게시 복구가 가능할 수 있다."""


# ── 반입 ───────────────────────────────────────────────────────
def load_raw_manifest(s3: Any, *, bucket: str, obs_id: str, stamp: str) -> dict[str, Any]:
    """RAW 완료 manifest 를 읽고 무결성을 확인한다."""
    key = raw_manifest_key(obs_id, stamp)
    try:
        manifest = get_json(s3, bucket=bucket, key=key)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in NOT_FOUND_CODES:
            raise RawManifestMissing(f"RAW 완료 manifest가 없다: s3://{bucket}/{key}") from exc
        raise
    if manifest.get("privacy_status") != "RAW_PENDING":
        raise ValueError("RAW manifest의 privacy_status가 RAW_PENDING이 아니다.")
    if manifest.get("obs_key") != obs_key(obs_id) or manifest.get("session_stamp") != stamp:
        raise ValueError("RAW manifest의 관측점 또는 세션 정보가 요청과 다르다.")
    digest_source = {
        name: value for name, value in manifest.items()
        if name not in {"raw_manifest_sha256", "uploaded_at", "retention_until"}
    }
    if manifest.get("raw_manifest_sha256") != digest_of(digest_source):
        raise ValueError("RAW manifest SHA-256 무결성 검증에 실패했다.")
    # ★ 반입 문. 오프셋 없이 적재된 옛 세션은 여기서 멈춘다.
    require_tz_aware_iso(manifest.get("observed_at"),
                         field_name="RAW manifest의 observed_at")
    return manifest


def fetch_raw(s3: Any, *, bucket: str, obs_id: str, stamp: str, output: Path) -> dict[str, Any]:
    """RAW 를 로컬로 받고 프레임마다 크기·해시를 대조한다."""
    manifest = load_raw_manifest(s3, bucket=bucket, obs_id=obs_id, stamp=stamp)
    if output.exists() and any(output.iterdir()):
        raise ValueError(f"출력 폴더가 비어 있지 않다: {output}")
    output.mkdir(parents=True, exist_ok=True)

    expected = manifest.get("frames", [])
    if len(expected) != manifest.get("frame_count"):
        raise ValueError("RAW manifest의 frames 목록과 frame_count가 다르다.")

    with log.step(_log, "RAW 반입", obs_id=obs_id, session=stamp, frames=len(expected)):
        pad = manifest.get("frame_pad", FRAME_PAD)
        for item in expected:
            index = int(item["index"])
            destination = output / f"{index:0{pad}d}.jpg"
            s3.download_file(bucket, f"{raw_root(obs_id, stamp)}/frames/{destination.name}",
                             str(destination))
            if (destination.stat().st_size != item["size_bytes"]
                    or file_sha256(destination) != item["sha256"]):
                raise ValueError(f"다운로드한 RAW 프레임 무결성 검증에 실패했다: {destination.name}")
        (output / "raw_manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True),
            encoding="utf-8",
        )
    log.audit("obs.raw.fetched", obs_id=obs_id, session=stamp,
              frames=len(expected), digest=log.short(manifest["raw_manifest_sha256"]))
    return manifest
