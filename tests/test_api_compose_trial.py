"""시험 이미지 선택만 바뀌는지 실제 Compose 구성으로 확인한다. 실행은 하지 않는다."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def trial_command(tmp_path_factory):
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    temporary = tmp_path_factory.mktemp("compose-trial")
    empty_env = temporary / "empty.env"
    empty_env.write_text("", encoding="utf-8")
    model = temporary / "synthetic-model-directory"
    model.mkdir()
    env = {key: value for key, value in os.environ.items() if not key.startswith((
        "COMPOSE_", "FIRELANE_", "FIRE_LANE_", "AWS_",
    ))}
    env.update({
        "FIRELANE_AI_MODEL_DIR": str(model),
        "FIRELANE_API_IDEMPOTENCY_WAIT_MS": "1000",
        "AWS_SHARED_CREDENTIALS_FILE": "/host-private/synthetic-credentials",
        "AWS_PROFILE": "host-private-profile",
    })
    command = [docker, "compose", "--env-file", str(empty_env),
               "-f", "docker-compose.yml", "-f", "infra/api/compose.ec2.yml",
               "-f", "infra/api/compose.ai.yml"]
    return command, env


def test_trial_image_preserves_the_existing_ec2_ai_configuration(trial_command):
    command, base_env = trial_command
    image = "firelane-api-ai:trial-config-test"
    env = {**base_env, "FIRELANE_API_AI_IMAGE": image}
    configs = []
    for extra in ([], ["-f", "infra/api/compose.trial.yml"]):
        result = subprocess.run(
            [*command, *extra, "--profile", "api", "config", "--format", "json"],
            cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30,
            check=False,
        )
        assert result.returncode == 0, "Docker Compose 구성 해석 실패"
        configs.append(json.loads(result.stdout))
    expected, trial = configs
    # 인증·DB·loopback 포트·모델 마운트·EC2 역할을 포함한 나머지 구성은 그대로다.
    expected["services"]["api"].update(image=image, pull_policy="never")
    assert trial == expected


@pytest.mark.parametrize("image", [None, ""], ids=["missing", "empty"])
def test_trial_requires_an_explicit_image(trial_command, image):
    command, base_env = trial_command
    env = dict(base_env)
    if image is not None:
        env["FIRELANE_API_AI_IMAGE"] = image
    result = subprocess.run(
        [*command, "-f", "infra/api/compose.trial.yml", "--profile", "api",
         "config", "--format", "json"],
        cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30,
        check=False,
    )
    assert result.returncode != 0
    assert "FIRELANE_API_AI_IMAGE" in result.stderr
