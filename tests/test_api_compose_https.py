"""팀원 HTTPS API 덧판(compose.ec2-https.yml)이 443·80의 nginx만 더하고 /api/v1만 넘기는지 확인한다. 실행은 하지 않는다."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = (ROOT / "infra" / "web" / "api-public.conf.template").read_text(encoding="utf-8")
OVERLAY = "infra/api/compose.ec2-https.yml"


@pytest.fixture(scope="module")
def https_config(tmp_path_factory):
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    empty_env = tmp_path_factory.mktemp("compose-https") / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items() if not key.startswith(("COMPOSE_", "FIRELANE_", "FIRE_LANE_"))}
    env["FIRELANE_PUBLIC_HOST"] = "api.example.test"
    result = subprocess.run(
        [docker, "compose", "--env-file", str(empty_env), "-f", "docker-compose.yml", "-f", OVERLAY,
         "--profile", "api", "--profile", "certbot", "config", "--format", "json"],
        cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8", check=True,
    )
    return json.loads(result.stdout)


def published(service):
    return sorted((str(port.get("host_ip", "")), int(port["published"]), int(port["target"])) for port in service.get("ports", []))


def test_edge_publishes_only_443_and_80_and_keeps_api_and_db_on_loopback(https_config):
    services = https_config["services"]
    assert published(services["edge"]) == [("", 80, 80), ("", 443, 443)]
    assert services["edge"]["profiles"] == ["api"] and services["edge"]["image"].startswith("nginx:")
    # api·db는 루트 구성 그대로 127.0.0.1에만 묶인다. 밖에서는 443만 보인다.
    assert all(host == "127.0.0.1" for host, _, _ in published(services["api"]))
    assert all(host == "127.0.0.1" for host, _, _ in published(services["db"]))
    # certbot은 평소 멈춰 있고 포트를 열지 않는다. 발급 때만 run으로 80을 잠깐 쓴다.
    assert services["certbot"]["profiles"] == ["certbot"] and not services["certbot"].get("ports")


def test_edge_mounts_only_the_api_template_and_certificate_volumes(https_config):
    edge = https_config["services"]["edge"]
    targets = {volume["target"]: volume for volume in edge["volumes"]}
    assert set(targets) == {"/etc/nginx/templates/default.conf.template", "/etc/letsencrypt", "/var/www/certbot"}
    assert all(volume.get("read_only") for volume in targets.values())
    assert Path(targets["/etc/nginx/templates/default.conf.template"]["source"]).name == "api-public.conf.template"
    # 웹 화면·3D 자료·촬영 전달은 이 덧판에 없다.
    assert not any("/usr/share" in target for target in targets)
    assert edge["environment"]["FIRELANE_PUBLIC_HOST"] == "api.example.test"


def test_template_forwards_only_api_v1_and_uses_the_public_host_only_where_substituted():
    # nginx envsubst는 ${FIRELANE_PUBLIC_HOST}만 채운다. nginx 변수는 $이름 형태라 바뀌지 않는다.
    assert "${FIRELANE_PUBLIC_HOST}" in TEMPLATE
    assert set(re.findall(r"\$\{([A-Z_]+)\}", TEMPLATE)) == {"FIRELANE_PUBLIC_HOST"}
    assert re.search(r"location ~ \^/api/v1\(\?:/\|\$\) \{", TEMPLATE)
    assert "proxy_pass $api_upstream$request_uri;" in TEMPLATE and "http://api:8001" in TEMPLATE
    assert "proxy_request_buffering off;" in TEMPLATE and "proxy_buffering off;" in TEMPLATE
    assert "listen 443 ssl;" in TEMPLATE and "ssl_protocols TLSv1.2 TLSv1.3;" in TEMPLATE
    assert "/etc/letsencrypt/live/${FIRELANE_PUBLIC_HOST}/fullchain.pem" in TEMPLATE
    # 80은 인증서 갱신과 HTTPS 안내뿐이고, 그 밖의 경로는 404다. 정적 파일 root는 webroot 하나뿐이다.
    assert "location ^~ /.well-known/acme-challenge/" in TEMPLATE and "return 301 https://${FIRELANE_PUBLIC_HOST}$request_uri;" in TEMPLATE
    assert re.findall(r"^\s*root\s+(\S+);", TEMPLATE, re.M) == ["/var/www/certbot"]
    assert "scene3d" not in TEMPLATE and "/usr/share/nginx/html" not in TEMPLATE
    assert re.search(r"location / \{\s*default_type application/json;[^}]*return 404", TEMPLATE)
    # 토큰·원본 URL·IP를 남기지 않는 로그 형식은 로컬 웹과 같다.
    assert "request_id=$upstream_http_x_request_id" in TEMPLATE and "$remote_addr" not in TEMPLATE
