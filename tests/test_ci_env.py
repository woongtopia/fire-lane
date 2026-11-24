#!/usr/bin/env python3
"""
test_ci_env.py — CI 환경과 로컬이 같은 것을 보는가.

── 왜 생겼나 ───────────────────────────────────────────────────
2026-08-24. `contract.yml` 이 의존성을 **손으로 나열**하고 있었다.

    pip install pytest shapely numpy ruff pyyaml
    pip install -e . --no-deps

`pyproject.toml` 과 `uv.lock` 에 의존성이 있는데 CI 는 그것을 안 읽는다.
**정본이 둘이고, 새 모듈을 쓰는 검사가 들어올 때마다 사람이 맞춰야 했다.**
2026-08-23 에 pyyaml 을 뒤늦게 붙인 것이 그 증거다.

결과: 로컬 283 · CI 216. **67개가 CI 에서 한 번도 안 돌았다.**
그중 `test_route_graph_snaps_nodes_like_build_graph` 는 PR #40 이 2,468줄을
지운 것을 잡을 수 있었던 검사다. 그 PR 은 초록불로 머지됐다.

초록불이 무엇을 보증하는지 모르면 CI 는 없는 것만 못하다 —
있다고 믿게 만들기 때문이다.

IN    .github/workflows/*.yml · pyproject.toml
OUT   없음 (검사)
PARAM 없음
"""
from __future__ import annotations

import json
import re
import shlex
import tomllib
from pathlib import Path, PurePosixPath

import yaml

ROOT = Path(__file__).resolve().parent.parent
WF = sorted((ROOT / ".github/workflows").glob("*.yml"))


def test_ci_installs_from_lock_not_a_handpicked_list():
    bad = []
    for p in WF:
        t = p.read_text(encoding="utf-8")
        body = "\n".join(l for l in t.splitlines()
                         if not l.lstrip().startswith("#"))
        for m in re.finditer(r"pip install\s+(?!-e\s+\.)([^\n]+)", body):
            bad.append(f"  {p.name}: pip install {m.group(1)[:50]}")
    assert not bad, (
        "CI 가 의존성을 손으로 나열한다. uv.lock 이 정본이다.\n"
        + "\n".join(bad)
        + "\n  목록이 둘이면 반드시 어긋난다 — 로컬 283 vs CI 216 (2026-08-24).")


def test_ci_uses_uv_sync():
    hits = [p.name for p in WF
            if "uv sync" in p.read_text(encoding="utf-8")]
    assert hits, "어느 워크플로도 uv sync 를 쓰지 않는다"


def test_ci_runs_everything_through_uv():
    """시스템 python 으로 부르면 uv 가 만든 환경을 안 본다."""
    bad = []
    for p in WF:
        for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            # ★ 2026-08-24 확대. 종전에는 `run:` 바로 뒤만 봤다. 그래서
            #   `run: |` 블록 안의 `if [ -f x ]; then python ...` 를 놓쳤고,
            #   CI 가 `web/data 계보 검사` 에서 ModuleNotFoundError 로 죽었다.
            #   **검사가 사고와 같은 사각을 갖고 있었다.**
            if "uv run" in code or "uv sync" in code:
                continue
            m = re.search(r"(?<![-\w/.])(python3?|pytest|ruff|pip)(?=\s)", code)
            if m:
                bad.append(f"  {p.name}:{i}  {line.strip()[:60]}")
    assert not bad, (
        "CI 가 시스템 인터프리터를 부른다. `uv run` 을 붙여라.\n"
        + "\n".join(bad))


