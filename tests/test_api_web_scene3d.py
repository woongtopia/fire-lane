"""Compose 웹(nginx)의 3D 보기 제공 범위와 로컬 촬영 저장 전달 검사(#256, DECISIONS §311·§320).

Docker 실행·네트워크 접속은 하지 않는다. 실제 nginx 응답·브라우저 렌더링 확인은 README의
웹 주소 절에 기록한 수동 시험이 맡는다.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import infra_preflight
import pytest
import scene3d_capture
import serve

ROOT = Path(__file__).resolve().parents[1]
CONF = (ROOT / "infra" / "web" / "default.conf").read_text(encoding="utf-8")
CAPTURE_CONF = (ROOT / "infra" / "web" / "scene3d-capture.local.conf").read_text(encoding="utf-8")
CAPTURE_OVERLAY = "infra/web/compose.local-scene3d-capture.yml"
CAPTURE_TARGET = "/etc/nginx/firelane.d/scene3d-capture.conf"


def _block(prefix: str) -> str:
    """server 안 location 하나. 닫는 줄(들여쓰기 4칸의 })까지 자른다."""
    start = CONF.index(prefix)
    return CONF[start:CONF.index("\n    }", start)]


def _compose_web(tmp_path_factory, *files: str) -> dict:
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    empty_env = tmp_path_factory.mktemp("compose") / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_"))}
    selected = [item for name in ("docker-compose.yml", *files) for item in ("-f", name)]
    result = subprocess.run(
        [docker, "compose", "--env-file", str(empty_env), *selected, "config", "--format", "json"],
        cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30, check=False,
    )
    assert result.returncode == 0, "Docker Compose 구성 해석 실패"
    return json.loads(result.stdout)["services"]["web"]


@pytest.fixture(scope="module")
def web_service(tmp_path_factory):
    return _compose_web(tmp_path_factory)


@pytest.fixture(scope="module")
def capture_web_service(tmp_path_factory):
    return _compose_web(tmp_path_factory, CAPTURE_OVERLAY)


def test_web_mounts_only_scene3d_and_the_two_contract_drafts_read_only(web_service):
    mounts = {Path(item["source"]).resolve(): item for item in web_service["volumes"]}
    expected = {
        ROOT / "scene3d": "/usr/share/firelane/scene3d",
        **{path: f"/usr/share/firelane/src/contracts/{path.name}" for path in serve.CONTRACT_FILES},
    }
    for source, target in expected.items():
        assert mounts[source.resolve()]["target"] == target
        assert mounts[source.resolve()]["read_only"] is True
    # 저장소 루트·src 전체·비밀 폴더를 웹에 연결하지 않는다.
    forbidden = {ROOT.resolve(), (ROOT / "src").resolve(), (ROOT / ".secrets").resolve(),
                 (ROOT / "src" / "contracts").resolve(), (ROOT / "data").resolve()}
    assert not forbidden & mounts.keys()
    assert web_service["ports"][0]["host_ip"] == "127.0.0.1"


def test_nginx_contract_allowlist_matches_scene3d_dev_server():
    match = re.search(r"location ~ \^/src/contracts/\(([^)]*)\)\\\.json\$", CONF)
    assert match, "계약 초안 location을 찾지 못했다"
    assert {f"{name}.json" for name in match.group(1).split("|")} == {
        path.name for path in serve.CONTRACT_FILES}


def test_scene3d_location_blocks_listing_and_symlinks_and_keeps_headers():
    block = _block("location ^~ /scene3d/")
    for directive in ("root /usr/share/firelane;", "disable_symlinks on;", "autoindex off;",
                      'add_header X-Frame-Options "DENY" always;',
                      'add_header X-Content-Type-Options "nosniff" always;',
                      'add_header Cache-Control "no-store" always;'):
        assert directive in block, directive
    for keyword, value in serve.SCENE3D_HEADERS:
        assert f'add_header {keyword} "{value}" always;' in block, keyword


def _local_host_regex() -> re.Pattern[str]:
    """default.conf의 map이 허용하는 Host. `~*`는 대소문자를 가리지 않는 정규식이다."""
    match = re.search(r'map \$http_host \$firelane_local_host \{\s*default 0;\s*"~\*([^"]+)" 1;\s*\}', CONF)
    assert match, "Host map을 찾지 못했다"
    return re.compile(match.group(1), re.IGNORECASE)


def test_scene3d_paths_answer_only_this_pc_host():
    # 다른 도메인을 127.0.0.1로 가리켜도(DNS 리바인딩) Host가 달라 3D 자료를 주지 않는다(#317 검토).
    hosts = _local_host_regex()
    web = infra_preflight.DEFAULT_PORTS["web"]
    for host in (f"127.0.0.1:{web}", f"localhost:{web}", f"LOCALHOST:{web}"):
        assert hosts.search(host), host
    for host in ("", "127.0.0.1", f"evil.example:{web}", f"127.0.0.1.evil.example:{web}",
                 f"localhost.evil.example:{web}", f"127.0.0.1:{infra_preflight.SCENE3D_CAPTURE_PORT}",
                 f"127.0.0.1:{web}0", f"[::1]:{web}"):
        assert not hosts.search(host), host
    assert CONF.index("map $http_host") < CONF.index("server {")  # http 단계 정의
    guard = "if ($firelane_local_host = 0) {\n            return 403;\n        }"
    for prefix in ("location ^~ /scene3d/", "location ~ ^/src/contracts/"):
        block = _block(prefix)
        assert guard in block and block.index(guard) < block.index("root /usr/share/firelane;"), prefix


def test_capture_api_is_explicitly_unavailable_with_readable_json():
    block = _block("location ^~ /api/scene3d/")
    body = re.search(r"return 404 '(.*)';", block).group(1)
    message = json.loads(body)["error"]["message"]
    assert "tools/serve.py --scene3d" in message
    assert "default_type application/json;" in block


# ── 로컬 선택 구성: 촬영 요청을 이 PC의 serve.py로 넘긴다(DECISIONS §320) ──────────


def _capture_regex(variable: str) -> re.Pattern[str]:
    """`if ($변수 !~ "정규식")`의 정규식. nginx는 따옴표 안의 \\.를 그대로 넘긴다."""
    return re.compile(re.search(rf'if \(\${variable} !~ "([^"]+)"\)', CAPTURE_CONF).group(1))


def test_base_web_reads_an_empty_optional_folder_and_keeps_the_404(web_service):
    assert "include /etc/nginx/firelane.d/*.conf;" in CONF
    assert not any(item["target"].startswith("/etc/nginx/firelane.d") for item in web_service["volumes"])


def test_capture_overlay_adds_only_the_read_only_forwarding_file(web_service, capture_web_service):
    def mounts(service):
        return {(Path(item["source"]).resolve(), item["target"], item.get("read_only")) for item in service["volumes"]}

    added = mounts(capture_web_service) - mounts(web_service)
    assert added == {((ROOT / "infra" / "web" / "scene3d-capture.local.conf").resolve(), CAPTURE_TARGET, True)}
    assert mounts(web_service) <= mounts(capture_web_service)
    assert capture_web_service["ports"] == web_service["ports"]


def test_capture_forwarding_passes_only_the_serve_py_paths():
    # 기본 구성의 `^~ /api/scene3d/`보다 긴 접두어라야 촬영 저장·촬영 요청 목록이 이 location으로 온다.
    # 접두어 `capture`는 captures(저장)와 capture-requests(#347 요청 목록)를 함께 받는다.
    assert "location ^~ /api/scene3d/capture {" in CAPTURE_CONF
    assert serve.CAPTURE_REQUEST_API.startswith("/api/scene3d/capture")
    paths = _capture_regex("request_uri")
    request_id = "capreq-" + "0123456789abcdef" * 2
    for path in (scene3d_capture.CAPTURE_API, scene3d_capture.OPEN_FOLDER_API, serve.CAPTURE_REQUEST_API,
                 f"{serve.CAPTURE_REQUEST_API}?status=pending", f"{serve.CAPTURE_REQUEST_API}?status=done",
                 f"{serve.CAPTURE_REQUEST_API}?status=expired", f"{serve.CAPTURE_REQUEST_API}/{request_id}"):
        assert paths.search(path), path
    for path in ("/api/scene3d/captures/", "/api/scene3d/captures?x=1", "/api/scene3d/captures/other",
                 "/api/scene3d/capturesX", "/api/scene3d/captures/open-folder/x", "/api/scene3d//captures",
                 "/api/scene3d/capture", "/api/scene3d/capture-requests/", "/api/scene3d/capture-requests?status=all",
                 "/api/scene3d/capture-requests?status=pending&x=1", "/api/scene3d/capture-requests/other",
                 f"/api/scene3d/capture-requests/{request_id}?status=pending", "/api/scene3d/capture-requestsX"):
        assert not paths.search(path), path


def test_capture_forwarding_accepts_only_this_web_origin():
    origins = _capture_regex("http_origin")
    web = infra_preflight.DEFAULT_PORTS["web"]
    for origin in ("", f"http://127.0.0.1:{web}", f"http://localhost:{web}"):
        assert origins.search(origin), origin
    for origin in (f"http://127.0.0.1:{infra_preflight.SCENE3D_CAPTURE_PORT}", f"https://127.0.0.1:{web}",
                   "https://evil.example", f"http://127.0.0.1:{web}0", f"http://127.0.0.1:{web}.evil.example",
                   "null"):
        assert not origins.search(origin), origin
    assert re.search(r"return 403 '(.*)';", CAPTURE_CONF)


def test_capture_forwarding_checks_this_pc_host_before_rewriting_it():
    # Origin이 없는 GET도 Host가 이 PC 주소가 아니면 serve.py로 넘기지 않는다(#317 검토).
    guard = CAPTURE_CONF.index("if ($firelane_local_host = 0) {")
    assert guard < CAPTURE_CONF.index("if ($request_uri") < CAPTURE_CONF.index("proxy_set_header Host")
    body = re.search(r"if \(\$firelane_local_host = 0\) \{[^}]*return 403 '(.*)';", CAPTURE_CONF).group(1)
    assert json.loads(body)["error"]["code"] == "forbidden"


def test_capture_forwarding_rewrites_host_and_origin_for_serve_py_only():
    port = infra_preflight.SCENE3D_CAPTURE_PORT
    assert f"set $scene3d_capture_upstream http://host.docker.internal:{port};" in CAPTURE_CONF
    assert f"proxy_set_header Host 127.0.0.1:{port};" in CAPTURE_CONF
    # Origin은 브라우저가 보낸 경우에만 serve.py 주소로 바꾼다. 없던 Origin을 만들지 않는다.
    assert 'set $scene3d_capture_origin "";' in CAPTURE_CONF
    assert f'if ($http_origin) {{\n        set $scene3d_capture_origin "http://127.0.0.1:{port}";' in CAPTURE_CONF
    assert "proxy_set_header Origin $scene3d_capture_origin;" in CAPTURE_CONF
    # 촬영 저장에는 API 토큰·쿠키를 넘기지 않는다.
    assert 'proxy_set_header Authorization "";' in CAPTURE_CONF
    assert 'proxy_set_header Cookie "";' in CAPTURE_CONF


def test_capture_forwarding_body_reaches_serve_py_in_one_piece_with_room_for_its_message():
    size = int(re.search(r"client_max_body_size (\d+)m;", CAPTURE_CONF).group(1)) * 1024 * 1024
    assert size > scene3d_capture.MAX_REQUEST_BYTES
    assert "proxy_request_buffering off;" in CAPTURE_CONF
    # HTTP/1.1 전달은 분할 전송 본문을 그대로 넘길 수 있고 serve.py는 그것을 거부한다.
    assert "proxy_http_version" not in CAPTURE_CONF


def test_stopped_capture_server_answers_with_readable_json():
    assert "error_page 502 504 = @scene3d_capture_unavailable;" in CAPTURE_CONF
    body = re.search(r"location @scene3d_capture_unavailable \{.*?return 502 '(.*?)';", CAPTURE_CONF, re.S).group(1)
    message = json.loads(body)["error"]["message"]
    assert f"tools/serve.py --scene3d {infra_preflight.SCENE3D_CAPTURE_PORT}" in message
