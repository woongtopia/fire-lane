#!/usr/bin/env python3
"""미마스킹 원본을 API 와 격리된 RAW 임시 버킷에 적재한다.

이 파일은 얼굴·번호판을 마스킹하지 않는다. 올라간 객체는 `process.finalize`
가 검증본을 게시한 뒤 삭제한다. 상태는 `RAW_PENDING` 이고 조회 API 는
이 버킷을 아예 모른다.

★ **적재를 막는 조건이 셋이다.** 셋 다 "지워진 원본이 되살아나는 것" 을 막는다.
    ① 이미 게시된 세션          READY 가 있으면 RAW 는 다시 오지 않는다
    ② 복구 대기 세션            verification·raw-delete 가 있으면 마찬가지다
    ③ 완료되지 않은 적재 잔해    같은 세션에 반쯤 올라간 것이 있으면 멈춘다
"""

from __future__ import annotations

import argparse
import json
import os
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from api.obs import log
from api.obs.clock import observed_at_iso, parse_observed_at, require_tz_aware_iso
from api.obs.frames import (
    FrameEntry,
    collect_frames,
    digest_of,
    extract_frames,
    fps_ok,
    inspect_frames,
    probe_fps,
)
from api.obs.keys import (
    FRAME_PAD,
    deletion_audit_key,
    obs_key,
    published_meta_key,
    raw_frame_key,
    raw_manifest_key,
    raw_prefix,
    session_lock_key,
    verification_key,
)
from api.obs.ledger import default_obs_csv, load_obs_row
from api.obs.locks import acquire_session_lock, release_session_lock_quietly
from api.obs.s3io import get_json_optional, json_bytes, write_args

_log = log.get_logger("raw_upload")


def build_raw_manifest(
    row: dict[str, str], *, observed_at: str, stamp: str, fps: float,
    frames: list[FrameEntry], source_name: str, retention_hours: int,
) -> dict[str, Any]:
    """RAW 적재 완료 마커. `raw_manifest_sha256` 이 이 세션의 정체성이다."""
    now = datetime.now(UTC)
    core = {
        "schema_version": "firelane.raw-manifest.v1",
        "obs_id": row["obs_id"],
        "obs_key": obs_key(row["obs_id"]),
        "seg_uid": row["seg_uid"],
        "bearing_deg": float(row["bearing_deg"]),
        "road_name": row.get("road_name", ""),
        "lon": float(row["lon"]),
        "lat": float(row["lat"]),
        # ★ 적재 문. 시간대 없는 시각은 여기서 막는다(MASTER §19 하드 강제).
        "observed_at": require_tz_aware_iso(observed_at, field_name="observed_at"),
        "session_stamp": stamp,
        "fps": fps,
        "frame_count": len(frames),
        "frame_pad": FRAME_PAD,
        "frames": [frame.manifest_item() for frame in frames],
        "source": source_name,
        "privacy_status": "RAW_PENDING",
    }
    return {
        **core,
        "raw_manifest_sha256": digest_of(core),
        "uploaded_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
        # ★ 이 값은 **목표**이지 S3 가 지켜주는 상한이 아니다. lifecycle 의
        #   일수 기반 만료는 다음 UTC 자정으로 올림되고 비동기로 돈다.
        "retention_until": (now + timedelta(hours=retention_hours))
        .isoformat(timespec="seconds").replace("+00:00", "Z"),
    }


def _refuse_if_session_closed(s3: Any, *, published_bucket: str,
                              obs_id: str, stamp: str) -> None:
    """게시됐거나 복구 대기 중인 세션에는 RAW 를 다시 넣지 않는다."""
    if get_json_optional(s3, bucket=published_bucket,
                         key=published_meta_key(obs_id, stamp)) is not None:
        raise ValueError("이미 게시 완료된 세션에는 RAW를 다시 업로드할 수 없다.")
    for key in (verification_key(obs_id, stamp), deletion_audit_key(obs_id, stamp)):
        if get_json_optional(s3, bucket=published_bucket, key=key) is not None:
            raise ValueError(
                "이미 검증·삭제가 시작된 복구 대기 세션에는 RAW를 다시 업로드할 수 없다."
            )


def _upload_raw_unlocked(
    s3: Any, *, bucket: str, published_bucket: str, obs_id: str, stamp: str,
    frames: list[FrameEntry], manifest: dict[str, Any],
) -> bool:
    """프레임 뒤에 manifest 를 쓴다. 동일 재호출이면 생략한다(반환 True)."""
    _refuse_if_session_closed(s3, published_bucket=published_bucket,
                              obs_id=obs_id, stamp=stamp)

    marker_key = raw_manifest_key(obs_id, stamp)
    existing = get_json_optional(s3, bucket=bucket, key=marker_key)
    if existing:
        if existing.get("raw_manifest_sha256") == manifest["raw_manifest_sha256"]:
            _log.info("동일 원본이 이미 있다: %s/%s", obs_id, stamp)
            log.audit("obs.raw_upload.replay", obs_id=obs_id, session=stamp)
            return True
        raise ValueError(
            f"같은 세션에 다른 원본이 이미 있다: s3://{bucket}/{raw_prefix(obs_id, stamp)}"
        )

    prefix = raw_prefix(obs_id, stamp)
    if s3.list_objects_v2(Bucket=bucket, Prefix=prefix, MaxKeys=1).get("KeyCount"):
        raise ValueError(
            f"완료되지 않은 원본 업로드가 남아 있다: s3://{bucket}/{prefix}\n"
            "  fire-lane-obs-lock 으로 잠금을 확인하고, 남은 객체는 RAW 버킷의\n"
            "  lifecycle(privacy=raw-temp, Days=1)이 지울 때까지 기다리거나\n"
            "  운영자가 그 prefix 를 직접 비운 뒤 재시도할 것."
        )

    with log.step(_log, "RAW 적재", obs_id=obs_id, session=stamp, frames=len(frames)):
        frame_args = write_args("image/jpeg", raw=True)
        for frame in frames:
            s3.upload_file(str(frame.path), bucket,
                           raw_frame_key(obs_id, stamp, frame.index), ExtraArgs=frame_args)
        # ★ manifest 를 마지막에. 이것이 있으면 "완료된 적재" 다.
        s3.put_object(Bucket=bucket, Key=marker_key, Body=json_bytes(manifest),
                      **write_args("application/json", raw=True))
    log.audit("obs.raw_upload.done", obs_id=obs_id, session=stamp,
              frames=len(frames), bytes=sum(f.size_bytes for f in frames),
              digest=log.short(manifest["raw_manifest_sha256"]),
              retention_until=manifest["retention_until"])
    return False


