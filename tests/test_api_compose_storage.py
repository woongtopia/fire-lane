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


def test_only_the_ec2_api_sends_logs_to_its_cloudwatch_group(configurations):
    base, storage, ec2 = configurations
    # PC에서는 CloudWatch 권한이 없어 awslogs로 컨테이너를 시작할 수 없다.
    for configuration in (base, storage):
        assert all(service.get("logging", {}).get("driver") != "awslogs"
                   for service in configuration["services"].values())
    assert [name for name, service in ec2["services"].items()
            if service.get("logging", {}).get("driver") == "awslogs"] == ["api"]
    options = ec2["services"]["api"]["logging"]["options"]
    terraform = (ROOT / "infra" / "ec2-ai-test" / "logs.tf").read_text(encoding="utf-8")
    # 로그 그룹 이름이 Terraform과 다르면 컨테이너가 시작하지 못한다.
    assert f'name = "{options["awslogs-group"]}"' in terraform
    assert options["awslogs-region"] == "ap-northeast-2"
    assert options["mode"] == "non-blocking"  # CloudWatch 지연이 API 요청을 붙잡지 않게 한다
    assert "awslogs-create-group" not in options  # 서버 역할에는 그룹을 만들 권한이 없다


def local_storage_config(tmp_path, objects_dir):
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    empty_env = tmp_path / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    env = {key: value for key, value in os.environ.items() if not key.startswith((
        "COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_",
    ))}
    env["FIRELANE_API_IDEMPOTENCY_WAIT_MS"] = "1000"  # 로컬 시험값
    if objects_dir is not None:
        env["FIRELANE_LOCAL_OBJECTS_DIR"] = str(objects_dir)
    return subprocess.run(
        [docker, "compose", "--env-file", str(empty_env), "-f", "docker-compose.yml",
         "-f", "infra/api/compose.local-storage.yml", "--profile", "api", "config", "--format", "json"],
        cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30, check=False,
    )


def test_local_storage_overlay_mounts_the_folder_without_aws(tmp_path):
    # 로컬 시연용 사진 저장(DECISIONS §318). 폴더 하나와 설정 파일만 API에 준다.
    objects = tmp_path / "objects"
    objects.mkdir()
    result = local_storage_config(tmp_path, objects)
    assert result.returncode == 0, "Docker Compose 구성 해석 실패"
    config = json.loads(result.stdout)
    api = config["services"]["api"]
    assert api["environment"]["FIRELANE_STORAGE_CONFIG"] == "/run/secrets/local_storage_config"
    assert not any(key.startswith("AWS_") for key in api["environment"])
    assert {item["source"] for item in api["secrets"]} == {
        "postgres_api_password", "api_tokens", "local_storage_config",
    }
    assert Path(config["secrets"]["local_storage_config"]["file"]) == ROOT / ".secrets" / "storage.local.json"
    [mount] = api["volumes"]
    assert (mount["type"], mount["target"]) == ("bind", "/var/lib/firelane/objects")
    assert Path(mount["source"]) == objects and not mount.get("read_only")
    # 오타 경로를 새 폴더로 만들지 않게 적는다. Docker Desktop은 그래도 만들 수 있어
    # 표시 파일 확인이 따로 막는다(DECISIONS §318).
    assert mount.get("bind", {}).get("create_host_path", False) is False
    for name in ("web", "db"):
        assert "local_storage_config" not in {item["source"] for item in
                                              config["services"][name].get("secrets", [])}


def test_local_storage_overlay_requires_the_folder_variable(tmp_path):
    result = local_storage_config(tmp_path, None)
    assert result.returncode != 0 and "FIRELANE_LOCAL_OBJECTS_DIR" in result.stderr