def test_contract_ci_covers_configured_testpaths():
    """CI 전체 검사가 pyproject의 현재 테스트 범위를 빠뜨리지 않는다."""
    contract = (ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8")
    config = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    required = set(config["tool"]["pytest"]["ini_options"]["testpaths"])
    commands = [shlex.split(line.split("uv run pytest", 1)[1])
                for line in contract.splitlines() if "uv run pytest" in line]
    assert any(not [arg for arg in args if not arg.startswith("-")]
               or required <= {arg.rstrip("/") for arg in args}
               for args in commands), "contract CI가 설정된 테스트 범위를 누락했다"


def test_pytest_collects_existing_paths_with_importlib_mode():
    """삭제된 폴더를 수집 대상으로 남기거나 중복 모듈 이름을 혼동하지 않는다."""
    config = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    pytest_config = config["tool"]["pytest"]["ini_options"]
    assert pytest_config["testpaths"], "pytest 수집 범위가 비었다"
    for path in pytest_config["testpaths"]:
        assert (ROOT / path).is_dir(), f"pytest 수집 경로가 없다: {path}"
    assert "--import-mode=importlib" in pytest_config["addopts"]


def test_devcontainer_editor_uses_uv_environment_and_ci_node():
    """편집기와 설치 환경이 갈리거나 로컬 Node가 CI와 달라지는 것을 막는다."""
    container = json.loads((ROOT / ".devcontainer/devcontainer.json").read_text(encoding="utf-8"))
    environment = PurePosixPath(container["containerEnv"]["UV_PROJECT_ENVIRONMENT"])
    interpreter = container["customizations"]["vscode"]["settings"]["python.defaultInterpreterPath"]
    assert environment.is_absolute(), "호스트 workspace의 .venv와 컨테이너 환경을 분리한다"
    assert PurePosixPath(interpreter) == environment / "bin/python"
    contract = yaml.safe_load((ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8"))
    node_versions = {str(step["with"]["node-version"])
                     for job in contract["jobs"].values() for step in job["steps"]
                     if step.get("uses", "").startswith("actions/setup-node@")}
    assert node_versions == {container["features"]["ghcr.io/devcontainers/features/node:2"]["version"]}


def test_verify_covers_configured_python_and_ci_node_tests():
    """로컬 전체 검증이 pytest 정본과 CI의 JS 회귀 범위를 누락하지 않는다."""
    script = (ROOT / "tools/verify.sh").read_text(encoding="utf-8")
    commands = [shlex.split(line) for line in script.splitlines()
                if line.startswith("step ")
                and (" uv run pytest " in line or " node --test " in line)]
    pytest_commands = [args[args.index("uv") + 3:] for args in commands if "pytest" in args]
    assert pytest_commands, "로컬 전체 검증이 pytest를 실행해야 한다"
    configured = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    required = set(configured["tool"]["pytest"]["ini_options"]["testpaths"])
    assert any(not [arg for arg in args if not arg.startswith("-")]
               or required <= {arg.rstrip("/") for arg in args}
               for args in pytest_commands), "명시 경로가 pytest testpaths의 일부를 빠뜨렸다"
    local_js = {arg for args in commands if "node" in args and "--test" in args
                for arg in args if arg.endswith(".mjs")}
    contract = yaml.safe_load((ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8"))
    ci_js = {arg for job in contract["jobs"].values() for step in job["steps"]
             for line in step.get("run", "").splitlines() if "node --test" in line
             for arg in shlex.split(line) if arg.endswith(".mjs")}
    assert ci_js, "CI의 Node 회귀 범위를 찾지 못했다"
    assert ci_js <= local_js, f"로컬 검증에 없는 CI 회귀: {ci_js - local_js}"


def test_scene3d_checks_run_in_contract_ci_and_local_verify():
    """3D 골격 검사가 contract-shared CI와 verify.sh 양쪽에 있다.

    ★ 위 검사는 CI ⊆ 로컬만 보고, test_guards 는 도구 이름만 본다. 인자 없는
      `js_graph_check.mjs` 가 이미 있어서 `scene3d` 줄을 어느 쪽에서 지워도
      기존 검사가 통과한다. 3D 코드는 web/js 밖이라 이 두 줄이 빠지면 검사를
      전혀 받지 않는다.
    """
    wanted = (
        ["node", "tools/js_graph_check.mjs", "scene3d"],
        ["node", "--test", "tests/scene3d_scene_package.test.mjs", "tests/scene3d_placement.test.mjs",
         "tests/scene3d_view_fault.test.mjs", "tests/scene3d_numeric.test.mjs"],
    )
    contract = yaml.safe_load((ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8"))
    ci = [shlex.split(line) for step in contract["jobs"]["contract-shared"]["steps"]
          for line in step.get("run", "").splitlines() if line.strip().startswith("node ")]
    script = (ROOT / "tools/verify.sh").read_text(encoding="utf-8")
    local = [args[args.index("node"):] for args in
             (shlex.split(line) for line in script.splitlines()
              if line.startswith("step ") and " node " in line)]
    for command in wanted:
        assert command in ci, f"contract-shared CI에 없다: {' '.join(command)}"
        assert command in local, f"tools/verify.sh에 없다: {' '.join(command)}"


def test_registered_cctv_snapshot_is_prepared_and_required_in_ci_and_verify():
    """실제 확장 자료 검사 누락이나 clean checkout의 조용한 skip 재발을 막는다."""
    target = "scene3d/cctv/registered-directions.test.mjs"
    prepare = ["uv", "run", "python", "tools/prepare_scene3d.py"]
    check = ["node", "--test", target]
    contract = yaml.safe_load((ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8"))
    steps = contract["jobs"]["contract-shared"]["steps"]
    commands = [(index, shlex.split(line)) for index, step in enumerate(steps)
                for line in step.get("run", "").splitlines()
                if "tools/prepare_scene3d.py" in line or target in line]
    prepared = [index for index, command in commands if command == prepare]
    checked = [index for index, command in commands if command == check]
    assert len(prepared) == len(checked) == 1, "CI는 자료 준비와 등록 좌표 검사를 각각 한 번 실행해야 한다"
    assert prepared[0] < checked[0], "실제 자료를 생성한 다음 검사해야 한다"
    for index in [prepared[0], checked[0]]:
        assert not steps[index].get("if") and not steps[index].get("continue-on-error"), "필수 자료·검사를 생략하거나 실패를 무시하면 안 된다"
    assert str(steps[checked[0]].get("env", {}).get("FIRELANE_REQUIRE_SCENE3D_SNAPSHOTS")) == "1"
    script = (ROOT / "tools/verify.sh").read_text(encoding="utf-8")
    local = [shlex.split(line)[2:] for line in script.splitlines()
             if line.startswith("step ") and ("tools/prepare_scene3d.py" in line or target in line)]
    required_check = ["env", "FIRELANE_REQUIRE_SCENE3D_SNAPSHOTS=1", *check]
    assert prepare in local and required_check in local, "로컬 검증도 실제 자료 준비·skip 금지를 적용해야 한다"
    assert local.index(prepare) < local.index(required_check)
