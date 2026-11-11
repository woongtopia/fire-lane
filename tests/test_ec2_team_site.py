"""공용 EC2 시연은 무계정 접근과 명시 Bearer 검사·원천 파일 차단을 함께 유지한다."""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE_PATH = ROOT / "infra/web/team-site.conf.template"
OVERLAY = "infra/api/compose.ec2-team.yml"
TEMPLATE = TEMPLATE_PATH.read_text(encoding="utf-8")


def test_team_overlay_enables_public_api_without_screen_credentials():
    config = yaml.safe_load((ROOT / OVERLAY).read_text(encoding="utf-8"))
    assert set(config) == {"services"}
    assert set(config["services"]) == {"api", "edge"}
    assert config["services"]["api"] == {"environment": {"FIRE_LANE_API_PUBLIC_DEMO": "true"}}
    edge = config["services"]["edge"]
    assert set(edge) == {"environment", "volumes"}
    assert not any("team-login" in value for value in edge["volumes"])
    assert not any("api-check.html" in value for value in edge["volumes"])
    assert re.fullmatch(r"\$\{FIRELANE_PUBLIC_HOST:\?[^}]+\}", edge["environment"]["FIRELANE_PUBLIC_HOST"])
    assert all(value.endswith(":ro") for value in edge["volumes"])
    assert not any("data/processed" in value or ".secrets" in value for value in edge["volumes"])
    assert json.loads((ROOT / "infra/web/team-site-deployment.json").read_text()) == {"capture_mode": "common-api"}


def test_team_overlay_preserves_https_ports_certificates_and_other_services(tmp_path):
    docker = shutil.which("docker")
    if not docker:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    env_file = tmp_path / "empty.env"
    env_file.write_text("")
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_"))}
    env["FIRELANE_PUBLIC_HOST"] = "team.example.test"
    command = [docker, "compose", "--env-file", str(env_file), "-f", "docker-compose.yml",
               "-f", "infra/api/compose.ec2-https.yml"]
    results = []
    for extra in ([], ["-f", OVERLAY]):
        result = subprocess.run([*command, *extra, "--profile", "api", "--profile", "certbot",
                                 "config", "--format", "json"], cwd=ROOT, env=env,
                                capture_output=True, text=True, encoding="utf-8", timeout=30)
        assert result.returncode == 0, "팀 사이트 Compose 구성 해석 실패"
        results.append(json.loads(result.stdout))
    previous, current = results
    for name, service in previous["services"].items():
        if name == "api":
            expected = {**service, "environment": {**service.get("environment", {}), "FIRE_LANE_API_PUBLIC_DEMO": "true"}}
            assert current["services"][name] == expected
        elif name != "edge":
            assert current["services"][name] == service
    for field in ("ports", "restart", "image", "profiles"):
        assert current["services"]["edge"][field] == previous["services"]["edge"][field]
    mounts = {item["target"]: item for item in current["services"]["edge"]["volumes"]}
    for target in ("/etc/letsencrypt", "/var/www/certbot"):
        original = next(item for item in previous["services"]["edge"]["volumes"] if item["target"] == target)
        assert mounts[target] == original
    assert Path(mounts["/etc/nginx/templates/default.conf.template"]["source"]).name == "team-site.conf.template"
    assert all(item.get("read_only") for item in mounts.values())
    env.pop("FIRELANE_PUBLIC_HOST")
    missing = subprocess.run([*command, "-f", OVERLAY, "config", "--quiet"], cwd=ROOT, env=env,
                             capture_output=True, timeout=30)
    assert missing.returncode != 0, "공개 호스트를 생략한 채 시작하면 안 된다"


def test_login_form_never_puts_the_password_in_a_url_without_script():
    # 스크립트가 막혀도 브라우저 기본 제출(GET)로 비밀번호가 주소·방문 기록에 남지 않게 한다.
    page = (ROOT / "infra/web/team-login.html").read_text(encoding="utf-8")
    assert '<form id="login-form" method="post">' in page


def test_template_keeps_tls_api_limits_and_redacted_logs():
    assert set(re.findall(r"\$\{([A-Z_]+)\}", TEMPLATE)) == {"FIRELANE_PUBLIC_HOST"}
    assert "default 0;" in TEMPLATE and "if ($firelane_team_https_host = 0) { return 421; }" in TEMPLATE
    assert "auth_basic" not in TEMPLATE and "htpasswd" not in TEMPLATE
    assert "auth_request" not in TEMPLATE and "error_page 401" not in TEMPLATE
    assert 'proxy_set_header Cookie "";' in TEMPLATE
    assert '"auth":"public"' in TEMPLATE
    assert "listen 443 ssl;" in TEMPLATE and "ssl_protocols TLSv1.2 TLSv1.3;" in TEMPLATE
    assert "return 301 https://${FIRELANE_PUBLIC_HOST}$request_uri;" in TEMPLATE
    assert "resolver 127.0.0.11 valid=5s ipv6=off;" in TEMPLATE
    assert "proxy_connect_timeout 5s;" in TEMPLATE and "client_max_body_size 22m;" in TEMPLATE
    assert "proxy_buffering off;" in TEMPLATE and "proxy_request_buffering off;" in TEMPLATE
    log = next(line for line in TEMPLATE.splitlines() if line.startswith("log_format"))
    assert "$request_uri" not in log and "$remote_addr" not in log and "$http_authorization" not in log
    assert "cookie" not in log


