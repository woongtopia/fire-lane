"""S3 어댑터가 보내는 요청 인자와 오류 분류를 botocore Stubber로 검사한다.

Stubber는 네트워크로 요청을 보내지 않고 미리 정한 응답을 돌려준다. 실제 버킷의 공개 차단·
IAM 허용/거부·암호화 설정 검증이 아니며, 그 확인은 비공개 시험 버킷에서 따로 한다.
"""
from __future__ import annotations

import base64
import hashlib
import inspect
import io

import boto3
import pytest
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import (
    ConnectTimeoutError,
    EndpointConnectionError,
    NoCredentialsError,
    ReadTimeoutError,
)
from botocore.response import StreamingBody
from botocore.stub import Stubber

from firelane_api.s3 import S3ObjectStore, s3_client_from_environment
from firelane_api.storage import ObjectStat, StorageUnavailable

BUCKET = "firelane-synthetic-test"  # 실제 버킷이 아닌 시험 이름
KEY = "real/photo/" + "0123456789abcdef" * 2
CONTENT = b"synthetic object bytes"
SHA256 = hashlib.sha256(CONTENT).hexdigest()
CHECKSUM = base64.b64encode(hashlib.sha256(CONTENT).digest()).decode()


@pytest.fixture
def isolated_aws(monkeypatch, tmp_path):
    """사용자 PC의 AWS 프로필·자격증명 파일을 읽지 않게 한다."""
    for name in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID",
                 "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_DEFAULT_REGION"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "missing-config"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "missing-credentials"))
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")


@pytest.fixture
def stubbed(isolated_aws):
    client = boto3.session.Session().client(
        "s3", region_name="ap-northeast-2", config=Config(signature_version=UNSIGNED),
    )
    with Stubber(client) as stubber:
        yield S3ObjectStore(client, BUCKET), stubber
        stubber.assert_no_pending_responses()


def unavailable(call) -> StorageUnavailable:
    with pytest.raises(StorageUnavailable) as caught:
        call()
    return caught.value


# ── 버킷 준비 조회 ────────────────────────────────────────────────────


@pytest.mark.parametrize("owner", [None, "123456789012"])
def test_bucket_check_uses_existing_client_and_expected_owner(isolated_aws, monkeypatch, owner):
    client = boto3.session.Session().client(
        "s3", region_name="ap-northeast-2", config=Config(signature_version=UNSIGNED),
    )
    store = S3ObjectStore(client, BUCKET, expected_bucket_owner=owner)
    target = {"Bucket": BUCKET}
    if owner is not None:
        target["ExpectedBucketOwner"] = owner
    monkeypatch.setattr(
        boto3.session, "Session", lambda **_: pytest.fail("Bucket health created another AWS session"),
    )
    with Stubber(client) as stubber:
        stubber.add_response("head_bucket", {}, target)
        assert store.check_bucket() == "ready"
        stubber.assert_no_pending_responses()


@pytest.mark.parametrize(("code", "status", "reason"), [
    ("AccessDenied", 403, "access_denied"),
    ("403", 403, "access_denied"),
    ("NoSuchBucket", 404, "bucket_unavailable"),
    ("404", 404, "s3_error"),
    ("ExpiredToken", 403, "credentials_rejected"),
])
def test_bucket_check_failure_is_an_outage_without_raw_detail(stubbed, code, status, reason):
    store, stubber = stubbed
    detail = f"synthetic-health-secret: bucket={BUCKET} key={KEY}"
    stubber.add_client_error(
        "head_bucket", service_error_code=code, http_status_code=status,
        service_message=detail, expected_params={"Bucket": BUCKET},
    )
    error = unavailable(store.check_bucket)
    # A missing bucket is unavailable, unlike stat() returning None for a missing object.
    assert error.reason == reason
    assert str(error) == reason and detail not in str(error)
    assert error.__cause__ is None and error.__suppress_context__


# ── 쓰기 ───────────────────────────────────────────────────────────────


def test_put_sends_checksum_and_never_overwrites(stubbed):
    store, stubber = stubbed
    stubber.add_response("put_object", {"VersionId": "v-1"}, {
        "Bucket": BUCKET, "Key": KEY, "Body": CONTENT, "ContentType": "image/png",
        "ChecksumSHA256": CHECKSUM, "IfNoneMatch": "*",
    })
    assert store.put(KEY, CONTENT, media_type="image/png", sha256=SHA256) == "v-1"


