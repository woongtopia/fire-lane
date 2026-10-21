"""S3 설정 파일과 공통 저장 서비스 연결을 합성 값으로 검사한다. AWS/DB에는 접속하지 않는다."""
from __future__ import annotations

import json
import traceback
from datetime import UTC, datetime, timedelta

import pytest

from firelane_api import storage_config
from firelane_api.auth import Principal, RequestContext
from firelane_api.errors import ApiError
from firelane_api.storage import ObjectStorage


@pytest.fixture
def settings():
    # 크기와 제한시간은 이 시험의 조건이며 운영 기본값이 아니다.
    return {
        "profile_name": "synthetic-profile", "expected_account_id": "123456789012",
        "region": "ap-northeast-2", "bucket": "firelane-synthetic-test",
        "connect_timeout_s": 2, "read_timeout_s": 3.5, "total_attempts": 2,
        "max_bytes": {"photo": 100, "manifest": 2},
    }


@pytest.fixture(autouse=True)
def no_aws(monkeypatch):
    monkeypatch.setattr(
        storage_config, "s3_client_from_environment",
        lambda **_: pytest.fail("검증되지 않은 설정으로 AWS 클라이언트 생성"),
    )


def no_db():
    pytest.fail("설정 검사에서 실제 DB 연결")


def operator_context():
    return RequestContext(Principal(
        actor_id="synthetic-operator", role="operator", datasets=frozenset({"real"}),
        expires_at=datetime.now(UTC) + timedelta(hours=1), token_id="synthetic-token",
    ), "real")


def write_settings(tmp_path, value):
    path = tmp_path / "storage.json"
    path.write_text(json.dumps(value), encoding="utf-8")
    return path


@pytest.mark.parametrize("profile_name", ["synthetic-profile", None])
def test_settings_connect_existing_storage_with_explicit_target_and_limits(
    settings, tmp_path, monkeypatch, profile_name,
):
    settings["profile_name"] = profile_name
    client_options = []
    object_requests = []

    class Client:
        def head_object(self, **options):
            object_requests.append(options)
            return {"ContentLength": 2, "ContentType": "application/json"}

    def client_factory(**options):
        client_options.append(options)
        return Client()

    monkeypatch.setattr(storage_config, "s3_client_from_environment", client_factory)
    storage = storage_config.load_object_storage(write_settings(tmp_path, settings), no_db)

    assert isinstance(storage, ObjectStorage)
    assert storage._connection_factory is no_db
    assert storage._max_bytes == settings["max_bytes"]
    assert client_options == [{
        key: value for key, value in settings.items() if key not in {"bucket", "max_bytes"}
    }]
    key = "real/manifest/" + "a" * 32
    storage.store.stat(key)
    assert object_requests == [{
        "Bucket": settings["bucket"], "Key": key, "ExpectedBucketOwner": "123456789012",
        "ChecksumMode": "ENABLED",
    }]
    assert storage.prepare_manifest(operator_context(), b"{}").size_bytes == 2
    with pytest.raises(ApiError) as caught:
        storage.prepare_manifest(operator_context(), b"{ }")
    assert caught.value.status_code == 413


@pytest.mark.parametrize("profile_name", ["synthetic-profile", None])
@pytest.mark.parametrize("masking_status", ["masked", "not_required"])
def test_storage_connection_does_not_bypass_unresolved_photo_policy(
    settings, tmp_path, monkeypatch, masking_status, profile_name,
):
    settings["profile_name"] = profile_name
    monkeypatch.setattr(storage_config, "s3_client_from_environment", lambda **_: object())
    storage = storage_config.load_object_storage(write_settings(tmp_path, settings), no_db)
    with pytest.raises(ApiError) as caught:
        storage.prepare_photo(
            operator_context(), b"not reached", masking_status=masking_status,
            privacy_review_ref="synthetic-review",
        )
    assert (caught.value.code, caught.value.status_code) == ("policy_unresolved", 409)


@pytest.mark.parametrize("missing", [
    "profile_name", "expected_account_id", "region", "bucket", "connect_timeout_s",
    "read_timeout_s", "total_attempts", "max_bytes",
])
def test_all_storage_settings_are_required(settings, tmp_path, missing):
    del settings[missing]
    with pytest.raises(ValueError, match=r"^S3 connection settings are invalid$"):
        storage_config.load_object_storage(write_settings(tmp_path, settings), no_db)


@pytest.mark.parametrize("changes", [
    {"access_key": "synthetic-secret"}, {"expected_account_id": "not-an-account"},
    {"profile_name": ""}, {"profile_name": 1}, {"profile_name": True},
    {"bucket": "not_a_bucket"},
    {"connect_timeout_s": 0}, {"connect_timeout_s": True},
    {"connect_timeout_s": float("nan")}, {"connect_timeout_s": float("inf")},
    {"read_timeout_s": float("-inf")}, {"read_timeout_s": "3"},
    {"total_attempts": 0}, {"total_attempts": -1}, {"total_attempts": 1.5},
    {"total_attempts": True}, {"total_attempts": "2"},
    {"max_bytes": {"photo": 1}}, {"max_bytes": {"photo": 1, "manifest": 1, "other": 1}},
    {"max_bytes": {"photo": 0, "manifest": 1}},
    {"max_bytes": {"photo": -1, "manifest": 1}},
    {"max_bytes": {"photo": True, "manifest": 1}},
    {"max_bytes": {"photo": 1, "manifest": 1.5}},
    {"max_bytes": {"photo": "1", "manifest": 1}},
    {"max_bytes": {"photo": 1, "manifest": float("nan")}},
    {"max_bytes": None},
])
def test_invalid_settings_fail_before_client_creation(settings, tmp_path, changes):
    settings.update(changes)
    with pytest.raises(ValueError, match=r"^S3 connection settings are invalid$"):
        storage_config.load_object_storage(write_settings(tmp_path, settings), no_db)


@pytest.mark.parametrize("nested", [False, True])
def test_duplicate_json_keys_are_rejected(settings, tmp_path, nested):
    raw = json.dumps(settings)
    if nested:
        raw = raw.replace('"photo": 100', '"photo": 100, "photo": 200')
    else:
        raw = raw[:-1] + ', "bucket": "second-bucket"}'
    path = tmp_path / "storage.json"
    path.write_text(raw, encoding="utf-8")
    with pytest.raises(ValueError, match=r"^S3 connection settings are invalid$"):
        storage_config.load_object_storage(path, no_db)


@pytest.mark.parametrize("content", [b"[]", b"null", b"{broken", b"\xff"])
def test_non_object_or_unreadable_json_is_rejected(tmp_path, content):
    path = tmp_path / "storage.json"
    path.write_bytes(content)
    with pytest.raises(ValueError, match=r"^S3 connection settings are invalid$"):
        storage_config.load_object_storage(path, no_db)


def test_missing_file_is_a_safe_configuration_error(tmp_path):
    with pytest.raises(ValueError, match=r"^S3 connection settings are invalid$"):
        storage_config.load_object_storage(tmp_path / "missing.json", no_db)


def test_invalid_input_values_are_not_in_displayed_exception(settings, tmp_path):
    secret = "synthetic-do-not-print-secret"
    settings["max_bytes"]["photo"] = secret
    with pytest.raises(ValueError) as caught:
        storage_config.load_object_storage(write_settings(tmp_path, settings), no_db)
    assert str(caught.value) == "S3 connection settings are invalid"
    assert secret not in "".join(traceback.format_exception(caught.value))