def upload_raw(
    s3: Any, *, bucket: str, published_bucket: str, obs_id: str, stamp: str,
    frames: list[FrameEntry], manifest: dict[str, Any],
) -> bool:
    """게시와 **같은 세션 잠금**을 공유해 RAW 재유입 경쟁을 막는다."""
    if not published_bucket:
        raise ValueError(
            "published_bucket이 필요하다. 잠금과 게시 완료 확인을 생략한 RAW 업로드는 허용하지 않는다."
        )
    lock_key = session_lock_key(obs_id, stamp)
    owner = acquire_session_lock(s3, bucket=published_bucket, key=lock_key,
                                 purpose="RAW_UPLOAD")
    try:
        return _upload_raw_unlocked(s3, bucket=bucket, published_bucket=published_bucket,
                                    obs_id=obs_id, stamp=stamp, frames=frames,
                                    manifest=manifest)
    finally:
        # ★ 해제 실패가 적재 실패의 원인을 덮지 않게 한다.
        release_session_lock_quietly(s3, bucket=published_bucket, key=lock_key, owner=owner)


# ── CLI ────────────────────────────────────────────────────────
def _run(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="원본 동영상 또는 미마스킹 JPG 프레임 폴더")
    parser.add_argument("--obs-id", required=True)
    parser.add_argument("--observed-at", required=True, help="예: 2026-09-01T14:00 (KST)")
    parser.add_argument("--fps", type=float)
    parser.add_argument("--csv", type=Path, default=default_obs_csv())
    parser.add_argument("--bucket", default=os.environ.get("FIRE_LANE_S3_RAW_BUCKET"))
    parser.add_argument("--masked-bucket",
                        default=os.environ.get("FIRE_LANE_S3_MASKED_BUCKET"),
                        help="게시 완료 세션 재업로드 차단 확인용")
    parser.add_argument("--retention-hours", type=int,
                        default=int(os.environ.get("FIRE_LANE_RAW_RETENTION_HOURS", "24")))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    log.configure()

    if not args.bucket:
        raise ValueError("--bucket 또는 FIRE_LANE_S3_RAW_BUCKET이 필요하다.")
    if not args.masked_bucket:
        raise ValueError("--masked-bucket 또는 FIRE_LANE_S3_MASKED_BUCKET이 필요하다.")
    if args.retention_hours <= 0:
        raise ValueError("--retention-hours는 양수여야 한다.")
    if args.fps is not None:
        args.fps = fps_ok(args.fps, "--fps")

    observed_dt, stamp = parse_observed_at(args.observed_at)
    row = load_obs_row(args.obs_id, args.csv)
    temp: tempfile.TemporaryDirectory[str] | None = None
    try:
        if args.source.is_dir():
            if args.fps is None:
                raise ValueError("프레임 폴더 입력에는 --fps가 필요하다.")
            paths, fps = collect_frames(args.source), args.fps
        elif args.source.is_file():
            fps = args.fps or probe_fps(args.source)
            temp = tempfile.TemporaryDirectory()
            paths = extract_frames(args.source, Path(temp.name), args.fps)
        else:
            raise ValueError(f"입력 파일 또는 폴더가 없다: {args.source}")

        frames = inspect_frames(paths)
        manifest = build_raw_manifest(
            row, observed_at=observed_at_iso(observed_dt), stamp=stamp, fps=fps,
            frames=frames, source_name=args.source.name,
            retention_hours=args.retention_hours,
        )
        if args.dry_run:
            print(json.dumps(manifest, ensure_ascii=False, indent=2))
            return

        import boto3

        replay = upload_raw(boto3.client("s3"), bucket=args.bucket,
                            published_bucket=args.masked_bucket, obs_id=args.obs_id,
                            stamp=stamp, frames=frames, manifest=manifest)
        _log.info("%s 다음 단계: 분석·마스킹 후 `fire-lane-obs finalize`.",
                  "동일 원본이 이미 있어 재사용했다." if replay else "RAW 임시 적재 완료.")
    finally:
        if temp:
            temp.cleanup()


def main(argv: list[str] | None = None) -> None:
    try:
        _run(argv)
    except (ValueError, RuntimeError, OSError) as exc:
        raise SystemExit(str(exc)) from exc


if __name__ == "__main__":
    main()