@pytest.fixture(scope="module")
def public_api():
    """합성 토큰만 가진 실제 FastAPI를 nginx 컨테이너에서 호출한다."""
    import uvicorn
    from starlette.responses import JSONResponse

    from firelane_api.app import create_app
    from tests.test_api_auth import registry

    app = create_app(public_demo=True, token_registry=registry())

    async def echo_upload(request):
        return JSONResponse({
            "method": request.method, "query": request.url.query,
            "body": (await request.body()).decode("utf-8"),
            "authorization": request.headers.get("authorization"),
            "cookie": request.headers.get("cookie"),
        })

    # 전송 보존만 확인하는 시험 경로이며 제품 API에는 추가하지 않는다.
    app.add_route("/api/v1/proxy-echo", echo_upload, methods=["POST", "PUT"])
    with socket.socket() as listener:
        listener.bind(("0.0.0.0", 0))
        port = listener.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(
            app,
            log_level="error", access_log=False,
        ))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(.05)
            else:
                pytest.fail("시험 API가 준비되지 않았습니다.")
            yield port
        finally:
            server.should_exit = True
            thread.join(timeout=5)
            assert not thread.is_alive(), "시험 API 종료 실패"


@pytest.fixture(scope="module")
def nginx_site(tmp_path_factory, public_api):
    """실제 nginx 라우팅 검사. TLS·DNS 연결만 시험 내부 HTTP로 바꾸고 보호 규칙은 그대로 쓴다."""
    docker = shutil.which("docker")
    if not docker:
        pytest.skip("nginx 실행 검사에는 Docker가 필요합니다.")
    available = subprocess.run([docker, "info", "--format", "{{.ServerVersion}}"],
                               capture_output=True, timeout=15)
    if available.returncode:
        pytest.skip("Docker 서버에 접근할 수 없어 nginx 실행 검사를 하지 못했습니다.")
    image = subprocess.run([docker, "image", "inspect", "nginx:alpine"], capture_output=True, timeout=15)
    if image.returncode:
        pytest.skip("기존 nginx:alpine 이미지가 없어 자동 다운로드 없이 검사를 건너뜁니다.")
    fixture = tmp_path_factory.mktemp("ec2-team-nginx")
    for relative, content in {
        "web/index.html": "GIS test page", "web/js/main.js": "export const ready=true;",
        "web/README.md": "private documentation", "web/.env": "private test setting",
        "web/tests/leak.json": "private test data", "web/unit.test.mjs": "private test code",
        "web/private.py": "private generator", "scene3d/integrated/index.html": "3D test page",
        "scene3d/vehicles/index.html": "vehicle model test page",
        "scene3d/index.html": "fixture test page", "scene3d/gis/generated/expansion.json": "{}",
        "scene3d/data/building_ledger.csv": "private,source", "scene3d/camera.test.mjs": "private test code",
        "contracts/scene_package_draft.json": "{}", "contracts/other.json": "private contract",
        "deployment.json": '{"capture_mode":"common-api"}', "api-check.html": "API check test page",
    }.items():
        path = fixture / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    template = TEMPLATE.replace("${FIRELANE_PUBLIC_HOST}", "team.example.test")
    first_server = template.index("server {")
    https_server = template.index("server {", first_server + 1)
    template = template[:first_server] + template[https_server:]
    template = re.sub(r"^\s*(?:ssl_[^;]+|http2 on);\n", "\n", template, flags=re.M)
    template = template.replace("listen 443 ssl;", "listen 80;")
    template = template.replace("http://api:8001", "http://127.0.0.1:9001")
    # /session은 실제 API를 거친다. 정적 경로 검사에 필요한 나머지만 합성한다.
    template += '''
server {
    listen 9001;
    access_log off;
    default_type application/json;
    location = /api/v1/session {
        proxy_pass http://host.docker.internal:PUBLIC_API_PORT;
    }
    location = /api/v1/proxy-echo {
        proxy_pass http://host.docker.internal:PUBLIC_API_PORT;
    }
    location = /api/v1/echo-cookie { return 200 '{"cookie":"$http_cookie"}'; }
    location / {
        if ($http_authorization = "Bearer synthetic-api-token") { return 200 '{"api":"synthetic-upstream","identity":"bearer"}'; }
        if ($http_authorization != "") { return 401; }
        return 200 '{"api":"synthetic-upstream","identity":"public"}';
    }
}
'''.replace("PUBLIC_API_PORT", str(public_api))
    (fixture / "nginx.conf").write_text(template, encoding="utf-8")
    name = "firelane-team-test-" + uuid.uuid4().hex[:12]
    start = subprocess.run([
        docker, "run", "-d", "--name", name, "-p", "127.0.0.1::80",
        "--add-host", "host.docker.internal:host-gateway",
        "--mount", f"type=bind,src={fixture},dst=/fixture,readonly", "nginx:alpine", "sh", "-eu", "-c",
        "mkdir -p /usr/share/firelane/scene3d /usr/share/firelane/src/contracts /run/secrets /opt/firelane; "
        "cp -a /fixture/web/. /usr/share/nginx/html/; "
        "cp -a /fixture/scene3d/. /usr/share/firelane/scene3d/; "
        "cp -a /fixture/contracts/. /usr/share/firelane/src/contracts/; "
        "cp /fixture/deployment.json /opt/firelane/team-site-deployment.json; "
        "cp /fixture/api-check.html /opt/firelane/api-check.html; "
        "cp /fixture/nginx.conf /etc/nginx/conf.d/default.conf; "
        "ln -s /etc/passwd /usr/share/nginx/html/leak.json; "
        "nginx -t; exec nginx -g 'daemon off;'",
    ], capture_output=True, text=True, timeout=30)
    try:
        assert start.returncode == 0, "시험 nginx 컨테이너 시작 실패"
        port = subprocess.run([docker, "port", name, "80/tcp"], capture_output=True, text=True,
                              timeout=15, check=True).stdout.strip().rsplit(":", 1)[1]
        endpoint = f"http://127.0.0.1:{int(port)}"
        for _ in range(40):
            try:
                with urllib.request.urlopen(urllib.request.Request(endpoint + "/", headers={"Host": "team.example.test"}), timeout=1):
                    break
            except OSError:
                pass
            time.sleep(.1)
        else:
            pytest.fail("시험 nginx가 준비되지 않았습니다.")
        yield endpoint
    finally:
        subprocess.run([docker, "rm", "-f", name], capture_output=True, timeout=15)


