"""선택형 AI 이미지의 구성 경계. 실제 이미지 실행은 별도 검사한다."""
from __future__ import annotations

import ast
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]


def _read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def _docker_instructions() -> list[list[str]]:
    text = re.sub(r"\\\r?\n", " ", _read("infra/api/Dockerfile"))
    return [shlex.split(line) for line in text.splitlines()
            if line.strip() and not line.lstrip().startswith("#")]


def _context_sources() -> set[str]:
    # 외부 stage에서 복사하는 Python/Node와 저장소의 파일을 구분한다.
    return {source for parts in _docker_instructions()
            if parts[0].upper() == "COPY" and not parts[1].startswith("--from=")
            for source in parts[1:-1]}


@pytest.fixture(scope="module", params=["storage", "ec2"])
def ai_storage_configuration(tmp_path_factory, request):
    """구성 해석만 수행한다. 모델·비밀 파일이나 AWS·Docker 서버를 사용하지 않는다."""
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Compose 구성 검사에는 Docker CLI가 필요합니다.")
    temporary = tmp_path_factory.mktemp("compose-ai")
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
               "-f", "docker-compose.yml", "-f", f"infra/api/compose.{request.param}.yml"]
    configs = []
    for extra in ([], ["-f", "infra/api/compose.ai.yml"]):
        result = subprocess.run(
            [*command, *extra, "--profile", "api", "config", "--format", "json"],
            cwd=ROOT, env=env, capture_output=True, encoding="utf-8", timeout=30,
            check=False,
        )
        assert result.returncode == 0, "Docker Compose 구성 해석 실패"
        configs.append(json.loads(result.stdout))
    return configs


def test_ai_and_storage_combination_preserves_authentication_and_connections(ai_storage_configuration):
    storage, combined = ai_storage_configuration
    assert combined.keys() == storage.keys()
    assert combined["services"].keys() == storage["services"].keys()
    for name in combined["services"]:
        if name != "api":
            assert combined["services"][name] == storage["services"][name]
    for key in combined.keys() - {"services"}:
        assert combined[key] == storage[key]

    api = combined["services"]["api"]
    previous = storage["services"]["api"]
    changes = {"build", "image", "platform", "init", "environment", "volumes"}
    assert api.keys() - changes == previous.keys() - changes
    for field in previous.keys() - changes:
        assert api[field] == previous[field], field
    assert api["build"] == {**previous["build"], "target": "api-ai"}
    assert api["environment"] == {
        **previous["environment"], "OMP_NUM_THREADS": "4", "MKL_NUM_THREADS": "4",
    }
    assert api["image"] == "firelane-api-ai:local"
    assert api["platform"] == "linux/amd64"
    assert api["init"] is True
    assert len(api["volumes"]) == 1
    mount = api["volumes"][0]
    assert mount["target"] == "/model" and mount["type"] == "bind"
    assert mount["read_only"] is True
    # 구버전 Compose는 false를 출력에서 뺀다. 긴 문법의 기본값도 false다.
    assert mount.get("bind", {}).get("create_host_path", False) is False


def test_ai_overlay_keeps_the_existing_api_and_database_execution_contract():
    base = yaml.safe_load(_read("docker-compose.yml"))
    overlay = yaml.safe_load(_read("infra/api/compose.ai.yml"))
    assert set(overlay) == {"services"}
    assert set(overlay["services"]) == {"api"}
    api = overlay["services"]["api"]
    protected = {"command", "entrypoint", "ports", "expose", "depends_on", "secrets",
                 "env_file", "profiles", "restart", "user", "network_mode", "networks"}
    assert not protected.intersection(api), "AI 선택 때문에 기존 실행·인증·접속을 바꾸지 않는다"
    assert set(api["build"]) == {"target"}
    assert api["image"] != base["services"]["api"].get("image")
    assert api["platform"] == "linux/amd64"
    assert api["init"] is True
    assert not any(key.startswith("AWS_") for key in api.get("environment", {}))

    stages = {parts[-1]: parts[1] for parts in _docker_instructions()
              if parts[0].upper() == "FROM"}
    default = next(reversed(stages))
    selected = api["build"]["target"]
    assert selected != default
    assert stages[selected] == stages[default], "일반 API가 AI stage를 상속하면 안 된다"


def test_model_is_an_existing_read_only_runtime_mount():
    api = yaml.safe_load(_read("infra/api/compose.ai.yml"))["services"]["api"]
    mounts = api["volumes"]
    assert len(mounts) == 1, "선택형 AI 구성은 모델 외 호스트 자료를 마운트하지 않는다"
    model = mounts[0]
    assert model["type"] == "bind" and model["target"] == "/model"
    assert re.fullmatch(r"\$\{[A-Z_]+:\?[^}]+\}", model["source"]), "모델 경로 미설정은 오류여야 한다"
    assert model["read_only"] is True
    assert model.get("bind", {}).get("create_host_path", False) is False, "오타 경로를 빈 모델 폴더로 만들지 않는다"


