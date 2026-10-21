"""Compose 웹(nginx)의 3D 보기 제공 범위 검사(#256). Docker 실행·네트워크 접속은 하지 않는다.

실제 nginx 응답·브라우저 렌더링 확인은 README의 웹 주소 절에 기록한 수동 시험이 맡는다.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import serve

ROOT = Path(__file__).resolve().parents[1]
CONF = (ROOT / "infra" / "web" / "default.conf").read_text(encoding="utf-8")


def _block(prefix: str) -> str:
    """server 안 location 하나. 닫는 줄(들여쓰기 4칸의 })까지 자른다."""
    start = CONF.index(prefix)
    return CONF[start:CONF.index("\n    }", start)]


@pytest.fixture(scope="module")
def web_service(tmp_path_factory):
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    empty_env = tmp_path_factory.mktemp("compose") / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_"))}
    result = subprocess.run(
        [docker, "compose", "--env-file", str(empty_env), "-f", "docker-compose.yml", "config",
         "--format", "json"],
        cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30, check=False,
    )
    assert result.returncode == 0, "Docker Compose 구성 해석 실패"
    return json.loads(result.stdout)["services"]["web"]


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


def test_capture_api_is_explicitly_unavailable_with_readable_json():
    block = _block("location ^~ /api/scene3d/")
    body = re.search(r"return 404 '(.*)';", block).group(1)
    message = json.loads(body)["error"]["message"]
    assert "tools/serve.py --scene3d" in message
    assert "default_type application/json;" in block
