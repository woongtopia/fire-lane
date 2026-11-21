"""설치된 패키지를 실제 로컬 HTTP 프로세스로 실행한다. 토큰·자료는 합성 시험용이다."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import pytest


@pytest.mark.parametrize("public_demo", [False, True])
def test_installed_cli_auth_health_and_safe_access_log(tmp_path, public_demo):
    token = secrets.token_urlsafe(32)
    token_file = tmp_path / "tokens.json"
    token_file.write_text(json.dumps({"tokens": [{
        "token_id": "runtime-test", "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
        "actor_id": "runtime-test", "role": "viewer", "datasets": ["real"],
        # 이 한 시간은 시험 토큰의 값이며 운영 만료 정책이 아니다.
        "expires_at": (datetime.now(UTC) + timedelta(hours=1)).isoformat(),
    }]}), encoding="utf-8")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {**os.environ, "PYTHONUTF8": "1", "FIRE_LANE_API_PUBLIC_DEMO": str(public_demo).lower()}
    token_args = [] if public_demo else ["--token-file", str(token_file)]
    # 실제 설치된 패키지를 다른 cwd에서 실행해 저장소 상대 경로 의존도 확인한다.
    process = subprocess.Popen(
        [sys.executable, "-m", "firelane_api", *token_args, "--port", str(port),
         "--idempotency-wait-ms", "1000"],
        cwd=tmp_path, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )

    def get(headers=None, query="", path="health"):
        request = Request(f"http://127.0.0.1:{port}/api/v1/{path}{query}", headers=headers or {})
        try:
            response = urlopen(request, timeout=8)
        except HTTPError as error:
            response = error
        with response:
            return response.code, response.headers, json.loads(response.read())

    output = b""
    try:
        deadline = time.monotonic() + 15
        while True:
            try:
                status, headers, body = get()
                break
            except URLError:
                if process.poll() is not None or time.monotonic() >= deadline:
                    raise AssertionError("local API process did not become available") from None
                time.sleep(0.05)
        assert status == (400 if public_demo else 401)
        assert body["error"]["request_id"] == headers["X-Request-Id"]
        if public_demo:
            status, headers, body = get(path="session")
            assert status == 200 and body["access_mode"] == "public"
            assert "Set-Cookie" not in headers
            assert get({"Authorization": "Bearer invalid", "X-Dataset-Id": "real"})[0] == 401
        auth_headers = {} if public_demo else {"Authorization": f"Bearer {token}"}
        status, _, body = get(
            {**auth_headers, "X-Dataset-Id": "real"},
            "?secret=synthetic-query-must-not-be-logged",
        )
        assert status == 503
        assert body["dependencies"]["api"] == "ready"
        assert body["dependencies"]["model"] == "unknown"
        assert body["dependencies"]["storage"] == "unknown"
        assert body["dependencies"]["worker"] == "unknown"
    finally:
        process.terminate()
        try:
            output, _ = process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            output, _ = process.communicate(timeout=5)
    assert token.encode() not in output
    assert b"synthetic-query-must-not-be-logged" not in output
    assert b"event=api_request" in output
