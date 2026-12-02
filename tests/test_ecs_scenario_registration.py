"""One-shot scenario registration boundaries, using a synthetic scene and no AWS account."""

import base64
import hashlib
import importlib.util
import io
import json
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from email import policy
from email.message import Message
from email.parser import BytesParser
from pathlib import Path
from unittest.mock import Mock

import pytest

from firelane_api.auth import TokenRegistry
from firelane_api.errors import ApiError
from tests.test_api_scenarios import scenario_document, thumbnail

SCRIPT = Path(__file__).resolve().parents[1] / "infra/ecs/service/register_scenario.py"
SPEC = importlib.util.spec_from_file_location("register_scenario", SCRIPT)
job = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(job)
SOURCE = "scenario-" + "1" * 32
TARGET = "scenario-" + "2" * 32
BUCKET = "firelane-prod-media-" + "a" * 18


def encoded(raw):
    return base64.b64encode(raw).decode("ascii")


def envelope():
    return {"source_id": SOURCE,
            "document": encoded(json.dumps({**scenario_document(), "virtual_cameras": []}).encode()),
            "thumbnail": encoded(thumbnail())}


def load(data, *, digest=None, size=None):
    digest = digest or hashlib.sha256(data).hexdigest()
    s3 = Mock()
    s3.get_object.return_value = {"Body": io.BytesIO(data),
                                  "ContentLength": len(data) if size is None else size}
    package = job.load_package(s3, BUCKET, digest)
    s3.get_object.assert_called_once_with(Bucket=BUCKET, Key=f"operator/scenarios/{digest}.json")
    return package


def test_load_checks_actual_object_and_limits_before_registration():
    data = json.dumps(envelope()).encode()
    source, document, png, expected = load(data)
    assert source == SOURCE and expected == json.loads(document)
    assert expected == {**scenario_document(), "virtual_cameras": []}
    assert png == thumbnail()
    with pytest.raises(job.RegistrationError, match="integrity"):
        load(data + b" ", digest=hashlib.sha256(data).hexdigest())
    with pytest.raises(job.RegistrationError, match="integrity"):
        load(data, size=len(data) - 1)
    with pytest.raises(job.RegistrationError, match="package_size"):
        load(data, size=job.PACKAGE_LIMIT + 1)
    with pytest.raises(job.RegistrationError, match="package_json"):
        load(b'{"source_id":1,"source_id":2}')
    s3 = Mock()
    with pytest.raises(job.RegistrationError, match="location"):
        job.load_package(s3, BUCKET, "wrong")
    s3.get_object.assert_not_called()


@pytest.mark.parametrize("change", [
    {"source_id": "../other"}, {"extra": 1}, {"thumbnail": "AB=="}, {"thumbnail": "=!"},
    {"document": ""}, {"thumbnail": encoded(b"A" * (job.MAX_THUMBNAIL_BYTES + 1))},
    {"document": encoded(json.dumps({**scenario_document(), "scene_fingerprint": "bad"}).encode())},
    {"document": encoded(json.dumps(scenario_document()).encode())},
])
def test_invalid_envelope_is_rejected(change):
    with pytest.raises((job.RegistrationError, ApiError)):
        load(json.dumps({**envelope(), **change}).encode())


def test_transport_pins_host_and_simulation_and_does_not_follow_redirects(monkeypatch):
    factory = Mock()
    monkeypatch.setattr(job.http.client, "HTTPConnection", factory)
    response = Mock()
    response.headers = Message()
    response.headers["Content-Type"] = "application/json; charset=utf-8"
    response.status = 200
    response.read.return_value = b'{"ok":true}'
    factory.return_value.getresponse.return_value = nullcontext(response)
    assert job.api_request("local", "GET", job.API) == b'{"ok":true}'
    factory.assert_called_once_with("127.0.0.1", 8001, timeout=45)
    factory.return_value.request.assert_called_once_with("GET", job.API, body=None, headers={
        "Authorization": "Bearer local", "X-Dataset-Id": "simulation"})
    response.status = 307
    response.headers["Location"] = "https://example.invalid"
    with pytest.raises(job.RegistrationError, match="api_http_307"):
        job.api_request("local", "GET", job.API)
    assert factory.return_value.request.call_count == 2


