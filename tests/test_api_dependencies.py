"""API 선택 의존성과 실제 PostgreSQL CI 검사가 설치·실행 범위에서 빠지지 않게 한다."""
from __future__ import annotations

import ast
import re
import shlex
import sys
import tomllib
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
IMPORT_DISTRIBUTIONS = {"PIL": "pillow", "yaml": "PyYAML", "ruamel": "ruamel-yaml"}


def undeclared_api_imports(root: Path) -> set[str]:
    """직접 import는 core/api/db 선언에서 제공해야 한다. dev 도구 설치로 숨기지 않는다."""
    config = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    project = config["project"]
    dependencies = list(project.get("dependencies", []))
    for extra in ("api", "db"):
        dependencies.extend(project.get("optional-dependencies", {}).get(extra, []))

    def normalize(name: str) -> str:
        return re.sub(r"[-_.]+", "-", name).lower()

    declared = {normalize(re.match(r"[\w.-]+", value)[0]) for value in dependencies}
    internal = {path.parent.name for path in (root / "src").glob("*/__init__.py")}
    used = set()
    for path in (root / "src/firelane_api").rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            names = []
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                names = [node.module]
            for name in names:
                module = name.split(".")[0]
                if module not in sys.stdlib_module_names and module not in internal:
                    used.add(normalize(IMPORT_DISTRIBUTIONS.get(module, module)))
    return used - declared


def test_api_direct_imports_are_declared():
    missing = undeclared_api_imports(ROOT)
    assert not missing, f"API가 직접 쓰지만 core/api/db에 선언되지 않은 의존성: {sorted(missing)}"


def test_api_import_guard_ignores_internal_but_not_dev_only_dependencies(tmp_path):
    for name in ("firelane_api", "firelane", "contracts"):
        package = tmp_path / "src" / name
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("", encoding="utf-8")
    (tmp_path / "src/firelane_api/app.py").write_text(
        "import json, firelane, contracts\nfrom . import auth\n"
        "from pydantic_core import PydanticCustomError\nimport psycopg\n"
        "import yaml\nimport dev_only_client\n",
        encoding="utf-8",
    )
    (tmp_path / "pyproject.toml").write_text(
        '[project]\ndependencies = ["PyYAML>=6"]\n'
        '[project.optional-dependencies]\napi = ["pydantic-core>=1"]\n'
        'db = ["psycopg[binary]>=3"]\ndev = ["dev-only-client>=1"]\n',
        encoding="utf-8",
    )
    assert undeclared_api_imports(tmp_path) == {"dev-only-client"}


def test_ci_runs_postgres_tests_with_an_isolated_database():
    """환경 누락으로 모든 DB 시험이 skip되어 CI가 통과하는 상황을 방지한다."""
    workflow = yaml.safe_load((ROOT / ".github/workflows/contract.yml").read_text(encoding="utf-8"))
    job = workflow["jobs"]["contract-shared"]
    database = job["services"]["postgres"]["env"]["POSTGRES_DB"]
    assert re.fullmatch(r"firelane_api_test_[a-z0-9_]+", database)
    candidates = [step for step in job["steps"]
                  if "tests/test_api_postgres.py" in shlex.split(step.get("run", ""))]
    assert candidates, "실제 PostgreSQL 시험을 실행하는 CI 단계가 없습니다."
    dsn_keys = {
        "FIRELANE_API_TEST_ADMIN_DSN", "FIRELANE_API_TEST_API_DSN", "FIRELANE_API_TEST_READONLY_DSN",
    }
    for step in candidates:
        assert "if" not in step and not step.get("continue-on-error", False)
        environment = step.get("env", {})
        for key in dsn_keys:
            assert environment.get(key, "").endswith(f"/{database}"), f"{key}: 전용 DB 연결 누락"
    assert not (dsn_keys & set(job.get("env", {}))), "일반 테스트에는 DB 연결을 전역 주입하지 않습니다."
