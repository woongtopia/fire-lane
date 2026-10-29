"""팀원 PC의 Compose 웹이 /api/v1/를 EC2 HTTPS API로 넘기는 덧판(compose.remote-api.yml) 검사(DECISIONS §370).

Docker 실행·네트워크 접속은 하지 않는다. 실제 EC2 응답·브라우저 확인은 infra/api/README의 덧판 절에 기록한 수동 시험이 맡는다.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "infra" / "web"
DEFAULT_CONF = (WEB / "default.conf").read_text(encoding="utf-8")
REMOTE_CONF = (WEB / "remote-api.conf").read_text(encoding="utf-8")
# 주석(#)을 뺀 지시문만. 주석은 기본 구성의 api:8001 같은 설명을 담을 수 있다.
REMOTE_DIRECTIVES = chr(10).join(line for line in REMOTE_CONF.splitlines() if not line.strip().startswith("#"))
HOST_TEMPLATE_NAME = "00-remote-api-host.conf.template"
HOST_TEMPLATE = (WEB / HOST_TEMPLATE_NAME).read_text(encoding="utf-8")
OVERLAY = "infra/web/compose.remote-api.yml"
CAPTURE_OVERLAY = "infra/web/compose.local-scene3d-capture.yml"
PUBLIC_HOST = "api.example.test"
TEMPLATE_TARGET = f"/etc/nginx/templates/{HOST_TEMPLATE_NAME}"
CONF_TARGET = "/etc/nginx/firelane.d/remote-api.conf"


def _compose_config(tmp_path_factory, *files: str, public_host: str | None) -> subprocess.CompletedProcess[str]:
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    empty_env = tmp_path_factory.mktemp("compose-remote-api") / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_"))}
    if public_host is not None:
        env["FIRELANE_PUBLIC_HOST"] = public_host
    selected = [item for name in ("docker-compose.yml", *files) for item in ("-f", name)]
    return subprocess.run(
        [docker, "compose", "--env-file", str(empty_env), *selected, "config", "--format", "json"],
        cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30, check=False,
    )


def _web(result: subprocess.CompletedProcess[str]) -> dict:
    assert result.returncode == 0, "Docker Compose 구성 해석 실패"
    return json.loads(result.stdout)["services"]["web"]


def _mounts(service: dict) -> set[tuple[Path, str, bool | None]]:
    return {(Path(item["source"]).resolve(), item["target"], item.get("read_only")) for item in service["volumes"]}


@pytest.fixture(scope="module")
def base_web(tmp_path_factory):
    return _web(_compose_config(tmp_path_factory, public_host=None))


@pytest.fixture(scope="module")
def remote_web(tmp_path_factory):
    return _web(_compose_config(tmp_path_factory, OVERLAY, public_host=PUBLIC_HOST))


def _default_api_v1_block() -> str:
    """default.conf의 /api/v1 location 하나. 닫는 줄(들여쓰기 4칸의 })까지 자른다."""
    start = DEFAULT_CONF.index("location ~ ^/api/v1(?:/|$) {")
    return DEFAULT_CONF[start:DEFAULT_CONF.index("\n    }", start)]


# ── 덧판 파일 자체(Docker 없이) ────────────────────────────────────────────────


def test_overlay_changes_only_the_web_service_and_requires_the_host_name():
    overlay = yaml.safe_load((ROOT / OVERLAY).read_text(encoding="utf-8"))
    assert set(overlay) == {"services"} and set(overlay["services"]) == {"web"}
    web = overlay["services"]["web"]
    # 포트·프로필·의존을 바꾸지 않고, 이름이 비면 Compose가 구성 해석에서 멈춘다.
    assert set(web) == {"environment", "volumes"}
    assert web["environment"]["FIRELANE_PUBLIC_HOST"].startswith("${FIRELANE_PUBLIC_HOST:?")
    assert web["volumes"] == [
        f"./infra/web/{HOST_TEMPLATE_NAME}:{TEMPLATE_TARGET}:ro",
        f"./infra/web/remote-api.conf:{CONF_TARGET}:ro",
    ]


def test_host_template_substitutes_only_the_public_host_and_is_read_before_default_conf():
    # nginx envsubst는 ${FIRELANE_PUBLIC_HOST}만 채운다. nginx 변수는 $이름 형태라 바뀌지 않는다.
    assert set(re.findall(r"\$\{([A-Z_]+)\}", HOST_TEMPLATE)) == {"FIRELANE_PUBLIC_HOST"}
    assert re.search(r'map "" \$firelane_remote_api_host \{\s*default "\$\{FIRELANE_PUBLIC_HOST\}";\s*\}', HOST_TEMPLATE)
    # http 단계 변수 정의만 둔다. 결과 파일 이름이 default.conf보다 앞서 conf.d에서 먼저 읽힌다.
    assert "server" not in HOST_TEMPLATE.replace("서버", "") and "location" not in HOST_TEMPLATE
    assert HOST_TEMPLATE_NAME.endswith(".template") and HOST_TEMPLATE_NAME.removesuffix(".template") < "default.conf"


def test_forwarding_location_wins_over_the_local_api_rule_and_targets_https_only():
    # 기본 구성은 정규식 location이라 `^~` 접두어가 먼저 잡힌다. 선택 폴더는 default.conf가 server 안에서 읽는다.
    assert re.search(r"location ~ \^/api/v1\(\?:/\|\$\) \{", DEFAULT_CONF)
    assert "include /etc/nginx/firelane.d/*.conf;" in DEFAULT_CONF
    assert REMOTE_CONF.count("location ") == 1 and "location ^~ /api/v1/ {" in REMOTE_CONF
    assert "set $remote_api_upstream https://$firelane_remote_api_host;" in REMOTE_CONF
    assert "proxy_pass $remote_api_upstream$request_uri;" in REMOTE_CONF
    assert "proxy_set_header Host $firelane_remote_api_host;" in REMOTE_CONF
    assert "http://" not in REMOTE_DIRECTIVES and "api:8001" not in REMOTE_DIRECTIVES


def test_forwarding_verifies_the_server_certificate_against_the_public_bundle():
    for directive in ("proxy_ssl_server_name on;", "proxy_ssl_name $firelane_remote_api_host;",
                      "proxy_ssl_protocols TLSv1.2 TLSv1.3;", "proxy_ssl_verify on;", "proxy_ssl_verify_depth 3;",
                      "proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;"):
        assert directive in REMOTE_CONF, directive
    assert "proxy_ssl_verify off" not in REMOTE_DIRECTIVES


def test_forwarding_keeps_the_local_body_limit_and_streams_uploads():
    local_block = _default_api_v1_block()
    local_limit = re.search(r"client_max_body_size (\S+);", local_block).group(1)
    assert re.findall(r"client_max_body_size (\S+);", REMOTE_CONF) == [local_limit]
    for directive in ("proxy_buffering off;", "proxy_request_buffering off;", "proxy_http_version 1.1;",
                      "proxy_next_upstream off;", "proxy_intercept_errors off;", "proxy_cache off;"):
        assert directive in REMOTE_CONF, directive


def test_forwarding_adds_no_logging_and_passes_the_token_headers_through():
    # 로그 형식은 default.conf의 상태·요청 번호뿐이다. 토큰·데이터셋·재전송 키 헤더는 nginx 기본대로 그대로 넘어간다.
    for forbidden in ("access_log", "log_format", "$remote_addr", "$http_authorization", "Authorization",
                      "X-Dataset-Id", "Idempotency-Key", "add_header"):
        assert forbidden not in REMOTE_DIRECTIVES, forbidden


def test_env_example_documents_the_host_variable_without_a_value():
    env_example = (ROOT / ".env.example").read_text(encoding="utf-8")
    assert re.search(r"^FIRELANE_PUBLIC_HOST=$", env_example, re.M)


# ── Compose 구성 해석(Docker CLI가 있을 때) ────────────────────────────────────


def test_overlay_adds_only_the_two_read_only_files_and_keeps_ports(base_web, remote_web):
    added = _mounts(remote_web) - _mounts(base_web)
    assert added == {((WEB / HOST_TEMPLATE_NAME).resolve(), TEMPLATE_TARGET, True),
                     ((WEB / "remote-api.conf").resolve(), CONF_TARGET, True)}
    assert _mounts(base_web) <= _mounts(remote_web)
    assert remote_web["ports"] == base_web["ports"] and remote_web["ports"][0]["host_ip"] == "127.0.0.1"
    assert remote_web["environment"]["FIRELANE_PUBLIC_HOST"] == PUBLIC_HOST
    assert not remote_web.get("depends_on") and not remote_web.get("profiles")


def test_overlay_combines_with_the_capture_forwarding_overlay(tmp_path_factory, remote_web):
    both = _web(_compose_config(tmp_path_factory, OVERLAY, CAPTURE_OVERLAY, public_host=PUBLIC_HOST))
    targets = {target for _, target, _ in _mounts(both)}
    assert {CONF_TARGET, "/etc/nginx/firelane.d/scene3d-capture.conf", TEMPLATE_TARGET} <= targets
    assert both["ports"] == remote_web["ports"]


def test_overlay_refuses_to_resolve_without_the_host_name(tmp_path_factory):
    result = _compose_config(tmp_path_factory, OVERLAY, public_host=None)
    assert result.returncode != 0 and "FIRELANE_PUBLIC_HOST" in result.stderr
