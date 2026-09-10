"""게시 기록의 조립과 재검증. **무엇을 공개해도 되는가**의 형태를 정한다.

세 가지 종결 기록을 만든다. 셋 다 `put_json_if_absent` 로 쓰므로 한 번
쓰이면 덮이지 않는다.

    process/verification.json   검증을 수락한 시점의 receipt (비공개)
    process/raw-delete.json     파기 감사 (비공개)
    published/meta.json         ★ 공개의 유일한 마커

★ `verification.json` 을 따로 두는 이유 — RAW 를 지운 뒤 READY 쓰기가
  실패하면 되돌릴 수가 없다. 원본은 이미 없고 보고서는 만료된다. 그때
  "그 시점에 유효한 보고서를 수락했다" 는 사실만 남아 있으면 복구할 수 있다.
  그래서 receipt 에 보고서 원문과 수락 시각을 함께 봉인한다.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from api.obs import log
from api.obs.clock import parse_utc_timestamp, utc_now_iso
from api.obs.frames import FrameEntry
from api.obs.keys import FRAME_PAD, masked_frame_key, obs_key, verification_key
from api.obs.privacy import report_sha256, validate_privacy_report
from api.obs.s3io import get_json_optional, write_args

_log = log.get_logger("publish")

# receipt 와 published meta 가 함께 들고 다녀야 하는 RAW 맥락.
RAW_CONTEXT_FIELDS = (
    "obs_id", "obs_key", "seg_uid", "bearing_deg", "road_name", "lon", "lat",
    "observed_at", "session_stamp", "fps", "frame_count", "frame_pad",
    "raw_manifest_sha256",
)

# ★ 공개 meta 에 실을 수 있는 분석 필드. **허용 목록이다.**
#   거부 목록으로 만들면 CV 가 새 필드를 붙이는 순간 그것이 공개된다.
PUBLIC_ANALYSIS_FIELDS = (
    "run_id", "status", "model_version", "parameter_version",
    "calibration_id", "homography_id",
)


def raw_context(manifest: dict[str, Any]) -> dict[str, Any]:
    return {name: manifest[name] for name in RAW_CONTEXT_FIELDS}


def public_analysis_summary(report: dict[str, Any] | None) -> dict[str, Any]:
    if not report:
        return {}
    return {name: report[name] for name in PUBLIC_ANALYSIS_FIELDS if name in report}


def upload_masked(s3: Any, *, bucket: str, obs_id: str, stamp: str,
                  frames: list[FrameEntry]) -> None:
    """마스킹 프레임을 masked 버킷에 올린다."""
    with log.step(_log, "마스킹본 적재", bucket=bucket, frames=len(frames)):
        args = write_args("image/jpeg", raw=False)
        for frame in frames:
            s3.upload_file(str(frame.path), bucket,
                           masked_frame_key(obs_id, stamp, frame.index), ExtraArgs=args)
    log.audit("obs.masked.uploaded", obs_id=obs_id, session=stamp, frames=len(frames))


def build_verification_receipt(
    raw_manifest: dict[str, Any], *, stamp: str, masked_digest: str,
    privacy_report: dict[str, Any], privacy_digest: str,
    analysis_report: dict[str, Any] | None, accepted_at: str,
) -> dict[str, Any]:
    return {
        "schema_version": "firelane.verification.v1",
        "obs_id": raw_manifest["obs_id"],
        "session_stamp": stamp,
        "raw_manifest_sha256": raw_manifest["raw_manifest_sha256"],
        "masked_manifest_sha256": masked_digest,
        "privacy_report_sha256": privacy_digest,
        "privacy_report": privacy_report,
        "raw_context": raw_context(raw_manifest),
        "expected_raw_object_count": int(raw_manifest["frame_count"]) + 1,
        "analysis": analysis_report or {},
        "recorded_at": accepted_at,
    }


def build_published_meta(
    raw_manifest: dict[str, Any], *, masked_digest: str,
    privacy_report: dict[str, Any], privacy_digest: str,
    raw_deleted_at: str, raw_deleted_count: int,
    analysis_report: dict[str, Any] | None,
) -> dict[str, Any]:
    return {
        "schema_version": "firelane.published-meta.v1",
        "obs_id": raw_manifest["obs_id"],
        "obs_key": raw_manifest["obs_key"],
        "seg_uid": raw_manifest["seg_uid"],
        "bearing_deg": raw_manifest["bearing_deg"],
        "road_name": raw_manifest.get("road_name", ""),
        "lon": raw_manifest["lon"],
        "lat": raw_manifest["lat"],
        "observed_at": raw_manifest["observed_at"],
        "session_stamp": raw_manifest["session_stamp"],
        "fps": raw_manifest["fps"],
        "frame_count": raw_manifest["frame_count"],
        "frame_pad": raw_manifest.get("frame_pad", FRAME_PAD),
        "privacy_status": "VERIFIED",
        "masked": True,
        "masking_version": privacy_report["masking_version"],
        "verification_version": privacy_report["verification_version"],
        "privacy_verified_at": privacy_report["verified_at"],
        "privacy_verifier": privacy_report["verifier"],
        "privacy_report_sha256": privacy_digest,
        "raw_manifest_sha256": raw_manifest["raw_manifest_sha256"],
        "masked_manifest_sha256": masked_digest,
        "raw_delete_status": "DELETED",
        "raw_deleted_at": raw_deleted_at,
        "raw_deleted_count": raw_deleted_count,
        "raw_remaining_count": 0,
        "analysis": public_analysis_summary(analysis_report),
        "published_at": utc_now_iso(),
    }


def load_verification_receipt(
    s3: Any, *, masked_bucket: str, obs_id: str, stamp: str,
    frame_count: int, masked_digest: str,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], str] | None:
    """과거에 수락한 서명 보고서와 receipt 를 재검증한다.

    ★ 보고서 만료 뒤에도 READY 재조회·장애복구는 가능해야 하지만, 임의의
      만료 보고서를 새로 수락해서는 안 된다. 그래서 receipt 의 **수락 시각이
      서명된 유효기간 안에 있었는지**도 함께 확인한다. 이것이 없으면
      "옛날에 받았다" 는 주장만으로 아무 보고서나 통과한다.

    반환: (receipt, raw_context, 보고서, 보고서 지문) 또는 None
    """
    record = get_json_optional(s3, bucket=masked_bucket,
                               key=verification_key(obs_id, stamp))
    if not record:
        return None
    if record.get("schema_version") != "firelane.verification.v1":
        raise ValueError("기존 비공개 처리 기록의 schema_version이 유효하지 않다.")
    if record.get("obs_id") != obs_id or record.get("session_stamp") != stamp:
        raise ValueError("기존 비공개 처리 기록의 관측점 또는 세션이 다르다.")

    report = record.get("privacy_report")
    if not isinstance(report, dict):
        raise ValueError("기존 비공개 처리 기록에 privacy report가 없다.")
    report = validate_privacy_report(
        report, frame_count=frame_count, masked_manifest_sha256=masked_digest,
        obs_id=obs_id, session_stamp=stamp, require_fresh=False,
    )
    privacy_digest = report_sha256(report)
    if (
        record.get("masked_manifest_sha256") != masked_digest
        or record.get("privacy_report_sha256") != privacy_digest
        or record.get("raw_manifest_sha256") != report["raw_manifest_sha256"]
    ):
        raise ValueError("기존 비공개 처리 기록의 해시 연결이 유효하지 않다.")

    accepted_at = parse_utc_timestamp(record.get("recorded_at"),
                                      field_name="verification receipt의 recorded_at")
    issued_at = parse_utc_timestamp(report["issued_at"],
                                    field_name="privacy report의 issued_at")
    expires_at = parse_utc_timestamp(report["expires_at"],
                                     field_name="privacy report의 expires_at")
    if accepted_at < issued_at - timedelta(minutes=5) or accepted_at >= expires_at:
        raise ValueError("privacy report가 유효한 시점에 수락된 기록이 아니다.")

    context = record.get("raw_context")
    if not isinstance(context, dict) or any(n not in context for n in RAW_CONTEXT_FIELDS):
        raise ValueError("게시 복구에 필요한 RAW context가 유효하지 않다.")
    if (
        context["obs_id"] != obs_id
        or context["obs_key"] != obs_key(obs_id)
        or context["session_stamp"] != stamp
        or int(context["frame_count"]) != frame_count
        or context["raw_manifest_sha256"] != report["raw_manifest_sha256"]
    ):
        raise ValueError("기존 RAW context가 서명 보고서 또는 현재 세션과 다르다.")
    _log.debug("verification receipt 재검증 통과: %s/%s", obs_id, stamp)
    return record, context, report, privacy_digest
