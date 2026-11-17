"""#484 기존 CCTV 촬영 연결 회귀: 새 Docker PostgreSQL만 만들고 기존 API 회귀를 실행한다.

저장소 루트에서 API·DB 의존성이 설치된 Python으로 실행한다.
기존 컨테이너·DB·.secrets는 사용하지 않는다. Docker 엔진은 미리 실행한다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import secrets
import subprocess
import sys
import time
import uuid
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

ROOT = Path('C:/Users/aica_/AppData/Local/Temp/firelane-484-wall-integration-20261116')
OUTPUT = Path(__file__).resolve().parent


def docker(*args):
    return subprocess.run(["docker", *args], text=True, encoding="utf-8",
                          errors="replace", capture_output=True, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live-http", action="store_true", help="실제 Node→HTTP→DB 검사만 실행")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT)
    options = parser.parse_args()
    output = options.output_dir.resolve()
    if output.is_relative_to(ROOT / "outputs"):
        parser.error("증빙은 outputs/ 밖에 저장하세요.")
    if (output / "postgres-results.json").exists():
        parser.error("기존 결과 보존을 위해 새 --output-dir를 지정하세요.")
    output.mkdir(parents=True, exist_ok=True)
    identity = uuid.uuid4().hex[:12]
    name = f"firelane-487-check-{identity}"
    database = f"firelane_api_test_484_{identity}"
    password = secrets.token_hex(24)
    environment = dict(os.environ, POSTGRES_PASSWORD=password, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1",
                       PYTHONPATH=os.pathsep.join([str(ROOT / "src"), str(ROOT), str(ROOT / "tools")]),
                       FIRELANE_LIVE_HTTP_OUTPUT_DIR=str(output / "live-http"))
    environment.pop("FIRELANE_MODEL_HEALTH_CHECK", None)
    created = False
    report = {"database": "isolated PostgreSQL 18.6", "existing_data_used": False,
              "http": "Node→Uvicorn" if options.live_http else "FastAPI TestClient",
              "ai": "actual B2" if options.live_http else "synthetic test fixtures", "cleanup": "not_started"}
    exit_code = 1
    monitored = ["src/contracts/cctv.py", "src/firelane_api/capture_requests.py",
                 "src/firelane_api/features/capture_requests.py", "tests/test_api_capture_requests.py",
                 "tests/test_api_scenarios_postgres.py", "tests/test_api_photo_analysis.py"]
    def source_hashes():
        return {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in monitored}
    report["source_hashes_before"] = source_hashes()
    report["head"] = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True,
                                     capture_output=True, check=True).stdout.strip()
    try:
        print("Starting isolated PostgreSQL; downloading CI image if needed.", flush=True)
        started = subprocess.run([
            "docker", "run", "--detach", "--rm", "--name", name,
            "--label", "firelane.verification=review-487",
            "--publish", "127.0.0.1::5432",
            "--tmpfs", "/var/lib/postgresql:rw,size=512m",
            "--env", f"POSTGRES_DB={database}", "--env", "POSTGRES_USER=firelane_admin",
            "--env", "POSTGRES_PASSWORD", "postgres:18.6-bookworm",
        ], env=environment, text=True, encoding="utf-8", errors="replace", capture_output=True)
        if started.returncode:
            # Docker 오류에는 DSN이나 비밀번호를 포함하지 않는다.
            (output / "docker-start.txt").write_text(started.stderr.replace(password, "[redacted]"), encoding="utf-8")
            raise RuntimeError("isolated_container_start_failed")
        created = True
        port = int(docker("port", name, "5432/tcp").stdout.strip().rsplit(":", 1)[1])
        report.update(container_name=name, port=port, image="postgres:18.6-bookworm")
        print(f"Owned container {name}, loopback port {port}, tmpfs-only database.", flush=True)
        args = {"host": "127.0.0.1", "port": port, "dbname": database,
                "user": "firelane_admin", "password": password, "connect_timeout": 2}
        deadline = time.monotonic() + 60
        while True:
            try:
                with psycopg.connect(**args, autocommit=True) as connection:
                    assert connection.execute("SELECT current_database(), current_user").fetchone() == (database, "firelane_admin")
                    for role in ("firelane_api", "firelane_readonly"):
                        connection.execute(sql.SQL("CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD {}").format(
                            sql.Identifier(role), sql.Literal(password)))
                    connection.execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
                    connection.execute(sql.SQL("REVOKE CREATE ON DATABASE {} FROM PUBLIC").format(sql.Identifier(database)))
                break
            except psycopg.OperationalError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("isolated_database_not_ready") from None
                time.sleep(1)
        for role, key in (("firelane_admin", "ADMIN"), ("firelane_api", "API"), ("firelane_readonly", "READONLY")):
            environment[f"FIRELANE_API_TEST_{key}_DSN"] = make_conninfo(**{**args, "user": role})
        print("Running capture request API tests on the new database.", flush=True)
        tests = [str(OUTPUT / "live_http_test.py")] if options.live_http else [
            "tests/test_api_capture_requests.py", "tests/test_api_scenarios_postgres.py", "tests/test_api_photo_analysis.py"]
        result = subprocess.run([
            sys.executable, "-m", "pytest", "-c", str(ROOT / "pyproject.toml"), *tests,
            "-q", "--tb=short", f"--junitxml={output / 'postgres-tests.xml'}",
        ], cwd=ROOT, env=environment, text=True, encoding="utf-8", errors="replace",
            capture_output=True, timeout=1200 if options.live_http else 600)
        log = (result.stdout + result.stderr).replace(password, "[redacted]")
        (output / "postgres-tests.txt").write_text(log, encoding="utf-8")
        report["pytest_exit_code"] = result.returncode
        print("\n".join(log.splitlines()[-10:]), flush=True)
        exit_code = result.returncode
    except Exception as error:
        report["error_type"] = type(error).__name__
        print(f"Verification failed: {type(error).__name__}; see evidence files.", flush=True)
    finally:
        if created:
            # 방금 생성한 고유 이름·라벨을 모두 확인한 컨테이너만 종료한다. --rm/tmpfs로 시험 DB도 정리된다.
            try:
                label = docker("inspect", "--format", '{{index .Config.Labels "firelane.verification"}}', name).stdout.strip()
                if label != "review-487" or not name.startswith("firelane-487-check-"):
                    raise RuntimeError("container_identity_mismatch")
                docker("stop", "--time", "5", name)
                report["cleanup"] = "succeeded"
            except Exception as error:
                report["cleanup"] = f"failed:{type(error).__name__}"
                exit_code = 1
        report["source_hashes_after"] = source_hashes()
        report["source_unchanged"] = report["source_hashes_before"] == report["source_hashes_after"]
        (output / "postgres-results.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
