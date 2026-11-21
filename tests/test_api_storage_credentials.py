"""실제 SDK가 읽는 임시 자격증명 파일과 STS 거절을 검사한다. HTTP 전송은 전부 차단한다."""
from __future__ import annotations

import os
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta

import boto3
import pytest
from botocore.exceptions import ConfigParseError, PartialCredentialsError, ProfileNotFound
from botocore.httpsession import URLLib3Session
from botocore.stub import Stubber
from botocore.utils import InstanceMetadataFetcher

from firelane_api.s3 import s3_client_from_environment
from firelane_api.storage import StorageUnavailable

PROFILE = "synthetic-storage"
ACCOUNT = "123456789012"
ACCESS_KEY = "SYNTHETIC_TEMPORARY_KEY"
SECRET_KEY = "synthetic-temporary-secret"
SESSION_TOKEN = "synthetic-temporary-session-token"


@pytest.fixture(autouse=True)
def isolated_credentials(monkeypatch, tmp_path):
    # 사용자 프로필, 환경 키, 컨테이너/인스턴스 역할을 읽지 않는다.
    for name in list(os.environ):
        if name.startswith("AWS_"):
            monkeypatch.delenv(name)
    config = tmp_path / "empty-config"
    config.write_text("", encoding="utf-8")
    credentials = tmp_path / "credentials"
    credentials.write_text(
        f"[{PROFILE}]\naws_access_key_id={ACCESS_KEY}\naws_secret_access_key={SECRET_KEY}\n"
        f"aws_session_token={SESSION_TOKEN}\n", encoding="utf-8",
    )
    monkeypatch.setenv("AWS_CONFIG_FILE", str(config))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(credentials))
    monkeypatch.setenv("BOTO_CONFIG", str(config))
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setattr(
        URLLib3Session, "send", lambda *args, **kwargs: pytest.fail("AWS HTTP 전송 시도"),
    )
    return credentials


def build_client(profile_name=PROFILE):
    # 제한시간/횟수는 합성 시험 조건이며 운영 기본값이 아니다.
    return s3_client_from_environment(
        profile_name=profile_name, expected_account_id=ACCOUNT, region="ap-northeast-2",
        connect_timeout_s=2, read_timeout_s=3, total_attempts=1,
    )


def test_temporary_profile_session_token_is_preserved_through_account_check(monkeypatch):
    original_client = boto3.session.Session.client
    calls = []
    with ExitStack() as stack:
        def client(session, service_name, *args, **kwargs):
            calls.append(service_name)
            result = original_client(session, service_name, *args, **kwargs)
            if service_name == "sts":
                stubber = Stubber(result)
                stubber.add_response("get_caller_identity", {
                    "UserId": "SYNTHETICUSER", "Account": ACCOUNT,
                    "Arn": f"arn:aws:iam::{ACCOUNT}:user/synthetic",
                }, {})
                stack.enter_context(stubber)
                stack.callback(stubber.assert_no_pending_responses)
            return result

        monkeypatch.setattr(boto3.session.Session, "client", client)
        s3 = build_client()
        try:
            credentials = s3._request_signer._credentials.get_frozen_credentials()
            assert credentials.access_key == ACCESS_KEY
            assert credentials.secret_key == SECRET_KEY
            assert credentials.token == SESSION_TOKEN
            assert calls == ["sts", "s3"]
        finally:
            s3.close()


@pytest.fixture
def instance_role_credentials(monkeypatch, isolated_credentials):
    calls = []

    def retrieve(fetcher):
        calls.append(fetcher)
        return {
            "role_name": "synthetic-instance-role",
            "access_key": ACCESS_KEY,
            "secret_key": SECRET_KEY,
            "token": SESSION_TOKEN,
            "expiry_time": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
        }

    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "false")
    monkeypatch.setattr(InstanceMetadataFetcher, "retrieve_iam_role_credentials", retrieve)
    return calls


@pytest.mark.parametrize("identity_account", [ACCOUNT, "210987654321"])
def test_instance_role_credentials_check_account_before_s3(
    monkeypatch, instance_role_credentials, identity_account,
):
    original_client = boto3.session.Session.client
    calls = []
    with ExitStack() as stack:
        def client(session, service_name, *args, **kwargs):
            calls.append(service_name)
            result = original_client(session, service_name, *args, **kwargs)
            credentials = result._request_signer._credentials
            assert credentials.method == "iam-role"
            frozen = credentials.get_frozen_credentials()
            assert frozen.access_key == ACCESS_KEY
            assert frozen.secret_key == SECRET_KEY
            assert frozen.token == SESSION_TOKEN
            if service_name == "sts":
                stubber = Stubber(result)
                stubber.add_response("get_caller_identity", {
                    "UserId": "SYNTHETICROLE:synthetic-instance",
                    "Account": identity_account,
                    "Arn": (
                        f"arn:aws:sts::{identity_account}:"
                        "assumed-role/synthetic-instance-role/synthetic-instance"
                    ),
                }, {})
                stack.enter_context(stubber)
                stack.callback(stubber.assert_no_pending_responses)
            return result

        monkeypatch.setattr(boto3.session.Session, "client", client)
        if identity_account != ACCOUNT:
            with pytest.raises(StorageUnavailable) as caught:
                build_client(profile_name=None)
            assert caught.value.reason == "account_mismatch"
            assert calls == ["sts"]
        else:
            s3 = build_client(profile_name=None)
            try:
                assert calls == ["sts", "s3"]
            finally:
                s3.close()
        assert len(instance_role_credentials) == 1


@pytest.mark.parametrize("error_code", ["ExpiredToken", "InvalidClientTokenId", "AccessDenied"])
def test_sts_credential_rejection_never_creates_s3_or_exposes_raw_error(monkeypatch, error_code):
    original_client = boto3.session.Session.client
    with ExitStack() as stack:
        def client(session, service_name, *args, **kwargs):
            assert service_name == "sts", "STS 거절 후 S3 클라이언트를 만들면 안 됨"
            result = original_client(session, service_name, *args, **kwargs)
            stubber = Stubber(result)
            stubber.add_client_error(
                "get_caller_identity", service_error_code=error_code,
                service_message="synthetic-secret-sts-response", http_status_code=403,
                expected_params={},
            )
            stack.enter_context(stubber)
            stack.callback(stubber.assert_no_pending_responses)
            return result

        monkeypatch.setattr(boto3.session.Session, "client", client)
        with pytest.raises(StorageUnavailable) as caught:
            build_client()
        assert "synthetic-secret" not in str(caught.value)


@pytest.mark.parametrize(("content", "expected_error"), [
    ("", ProfileNotFound),
    (f"[{PROFILE}]\naws_access_key_id={ACCESS_KEY}\n", PartialCredentialsError),
    ("this is not an ini file", ConfigParseError),
])
def test_invalid_profile_file_fails_without_network(isolated_credentials, content, expected_error):
    isolated_credentials.write_text(content, encoding="utf-8")
    with pytest.raises(expected_error):
        build_client()


def test_existing_profile_without_credentials_is_unavailable(isolated_credentials):
    isolated_credentials.write_text(f"[{PROFILE}]\n", encoding="utf-8")
    with pytest.raises(StorageUnavailable) as caught:
        build_client()
    assert caught.value.reason == "credentials_unavailable"