def test_put_without_versioning_returns_no_version(stubbed):
    store, stubber = stubbed
    stubber.add_response("put_object", {})
    assert store.put(KEY, CONTENT, media_type="image/png", sha256=SHA256) is None


@pytest.mark.parametrize(("code", "status", "reason"), [
    ("PreconditionFailed", 412, "already_exists"),
    ("ConditionalRequestConflict", 409, "already_exists"),
    ("BadDigest", 400, "checksum_mismatch"),
    ("AccessDenied", 403, "access_denied"),
    ("NoSuchBucket", 404, "bucket_unavailable"),
    ("InternalError", 500, "s3_error"),
])
def test_put_errors_become_reason_codes_without_detail(stubbed, code, status, reason):
    store, stubber = stubbed
    stubber.add_client_error("put_object", service_error_code=code, http_status_code=status,
                             service_message=f"detail with {BUCKET} and {KEY}")
    error = unavailable(lambda: store.put(KEY, CONTENT, media_type="image/png", sha256=SHA256))
    assert error.reason == reason
    assert str(error) == reason and error.__cause__ is None and error.__suppress_context__


@pytest.mark.parametrize("key", ["photo.jpg", "../real/photo/x", "real/photo/" + "A" * 32])
def test_user_keys_never_reach_s3(stubbed, key):
    store, _ = stubbed  # 응답을 등록하지 않았으므로 호출되면 Stubber가 실패한다
    with pytest.raises(ValueError):
        store.put(key, CONTENT, media_type="image/png", sha256=SHA256)
    with pytest.raises(ValueError):
        store.stat(key)


def test_put_requires_server_computed_digest(stubbed):
    store, _ = stubbed
    with pytest.raises(ValueError):
        store.put(KEY, CONTENT, media_type="image/png", sha256=SHA256.upper())


# ── 확인·읽기·삭제 ─────────────────────────────────────────────────────


def test_stat_reads_size_checksum_type_and_version(stubbed):
    store, stubber = stubbed
    stubber.add_response("head_object", {
        "ContentLength": len(CONTENT), "ChecksumSHA256": CHECKSUM,
        "ContentType": "image/png", "VersionId": "v-1",
    }, {"Bucket": BUCKET, "Key": KEY, "ChecksumMode": "ENABLED", "VersionId": "v-1"})
    assert store.stat(KEY, version_id="v-1") == ObjectStat(len(CONTENT), SHA256, "image/png", "v-1")


def test_stat_without_checksum_reports_unknown_hash(stubbed):
    store, stubber = stubbed
    stubber.add_response("head_object", {"ContentLength": 3, "ContentType": "image/png"})
    assert store.stat(KEY) == ObjectStat(3, None, "image/png", None)


@pytest.mark.parametrize("code", ["404", "NoSuchKey", "NotFound", "NoSuchVersion"])
def test_missing_object_is_none_not_an_outage(stubbed, code):
    store, stubber = stubbed
    stubber.add_client_error("head_object", service_error_code=code, http_status_code=404)
    assert store.stat(KEY) is None


def test_head_access_denied_is_an_outage_not_missing(stubbed):
    store, stubber = stubbed
    stubber.add_client_error("head_object", service_error_code="403", http_status_code=403)
    assert unavailable(lambda: store.stat(KEY)).reason == "access_denied"


def test_open_streams_body_with_metadata(stubbed):
    store, stubber = stubbed
    stubber.add_response("get_object", {
        "Body": StreamingBody(io.BytesIO(CONTENT), len(CONTENT)),
        "ContentLength": len(CONTENT), "ChecksumSHA256": CHECKSUM, "ContentType": "image/png",
    }, {"Bucket": BUCKET, "Key": KEY, "ChecksumMode": "ENABLED"})
    opened = store.open(KEY)
    assert opened.stat == ObjectStat(len(CONTENT), SHA256, "image/png", None)
    assert b"".join(opened.chunks) == CONTENT
    opened.close()


