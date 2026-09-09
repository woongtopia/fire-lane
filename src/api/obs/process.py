#!/usr/bin/env python3
"""RAW 반입과 검증본 게시의 **오케스트레이션**. 판단은 각 모듈이 한다.

    반입   fetch      RAW → 로컬 작업 폴더 (무결성 대조)
    게시   finalize   검증 → 마스킹본 적재 → RAW 파기 → 잔존 0건 → READY

이 모듈에는 마스킹 모델이 없다. `fetch` 로 받은 원본을 팀 분석·마스킹
프로그램이 처리하고 privacy report 를 만든 뒤 `finalize` 가 게시한다.

── 순서가 자료구조다 ───────────────────────────────────────────
`finalize` 는 아래 다섯 단계를 **이 순서로만** 밟는다. 각 단계가 함수 하나이고
실패하면 다음 단계가 실행되지 않는다. 주석으로 "순서를 지킬 것" 이라고 적는
대신 호출 그래프가 그것을 강제한다.

    ① _replay_if_published    이미 게시됐나 (재실행이 정상 동작이어야 한다)
    ② _accept_or_reuse        보고서를 수락하거나 receipt 를 재사용
    ③ purge.delete_raw_prefix RAW 파기 + 잔존 0건 확인
    ④ _write_delete_audit     파기 감사
    ⑤ _write_ready            ★ 공개. 여기까지 와야 API 에 보인다
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Any

from api.obs import log, publish, purge
from api.obs.clock import parse_observed_at, utc_now_iso
from api.obs.frames import collect_frames, inspect_frames, manifest_sha256
from api.obs.intake import RawManifestMissing, fetch_raw, load_raw_manifest
from api.obs.keys import (
    deletion_audit_key,
    published_meta_key,
    raw_manifest_key,
    raw_prefix,
    session_lock_key,
)
from api.obs.locks import acquire_session_lock, release_session_lock_quietly
from api.obs.privacy import report_sha256, validate_privacy_report
from api.obs.s3io import get_json_optional, put_json_if_absent

_log = log.get_logger("process")

# ★ 테스트와 상위 호출자가 이 이름으로 갈아끼운다. 재수출을 유지한다.
delete_raw_prefix = purge.delete_raw_prefix
upload_masked = publish.upload_masked


# ── ① 이미 게시됐는가 ──────────────────────────────────────────
def _replay_if_published(
    s3: Any, *, raw_bucket: str, masked_bucket: str, obs_id: str, stamp: str,
    frame_count: int, masked_digest: str,
) -> dict[str, Any] | None:
    """같은 산출물의 재실행은 정상 동작이다. 다른 산출물이면 거절한다.

    ★ RAW 가 이미 없으므로 READY 를 **먼저** 본다. 순서를 뒤집으면 성공한
      세션의 재실행이 "RAW manifest 가 없다" 로 죽는다.
    """
    existing = get_json_optional(s3, bucket=masked_bucket,
                                 key=published_meta_key(obs_id, stamp))
    if not existing:
        return None

    validated = publish.load_verification_receipt(
        s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp,
        frame_count=frame_count, masked_digest=masked_digest,
    )
    if not validated:
        raise ValueError("게시 결과를 뒷받침하는 비공개 처리 기록이 없다.")
    _record, context, _report, privacy_digest = validated
    same = (
        existing.get("masked_manifest_sha256") == masked_digest
        and existing.get("privacy_report_sha256") == privacy_digest
        and existing.get("raw_manifest_sha256") == context["raw_manifest_sha256"]
        and existing.get("privacy_status") == "VERIFIED"
        and existing.get("raw_delete_status") == "DELETED"
        and existing.get("raw_remaining_count") == 0
        and int(existing.get("frame_count", -1)) == frame_count
    )
    if not same:
        raise ValueError("같은 세션에 다른 게시 결과가 이미 존재한다.")

    remaining = purge.raw_remaining_count(s3, bucket=raw_bucket,
                                          prefix=raw_prefix(obs_id, stamp))
    if remaining:
        raise RuntimeError(
            f"게시 완료 세션에 RAW 객체·버전이 {remaining}건 다시 생겨 재처리를 차단했다."
        )
    audit = get_json_optional(s3, bucket=masked_bucket,
                              key=deletion_audit_key(obs_id, stamp))
    if not audit or audit.get("status") != "DELETED" or audit.get("remaining_count") != 0:
        raise RuntimeError("게시 결과의 RAW 삭제 감사 기록이 완료 상태가 아니다.")
    _log.info("이미 게시된 세션이라 재사용한다: %s/%s", obs_id, stamp)
    log.audit("obs.finalize.replay", obs_id=obs_id, session=stamp)
    return {**existing, "idempotent_replay": True}


# ── ② 보고서 수락 또는 receipt 재사용 ──────────────────────────
def _accept_or_reuse(
    s3: Any, *, masked_bucket: str, obs_id: str, stamp: str,
    raw_manifest: dict[str, Any], frames: list[Any], masked_digest: str,
    privacy_report: dict[str, Any], analysis_report: dict[str, Any] | None,
) -> tuple[dict[str, Any], str, dict[str, Any] | None]:
    """검증을 통과시키고 마스킹본을 올린 뒤 receipt 를 봉인한다.

    receipt 가 이미 있으면(= RAW 파기 이후 죽은 실행) 그것을 재사용한다 —
    호출자가 새로 들고 온 보고서를 믿지 않는다.

    반환: (보고서, 보고서 지문, 게시에 실을 분석 요약)
    """
    stored = publish.load_verification_receipt(
        s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp,
        frame_count=len(frames), masked_digest=masked_digest,
    )
    if stored:
        record, context, report, digest = stored
        if context != publish.raw_context(raw_manifest):
            raise ValueError("복구 대기 receipt와 현재 RAW manifest가 다르다.")
        _log.info("복구 대기 receipt 를 재사용한다: %s/%s", obs_id, stamp)
        return report, digest, (record["analysis"]
                                if isinstance(record.get("analysis"), dict) else {})

    report = validate_privacy_report(
        privacy_report, frame_count=len(frames), masked_manifest_sha256=masked_digest,
        obs_id=obs_id, session_stamp=stamp, require_fresh=True,
    )
    digest = report_sha256(report)
    accepted_at = utc_now_iso()
    if report["raw_manifest_sha256"] != raw_manifest["raw_manifest_sha256"]:
        raise ValueError("privacy report가 현재 RAW manifest와 연결되지 않는다.")

    upload_masked(s3, bucket=masked_bucket, obs_id=obs_id, stamp=stamp, frames=frames)
    put_json_if_absent(
        s3, bucket=masked_bucket, key=publish.verification_key(obs_id, stamp),
        value=publish.build_verification_receipt(
            raw_manifest, stamp=stamp, masked_digest=masked_digest,
            privacy_report=report, privacy_digest=digest,
            analysis_report=analysis_report, accepted_at=accepted_at,
        ),
    )
    return report, digest, analysis_report


# ── ④ 파기 감사 ────────────────────────────────────────────────
def _write_delete_audit(
    s3: Any, *, masked_bucket: str, obs_id: str, stamp: str,
    raw_manifest: dict[str, Any], deleted_count: int, deleted_at: str,
) -> None:
    put_json_if_absent(
        s3, bucket=masked_bucket, key=deletion_audit_key(obs_id, stamp),
        value={
            "schema_version": "firelane.raw-delete-audit.v1",
            "obs_id": raw_manifest["obs_id"],
            "session_stamp": stamp,
            "reason": "MASKING_AND_VERIFICATION_COMPLETED",
            "status": "DELETED",
            "deleted_at": deleted_at,
            "deleted_count": deleted_count,
            "remaining_count": 0,
            "raw_manifest_sha256": raw_manifest["raw_manifest_sha256"],
        },
    )
    # ★ 이 줄이 이 파이프라인에서 제일 중요한 로그다. S3 감사 객체는 성공
    #   경로에만 쓰이므로, 실패한 파기의 유일한 흔적은 로그다.
    log.audit("obs.raw.deleted", obs_id=obs_id, session=stamp,
              deleted=deleted_count, remaining=0,
              raw_digest=log.short(raw_manifest["raw_manifest_sha256"]))


# ── ⑤ 공개 ─────────────────────────────────────────────────────
def _write_ready(s3: Any, *, masked_bucket: str, obs_id: str, stamp: str,
                 meta: dict[str, Any]) -> None:
    put_json_if_absent(s3, bucket=masked_bucket,
                       key=published_meta_key(obs_id, stamp), value=meta)
    log.audit("obs.ready.published", obs_id=obs_id, session=stamp,
              seg_uid=meta["seg_uid"], frames=meta["frame_count"],
              masked_digest=log.short(meta["masked_manifest_sha256"]),
              observed_at=meta["observed_at"])


# ── 복구 ───────────────────────────────────────────────────────
def recover_publication_after_raw_delete(
    s3: Any, *, raw_bucket: str, masked_bucket: str, obs_id: str, stamp: str,
    frame_count: int, masked_digest: str,
) -> dict[str, Any] | None:
    """RAW 파기 뒤 READY 쓰기가 실패한 실행을 receipt 로 복구한다."""
    validated = publish.load_verification_receipt(
        s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp,
        frame_count=frame_count, masked_digest=masked_digest,
    )
    if not validated:
        return None
    record, context, report, privacy_digest = validated

    remaining = purge.raw_remaining_count(s3, bucket=raw_bucket,
                                          prefix=raw_prefix(obs_id, stamp))
    if remaining:
        raise RuntimeError(f"READY 복구를 차단했다. RAW 객체·버전이 {remaining}건 남아 있다.")

    audit = get_json_optional(s3, bucket=masked_bucket,
                              key=deletion_audit_key(obs_id, stamp))
    if audit and (audit.get("status") != "DELETED" or audit.get("remaining_count") != 0):
        raise RuntimeError("기존 RAW 삭제 감사 기록이 완료 상태가 아니다.")
    if not audit:
        audit = {
            "schema_version": "firelane.raw-delete-audit.v1",
            "obs_id": context["obs_id"],
            "session_stamp": stamp,
            "reason": "RECOVERY_CONFIRMED_RAW_ABSENT",
            "status": "DELETED",
            "deleted_at": utc_now_iso(),
            "deleted_count": int(record.get("expected_raw_object_count", 0)),
            "remaining_count": 0,
            "raw_manifest_sha256": context["raw_manifest_sha256"],
            "recovered": True,
        }
        put_json_if_absent(s3, bucket=masked_bucket,
                           key=deletion_audit_key(obs_id, stamp), value=audit)
        log.audit("obs.raw.deleted", obs_id=obs_id, session=stamp,
                  deleted=audit["deleted_count"], remaining=0, recovered=True)

    _log.warning("READY 장애복구 경로로 게시한다: %s/%s", obs_id, stamp)
    meta = publish.build_published_meta(
        context, masked_digest=masked_digest, privacy_report=report,
        privacy_digest=privacy_digest, raw_deleted_at=audit["deleted_at"],
        raw_deleted_count=int(audit.get("deleted_count", 0)),
        analysis_report=record.get("analysis") if isinstance(record.get("analysis"), dict) else {},
    )
    _write_ready(s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp, meta=meta)
    return {**meta, "idempotent_replay": False, "recovered_after_raw_delete": True}


# ── 오케스트레이션 ─────────────────────────────────────────────
def _finalize_session_locked(
    s3: Any, *, raw_bucket: str, masked_bucket: str, obs_id: str, stamp: str,
    masked_dir: Path, privacy_report: dict[str, Any],
    analysis_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    frames = inspect_frames(collect_frames(masked_dir))
    masked_digest = manifest_sha256(frames)

    replay = _replay_if_published(
        s3, raw_bucket=raw_bucket, masked_bucket=masked_bucket, obs_id=obs_id,
        stamp=stamp, frame_count=len(frames), masked_digest=masked_digest,
    )
    if replay:
        return replay

    try:
        raw_manifest = load_raw_manifest(s3, bucket=raw_bucket, obs_id=obs_id, stamp=stamp)
    except RawManifestMissing:
        recovered = recover_publication_after_raw_delete(
            s3, raw_bucket=raw_bucket, masked_bucket=masked_bucket, obs_id=obs_id,
            stamp=stamp, frame_count=len(frames), masked_digest=masked_digest,
        )
        if recovered:
            return recovered
        raise
    if len(frames) != int(raw_manifest["frame_count"]):
        raise ValueError(
            f"마스킹 프레임 수가 RAW와 다르다: {len(frames)} != {raw_manifest['frame_count']}"
        )

    report, privacy_digest, analysis = _accept_or_reuse(
        s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp,
        raw_manifest=raw_manifest, frames=frames, masked_digest=masked_digest,
        privacy_report=privacy_report, analysis_report=analysis_report,
    )

    deleted_count = delete_raw_prefix(
        s3, bucket=raw_bucket, prefix=raw_prefix(obs_id, stamp),
        marker_key=raw_manifest_key(obs_id, stamp),
    )
    deleted_at = utc_now_iso()
    _write_delete_audit(s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp,
                        raw_manifest=raw_manifest, deleted_count=deleted_count,
                        deleted_at=deleted_at)

    meta = publish.build_published_meta(
        raw_manifest, masked_digest=masked_digest, privacy_report=report,
        privacy_digest=privacy_digest, raw_deleted_at=deleted_at,
        raw_deleted_count=deleted_count, analysis_report=analysis,
    )
    _write_ready(s3, masked_bucket=masked_bucket, obs_id=obs_id, stamp=stamp, meta=meta)
    return {**meta, "idempotent_replay": False}


def finalize_session(
    s3: Any, *, raw_bucket: str, masked_bucket: str, obs_id: str, stamp: str,
    masked_dir: Path, privacy_report: dict[str, Any],
    analysis_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """세션 잠금 안에서 게시를 수행한다. 잠금 관리 외에는 아무것도 안 한다."""
    lock_key = session_lock_key(obs_id, stamp)
    owner = acquire_session_lock(s3, bucket=masked_bucket, key=lock_key, purpose="FINALIZE")
    try:
        with log.step(_log, "게시", obs_id=obs_id, session=stamp):
            return _finalize_session_locked(
                s3, raw_bucket=raw_bucket, masked_bucket=masked_bucket, obs_id=obs_id,
                stamp=stamp, masked_dir=masked_dir, privacy_report=privacy_report,
                analysis_report=analysis_report,
            )
    finally:
        # ★ 해제 실패가 게시·파기 실패의 원인을 덮지 않게 한다.
        release_session_lock_quietly(s3, bucket=masked_bucket, key=lock_key, owner=owner)


# ── CLI ────────────────────────────────────────────────────────
# ★ 여기부터는 인자 파싱만 한다. 판단은 위 함수들이 이미 끝냈다.
def _buckets(args: argparse.Namespace) -> tuple[str, str]:
    raw = args.raw_bucket or os.environ.get("FIRE_LANE_S3_RAW_BUCKET")
    masked = getattr(args, "masked_bucket", None) or os.environ.get("FIRE_LANE_S3_MASKED_BUCKET")
    if not raw:
        raise ValueError("--raw-bucket 또는 FIRE_LANE_S3_RAW_BUCKET이 필요하다.")
    if args.command == "finalize" and not masked:
        raise ValueError("--masked-bucket 또는 FIRE_LANE_S3_MASKED_BUCKET이 필요하다.")
    return raw, masked or ""


def _run(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    fetch = commands.add_parser("fetch", help="격리된 RAW 세션을 로컬 작업 폴더로 받는다")
    fetch.add_argument("--obs-id", required=True)
    fetch.add_argument("--observed-at", required=True)
    fetch.add_argument("--output", type=Path, required=True)
    fetch.add_argument("--raw-bucket")

    finalize = commands.add_parser("finalize", help="검증된 마스킹 결과를 게시하고 RAW를 삭제한다")
    finalize.add_argument("masked_dir", type=Path)
    finalize.add_argument("--obs-id", required=True)
    finalize.add_argument("--observed-at", required=True)
    finalize.add_argument("--privacy-report", type=Path, required=True)
    finalize.add_argument("--analysis-report", type=Path)
    finalize.add_argument("--raw-bucket")
    finalize.add_argument("--masked-bucket")

    args = parser.parse_args(argv)
    log.configure()
    _, stamp = parse_observed_at(args.observed_at)
    raw_bucket, masked_bucket = _buckets(args)

    import boto3

    s3 = boto3.client("s3")
    if args.command == "fetch":
        manifest = fetch_raw(s3, bucket=raw_bucket, obs_id=args.obs_id,
                             stamp=stamp, output=args.output)
        _log.info("RAW %d장을 %s에 받았다. 분석·마스킹 뒤 finalize 하라.",
                  manifest["frame_count"], args.output)
        return

    def _load(path: Path) -> dict[str, Any]:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError) as exc:
            raise ValueError(f"JSON 파일을 읽을 수 없다: {path}") from exc
        if not isinstance(value, dict):
            raise ValueError(f"JSON 최상위 값은 객체여야 한다: {path}")
        return value

    result = finalize_session(
        s3, raw_bucket=raw_bucket, masked_bucket=masked_bucket, obs_id=args.obs_id,
        stamp=stamp, masked_dir=args.masked_dir,
        privacy_report=_load(args.privacy_report),
        analysis_report=_load(args.analysis_report) if args.analysis_report else None,
    )
    _log.info(
        "%s | 상태 %s / RAW %s",
        "동일 게시 결과 재사용" if result["idempotent_replay"] else "게시와 RAW 파기 완료",
        result["privacy_status"], result["raw_delete_status"],
    )


def main(argv: list[str] | None = None) -> None:
    try:
        _run(argv)
    except (ValueError, RuntimeError, OSError) as exc:
        raise SystemExit(str(exc)) from exc


if __name__ == "__main__":
    main()