@pytest.mark.parametrize("failure", ["", "no_source", "same_scene", "bad_id", "bad_content", "bad_thumbnail"])
def test_registration_and_replay_use_fixed_api_contract(monkeypatch, failure):
    package = load(json.dumps(envelope()).encode())
    source, document, png, expected = package
    fingerprint = expected["scene_fingerprint"]
    creates = {}
    calls = []

    def offline_api(token, method, path, **kwargs):
        assert token == "test-credential"
        calls.append((method, path))
        if path == f"{job.API}/{source}/content":
            if failure == "no_source":
                raise job.RegistrationError("api_http_404")
            old = fingerprint if failure == "same_scene" else "b" * 64
            return json.dumps({**expected, "scene_fingerprint": old}).encode()
        if method == "POST":
            assert path == job.API and kwargs["status"] == 201
            headers = kwargs["headers"]
            key = headers["Idempotency-Key"]
            assert key == f"scene-migration-{source}-{fingerprint}"
            multipart = BytesParser(policy=policy.default).parsebytes(
                f"Content-Type: {headers['Content-Type']}\r\n\r\n".encode() + kwargs["body"])
            assert {p.get_param("name", header="content-disposition"): p.get_payload(decode=True)
                    for p in multipart.iter_parts()} == {"document": document, "thumbnail": png}
            result = {"scenario_id": source if failure == "bad_id" else TARGET,
                      "scene_fingerprint": fingerprint}
            return json.dumps(creates.setdefault(key, result)).encode()
        if path == f"{job.API}/{TARGET}/content":
            return b"{}" if failure == "bad_content" else document
        assert method == "GET" and path == f"{job.API}/{TARGET}/thumbnail"
        assert kwargs["limit"] == job.MAX_THUMBNAIL_BYTES and kwargs["media_type"] == "image/png"
        return b"wrong" if failure == "bad_thumbnail" else png

    monkeypatch.setattr(job, "api_request", offline_api)
    process = Mock()
    process.poll.return_value = None
    if failure:
        with pytest.raises(job.RegistrationError):
            job.register(package, "test-credential", process)
        assert len(creates) == (0 if failure in {"no_source", "same_scene"} else 1)
    else:
        assert job.register(package, "test-credential", process) == TARGET
        assert job.register(package, "test-credential", process) == TARGET
        assert len(creates) == 1
        assert calls[:4] == calls[4:] == [
            ("GET", f"{job.API}/{source}/content"), ("POST", job.API),
            ("GET", f"{job.API}/{TARGET}/content"), ("GET", f"{job.API}/{TARGET}/thumbnail")]


def test_worker_auth_scope_tls_and_cleanup(monkeypatch, tmp_path):
    ca = tmp_path / "rds.pem"
    monkeypatch.setattr(job, "CA", ca)
    monkeypatch.setattr(job.os, "umask", Mock())
    monkeypatch.setenv("PGSSLMODE", "disable")
    popen = Mock()
    monkeypatch.setattr(job.subprocess, "Popen", popen)
    with pytest.raises(job.RegistrationError, match="database_tls"), job.private_api():
        pass
    popen.assert_not_called()
    monkeypatch.setenv("PGSSLMODE", "verify-full")
    monkeypatch.setenv("PGSSLROOTCERT", str(ca))
    monkeypatch.setenv("FIRELANE_RDS_CA_PEM", "test CA")
    with job.private_api() as (token, process):
        args, kwargs = popen.call_args
        assert args[0] == [job.sys.executable, "/app/ecs-start.py"]
        env = kwargs["env"]
        assert token not in env.values() and env["FIRE_LANE_API_PUBLIC_DEMO"] == "false"
        registry = TokenRegistry.from_config(json.loads(env["FIRELANE_TOKEN_CONFIG_JSON"]))
        principal = registry.authenticate(f"Bearer {token}")
        assert (principal.actor_id, principal.role, principal.datasets) == (
            "scenario-registrar", "operator", {"simulation"})
        assert datetime.now(UTC) < principal.expires_at <= datetime.now(UTC) + timedelta(minutes=15)
    assert ca.read_text("ascii") == "test CA"
    process.terminate.assert_called_once()
    process.wait.assert_called_once()


def test_failure_log_omits_sdk_error_payload(monkeypatch, capsys):
    monkeypatch.setattr(job.boto3, "client", Mock(side_effect=RuntimeError("private-value")))
    assert job.main() == 1
    assert capsys.readouterr().out == (
        "event=scenario_registration result=failed stage=package reason=operation_failed\n")