def _request(endpoint, path, *, authorization=None, cookie=None, host="team.example.test",
             method=None, data=None):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    headers = {"Host": host}
    if authorization is not None:
        headers["Authorization"] = authorization
    if cookie:
        headers["Cookie"] = cookie
    try:
        with urllib.request.build_opener(NoRedirect()).open(
                urllib.request.Request(endpoint + path, headers=headers, method=method, data=data), timeout=5) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


SESSION = "firelane_session=synthetic-session"
OLD_BASIC = "Basic " + base64.b64encode(b"test-viewer:synthetic-password").decode("ascii")


@pytest.mark.parametrize("path", ["/", "/index.html", "/scene3d/integrated/",
                                  "/scene3d/vehicles/",
                                  "/scene3d/deployment.json",
                                  "/scene3d/gis/generated/expansion.json", "/src/contracts/scene_package_draft.json"])
def test_actual_nginx_serves_runtime_assets_without_login_or_cookies(nginx_site, path):
    for options in ({}, {"authorization": OLD_BASIC}, {"authorization": "Bearer synthetic-api-token"},
                    {"cookie": "firelane_session=expired-or-forged"}):
        status, headers, body = _request(nginx_site, path, **options)
        assert status == 200 and "FireLane 팀 로그인".encode() not in body
        assert "WWW-Authenticate" not in headers and "Set-Cookie" not in headers
    assert _request(nginx_site, path, cookie=SESSION)[0] == 200


def test_old_login_url_redirects_to_gis_and_photo_mode_declares_public(nginx_site):
    status, headers, body = _request(nginx_site, "/login.html")
    assert status == 302 and headers["Location"].endswith("/")
    assert "FireLane 팀 로그인".encode() not in body
    assert headers["Cache-Control"] == "no-store" and headers["X-Frame-Options"] == "DENY"
    status, headers, body = _request(nginx_site, "/api/photo-mode")
    assert status == 200 and json.loads(body) == {"mode": "shared", "auth": "public"}
    assert headers["Content-Type"].startswith("application/json")
    assert _request(nginx_site, "/_firelane_session", cookie=SESSION)[0] == 404


