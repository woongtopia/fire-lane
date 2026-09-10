"""후처리 마스킹 S3 파이프라인 회귀 테스트.

실제 AWS 계정 대신 moto를 사용한다.

    uv run pytest tests/test_obs_s3.py -q
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

# ★ 모듈 최상단에서 걸러야 한다. fixture 안의 importorskip 은 **너무 늦다** —
#   아래 import 들이 collection 단계에서 먼저 터진다. boto3·fastapi 는
#   `[api]` extra 라 `uv sync` 만 돌린 기계(= tools/verify.sh 의 기본 경로)에는
#   없고, 그러면 GIS 담당 로컬에서만 빨간불이 뜬다. CI 는 --all-extras 라
#   통과한다 — 로컬만 깨지는 제일 나쁜 형태다.
pytest.importorskip("boto3", reason="uv sync --extra api 가 필요하다")
pytest.importorskip("fastapi", reason="uv sync --extra api 가 필요하다")
pytest.importorskip("moto", reason="moto[s3] 가 필요하다 (dev 의존성)")

# ★ sys.path 를 조작하지 않는다. pyproject 의 `pythonpath = ["tools", "src"]`
#   가 선언으로 처리한다. `test_layering.py::test_sys_path_해킹이_없다` 가
#   조작을 막는다 — 경로는 코드가 아니라 선언에 적는다.
from api import obsapi
from api.obs import (
    clock,
    frames,
    keys,
    lock_admin,
    locks,
    log,
    privacy,
    process,
)
from api.obs import raw_upload as raw
from api.obs.s3io import put_json as s3io_put_json

OBS_ID = "DM-194338-283699-6CJO#1"
OBS_KEY = "DM-194338-283699-6CJO_1"
OBSERVED_AT = "2026-09-01T14:00"          # CLI 입력. KST 분 단위
OBSERVED_AT_ISO = "2026-09-01T14:00:00+09:00"   # 저장 형식. 오프셋 필수
STAMP = "20260901T1400"
RAW_BUCKET = "test-firelane-raw"
MASKED_BUCKET = "test-firelane-masked"
HMAC_KEY = "test-only-privacy-report-key-32bytes-minimum"
ROW = {
    "obs_id": OBS_ID,
    "seg_uid": "DM-194338-283699-6CJO",
    "bearing_deg": "75.2",
    "road_name": "테스트로",
    "lon": "127.0",
    "lat": "37.5",
}


@pytest.fixture()
def s3_world(tmp_path, monkeypatch):
    pytest.importorskip("moto")
    from moto import mock_aws

    for key, value in {
        "AWS_ACCESS_KEY_ID": "testing",
        "AWS_SECRET_ACCESS_KEY": "testing",
        "AWS_DEFAULT_REGION": "ap-northeast-2",
        "FIRE_LANE_S3_RAW_BUCKET": RAW_BUCKET,
        "FIRE_LANE_S3_MASKED_BUCKET": MASKED_BUCKET,
        "FIRE_LANE_S3_SSE": "AES256",
        "FIRE_LANE_PRESIGN_TTL": "300",
        "FIRE_LANE_PRIVACY_REPORT_HMAC_KEY": HMAC_KEY,
    }.items():
        monkeypatch.setenv(key, value)

    with mock_aws():
        import boto3

        s3 = boto3.client("s3", region_name="ap-northeast-2")
        config = {"LocationConstraint": "ap-northeast-2"}
        s3.create_bucket(Bucket=RAW_BUCKET, CreateBucketConfiguration=config)
        s3.create_bucket(Bucket=MASKED_BUCKET, CreateBucketConfiguration=config)
        obsapi._s3.cache_clear()
        obsapi._SESS_CACHE.clear()
        obsapi._META_CACHE.clear()
        yield {"s3": s3, "tmp": tmp_path}
        obsapi._s3.cache_clear()
        obsapi._SESS_CACHE.clear()
        obsapi._META_CACHE.clear()


def make_frames(base: Path, count: int = 5, *, label: str = "raw") -> Path:
    directory = base / label
    directory.mkdir()
    for index in range(count):
        # 파이프라인 계약 검증에는 JPEG 디코더가 필요하지 않다.
        (directory / f"{index:04d}.jpg").write_bytes(
            b"fake-jpeg:" + label.encode() + b":" + str(index).encode()
        )
    return directory


def upload_raw_session(s3, directory: Path):
    entries = frames.inspect_frames(frames.collect_frames(directory))
    manifest = raw.build_raw_manifest(
        ROW,
        observed_at=OBSERVED_AT_ISO,
        stamp=STAMP,
        fps=30.0,
        frames=entries,
        source_name=directory.name,
        retention_hours=24,
    )
    replay = raw.upload_raw(
        s3,
        bucket=RAW_BUCKET,
        published_bucket=MASKED_BUCKET,
        obs_id=OBS_ID,
        stamp=STAMP,
        frames=entries,
        manifest=manifest,
    )
    assert replay is False
    return manifest


def verified_report(masked_dir: Path, raw_manifest: dict) -> dict:
    masked_frames = frames.inspect_frames(frames.collect_frames(masked_dir))
    now = datetime.now(UTC)
    unsigned = {
        "status": "VERIFIED",
        "frame_count": len(masked_frames),
        "masking_version": "mask-v1",
        "verification_version": "privacy-check-v1",
        "verified_at": "2026-09-01T05:10:00Z",
        "verifier": "test-server-verifier",
        "unmasked_faces": 0,
        "unmasked_plates": 0,
        "raw_manifest_sha256": raw_manifest["raw_manifest_sha256"],
        "masked_manifest_sha256": frames.manifest_sha256(masked_frames),
        "obs_id": OBS_ID,
        "session_stamp": STAMP,
        "issued_at": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "expires_at": (now + timedelta(minutes=10))
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z"),
        "reviewed_by": "tester",
        "evidence_id": "test-evidence",
    }
    return privacy.sign_privacy_report_hmac(unsigned, secret=HMAC_KEY)


def object_keys(s3, bucket: str, prefix: str = "") -> list[str]:
    result = s3.list_objects_v2(Bucket=bucket, Prefix=prefix)
    return [item["Key"] for item in result.get("Contents", [])]


def test_raw_upload_is_quarantined_and_not_listed(s3_world):
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"])
    upload_raw_session(s3, raw_dir)

    raw_keys = object_keys(s3, RAW_BUCKET)
    assert any(key.endswith("/raw/manifest.json") for key in raw_keys)
    assert not object_keys(s3, MASKED_BUCKET)

    client = TestClient(obsapi.app)
    response = client.get(f"/obs/{OBS_KEY}")
    assert response.status_code == 404


def test_process_success_deletes_raw_then_publishes_verified_only(s3_world):
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    result = process.finalize_session(
        s3,
        raw_bucket=RAW_BUCKET,
        masked_bucket=MASKED_BUCKET,
        obs_id=OBS_ID,
        stamp=STAMP,
        masked_dir=masked_dir,
        privacy_report=verified_report(masked_dir, raw_manifest),
        analysis_report={
            "run_id": "run-001",
            "model_version": "width-v1",
            "raw_url": "must-not-be-public",
        },
    )

    assert result["privacy_status"] == "VERIFIED"
    assert result["raw_delete_status"] == "DELETED"
    assert result["raw_remaining_count"] == 0
    assert object_keys(s3, RAW_BUCKET) == []

    final_keys = object_keys(s3, MASKED_BUCKET)
    assert f"obs/{OBS_KEY}/{STAMP}/published/meta.json" in final_keys
    assert f"obs/{OBS_KEY}/{STAMP}/process/verification.json" in final_keys
    assert f"obs/{OBS_KEY}/{STAMP}/process/raw-delete.json" in final_keys

    client = TestClient(obsapi.app)
    response = client.get(f"/obs/{OBS_KEY}")
    assert response.status_code == 200
    assert response.json()["meta"]["privacy_status"] == "VERIFIED"
    assert "raw_url" not in response.json()["meta"]["analysis"]

    frame = client.get(
        f"/obs/{OBS_KEY}/frames/0",
        params={"json": 1, "at": STAMP},
    )
    assert frame.status_code == 200
    assert "/masked/frames/0000.jpg" in frame.json()["url"]
    assert "/raw/" not in frame.json()["url"]
    assert frame.headers["cache-control"] == "no-store"


def test_privacy_verifier_is_fail_closed(s3_world):
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)
    report = verified_report(masked_dir, raw_manifest)
    report["status"] = "REJECTED"

    with pytest.raises(ValueError, match="VERIFIED"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=report,
        )

    tampered = verified_report(masked_dir, raw_manifest)
    tampered["verifier"] = "forged-verifier"
    with pytest.raises(ValueError, match="HMAC 서명"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=tampered,
        )

    expired_unsigned = {
        name: value
        for name, value in verified_report(masked_dir, raw_manifest).items()
        if name not in {"signature", "signature_algorithm"}
    }
    now = datetime.now(UTC)
    expired_unsigned["issued_at"] = (now - timedelta(minutes=20)).isoformat()
    expired_unsigned["expires_at"] = (now - timedelta(minutes=10)).isoformat()
    expired = privacy.sign_privacy_report_hmac(expired_unsigned, secret=HMAC_KEY)
    with pytest.raises(ValueError, match="만료"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=expired,
        )

    assert object_keys(s3, RAW_BUCKET)
    assert not any("/published/" in key for key in object_keys(s3, MASKED_BUCKET))
    assert TestClient(obsapi.app).get(f"/obs/{OBS_KEY}").status_code == 404


def test_delete_failure_prevents_publication(s3_world, monkeypatch):
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    def fail_delete(*args, **kwargs):
        raise RuntimeError("injected delete failure")

    monkeypatch.setattr(process, "delete_raw_prefix", fail_delete)
    with pytest.raises(RuntimeError, match="delete failure"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=verified_report(masked_dir, raw_manifest),
        )

    assert object_keys(s3, RAW_BUCKET)
    assert not any("/published/" in key for key in object_keys(s3, MASKED_BUCKET))
    assert TestClient(obsapi.app).get(f"/obs/{OBS_KEY}").status_code == 404


def test_masked_frame_count_mismatch_keeps_raw_private(s3_world):
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], count=5, label="raw")
    masked_dir = make_frames(s3_world["tmp"], count=4, label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    with pytest.raises(ValueError, match="프레임 수"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=verified_report(masked_dir, raw_manifest),
        )

    assert object_keys(s3, RAW_BUCKET)
    assert not object_keys(s3, MASKED_BUCKET)


def test_delete_paginates_over_one_thousand_objects(s3_world):
    s3 = s3_world["s3"]
    prefix = keys.raw_prefix(OBS_ID, STAMP)
    marker = f"{prefix}manifest.json"
    for index in range(1001):
        s3.put_object(Bucket=RAW_BUCKET, Key=f"{prefix}frames/{index:04d}.jpg", Body=b"x")
    s3.put_object(Bucket=RAW_BUCKET, Key=marker, Body=b"{}")

    deleted = process.delete_raw_prefix(
        s3,
        bucket=RAW_BUCKET,
        prefix=prefix,
        marker_key=marker,
    )
    assert deleted == 1002
    assert object_keys(s3, RAW_BUCKET, prefix) == []


def test_processing_is_idempotent_after_raw_deletion(s3_world, monkeypatch):
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    args = {
        "s3": s3,
        "raw_bucket": RAW_BUCKET,
        "masked_bucket": MASKED_BUCKET,
        "obs_id": OBS_ID,
        "stamp": STAMP,
        "masked_dir": masked_dir,
        "privacy_report": verified_report(masked_dir, raw_manifest),
    }
    first = process.finalize_session(**args)

    class FutureDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            future = datetime.now(UTC) + timedelta(hours=2)
            return future if tz else future.replace(tzinfo=None)

    # 최초에 유효하게 수락한 보고서는 나중에 만료돼도 저장된 receipt로 재검증한다.
    monkeypatch.setattr(privacy, "datetime", FutureDateTime)
    second = process.finalize_session(**args)

    assert first["idempotent_replay"] is False
    assert second["idempotent_replay"] is True
    assert object_keys(s3, RAW_BUCKET) == []
    raw_frames = frames.inspect_frames(frames.collect_frames(raw_dir))
    with pytest.raises(ValueError, match="게시 완료"):
        raw.upload_raw(
            s3,
            bucket=RAW_BUCKET,
            published_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
        stamp=STAMP,
            frames=raw_frames,
            manifest=raw_manifest,
        )


def test_ready_write_failure_recovers_after_confirming_raw_absent(s3_world, monkeypatch):
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)
    report = verified_report(masked_dir, raw_manifest)
    real_put_ready = process.put_json_if_absent

    def fail_ready(*args, **kwargs):
        if kwargs.get("key", "").endswith("/published/meta.json"):
            raise RuntimeError("injected READY failure")
        return real_put_ready(*args, **kwargs)

    monkeypatch.setattr(process, "put_json_if_absent", fail_ready)
    with pytest.raises(RuntimeError, match="READY failure"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=report,
        )
    assert object_keys(s3, RAW_BUCKET) == []
    assert not any("/published/" in key for key in object_keys(s3, MASKED_BUCKET))

    raw_frames = frames.inspect_frames(frames.collect_frames(raw_dir))
    with pytest.raises(ValueError, match="복구 대기"):
        raw.upload_raw(
            s3,
            bucket=RAW_BUCKET,
            published_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
        stamp=STAMP,
            frames=raw_frames,
            manifest=raw_manifest,
        )

    monkeypatch.setattr(process, "put_json_if_absent", real_put_ready)

    class FutureDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            future = datetime.now(UTC) + timedelta(hours=2)
            return future if tz else future.replace(tzinfo=None)

    # READY 장애복구도 호출자가 가져온 만료 보고서가 아니라 당시 receipt를 신뢰한다.
    monkeypatch.setattr(privacy, "datetime", FutureDateTime)
    recovered = process.finalize_session(
        s3,
        raw_bucket=RAW_BUCKET,
        masked_bucket=MASKED_BUCKET,
        obs_id=OBS_ID,
        stamp=STAMP,
        masked_dir=masked_dir,
        privacy_report=report,
    )
    assert recovered["recovered_after_raw_delete"] is True
    assert recovered["privacy_status"] == "VERIFIED"


def test_api_rejects_incomplete_or_raw_remaining_ready(s3_world):
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    forged = {
        "schema_version": "firelane.published-meta.v1",
        "privacy_status": "VERIFIED",
        "masked": True,
        "frame_count": 1,
        "frame_pad": 4,
        "raw_delete_status": "PENDING",
        "raw_remaining_count": 1,
        "raw_manifest_sha256": "a" * 64,
        "masked_manifest_sha256": "b" * 64,
        "privacy_report_sha256": "c" * 64,
    }
    s3.put_object(
        Bucket=MASKED_BUCKET,
        Key=f"obs/{OBS_KEY}/{STAMP}/published/meta.json",
        Body=json.dumps(forged).encode(),
        ContentType="application/json",
    )

    obsapi._SESS_CACHE.clear()
    obsapi._META_CACHE.clear()
    client = TestClient(obsapi.app)
    assert client.get(f"/obs/{OBS_KEY}").status_code == 404
    assert client.get(f"/obs/{OBS_KEY}/frames/0", params={"at": STAMP}).status_code == 404


def test_raw_upload_replay_and_conflict_detection(s3_world):
    s3 = s3_world["s3"]
    original_dir = make_frames(s3_world["tmp"], label="raw")
    manifest = upload_raw_session(s3, original_dir)
    entries = frames.inspect_frames(frames.collect_frames(original_dir))

    assert raw.upload_raw(
        s3,
        bucket=RAW_BUCKET,
        published_bucket=MASKED_BUCKET,
        obs_id=OBS_ID,
        stamp=STAMP,
        frames=entries,
        manifest=manifest,
    ) is True

    changed_dir = make_frames(s3_world["tmp"], label="changed")
    changed_frames = frames.inspect_frames(frames.collect_frames(changed_dir))
    changed_manifest = raw.build_raw_manifest(
        ROW,
        observed_at=OBSERVED_AT_ISO,
        stamp=STAMP,
        fps=30.0,
        frames=changed_frames,
        source_name=changed_dir.name,
        retention_hours=24,
    )
    with pytest.raises(ValueError, match="다른 원본"):
        raw.upload_raw(
            s3,
            bucket=RAW_BUCKET,
            published_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
        stamp=STAMP,
            frames=changed_frames,
            manifest=changed_manifest,
        )


def test_raw_upload_requires_published_bucket_for_shared_lock(s3_world):
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    entries = frames.inspect_frames(frames.collect_frames(raw_dir))
    manifest = raw.build_raw_manifest(
        ROW,
        observed_at=OBSERVED_AT_ISO,
        stamp=STAMP,
        fps=30.0,
        frames=entries,
        source_name=raw_dir.name,
        retention_hours=24,
    )
    with pytest.raises(ValueError, match="published_bucket"):
        raw.upload_raw(
            s3,
            bucket=RAW_BUCKET,
            published_bucket=None,  # type: ignore[arg-type]
            obs_id=OBS_ID,
        stamp=STAMP,
            frames=entries,
            manifest=manifest,
        )


def test_expired_lock_admin_is_owner_checked_and_audited(s3_world, monkeypatch):
    from botocore.exceptions import ClientError

    s3 = s3_world["s3"]
    key = keys.session_lock_key(OBS_ID, STAMP)
    owner = "stale-owner-for-test"
    now = datetime.now(UTC)
    s3io_put_json(
        s3,
        bucket=MASKED_BUCKET,
        key=key,
        value={
            "owner": owner,
            "purpose": "FINALIZE",
            "acquired_at": (now - timedelta(minutes=30)).isoformat(),
            "expires_at": (now - timedelta(minutes=15)).isoformat(),
        },
    )
    with pytest.raises(ValueError, match="owner"):
        lock_admin.clear_expired_lock(
            s3,
            bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            expected_owner="wrong-owner",
            confirmed=True,
        )

    real_delete = s3.delete_object

    def conditional_delete(**kwargs):
        if kwargs.get("Key") == key:
            assert kwargs.get("IfMatch"), "잠금 삭제에는 ETag 조건이 필요하다."
        return real_delete(**kwargs)

    monkeypatch.setattr(s3, "delete_object", conditional_delete)
    result = lock_admin.clear_expired_lock(
        s3,
        bucket=MASKED_BUCKET,
        obs_id=OBS_ID,
        stamp=STAMP,
        expected_owner=owner,
        confirmed=True,
    )
    assert result["reason"] == "OPERATOR_CONFIRMED_EXPIRED_LOCK"
    assert result["status"] == "COMPLETED"
    assert result["intent_audit_key"] in object_keys(s3, MASKED_BUCKET)
    assert result["completion_audit_key"] in object_keys(s3, MASKED_BUCKET)
    with pytest.raises(ClientError):
        s3.get_object(Bucket=MASKED_BUCKET, Key=key)


def test_collect_frames_numeric_order_and_gap_rejection(tmp_path):
    ordered = tmp_path / "ordered"
    ordered.mkdir()
    for number in range(1, 11):
        (ordered / f"{number}.jpg").write_bytes(b"x")
    assert [path.name for path in frames.collect_frames(ordered)] == [
        f"{number}.jpg" for number in range(1, 11)
    ]

    gap = tmp_path / "gap"
    gap.mkdir()
    (gap / "0000.jpg").write_bytes(b"x")
    (gap / "0002.jpg").write_bytes(b"x")
    with pytest.raises(ValueError, match="연속"):
        frames.collect_frames(gap)


# ── 강제자. 고친 결함이 되돌아오는 것을 여기서 막는다 ──────────────


def test_observed_at_carries_timezone_end_to_end(s3_world):
    """① 촬영 시각은 적재부터 공개까지 오프셋을 달고 다녀야 한다.

    ★ `contracts/vision.py::VisionResult._tz_aware` 가 시간대 없는 시각을
      거부한다 — MASTER §19 의 하드 강제 4개 중 하나다. 오프셋을 잃으면
      관측 신선도가 9시간 어긋난 채 조용히 들어간다.
    """
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    assert raw_manifest["observed_at"] == OBSERVED_AT_ISO
    assert datetime.fromisoformat(raw_manifest["observed_at"]).tzinfo is not None

    published = process.finalize_session(
        s3,
        raw_bucket=RAW_BUCKET,
        masked_bucket=MASKED_BUCKET,
        obs_id=OBS_ID,
        stamp=STAMP,
        masked_dir=masked_dir,
        privacy_report=verified_report(masked_dir, raw_manifest),
    )
    assert datetime.fromisoformat(published["observed_at"]).tzinfo is not None

    meta = TestClient(obsapi.app).get(f"/obs/{OBS_KEY}").json()["meta"]
    assert datetime.fromisoformat(meta["observed_at"]).tzinfo is not None

    # CLI 입력은 KST 분 단위이고, 저장 형식으로 바뀌어 나간다.
    parsed, stamp = clock.parse_observed_at(OBSERVED_AT)
    assert parsed.tzinfo is not None
    assert stamp == STAMP
    assert clock.observed_at_iso(parsed) == OBSERVED_AT_ISO


def test_naive_observed_at_is_refused_at_every_gate(s3_world):
    """① 세 문 전부 막는다 — 적재 · 반입 · 공개."""
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    entries = frames.inspect_frames(frames.collect_frames(make_frames(s3_world["tmp"])))

    # 적재 문
    with pytest.raises(ValueError, match="시간대가 없다"):
        raw.build_raw_manifest(
            ROW,
            observed_at=OBSERVED_AT,          # 오프셋 없음
            stamp=STAMP,
            fps=30.0,
            frames=entries,
            source_name="naive",
            retention_hours=24,
        )

    # 반입 문 — 옛 방식으로 적재된 세션을 흉내낸다
    legacy = raw.build_raw_manifest(
        ROW,
        observed_at=OBSERVED_AT_ISO,
        stamp=STAMP,
        fps=30.0,
        frames=entries,
        source_name="legacy",
        retention_hours=24,
    )
    legacy["observed_at"] = OBSERVED_AT
    legacy["raw_manifest_sha256"] = frames.digest_of(
        {k: v for k, v in legacy.items()
         if k not in {"raw_manifest_sha256", "uploaded_at", "retention_until"}}
    )
    s3io_put_json(
        s3, bucket=RAW_BUCKET, key=keys.raw_manifest_key(OBS_ID, STAMP),
        value=legacy, raw=True,
    )
    with pytest.raises(ValueError, match="시간대가 없다"):
        process.load_raw_manifest(s3, bucket=RAW_BUCKET, obs_id=OBS_ID, stamp=STAMP)

    # 공개 문
    forged = {
        "schema_version": "firelane.published-meta.v1",
        "privacy_status": "VERIFIED",
        "masked": True,
        "frame_count": 1,
        "frame_pad": 4,
        "raw_delete_status": "DELETED",
        "raw_remaining_count": 0,
        "raw_deleted_at": "2026-09-01T05:20:00Z",
        "raw_manifest_sha256": "a" * 64,
        "masked_manifest_sha256": "b" * 64,
        "privacy_report_sha256": "c" * 64,
        "observed_at": OBSERVED_AT,           # 오프셋 없음
    }
    s3.put_object(
        Bucket=MASKED_BUCKET,
        Key=f"obs/{OBS_KEY}/{STAMP}/published/meta.json",
        Body=json.dumps(forged).encode(),
        ContentType="application/json",
    )
    obsapi._SESS_CACHE.clear()
    obsapi._META_CACHE.clear()
    assert TestClient(obsapi.app).get(f"/obs/{OBS_KEY}").status_code == 404


def test_boolean_unmasked_count_is_not_zero(s3_world):
    """③ `False == 0` 이라 불린이 정수 0 으로 통과하던 자리."""
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    unsigned = {
        name: value
        for name, value in verified_report(masked_dir, raw_manifest).items()
        if name not in {"signature", "signature_algorithm"}
    }
    unsigned["unmasked_faces"] = False        # 검증기가 불린을 내보낸 경우
    bogus = privacy.sign_privacy_report_hmac(unsigned, secret=HMAC_KEY)

    with pytest.raises(ValueError, match="정수가 아니다"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=bogus,
        )
    assert object_keys(s3, RAW_BUCKET)
    assert not any("/published/" in key for key in object_keys(s3, MASKED_BUCKET))


def test_lock_release_failure_does_not_mask_the_real_error(s3_world, monkeypatch):
    """② 해제 실패가 본문 실패를 **대체하면 안 된다**."""
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    def fail_delete(*args, **kwargs):
        raise RuntimeError("injected delete failure")

    def fail_release(*args, **kwargs):
        raise RuntimeError("injected release failure")

    monkeypatch.setattr(process, "delete_raw_prefix", fail_delete)
    monkeypatch.setattr(locks, "release_session_lock", fail_release)

    # 원인은 삭제 실패다. 잠금 해제 실패가 그것을 덮으면 안 된다.
    with pytest.raises(RuntimeError, match="delete failure"):
        process.finalize_session(
            s3,
            raw_bucket=RAW_BUCKET,
            masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID,
            stamp=STAMP,
            masked_dir=masked_dir,
            privacy_report=verified_report(masked_dir, raw_manifest),
        )
    assert object_keys(s3, RAW_BUCKET)
    assert not any("/published/" in key for key in object_keys(s3, MASKED_BUCKET))


def test_api_package_does_not_import_firelane():
    """★ 파트 간 접점은 `src/contracts/` 하나뿐이다(MASTER §19 · CODEOWNERS §4).

    `src/api/` 가 `src/firelane/` 을 직접 import 하면 인프라가 GIS 내부에
    묶인다. 오창준님 이탈(2026-09-07) 뒤에 그 결합이 남으면 인프라 쪽
    변경이 GIS 파이프라인을 건드리게 된다.
    """
    root = Path(__file__).resolve().parent.parent / "src" / "api"
    hits = []
    for path in sorted(root.rglob("*.py")):
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if "import firelane" in code or "from firelane" in code:
                hits.append(f"{path.relative_to(root.parent.parent)}:{number}")
    assert not hits, (
        "src/api/ 가 src/firelane/ 을 import 한다:\n  " + "\n  ".join(hits) +
        "\n  경계는 src/contracts/ 다."
    )


# ── 유지보수 강제자 ①. 로깅 ────────────────────────────────────


def test_privacy_critical_events_are_audited(s3_world, caplog):
    """★ 개인정보 파기와 게시는 **반드시 로그에 남는다.**

    S3 의 `raw-delete.json` 은 성공 경로에만 쓰인다. 실패·부분 진행의 유일한
    흔적은 로그이고, 파기 시각과 건수는 나중에 증명해야 하는 값이다.
    """
    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)

    with caplog.at_level(logging.INFO, logger=log.AUDIT_LOGGER):
        process.finalize_session(
            s3, raw_bucket=RAW_BUCKET, masked_bucket=MASKED_BUCKET,
            obs_id=OBS_ID, stamp=STAMP, masked_dir=masked_dir,
            privacy_report=verified_report(masked_dir, raw_manifest),
        )
    events = [record.getMessage() for record in caplog.records]
    for name in ("obs.privacy.accepted", "obs.masked.uploaded",
                 "obs.raw.deleted", "obs.ready.published"):
        assert any(line.startswith(name) for line in events), (
            f"{name} 감사 로그가 없다. 남은 것: {events}"
        )
    deleted = next(line for line in events if line.startswith("obs.raw.deleted"))
    assert "remaining=0" in deleted and "deleted=6" in deleted, deleted


def test_audit_never_leaks_secrets(caplog):
    """★ 로그가 유출 경로가 되면 안 된다. 이름으로 가린다."""
    with caplog.at_level(logging.INFO, logger=log.AUDIT_LOGGER):
        log.audit(
            "obs.test",
            signature="deadbeef" * 8,
            hmac_key="super-secret",
            presigned_url="https://s3/...?X-Amz-Signature=abc",
            frames=5,
        )
    line = caplog.records[0].getMessage()
    assert "deadbeef" not in line and "super-secret" not in line
    assert "X-Amz-Signature" not in line
    assert "frames=5" in line
    assert line.count("<redacted>") == 3


def test_step_logs_failure_not_only_success(caplog):
    """★ 성공만 로그하면 '어디까지 갔다가 죽었나' 를 못 되짚는다."""
    logger = log.get_logger("test")
    with caplog.at_level(logging.DEBUG, logger=logger.name), \
            pytest.raises(RuntimeError, match="터졌다"):
        with log.step(logger, "무언가", session=STAMP):
            raise RuntimeError("터졌다")
    assert any("무언가 실패" in record.getMessage() for record in caplog.records)


def test_library_modules_do_not_print(s3_world):
    """★ 라이브러리가 출력 채널을 정하지 않는다. 진입점의 책임이다.

    `print()` 가 남아 있으면 uvicorn·Lambda 에서 stdout 으로 새고, 로그
    수집기가 그것을 구조화된 이벤트로 못 읽는다. CLI(`_run`)와 잠금 해제
    경고(운영자가 즉시 봐야 한다)만 예외다.
    """
    root = Path(__file__).resolve().parent.parent / "src" / "api"
    # ★ CLI 진입점만 예외다. `mvp_demo.py` 는 로컬 MVP 진입점이고
    #   판정·경로 결과 표를 사람이 읽으라고 stdout 에 찍는다.
    allowed = {"raw_upload.py", "lock_admin.py", "report_sign.py", "locks.py",
               "mvp_demo.py"}
    hits = []
    for path in sorted(root.rglob("*.py")):
        if path.name in allowed:
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if line.split("#", 1)[0].strip().startswith("print("):
                hits.append(f"{path.relative_to(root.parent.parent)}:{number}")
    assert not hits, "라이브러리 코드에 print 가 남아 있다:\n  " + "\n  ".join(hits)


# ── 유지보수 강제자 ②. 단일 책임 ───────────────────────────────


def test_s3_key_layout_has_exactly_one_source():
    """★ S3 키를 조립하는 곳은 `keys.py` 하나다.

    종전에는 넷이었고 `raw_manifest_key` 가 두 번 정의돼 있었다. 배치를
    한 번이라도 바꾸면 넷 중 하나는 반드시 빠진다(MASTER §18-3).
    """
    root = Path(__file__).resolve().parent.parent / "src" / "api"
    hits = []
    for path in sorted(root.rglob("*.py")):
        if path.name == "keys.py":
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if 'f"obs/' in code or "'obs/" in code.replace('"obs/', ""):
                hits.append(f"{path.relative_to(root.parent.parent)}:{number}")
    assert not hits, (
        "keys.py 밖에서 S3 키를 조립한다:\n  " + "\n  ".join(hits) +
        "\n  keys.py 에 함수를 추가하고 그것을 불러라."
    )


def test_modules_stay_small_enough_to_read():
    """★ 한 모듈이 한 가지를 하면 자연히 짧아진다.

    종전 `common.py` 는 564줄로 시각·프레임IO·ffmpeg·대장·서명검증·S3·잠금
    일곱을 했다. 줄 수는 목적이 아니라 **책임이 섞였다는 신호**다.
    상한을 넘으면 쪼갤 곳을 찾으라는 뜻이지, 주석을 지우라는 뜻이 아니다.
    """
    root = Path(__file__).resolve().parent.parent / "src" / "api"
    limit = 400
    too_long = {
        str(path.relative_to(root.parent.parent)): len(
            path.read_text(encoding="utf-8").splitlines())
        for path in sorted(root.rglob("*.py"))
        if len(path.read_text(encoding="utf-8").splitlines()) > limit
    }
    assert not too_long, f"{limit}줄을 넘는 모듈: {too_long}"


def test_finalize_steps_are_named_functions():
    """★ 게시 순서가 주석이 아니라 호출 그래프로 남아야 한다.

    종전 `_finalize_session_locked` 는 167줄 한 덩어리였고, 순서를 지키라는
    것이 주석으로만 적혀 있었다. 단계가 함수면 순서를 어기는 것이 눈에 띈다.
    """
    import inspect

    source = inspect.getsource(process._finalize_session_locked)
    for step in ("_replay_if_published", "_accept_or_reuse", "delete_raw_prefix",
                 "_write_delete_audit", "_write_ready"):
        assert step in source, f"게시 단계 {step} 가 오케스트레이션에서 사라졌다."
    assert len(source.splitlines()) < 60, "오케스트레이션이 다시 길어졌다. 단계로 빼라."


def test_no_module_imports_a_deleted_common():
    """★ `common.py` 는 지웠다. 재수출 shim 을 만들면 정본이 다시 둘이 된다."""
    root = Path(__file__).resolve().parent.parent / "src" / "api"
    assert not (root / "obs" / "common.py").exists()
    hits = [
        str(path.relative_to(root.parent.parent))
        for path in sorted(root.rglob("*.py"))
        if "obs.common" in path.read_text(encoding="utf-8")
    ]
    assert not hits, f"지운 common 을 아직 import 한다: {hits}"


def test_log_messages_survive_cp949_console():
    """★ 로그가 프로그램을 죽이면 안 된다. 팀 기계가 Windows(cp949) 다.

    실제로 겪었다 — `log.step` 실패 로그의 em dash(U+2014)가 cp949 에 없어서
    RAW 파기 실패를 **보고하려다** 프로세스가 죽었다. 로그는 마지막까지
    살아남아야 하는 코드다.

    한글·`★`·`·`·`…`·`→`는 cp949 에 있다. `—`와 이모지는 없다.
    """
    import re as _re

    root = Path(__file__).resolve().parent.parent / "src" / "api"
    call = _re.compile(r"(?:_log|logger)\.(?:debug|info|warning|error)\(|log\.step\(")
    bad = []
    for path in sorted(root.rglob("*.py")):
        lines = path.read_text(encoding="utf-8").splitlines()
        for number, line in enumerate(lines, 1):
            if not call.search(line):
                continue
            # 호출 한 줄 + 이어지는 인자 줄까지 본다
            for offset in range(0, 4):
                if number - 1 + offset >= len(lines):
                    break
                text = lines[number - 1 + offset]
                try:
                    text.encode("cp949")
                except UnicodeEncodeError as exc:
                    bad.append(
                        f"{path.relative_to(root.parent.parent)}:{number + offset} "
                        f"{text[exc.start:exc.end]!r}"
                    )
    assert not bad, (
        "cp949 콘솔에서 터지는 로그 문자열:\n  " + "\n  ".join(sorted(set(bad))) +
        "\n  '—' 대신 '|' 나 '-' 를 쓴다."
    )


def test_ready_cache_expires_and_is_bounded(s3_world, monkeypatch):
    """★ 게시 취소가 **언젠가는** 반영돼야 하고, 캐시가 무한히 크면 안 된다.

    종전에는 TTL 도 상한도 없어서 한 번 조회한 세션은 `published/meta.json`
    을 지워도 영원히 VERIFIED 였다. 개인정보 항목을 내리라는 요청에 응할 수
    없다는 뜻이다.

    ★ 즉시 반영은 아니다. `_META_TTL` 만큼은 낡은 값을 낸다 — 그 창을
      0 으로 만들려면 캐시를 없애거나 명시적 무효화가 필요하다. 지금은
      **경계가 정해져 있다는 것**이 보장이다.
    """
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    raw_dir = make_frames(s3_world["tmp"], label="raw")
    masked_dir = make_frames(s3_world["tmp"], label="masked")
    raw_manifest = upload_raw_session(s3, raw_dir)
    process.finalize_session(
        s3, raw_bucket=RAW_BUCKET, masked_bucket=MASKED_BUCKET, obs_id=OBS_ID,
        stamp=STAMP, masked_dir=masked_dir,
        privacy_report=verified_report(masked_dir, raw_manifest),
    )
    client = TestClient(obsapi.app)
    assert client.get(f"/obs/{OBS_KEY}").status_code == 200

    s3.delete_object(Bucket=MASKED_BUCKET,
                     Key=f"obs/{OBS_KEY}/{STAMP}/published/meta.json")
    # TTL 안에서는 아직 낡은 값이다. 그것이 정해진 경계다.
    assert client.get(f"/obs/{OBS_KEY}?at={STAMP}").status_code == 200

    real_monotonic = obsapi.time.monotonic
    monkeypatch.setattr(
        obsapi.time, "monotonic",
        lambda: real_monotonic() + obsapi._META_TTL + obsapi._SESS_TTL + 1,
    )
    assert client.get(f"/obs/{OBS_KEY}?at={STAMP}").status_code == 404


def test_caches_do_not_grow_without_bound(s3_world):
    """★ 인증이 없는 지금 API 에서 임의 obs_id 요청으로 메모리가 늘면 안 된다."""
    from fastapi.testclient import TestClient

    client = TestClient(obsapi.app)
    for index in range(obsapi._CACHE_MAX + 40):
        client.get(f"/obs/absent-{index}")
    assert len(obsapi._SESS_CACHE) <= obsapi._CACHE_MAX
    assert len(obsapi._META_CACHE) <= obsapi._CACHE_MAX


def test_published_meta_rejects_boolean_counts(s3_world):
    """★ `False == 0` · `isinstance(True, int)` 로 통과하던 자리."""
    from fastapi.testclient import TestClient

    s3 = s3_world["s3"]
    base = {
        "schema_version": "firelane.published-meta.v1", "privacy_status": "VERIFIED",
        "masked": True, "frame_count": 1, "frame_pad": 4,
        "raw_delete_status": "DELETED", "raw_remaining_count": 0,
        "raw_deleted_at": "2026-09-01T05:20:00Z", "observed_at": OBSERVED_AT_ISO,
        "raw_manifest_sha256": "a" * 64, "masked_manifest_sha256": "b" * 64,
        "privacy_report_sha256": "c" * 64,
    }
    obsapi._validate_published_meta(base)          # 정상값은 통과한다

    for field, value in (("raw_remaining_count", False), ("frame_count", True),
                         ("frame_pad", True)):
        with pytest.raises(ValueError):
            obsapi._validate_published_meta({**base, field: value})

    s3.put_object(Bucket=MASKED_BUCKET,
                  Key=f"obs/{OBS_KEY}/{STAMP}/published/meta.json",
                  Body=json.dumps({**base, "raw_remaining_count": False}).encode(),
                  ContentType="application/json")
    obsapi._SESS_CACHE.clear()
    obsapi._META_CACHE.clear()
    assert TestClient(obsapi.app).get(f"/obs/{OBS_KEY}").status_code == 404


def test_iam_policy_covers_every_s3_call():
    """★ 문서가 아니라 파일이 IAM 의 정본이고, 코드와 대조된다.

    종전에는 README 산문만 있었고 실제 호출과 어긋나 있었다 — 조회 API 가
    `list_objects_v2` 를 부르는데 문서에는 `GetObject` 만 적혀 있어서,
    그대로 권한을 주면 `GET /obs/{obs_id}` 가 AccessDenied 로 죽는다.
    **설명은 검증되지 않는다. 파일은 된다.**
    """
    import re as _re

    root = Path(__file__).resolve().parent.parent
    policy = json.loads((root / "infra" / "iam-policies.json").read_text(encoding="utf-8"))
    granted = {
        action
        for role, spec in policy.items()
        if isinstance(spec, dict) and "Statement" in spec
        for statement in spec["Statement"]
        for action in (statement["Action"] if isinstance(statement["Action"], list)
                       else [statement["Action"]])
    }

    # boto3 호출 이름 → 필요한 IAM Action
    NEEDS = {
        "get_object": "s3:GetObject",
        "put_object": "s3:PutObject",
        "upload_file": "s3:PutObject",
        "download_file": "s3:GetObject",
        "delete_object": "s3:DeleteObject",
        "delete_objects": "s3:DeleteObject",
        "list_objects_v2": "s3:ListBucket",
        "list_object_versions": "s3:ListBucketVersions",
        "get_bucket_versioning": "s3:GetBucketVersioning",
        "generate_presigned_url": "s3:GetObject",
    }
    # ★ get_paginator("x") 는 x 를 부르는 것이다. 래퍼 이름을 세지 않는다.
    call = _re.compile(r"get_paginator\(\"(\w+)\"\)|(?:s3|_s3\(\))\.(\w+)\(")
    used: set[str] = set()
    for path in sorted((root / "src" / "api").rglob("*.py")):
        for paginated, name in call.findall(path.read_text(encoding="utf-8")):
            found = paginated or name
            if found != "get_paginator":
                used.add(found)

    missing = sorted(
        f"{name} -> {NEEDS[name]}"
        for name in used if name in NEEDS and NEEDS[name] not in granted
    )
    assert not missing, (
        "코드가 부르는데 infra/iam-policies.json 이 허용하지 않는다:\n  "
        + "\n  ".join(missing)
    )
    unknown = sorted(name for name in used if name not in NEEDS)
    assert not unknown, (
        f"처음 보는 S3 호출이다. NEEDS 표와 IAM 정책에 함께 등재하라: {unknown}"
    )