def test_open_missing_object_is_none(stubbed):
    store, stubber = stubbed
    stubber.add_client_error("get_object", service_error_code="NoSuchKey", http_status_code=404)
    assert store.open(KEY) is None


def test_delete_targets_the_recorded_version(stubbed):
    store, stubber = stubbed
    stubber.add_response("delete_object", {}, {"Bucket": BUCKET, "Key": KEY, "VersionId": "v-1"})
    stubber.add_response("delete_object", {}, {"Bucket": BUCKET, "Key": KEY})
    store.delete(KEY, version_id="v-1")
    store.delete(KEY)


def test_delete_failure_is_reported(stubbed):
    store, stubber = stubbed
    stubber.add_client_error("delete_object", service_error_code="AccessDenied", http_status_code=403)
    assert unavailable(lambda: store.delete(KEY)).reason == "access_denied"


# ── 연결·자격증명 실패 ─────────────────────────────────────────────────


class FailingClient:
    def __init__(self, exc):
        self.exc = exc

    def __getattr__(self, name):
        def call(**_):
            raise self.exc
        return call


@pytest.mark.parametrize(("exc", "reason"), [
    (EndpointConnectionError(endpoint_url="https://example.invalid"), "connection_failed"),
    (ConnectTimeoutError(endpoint_url="https://example.invalid"), "connection_failed"),
    (ReadTimeoutError(endpoint_url="https://example.invalid"), "connection_failed"),
    (NoCredentialsError(), "credentials_unavailable"),
])
def test_transport_and_credential_failures_are_outages(exc, reason):
    store = S3ObjectStore(FailingClient(exc), BUCKET)
    for call in (store.check_bucket,
                 lambda: store.put(KEY, CONTENT, media_type="image/png", sha256=SHA256),
                 lambda: store.stat(KEY), lambda: store.open(KEY), lambda: store.delete(KEY)):
        assert unavailable(call).reason == reason


@pytest.mark.parametrize("bucket", ["", "Upper", "a", "has_underscore", "arn:aws:s3:::x", None])
def test_bucket_name_must_be_a_plain_bucket_name(bucket):
    with pytest.raises(ValueError):
        S3ObjectStore(object(), bucket)


# ── 클라이언트 생성 ────────────────────────────────────────────────────


def test_client_factory_accepts_no_access_keys():
    parameters = set(inspect.signature(s3_client_from_environment).parameters)
    assert parameters == {
        "region", "connect_timeout_s", "read_timeout_s", "total_attempts",
        "profile_name", "expected_account_id",
    }


def test_client_factory_applies_explicit_limits(isolated_aws):
    # 시험 값이며 운영 제한시간·재시도 정책이 아니다. 클라이언트 생성은 요청을 보내지 않는다.
    client = s3_client_from_environment(
        region="ap-northeast-2", connect_timeout_s=2, read_timeout_s=3.5, total_attempts=2,
    )
    config = client.meta.config
    assert (config.connect_timeout, config.read_timeout) == (2, 3.5)
    # 최초 요청을 포함해 2번이다. botocore의 max_attempts=2는 3번이 되므로 쓰지 않는다.
    assert config.retries == {"mode": "standard", "total_max_attempts": 2}
    assert client.meta.region_name == "ap-northeast-2"


@pytest.mark.parametrize("changes", [
    {"region": "seoul"}, {"connect_timeout_s": 0}, {"read_timeout_s": float("inf")},
    {"total_attempts": 0}, {"total_attempts": 1.0}, {"connect_timeout_s": True},
])
def test_client_factory_requires_valid_operating_settings(isolated_aws, changes):
    settings = {"region": "ap-northeast-2", "connect_timeout_s": 2, "read_timeout_s": 3,
                "total_attempts": 2, **changes}
    with pytest.raises(ValueError):
        s3_client_from_environment(**settings)