def test_build_allowlist_excludes_credentials_models_and_photo_data():
    rules = [line.strip() for line in _read("infra/api/Dockerfile.dockerignore").splitlines()
             if line.strip() and not line.lstrip().startswith("#")]
    assert rules[0] == "**", "빌드 입력은 기본 거부한 뒤 필요한 코드만 허용한다"
    allowed = {rule[1:] for rule in rules if rule.startswith("!")}
    parents = {"src/", "infra/", "infra/api/", "tools/", "web/", "web/js/", "web/data/"}
    for path in allowed:
        if path in parents or path in {"src/**", "pyproject.toml", "uv.lock"}:
            continue
        assert not any(char in path for char in "*?["), "코드 외 디렉터리를 통째로 허용하지 않는다"
        assert ((path.startswith("tools/") and Path(path).suffix in {".py", ".mjs"})
                or (path.startswith("web/js/") and Path(path).suffix == ".js")
                or path in {"web/js/package.json", "infra/api/requirements-ai.txt",
                            "web/data/cctv.geojson", "web/demo-photo-sites.json"}), path
    for source in _context_sources():
        assert (source in allowed | {"src"}
                or (source.startswith("src/") and "src/**" in allowed)), source


def test_packaged_tools_include_their_local_python_and_javascript_dependencies():
    copied = _context_sources()
    # 체크 도구에서 실제로 import하는 저장소 Python 파일을 추적한다.
    pending = [ROOT / "tools/check_ai_runtime.py", ROOT / "tools/check_model_readiness.py",
               ROOT / "tools/analyze_registered_photo.py"]
    seen: set[Path] = set()
    while pending:
        path = pending.pop()
        if path in seen:
            continue
        seen.add(path)
        assert path.relative_to(ROOT).as_posix() in copied, path.name
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            names = ([alias.name for alias in node.names] if isinstance(node, ast.Import)
                     else [node.module] if isinstance(node, ast.ImportFrom) and node.module else [])
            for name in names:
                dependency = ROOT / "tools" / (name.split(".")[0] + ".py")
                if dependency.is_file():
                    pending.append(dependency)

    pending = [ROOT / "tools/estimate_photo_width.mjs"]
    seen.clear()
    while pending:
        path = pending.pop()
        if path in seen:
            continue
        seen.add(path)
        assert path.relative_to(ROOT).as_posix() in copied, path.name
        imports = re.findall(r"(?:from\s*|import\s*)[\"'](\.[^\"']+)[\"']",
                             path.read_text(encoding="utf-8"))
        pending.extend((path.parent / imported).resolve() for imported in imports)
    assert "web/js/package.json" in copied
    assert json.loads(_read("web/js/package.json"))["type"] == "module"
    # 별도 AI Python에서도 준비 검사와 API가 같은 계약 이름을 사용한다.
    assert "src/contracts" in copied


def test_installed_api_worker_uses_the_copied_path_without_a_source_checkout():
    instructions = _docker_instructions()
    current = None
    environment = {}
    for parts in instructions:
        if parts[0].upper() == "FROM":
            current = parts[-1]
        elif parts[0].upper() == "ENV" and current == "api-ai":
            environment.update(item.split("=", 1) for item in parts[1:])
    path = environment["FIRELANE_PHOTO_ANALYSIS_WORKER"]
    assert path == "/app/tools/analyze_registered_photo.py"
    assert path.removeprefix("/app/") in _context_sources()
    assert environment["FIRE_LANE_SEGMENT_PYTHON"] == "/opt/ai-python/bin/python3.12"
    assert environment["FIRE_LANE_NODE"] == "/usr/local/bin/node"


def test_copied_worker_imports_using_only_packaged_tool_files(tmp_path):
    # Real Python imports from a staged subset catch omissions that repository
    # imports hide. --help performs no inference and requires no model or DB.
    stage = tmp_path / "app"
    tools = stage / "tools"
    tools.mkdir(parents=True)
    for relative in _context_sources():
        if relative.startswith("tools/") and relative.endswith(".py"):
            shutil.copy2(ROOT / relative, stage / relative)
    environment = dict(os.environ)
    environment.pop("PYTHONPATH", None)
    completed = subprocess.run(
        [sys.executable, "-B", str(tools / "analyze_registered_photo.py"), "--help"],
        cwd=stage, env=environment, capture_output=True, text=True, timeout=15,
    )
    assert completed.returncode == 0, "Packaged photo worker could not import its dependencies"
    assert "--check-ready" in completed.stdout


def test_photo_camera_catalog_is_packaged_for_both_base_and_ai_images():
    current = None
    copied = False
    for parts in _docker_instructions():
        if parts[0].upper() == "FROM":
            current = parts[-1]
        elif current == "api-base" and parts[0].upper() == "COPY" and parts[1] == "web/data/cctv.geojson":
            assert parts[-1] == "./web/data/"
            copied = True
        elif current == "api-base" and parts[0].upper() == "ENV":
            environment = dict(item.split("=", 1) for item in parts[1:])
            assert environment["FIRELANE_PHOTO_CAMERA_CATALOG"] == "/app/web/data/cctv.geojson"
    assert copied, "A wheel install cannot read the development checkout's CCTV catalog"


def test_published_photo_reference_catalog_is_packaged_without_image_bytes():
    instructions = _docker_instructions()
    assert any(parts[0].upper() == "COPY" and parts[1:] == ["web/demo-photo-sites.json", "./web/"]
               for parts in instructions)
    assert "web/demo-photo-sites.json" in _context_sources()
