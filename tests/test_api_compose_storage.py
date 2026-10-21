"""실제 Compose 병합 결과를 검사한다. Docker 실행·AWS 접속은 하지 않는다."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module", params=["1000", None], ids=["configured", "missing-wait-limit"])
def configurations(tmp_path_factory, request):
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    empty_env = tmp_path_factory.mktemp("compose") / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items() if not key.startswith((
        "COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_",
    ))}
    # 미설정이어도 web/db 구성 해석은 유지하고 API 실행만 오류로 멈춘다.
    if request.param is not None:
        env["FIRELANE_API_IDEMPOTENCY_WAIT_MS"] = request.param  # 로컬 시험값
    # 호스트 인증 경로가 컨테이너 설정에 스며들면 안 된다.
    env["AWS_SHARED_CREDENTIALS_FILE"] = "/host-private/synthetic-credentials"
    env["AWS_PROFILE"] = "host-private-profile"
    command = [docker, "compose", "--env-file", str(empty_env), "-f", "docker-compose.yml"]
    configs = []
    for extra in (
        [], ["-f", "infra/api/compose.storage.yml"], ["-f", "infra/api/compose.ec2.yml"],
    ):
        result = subprocess.run(
            [*command, *extra, "--profile", "api", "config", "--format", "json"],
            cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30,
            check=False,
        )
        assert result.returncode == 0, "Docker Compose 구성 해석 실패"
        configs.append(json.loads(result.stdout))
    return configs


def test_web_healthcheck_uses_ipv4_loopback(configurations):
    for config in configurations:
        assert config["services"]["web"]["healthcheck"]["test"] == [
            "CMD", "wget", "-qO-", "http://127.0.0.1/",
        ]


def test_api_does_not_restart_after_configuration_error(configurations):
    for config in configurations:
        assert config["services"]["api"]["restart"] == "no"


def test_storage_overlay_preserves_db_and_api_execution_settings(configurations):
    base, storage, _ = configurations
    for service in ("web", "db"):
        assert storage["services"][service] == base["services"][service]
    api = storage["services"]["api"]
    for field in ("command", "build", "ports", "depends_on"):
        assert api[field] == base["services"]["api"][field]
    assert api["restart"] == "no"  # 인증 실패로 시작을 반복하지 않는다.
    assert "FIRELANE_STORAGE_CONFIG" not in base["services"]["api"].get("environment", {})


def test_only_api_receives_storage_files_without_host_aws_directory(configurations):
    _, storage, _ = configurations
    api = storage["services"]["api"]
    environment = api["environment"]
    assert environment["FIRELANE_STORAGE_CONFIG"] == "/run/secrets/storage_config"
    assert environment["AWS_SHARED_CREDENTIALS_FILE"] == "/run/secrets/aws_storage_credentials"
    assert environment["AWS_CONFIG_FILE"] == "/dev/null"
    assert environment["AWS_EC2_METADATA_DISABLED"] == "true"
    assert not any(key in environment for key in (
        "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
    ))
    assert not api.get("volumes")
    sources = {item["source"] for item in api["secrets"]}
    assert sources == {
        "postgres_api_password", "api_tokens", "storage_config", "aws_storage_credentials",
    }
    for name, service in storage["services"].items():
        if name != "api":
            assert not {item["source"] for item in service.get("secrets", [])} & {
                "storage_config", "aws_storage_credentials",
            }
    for name, filename in (
        ("storage_config", "storage.json"),
        ("aws_storage_credentials", "aws_storage_credentials"),
    ):
        assert Path(storage["secrets"][name]["file"]) == ROOT / ".secrets" / filename


def test_ec2_overlay_uses_role_credentials_and_preserves_service_connections(configurations):
    base, _, ec2 = configurations
    for service in ("web", "db"):
        assert ec2["services"][service] == base["services"][service]
    api = ec2["services"]["api"]
    for field in ("command", "build", "ports", "depends_on"):
        assert api[field] == base["services"]["api"][field]
    assert api["restart"] == "no"
    environment = api["environment"]
    assert environment["FIRELANE_STORAGE_CONFIG"] == "/run/secrets/storage_config"
    assert environment["AWS_SHARED_CREDENTIALS_FILE"] == "/dev/null"
    assert environment["AWS_CONFIG_FILE"] == "/dev/null"
    assert environment["BOTO_CONFIG"] == "/dev/null"
    assert environment["AWS_EC2_METADATA_DISABLED"] == "false"
    assert environment["AWS_EC2_METADATA_V1_DISABLED"] == "true"
    assert not {"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"} & environment.keys()
    assert not api.get("volumes")
    assert {item["source"] for item in api["secrets"]} == {
        "postgres_api_password", "api_tokens", "storage_config",
    }
    assert "aws_storage_credentials" not in ec2["secrets"]
    assert Path(ec2["secrets"]["storage_config"]["file"]) == ROOT / ".secrets" / "storage.ec2.json"
    for name, service in ec2["services"].items():
        if name != "api":
            assert "storage_config" not in {item["source"] for item in service.get("secrets", [])}