def test_all_object_operations_require_expected_bucket_owner(isolated_aws):
    client = boto3.session.Session().client(
        "s3", region_name="ap-northeast-2", config=Config(signature_version=UNSIGNED),
    )
    owner = "123456789012"  # 합성 계정
    store = S3ObjectStore(client, BUCKET, expected_bucket_owner=owner)
    target = {"Bucket": BUCKET, "Key": KEY, "ExpectedBucketOwner": owner}
    metadata = {"ContentLength": len(CONTENT), "ChecksumSHA256": CHECKSUM,
                "ContentType": "image/png"}
    with Stubber(client) as stubber:
        stubber.add_response("put_object", {}, {
            **target, "Body": CONTENT, "ContentType": "image/png",
            "ChecksumSHA256": CHECKSUM, "IfNoneMatch": "*",
        })
        stubber.add_response("head_object", metadata, {**target, "ChecksumMode": "ENABLED"})
        stubber.add_response("get_object", {
            **metadata, "Body": StreamingBody(io.BytesIO(CONTENT), len(CONTENT)),
        }, {**target, "ChecksumMode": "ENABLED"})
        stubber.add_response("delete_object", {}, {**target, "VersionId": "v-1"})
        store.put(KEY, CONTENT, media_type="image/png", sha256=SHA256)
        assert store.stat(KEY).sha256 == SHA256
        opened = store.open(KEY)
        assert b"".join(opened.chunks) == CONTENT
        opened.close()
        store.delete(KEY, version_id="v-1")
        stubber.assert_no_pending_responses()


@pytest.mark.parametrize("actual_account", ["123456789012", "999999999999"])
def test_explicit_profile_and_account_check_before_creating_s3(monkeypatch, actual_account):
    calls = []
    closed = []
    sentinel = object()

    class Sts:
        def get_caller_identity(self):
            calls.append("identity")
            return {"Account": actual_account}

        def close(self):
            closed.append(True)

    class Session:
        def __init__(self, *, profile_name):
            calls.append(("profile", profile_name))

        def client(self, service, *, region_name, config):
            calls.append(service)
            assert region_name == "ap-northeast-2"
            assert (config.connect_timeout, config.read_timeout) == (2, 3)
            assert config.retries["total_max_attempts"] == 1
            if service == "sts":
                assert config.signature_version != "s3v4"
                return Sts()
            assert config.signature_version == "s3v4"
            return sentinel

    monkeypatch.setattr(boto3.session, "Session", Session)
    options = dict(region="ap-northeast-2", connect_timeout_s=2, read_timeout_s=3,
                   total_attempts=1, profile_name="synthetic-storage", expected_account_id="123456789012")
    if actual_account == "123456789012":
        assert s3_client_from_environment(**options) is sentinel
        assert calls == [("profile", "synthetic-storage"), "sts", "identity", "s3"]
    else:
        with pytest.raises(StorageUnavailable, match=r"^account_mismatch$"):
            s3_client_from_environment(**options)
        assert calls == [("profile", "synthetic-storage"), "sts", "identity"]
    assert closed == [True]


def test_explicit_profile_takes_precedence_over_environment_keys(isolated_aws, monkeypatch, tmp_path):
    credentials = tmp_path / "synthetic-credentials"
    credentials.write_text(
        "[synthetic-storage]\naws_access_key_id=SYNTHETIC_PROFILE_KEY\n"
        "aws_secret_access_key=synthetic-profile-secret\n", encoding="utf-8",
    )
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(credentials))
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "SYNTHETIC_ENV_KEY")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "synthetic-env-secret")
    client = s3_client_from_environment(
        profile_name="synthetic-storage", region="ap-northeast-2",
        connect_timeout_s=2, read_timeout_s=3, total_attempts=1,
    )
    assert client._request_signer._credentials.get_frozen_credentials().access_key == "SYNTHETIC_PROFILE_KEY"
    client.close()


@pytest.mark.parametrize("changes", [
    {"profile_name": ""}, {"profile_name": "  "}, {"profile_name": " name"},
    {"profile_name": 1}, {"expected_account_id": "123"}, {"expected_account_id": 123456789012},
    {"expected_account_id": "123456789012\n"},
])
def test_bad_profile_or_account_never_creates_aws_session(monkeypatch, changes):
    monkeypatch.setattr(boto3.session, "Session", lambda **_: pytest.fail("Invalid AWS settings used"))
    with pytest.raises(ValueError):
        s3_client_from_environment(
            region="ap-northeast-2", connect_timeout_s=2, read_timeout_s=3,
            total_attempts=1, **changes,
        )
