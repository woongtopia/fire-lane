"""privacy report 의 서명·검증. **게시해도 되는가**를 판단하는 유일한 자리.

이 모듈에는 마스킹 모델이 없다. 외부 마스킹기와 **별도의** 2차 검증기가
만든 보고서를 받아, 그것이 지금 이 세션·이 프레임 묶음에 묶여 있는지만 본다.

── 보고서가 통과하려면 ─────────────────────────────────────────
    status = VERIFIED
    unmasked_faces · unmasked_plates 가 **정수 0**
    frame_count 가 실제 프레임 수와 같다
    masked_manifest_sha256 이 지금 묶음의 지문과 같다
    obs_id · session_stamp 가 지금 요청과 같다
    유효기간이 허용 범위 안이고 (최초 게시라면) 만료 전이다
    서명이 유효하다  (HMAC-SHA256 또는 AWS KMS RSASSA_PSS)

★ 사용자가 `masked=true` 라고 적는 것은 검증이 아니다. 서명이 그 경계다.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
from datetime import UTC, datetime, timedelta
from typing import Any

from api.obs import log
from api.obs.clock import parse_utc_timestamp

# ★ KMS Verify 의 MessageType="RAW" 상한이다. 넘으면 AWS 가 거절하는데,
#   그 거절이 "서명이 틀렸다" 와 구분되지 않으면 사람이 엉뚱한 데를 판다.
#   여기서 먼저 잡고 무엇이 문제인지 말해 준다.
KMS_RAW_MESSAGE_LIMIT = 4096

_REQUIRED_TEXT = (
    "masking_version", "verification_version", "verified_at", "verifier",
    "issued_at", "expires_at", "signature_algorithm", "signature",
)

_log = log.get_logger("privacy")


def report_sha256(report: dict[str, Any]) -> str:
    encoded = json.dumps(report, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def signing_payload(report: dict[str, Any]) -> bytes:
    """서명 대상 바이트. `signature` 만 뺀 나머지 전부다.

    ★ `signature_algorithm` 은 **포함한다.** 빼면 공격자가 알고리즘만
      바꿔치기해 약한 검증 경로로 유도할 수 있다.
    """
    payload = {name: value for name, value in report.items() if name != "signature"}
    return json.dumps(payload, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def require_zero_count(report: dict[str, Any], name: str) -> int:
    """미마스킹 잔존 수가 **정수 0** 인지 본다.

    ★ `report.get(name) != 0` 으로 쓰면 `False` 가 통과한다 —
      파이썬에서 `False == 0` 이다. 검증기가 정수 대신 불린을 내보내면
      "얼굴 0건" 이 아니라 "얼굴 검사 안 함" 이 게시로 이어진다.
    """
    value = report.get(name)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(
            f"privacy report의 {name}이 정수가 아니다: {value!r}. "
            "미마스킹 얼굴 또는 번호판이 남아 있어 게시할 수 없다."
        )
    if value != 0:
        raise ValueError("미마스킹 얼굴 또는 번호판이 남아 있어 게시할 수 없다.")
    return value


def _verify_signature(report: dict[str, Any], encoded: bytes) -> None:
    algorithm = report["signature_algorithm"]
    if algorithm == "HMAC-SHA256":
        secret = os.environ.get("FIRE_LANE_PRIVACY_REPORT_HMAC_KEY", "")
        if len(secret.encode("utf-8")) < 32:
            raise ValueError("HMAC 검증키가 없거나 32바이트보다 짧다.")
        expected = hmac.new(secret.encode("utf-8"), encoded, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, str(report["signature"])):
            raise ValueError("privacy report HMAC 서명이 유효하지 않다.")
        return

    if algorithm == "AWS-KMS-RSASSA_PSS_SHA_256":
        key_id = os.environ.get("FIRE_LANE_PRIVACY_KMS_KEY_ID")
        if not key_id:
            raise ValueError("FIRE_LANE_PRIVACY_KMS_KEY_ID가 필요하다.")
        if len(encoded) > KMS_RAW_MESSAGE_LIMIT:
            raise ValueError(
                f"privacy report가 KMS RAW 서명 상한을 넘는다: "
                f"{len(encoded)} > {KMS_RAW_MESSAGE_LIMIT}바이트.\n"
                "  보고서에서 불필요한 필드를 빼거나 MessageType=DIGEST 방식으로 바꿔라."
            )
        try:
            signature = base64.b64decode(str(report["signature"]), validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("privacy report KMS 서명이 base64가 아니다.") from exc
        import boto3

        verified = boto3.client("kms").verify(
            KeyId=key_id, Message=encoded, MessageType="RAW",
            Signature=signature, SigningAlgorithm="RSASSA_PSS_SHA_256",
        )
        if not verified.get("SignatureValid"):
            raise ValueError("privacy report KMS 서명이 유효하지 않다.")
        return

    raise ValueError(f"지원하지 않는 privacy report 서명 방식이다: {algorithm}")


def validate_privacy_report(
    report: dict[str, Any],
    *,
    frame_count: int,
    masked_manifest_sha256: str,
    obs_id: str,
    session_stamp: str,
    require_fresh: bool = True,
) -> dict[str, Any]:
    """게시 최소조건을 강제한다. 통과하면 보고서를 그대로 돌려준다.

    최초 게시에는 ``require_fresh=True``. 이미 유효한 시점에 수락해 비공개
    receipt 에 고정한 보고서를 재검증할 때만 False 를 쓴다. False 여도 서명 ·
    세션 결합 · 결과 · 유효기간 길이는 모두 검증한다.
    """
    if report.get("status") != "VERIFIED":
        raise ValueError("privacy report의 status가 VERIFIED가 아니다.")
    missing = [name for name in _REQUIRED_TEXT if not str(report.get(name, "")).strip()]
    if missing:
        raise ValueError(f"privacy report 필수값이 비었다: {', '.join(missing)}")

    require_zero_count(report, "unmasked_faces")
    require_zero_count(report, "unmasked_plates")

    if report.get("frame_count") != frame_count:
        raise ValueError(
            f"privacy report 프레임 수가 다르다: {report.get('frame_count')} != {frame_count}"
        )
    for name in ("raw_manifest_sha256", "masked_manifest_sha256"):
        value = report.get(name)
        if not isinstance(value, str) or len(value) != 64:
            raise ValueError(f"privacy report의 {name}이 유효하지 않다.")
    if report["masked_manifest_sha256"] != masked_manifest_sha256:
        raise ValueError("privacy report가 현재 마스킹 프레임 묶음과 연결되지 않는다.")
    if report.get("obs_id") != obs_id or report.get("session_stamp") != session_stamp:
        raise ValueError("privacy report의 관측점 또는 세션이 현재 요청과 다르다.")

    issued_at = parse_utc_timestamp(report["issued_at"],
                                    field_name="privacy report의 issued_at")
    expires_at = parse_utc_timestamp(report["expires_at"],
                                     field_name="privacy report의 expires_at")
    max_minutes = int(os.environ.get("FIRE_LANE_PRIVACY_REPORT_MAX_MINUTES", "60"))
    if expires_at <= issued_at or expires_at - issued_at > timedelta(minutes=max_minutes):
        raise ValueError("privacy report 유효기간이 허용 범위를 벗어났다.")
    if require_fresh:
        now = datetime.now(UTC)
        if issued_at > now + timedelta(minutes=5):
            raise ValueError("privacy report의 발급 시각이 미래다.")
        if expires_at <= now:
            raise ValueError("privacy report가 만료됐다.")

    _verify_signature(report, signing_payload(report))
    log.audit(
        "obs.privacy.accepted",
        obs_id=obs_id, session=session_stamp, frames=frame_count,
        masking_version=report["masking_version"],
        verification_version=report["verification_version"],
        verifier=report["verifier"],
        algorithm=report["signature_algorithm"],
        masked_digest=log.short(masked_manifest_sha256),
        fresh=require_fresh,
    )
    return report


def sign_privacy_report_hmac(report: dict[str, Any], *, secret: str) -> dict[str, Any]:
    """로컬 통합 테스트용 서명. 운영에서는 KMS Sign 역할을 분리한다."""
    if len(secret.encode("utf-8")) < 32:
        raise ValueError("HMAC 서명키는 32바이트 이상이어야 한다.")
    signed = {**report, "signature_algorithm": "HMAC-SHA256"}
    signed.pop("signature", None)
    encoded = signing_payload(signed)
    signed["signature"] = hmac.new(secret.encode("utf-8"), encoded,
                                   hashlib.sha256).hexdigest()
    return signed
