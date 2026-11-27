"""Register one IAM-authorized migration through the released simulation API."""

import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import subprocess
import sys
import time
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

import boto3
from urllib3.filepost import encode_multipart_formdata

from firelane_api.features.scenarios import MAX_DOCUMENT_BYTES, MAX_THUMBNAIL_BYTES, parse_document
from firelane_api.idempotency import canonical_json
from firelane_api.validation import parse_json_body

DIGEST = re.compile(r"[0-9a-f]{64}")
SCENARIO_ID = re.compile(r"scenario-[0-9a-f]{32}")
API = "/api/v1/scenarios"
ACTOR = "scenario-registrar"
CA = Path("/run/firelane/rds-ca.pem")
PACKAGE_LIMIT = 4 * ((MAX_DOCUMENT_BYTES + 2) // 3 + (MAX_THUMBNAIL_BYTES + 2) // 3) + 4096


class RegistrationError(Exception):
    """Only fixed, non-sensitive reason codes may be logged."""


def decode_field(value, limit):
    if not isinstance(value, str) or not 0 < len(value) <= 4 * ((limit + 2) // 3):
        raise RegistrationError("invalid_package_field")
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        raise RegistrationError("invalid_base64") from None
    if len(raw) > limit or base64.b64encode(raw).decode("ascii") != value:
        raise RegistrationError("invalid_base64")
    return raw


def load_package(s3, bucket, digest):
    if not DIGEST.fullmatch(digest) or not re.fullmatch(r"firelane-prod-media-[0-9a-f]{18}", bucket):
        raise RegistrationError("invalid_package_location")
    obj = s3.get_object(Bucket=bucket, Key=f"operator/scenarios/{digest}.json")
    with closing(obj["Body"]) as body:
        size = obj["ContentLength"]
        if not 0 < size <= PACKAGE_LIMIT:
            raise RegistrationError("invalid_package_size")
        data = body.read(PACKAGE_LIMIT + 1)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise RegistrationError("package_integrity_failed")
    try:
        envelope = parse_json_body(data)
    except ValueError:
        raise RegistrationError("invalid_package_json") from None
    if not isinstance(envelope, dict) or set(envelope) != {"source_id", "document", "thumbnail"}:
        raise RegistrationError("invalid_package_fields")
    source = envelope["source_id"]
    if not isinstance(source, str) or not SCENARIO_ID.fullmatch(source):
        raise RegistrationError("invalid_source_id")
    document = decode_field(envelope["document"], MAX_DOCUMENT_BYTES)
    thumbnail = decode_field(envelope["thumbnail"], MAX_THUMBNAIL_BYTES)
    expected = parse_document(document)
    if expected["virtual_cameras"]:
        raise RegistrationError("virtual_camera_registration_required")
    return source, document, thumbnail, expected


def api_request(token, method, path, *, status=200, limit=MAX_DOCUMENT_BYTES * 2, body=None,
                headers=None, media_type="application/json"):
    request_headers = {"Authorization": f"Bearer {token}", "X-Dataset-Id": "simulation"}
    request_headers.update(headers or {})
    with closing(http.client.HTTPConnection("127.0.0.1", 8001, timeout=45)) as conn:
        conn.request(method, path, body=body, headers=request_headers)
        with conn.getresponse() as response:
            if response.status != status:
                raise RegistrationError(f"api_http_{response.status:d}")
            if response.headers.get_content_type() != media_type:
                raise RegistrationError("unexpected_response_type")
            content = response.read(limit + 1)
            if len(content) > limit:
                raise RegistrationError("response_too_large")
            return content


@contextmanager
def private_api():
    if os.environ.get("PGSSLMODE") != "verify-full" or os.environ.get("PGSSLROOTCERT") != str(CA):
        raise RegistrationError("invalid_database_tls")
    os.umask(0o077)
    CA.write_text(os.environ.pop("FIRELANE_RDS_CA_PEM"), encoding="ascii")
    token = secrets.token_urlsafe(32)
    registry = {"tokens": [{
        "token_id": ACTOR, "actor_id": ACTOR, "role": "operator", "datasets": ["simulation"],
        "token_sha256": hashlib.sha256(token.encode("ascii")).hexdigest(),
        "expires_at": (datetime.now(UTC) + timedelta(minutes=15)).isoformat(),
    }]}
    env = {**os.environ, "FIRE_LANE_API_PUBLIC_DEMO": "false",
           "FIRELANE_TOKEN_CONFIG_JSON": json.dumps(registry)}
    process = subprocess.Popen([sys.executable, "/app/ecs-start.py"], env=env)
    try:
        yield token, process
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def verify_source(source, token, process):
    deadline = time.monotonic() + 90
    while True:
        if process.poll() is not None:
            raise RegistrationError("api_exited")
        try:
            content = api_request(token, "GET", f"{API}/{source}/content")
            break
        except ConnectionRefusedError:
            if time.monotonic() >= deadline:
                raise RegistrationError("api_start_timeout") from None
            time.sleep(0.5)
    source_doc = json.loads(content)
    if not isinstance(source_doc, dict) or not DIGEST.fullmatch(str(source_doc.get("scene_fingerprint"))):
        raise RegistrationError("invalid_source_document")
    return source_doc["scene_fingerprint"]


def register(package, token, process):
    source, document, thumbnail, expected = package
    fingerprint = expected["scene_fingerprint"]
    if verify_source(source, token, process) == fingerprint:
        raise RegistrationError("source_already_matches_target")
    body, content_type = encode_multipart_formdata({
        "document": ("scenario.json", document, "application/json"),
        "thumbnail": ("thumbnail.png", thumbnail, "image/png"),
    })
    result = json.loads(api_request(token, "POST", API, status=201, limit=65536, body=body, headers={
        "Content-Type": content_type, "Idempotency-Key": f"scene-migration-{source}-{fingerprint}",
    }))
    new_id = result.get("scenario_id")
    if (not isinstance(new_id, str) or not SCENARIO_ID.fullmatch(new_id)
            or new_id == source or result.get("scene_fingerprint") != fingerprint):
        raise RegistrationError("invalid_registration_response")
    saved = json.loads(api_request(token, "GET", f"{API}/{new_id}/content"))
    if canonical_json(saved) != canonical_json(expected):
        raise RegistrationError("saved_document_mismatch")
    saved_thumbnail = api_request(token, "GET", f"{API}/{new_id}/thumbnail",
                                  limit=MAX_THUMBNAIL_BYTES, media_type="image/png")
    if saved_thumbnail != thumbnail:
        raise RegistrationError("saved_thumbnail_mismatch")
    return new_id


def main():
    stage = "package"
    try:
        package = load_package(boto3.client("s3"), os.environ["SCENARIO_BUCKET"],
                               os.environ["SCENARIO_PACKAGE_SHA256"])
        stage = "api_start"
        with private_api() as (token, process):
            stage = "registration"
            new_id = register(package, token, process)
        print(f"event=scenario_registration result=verified actor={ACTOR} scenario_id={new_id}",
              flush=True)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, RegistrationError) else "operation_failed"
        print(f"event=scenario_registration result=failed stage={stage} reason={reason}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