@pytest.mark.parametrize("path", ["/api-check.html", "/scene3d/", "/scene3d/?mode=fixture",
                                  "/scene3d/index.html", "/scene3d/index.html?mode=fixture"])
def test_local_tools_stay_unavailable_even_when_old_files_are_present(nginx_site, path):
    # The fixture deliberately contains the old HTML files. Neither a direct
    # URL nor an old login cookie may expose them through the EC2 routes.
    for cookie in (None, SESSION):
        assert _request(nginx_site, path, cookie=cookie)[0] == 404


@pytest.mark.parametrize("path", ["/.env", "/README.md", "/tests/leak.json", "/unit.test.mjs", "/private.py",
                                  "/scene3d/data/building_ledger.csv", "/scene3d/camera.test.mjs",
                                  "/src/contracts/other.json", "/api/scene3d/captures", "/leak.json"])
def test_actual_nginx_does_not_serve_private_sources_or_follow_symlinks(nginx_site, path):
    assert _request(nginx_site, path)[0] in {403, 404}


def test_actual_nginx_preserves_bearer_and_strips_all_old_cookies(nginx_site):
    assert _request(nginx_site, "/api/v1/catalog")[0] == 200
    assert _request(nginx_site, "/api/v1/catalog", authorization=OLD_BASIC)[0] == 200
    assert _request(nginx_site, "/api/v1/catalog", authorization="Bearer synthetic-api-token")[0] == 200
    assert _request(nginx_site, "/api/v1/catalog", cookie=SESSION)[0] == 200
    status, _, data = _request(nginx_site, "/api/v1/echo-cookie", cookie=f"other=private; {SESSION}; x=1")
    assert status == 200 and json.loads(data) == {"cookie": ""}
    assert _request(nginx_site, "/", cookie=SESSION, host="other.example.test")[0] == 421
    status, headers, data = _request(nginx_site, "/scene3d/deployment.json", cookie=SESSION)
    assert status == 200 and json.loads(data) == {"capture_mode": "common-api"}
    assert headers["X-Content-Type-Options"] == "nosniff" and headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize("authorization", [OLD_BASIC, OLD_BASIC.replace("Basic", "bAsIc", 1)])
def test_old_browser_basic_header_does_not_change_public_access(nginx_site, authorization):
    status, _, data = _request(nginx_site, "/api/v1/catalog", authorization=authorization, cookie=SESSION)
    assert status == 200 and json.loads(data)["identity"] == "public"
    assert _request(nginx_site, "/api/v1/catalog", authorization=authorization)[0] == 200
    assert _request(nginx_site, "/api/v1/catalog", authorization=authorization,
                    cookie="firelane_session=expired-or-forged")[0] == 200
    assert _request(nginx_site, "/api/v1/session", authorization=authorization, cookie=SESSION)[0] == 200


def test_explicit_bearer_keeps_precedence_and_invalid_authorization_does_not_use_cookie(nginx_site):
    status, _, data = _request(nginx_site, "/api/v1/catalog", authorization="Bearer synthetic-api-token", cookie=SESSION)
    assert status == 200 and json.loads(data)["identity"] == "bearer"
    for authorization in ("Bearer wrong", "Bearer", "Digest unsupported"):
        assert _request(nginx_site, "/api/v1/catalog", authorization=authorization, cookie=SESSION)[0] == 401


@pytest.mark.parametrize("authorization,expected_status,actor", [
    (None, 200, "public-demo"),
    ("", 401, None),
    ("   ", 401, None),
    ("Bearer wrong", 401, None),
    ("Bearer synthetic-viewer", 200, "actor-viewer"),
])
def test_nginx_preserves_explicit_authorization_for_actual_api(nginx_site, public_api,
                                                               authorization, expected_status, actor):
    for endpoint in (f"http://127.0.0.1:{public_api}", nginx_site):
        status, _, body = _request(endpoint, "/api/v1/session", authorization=authorization)
        assert status == expected_status
        result = json.loads(body)
        if actor:
            assert result["actor_id"] == actor
            assert result["role"] == ("reviewer" if actor == "public-demo" else "viewer")
        else:
            assert result["error"]["code"] == "authentication_required"


@pytest.mark.parametrize("method", ["POST", "PUT"])
def test_legacy_basic_internal_redirect_preserves_upload_and_query(nginx_site, method):
    payload = b"synthetic-upload-body"
    status, _, body = _request(nginx_site, "/api/v1/proxy-echo?dataset=simulation&part=2",
                              authorization=OLD_BASIC, cookie=SESSION, method=method, data=payload)
    assert status == 200
    assert json.loads(body) == {
        "method": method, "query": "dataset=simulation&part=2", "body": payload.decode(),
        "authorization": None, "cookie": None,
    }
