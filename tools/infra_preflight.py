#!/usr/bin/env python3
"""공통 API·DB·웹을 켜기 전 실행 환경 점검(#256). 아무것도 바꾸지 않는다.

    uv run --no-sync python tools/infra_preflight.py                    # 기본 API·DB·웹
    uv run --no-sync python tools/infra_preflight.py --with storage     # PC의 S3 연결 포함
    uv run --no-sync python tools/infra_preflight.py --with local-storage   # 로컬 시연용 사진 폴더
    uv run --no-sync python tools/infra_preflight.py --with ai          # 선택형 AI 모델 포함
    uv run --no-sync python tools/infra_preflight.py --with scene3d-capture  # 웹의 3D 촬영 저장 전달
    uv run --no-sync python tools/infra_preflight.py --check-db

Compose 프로젝트 이름은 -p 없는 `docker compose`가 쓸 이름을 Compose에게 직접 묻는다
(COMPOSE_PROJECT_NAME·`.env`·폴더 이름 규칙을 다시 구현하지 않는다). 다른 이름으로 실행
중이면 --project로 지정한다.

`docker compose config --quiet`는 비밀 파일이 없어도 통과하고, API는 설정 오류를 시작
뒤에야 알려 준다. 이 도구는 그 전에 무엇이 빠졌는지와 고치는 방법을 한 번에 보여 준다.

    docker      Docker 엔진 응답, 선택한 Compose 파일 조합의 해석
    secrets     DB 비밀번호 파일 형식, 토큰 파일 검증과 유효 토큰 수, S3·로컬 저장 설정 형식·임시 인증 파일
    env         대기 상한(FIRELANE_API_IDEMPOTENCY_WAIT_MS)·AI 모델 경로·로컬 사진 폴더
    ports       API·웹·DB 포트를 누가 쓰는지(같은 프로젝트 컨테이너/다른 프로그램, #217 R11)
    scene3d     (--with scene3d-capture) 촬영 요청을 받을 serve.py --scene3d 8011 실행 여부
    state       프로젝트 컨테이너 상태, 기존 DB 볼륨 존재
    db          (--check-db) 조회 전용 계정으로 적용된 마이그레이션과 저장소 최신 번호 대조

비밀번호·토큰·키 값과 경로의 내용은 출력하지 않는다. 기존 검증 함수(db_config,
TokenRegistry, storage_config, segment_photo, serve)를 재사용하며 별도 규칙을 만들지 않는다.
stdout은 한 줄 key=value 사건, stderr는 사람이 읽는 안내다. FAIL이 있으면 1을 반환한다.

IN    .secrets/, Docker, 환경변수, (--check-db) 로컬 PostgreSQL
OUT   점검 결과(stdout 사건·stderr 안내)
PARAM DEFAULT_PORTS(API·웹·DB의 로컬 기본 포트, docker-compose.yml과 같음),
      SCENE3D_CAPTURE_PORT(3D 촬영 저장 전달 포트, infra/web/scene3d-capture.local.conf와 같음)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import socket
import subprocess
import sys
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from console_output import safe_stdout

from firelane.db_config import (
    ADMIN_ROLE,
    API_ROLE,
    MIGRATION_SCHEMA,
    MIGRATOR_ROLE,
    READONLY_ROLE,
    local_db_connect_args,
    password_file,
    read_password_file,
)

ROOT = Path(__file__).resolve().parents[1]
SECRETS = ROOT / ".secrets"
COMPOSE_FILES = {
    "storage": "infra/api/compose.storage.yml",
    "local-storage": "infra/api/compose.local-storage.yml",
    "ai": "infra/api/compose.ai.yml",
    "scene3d-capture": "infra/web/compose.local-scene3d-capture.yml",
}
# docker-compose.yml의 로컬 기본 공개 포트. API는 FIRELANE_API_PORT로 바꿀 수 있다.
DEFAULT_PORTS = {"api": 8001, "web": 8080, "db": 15432}
# infra/web/scene3d-capture.local.conf가 3D 촬영 요청을 넘기는 serve.py --scene3d 포트.
SCENE3D_CAPTURE_PORT = 8011
PASS, WARN, FAIL, SKIP = "pass", "warn", "fail", "skip"


def _run(args: list[str], timeout: float = 30) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(args, capture_output=True, timeout=timeout, check=False, cwd=ROOT)


def compose_files(extras: list[str]) -> list[str]:
    files = ["-f", "docker-compose.yml"]
    for extra in extras:
        files += ["-f", COMPOSE_FILES[extra]]
    return files


def compose_project(run: Callable, extras: list[str]) -> str | None:
    """-p 없는 docker compose가 쓸 프로젝트 이름. Compose에게 직접 묻고, 모르면 None.

    `.env`의 주석·export·변수 치환과 셸 환경변수 우선순위를 Compose가 해석한 그대로 쓴다.
    --no-interpolate라 선택 구성의 필수 변수가 비어 있어도 이름은 얻는다. 폴더 이름이 다른
    복사본·worktree가 남의 프로젝트·DB 볼륨을 보지 않게 한다.
    """
    try:
        result = run(["docker", "compose", *compose_files(extras), "config", "--no-interpolate",
                      "--format", "json"])
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    try:
        name = json.loads(result.stdout).get("name")
    except (ValueError, AttributeError):
        return None
    return name if isinstance(name, str) and name else None


# 점검이 보는 Compose 보간 값. Compose는 셸 환경을 `.env`보다 먼저 쓴다.
COMPOSE_VARIABLES = ("FIRELANE_API_IDEMPOTENCY_WAIT_MS", "FIRELANE_LOCAL_OBJECTS_DIR",
                     "FIRELANE_AI_MODEL_DIR", "FIRELANE_API_PORT")


def compose_environment(run: Callable, project: str | None, extras: list[str]) -> dict[str, str] | None:
    """Compose가 보간에 실제로 쓰는 값(셸 환경 + `.env`). 해석하지 못하면 None(셸 환경으로 본다).

    셸에 내보내지 않고 `.env`에만 적은 값도 Compose는 적용하므로 같은 값을 검사한다(#317 검토).
    출력에는 다른 환경변수도 섞여 있어 필요한 이름만 남기고 화면·로그에 내보내지 않는다.
    """
    name = ["-p", project] if project else []
    try:
        result = run(["docker", "compose", *name, *compose_files(extras), "--profile", "api",
                      "config", "--environment"])
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    values = {}
    for line in result.stdout.decode("utf-8", "replace").splitlines():
        key, separator, value = line.partition("=")
        if separator and key in COMPOSE_VARIABLES:
            values[key] = value
    return values


def setting(environment: dict[str, str] | None, name: str) -> str:
    return os.environ.get(name, "") if environment is None else environment.get(name, "")


class Report:
    def __init__(self) -> None:
        self.results: list[tuple[str, str, str]] = []

    def add(self, name: str, status: str, reason: str, message: str) -> None:
        self.results.append((name, status, reason))
        try:
            print(f"event=preflight_check name={name} status={status} reason={reason}", flush=True)
            mark = {PASS: "PASS", WARN: "WARN", FAIL: "FAIL", SKIP: "SKIP"}[status]
            print(f"[{mark}] {name}: {message}", file=sys.stderr, flush=True)
        except (OSError, ValueError):
            pass

    def summary(self) -> int:
        counts = {status: sum(1 for _, s, _ in self.results if s == status)
                  for status in (PASS, WARN, FAIL, SKIP)}
        try:
            print("event=preflight_summary " + " ".join(f"{k}={v}" for k, v in counts.items()), flush=True)
        except (OSError, ValueError):
            pass
        return 1 if counts[FAIL] else 0


def check_docker(report: Report, run: Callable, project: str | None, extras: list[str]) -> bool:
    try:
        result = run(["docker", "version", "--format", "{{.Server.Version}}"], timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        result = None
    if result is None or result.returncode != 0:
        report.add("docker_engine", FAIL, "engine_unavailable",
                   "Docker 엔진에 연결하지 못했습니다. Docker Desktop(서버는 docker 서비스)을 시작하세요.")
        return False
    report.add("docker_engine", PASS, "ready", f"Docker 엔진 {result.stdout.decode().strip()}")
    name = ["-p", project] if project else []
    config = run(["docker", "compose", *name, *compose_files(extras), "--profile", "api", "config", "--quiet"])
    if config.returncode != 0:
        missing = re.search(rb"required variable (\w+)", config.stderr)
        hint = f" 환경변수 {missing.group(1).decode()}를 설정하세요." if missing else ""
        report.add("compose_config", FAIL, "config_invalid",
                   f"Compose 파일 조합을 해석하지 못했습니다.{hint}")
    else:
        report.add("compose_config", PASS, "parsed",
                   "Compose 파일 조합 해석 성공(비밀 파일·인증·실행 성공은 아래에서 따로 확인)")
    return True


def check_secrets(report: Report, extras: list[str], now: datetime) -> None:
    for role, required in ((ADMIN_ROLE, True), (API_ROLE, True), (MIGRATOR_ROLE, False),
                           (READONLY_ROLE, False)):
        path = password_file(ROOT, role)
        name = f"secret_{path.stem}"
        try:
            read_password_file(path)
        except ValueError:
            status = FAIL if required else WARN
            use = "API·DB 실행" if required else "마이그레이션·권한 검사"
            report.add(name, status, "missing_or_invalid",
                       f".secrets/{path.name}가 없거나 형식이 틀립니다({use}에 필요, MASTER §18-9).")
        else:
            report.add(name, PASS, "format_ok", f".secrets/{path.name} 형식 확인(내용은 출력하지 않음)")
    check_tokens(report, SECRETS / "api_tokens.json", now)
    if "storage" in extras:
        check_storage(report)
    if "local-storage" in extras:
        check_local_storage(report)


def check_tokens(report: Report, path: Path, now: datetime) -> None:
    from firelane_api.auth import TokenRegistry

    try:
        TokenRegistry.from_file(path)
        entries = json.loads(path.read_text(encoding="utf-8"))["tokens"]
    except (OSError, ValueError, KeyError):
        report.add("secret_api_tokens", FAIL, "missing_or_invalid",
                   ".secrets/api_tokens.json이 없거나 형식이 틀립니다. "
                   "`python tools/api_tokens.py issue ... --create`로 만드세요.")
        return
    active = [item for item in entries if not item.get("revoked") and not item.get("disabled")
              and datetime.fromisoformat(item["expires_at"].replace("Z", "+00:00")) > now]
    if not active:
        report.add("secret_api_tokens", WARN, "no_active_token",
                   f"토큰 파일은 정상이지만 유효한 토큰이 없습니다(전체 {len(entries)}개). "
                   "API를 호출하려면 tools/api_tokens.py issue로 발급하세요.")
        return
    soonest = min(item["expires_at"] for item in active)
    report.add("secret_api_tokens", PASS, "active_tokens",
               f"유효 토큰 {len(active)}개, 가장 빠른 만료 {soonest}")


def check_storage(report: Report) -> None:
    from firelane_api.storage_config import read_storage_settings

    try:
        settings = read_storage_settings(SECRETS / "storage.json")
    except ValueError:
        report.add("secret_storage_config", FAIL, "missing_or_invalid",
                   ".secrets/storage.json이 없거나 값이 비어 있습니다(제한값 null 포함). "
                   "README의 로컬 API의 S3 연결 준비 표대로 채우세요.")
    else:
        if getattr(settings, "backend", None) == "local":
            report.add("secret_storage_config", FAIL, "local_config_in_s3_file",
                       ".secrets/storage.json은 S3 설정 자리입니다. 로컬 폴더 설정은 "
                       ".secrets/storage.local.json에 두고 --with local-storage로 실행하세요.")
        elif settings.profile_name is None:
            report.add("secret_storage_config", FAIL, "ec2_profile_on_pc",
                       "PC용 S3 설정에 profile_name이 null입니다. PC는 제한 역할 프로필 이름을 씁니다.")
        else:
            report.add("secret_storage_config", PASS, "format_ok",
                       f"S3 설정 형식 확인(프로필 {settings.profile_name}). 실제 접근은 API health가 확인")
    credentials = SECRETS / "aws_storage_credentials"
    if not credentials.is_file():
        report.add("secret_aws_credentials", FAIL, "missing",
                   "임시 인증 파일 .secrets/aws_storage_credentials가 없습니다. "
                   "README의 Docker API에 S3 설정 추가 절의 내보내기 명령을 실행하세요.")
    else:
        age_h = (datetime.now(UTC).timestamp() - credentials.stat().st_mtime) / 3600
        status = WARN if age_h > 1 else PASS
        report.add("secret_aws_credentials", status, "present",
                   f"임시 인증 파일 있음(만든 지 {age_h:.1f}시간). 만료됐으면 다시 내보내세요.")


def check_local_storage(report: Report) -> None:
    """로컬 시연용 사진 저장 설정(DECISIONS §318). AWS 인증 파일은 보지 않는다."""
    from firelane_api.storage_config import read_storage_settings

    try:
        settings = read_storage_settings(SECRETS / "storage.local.json")
    except ValueError:
        settings = None
    if getattr(settings, "backend", None) != "local":
        report.add("secret_local_storage_config", FAIL, "missing_or_invalid",
                   ".secrets/storage.local.json이 없거나 값이 비어 있습니다(제한값 null 포함). "
                   "infra/api/storage.local.example.json을 복사해 크기 상한을 채우세요.")
        return
    trial = "시험 기간 마스킹 예외 켬(DECISIONS §316)" if settings.privacy_review else "사진 저장은 409"
    report.add("secret_local_storage_config", PASS, "format_ok",
               f"로컬 저장 설정 형식 확인(컨테이너 폴더 {settings.root}, {trial})")


def check_env(report: Report, extras: list[str], environment: dict[str, str] | None = None) -> None:
    wait = setting(environment, "FIRELANE_API_IDEMPOTENCY_WAIT_MS")
    if not wait.strip():
        report.add("env_idempotency_wait", WARN, "unset",
                   "FIRELANE_API_IDEMPOTENCY_WAIT_MS가 없어 Docker API는 시작 시 멈춥니다. "
                   "로컬 시험은 README의 예시값을 지정하세요(운영값은 #243 미정).")
    elif not wait.strip().isdigit() or int(wait) < 1:
        report.add("env_idempotency_wait", FAIL, "invalid", "대기 상한은 1 이상의 정수(ms)여야 합니다.")
    else:
        report.add("env_idempotency_wait", PASS, "set", f"대기 상한 {int(wait)}ms(로컬 시험값)")
    if "ai" in extras:
        check_model(report, setting(environment, "FIRELANE_AI_MODEL_DIR"))
    if "local-storage" in extras:
        from firelane_api.local_store import MARKER_NAME

        folder = setting(environment, "FIRELANE_LOCAL_OBJECTS_DIR")
        if not folder.strip() or not Path(folder).is_absolute() or not Path(folder).is_dir():
            report.add("env_local_objects_dir", FAIL, "missing",
                       "FIRELANE_LOCAL_OBJECTS_DIR에 저장소 밖의 이미 있는 절대 경로 폴더를 지정하세요.")
        elif ROOT == Path(folder).resolve() or ROOT in Path(folder).resolve().parents:
            report.add("env_local_objects_dir", FAIL, "inside_repository",
                       "사진 폴더가 저장소 안에 있습니다. 사진을 커밋하지 않도록 저장소 밖 폴더를 쓰세요.")
        elif not (Path(folder) / MARKER_NAME).is_file():
            report.add("env_local_objects_dir", FAIL, "unmarked",
                       "사진 폴더에 표시 파일 .firelane-local-objects가 없습니다. 경로 오타가 아닌지 확인하고, "
                       "의도한 폴더면 README '로컬 시연용 사진 저장(폴더)'의 명령으로 한 번 만드세요.")
        else:
            report.add("env_local_objects_dir", PASS, "set", "로컬 사진 폴더 있음(경로는 출력하지 않음)")


def check_model(report: Report, model_dir: str) -> None:
    from segment_photo import PreviewError, verify_model_files

    if not model_dir.strip():
        report.add("env_ai_model_dir", FAIL, "unset", "FIRELANE_AI_MODEL_DIR에 기존 모델 폴더를 지정하세요.")
        return
    try:
        verify_model_files(Path(model_dir))
    except (PreviewError, OSError, ValueError):
        report.add("env_ai_model_dir", FAIL, "model_invalid",
                   "모델 폴더의 세 파일이 없거나 고정 지문과 다릅니다(web/README의 로컬 사진 AI 분석).")
    else:
        report.add("env_ai_model_dir", PASS, "model_verified", "고정 모델 세 파일과 가중치 지문 확인")


def listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def check_ports(report: Report, run: Callable, project: str | None, docker_ok: bool,
                environment: dict[str, str] | None = None) -> None:
    ports = dict(DEFAULT_PORTS)
    api_port = setting(environment, "FIRELANE_API_PORT").strip()
    if api_port.isdigit():
        ports["api"] = int(api_port)
    for service, port in ports.items():
        if not listening(port):
            report.add(f"port_{service}", PASS, "free", f"127.0.0.1:{port} 비어 있음")
            continue
        owner = ""
        if docker_ok:
            result = run(["docker", "ps", "--filter", f"publish={port}", "--format",
                          '{{.Names}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}'])
            owner = result.stdout.decode("utf-8", "replace").strip().splitlines()[0] if result.stdout.strip() else ""
        parts = owner.split("|") if owner else []
        if len(parts) == 3 and parts[1] == project and parts[2] == service:
            report.add(f"port_{service}", PASS, "used_by_project",
                       f"127.0.0.1:{port}은 이 프로젝트의 {parts[0]}가 사용 중(이미 실행 중)")
        elif parts:
            report.add(f"port_{service}", WARN, "used_by_other_container",
                       f"127.0.0.1:{port}을 다른 컨테이너 {parts[0]}가 사용 중입니다. 종료하지 말고 용도를 확인하세요.")
        else:
            report.add(f"port_{service}", WARN, "used_by_other_program",
                       f"127.0.0.1:{port}을 Docker 밖의 프로그램이 사용 중입니다(옛 개발 서버일 수 있음, #217 R11). "
                       f"Get-NetTCPConnection -LocalPort {port} -State Listen으로 확인하고 임의로 종료하지 마세요.")


def check_scene3d_capture(report: Report) -> None:
    """3D 촬영 요청을 넘겨받을 serve.py --scene3d가 이 PC에서 실행 중인가(DECISIONS §320)."""
    import serve

    port = SCENE3D_CAPTURE_PORT
    kind = serve.find_existing_server(port, "scene3d")
    start = f"uv run --no-sync python tools/serve.py --scene3d {port}"
    if kind == "same_code":
        report.add("scene3d_capture_server", PASS, "running",
                   f"127.0.0.1:{port}에서 이 폴더의 serve.py --scene3d 실행 중")
    elif kind is None:
        report.add("scene3d_capture_server", WARN, "not_running",
                   f"127.0.0.1:{port}에 serve.py --scene3d가 없어 3D 촬영 저장만 502가 됩니다. "
                   f"별도 터미널에서 {start}를 실행하세요.")
    elif kind in {"other_code", "other_folder"}:
        report.add("scene3d_capture_server", WARN, kind,
                   f"127.0.0.1:{port}의 serve.py --scene3d가 다른 코드·폴더입니다. 그 서버를 Ctrl+C로 끈 뒤 "
                   f"이 폴더에서 {start}를 실행하세요.")
    else:
        report.add("scene3d_capture_server", FAIL, kind,
                   f"127.0.0.1:{port}을 serve.py --scene3d가 아닌 프로그램이 사용 중이라 3D 촬영 요청이 그쪽으로 "
                   f"갑니다. 임의로 종료하지 말고 용도를 확인하세요(Get-NetTCPConnection -LocalPort {port} -State Listen).")


def check_state(report: Report, run: Callable, project: str) -> None:
    result = run(["docker", "ps", "--all", "--filter", f"label=com.docker.compose.project={project}",
                  "--format", '{{.Label "com.docker.compose.service"}}|{{.State}}|{{.Status}}'])
    rows = sorted(line.split("|") for line in result.stdout.decode("utf-8", "replace").splitlines()
                  if line.count("|") == 2)
    if rows:
        report.add("project_containers", PASS, "listed",
                   f"'{project}' 컨테이너: " + ", ".join(f"{service} {state}" for service, state, _ in rows))
    else:
        report.add("project_containers", PASS, "none", f"'{project}' 프로젝트 컨테이너가 아직 없습니다.")
    volume = f"{project}_postgres_data"
    exists = run(["docker", "volume", "inspect", volume, "--format", "{{.CreatedAt}}"])
    if exists.returncode == 0:
        report.add("db_volume", PASS, "exists", f"기존 DB 볼륨 {volume} 사용(생성 {exists.stdout.decode().strip()})")
    else:
        report.add("db_volume", WARN, "missing",
                   f"DB 볼륨 {volume}이 없습니다. 처음이면 빈 DB가 새로 만들어집니다. "
                   "기존 DB를 쓰려면 -p 프로젝트 이름을 확인하세요.")


def repository_revisions() -> tuple[set[str], set[str]]:
    """migrations/versions의 revision·down_revision으로 (전체 번호, 최신 번호)를 찾는다."""
    revisions, parents = set(), set()
    for path in (ROOT / "migrations" / "versions").glob("*.py"):
        text = path.read_text(encoding="utf-8")
        revision = re.search(r'^revision: str = "([0-9a-f]+)"', text, re.M)
        down = re.search(r'^down_revision: .*?= (.+)$', text, re.M)
        if revision:
            revisions.add(revision.group(1))
        if down:
            parents.update(re.findall(r'"([0-9a-f]+)"', down.group(1)))
    return revisions, revisions - parents


def check_migrations(report: Report) -> None:
    try:
        import psycopg
    except ImportError:
        report.add("db_migrations", SKIP, "psycopg_missing", "db 선택 의존성이 없어 건너뜁니다(uv sync --all-extras).")
        return
    known, heads = repository_revisions()
    try:
        password = read_password_file(password_file(ROOT, READONLY_ROLE))
        with psycopg.connect(**local_db_connect_args(user=READONLY_ROLE, password=password)) as connection:
            rows = connection.execute(
                f"SELECT version_num FROM {MIGRATION_SCHEMA}.alembic_version").fetchall()
    except ValueError:
        report.add("db_migrations", SKIP, "readonly_password_missing", "조회 전용 비밀번호 파일이 없어 건너뜁니다.")
        return
    except psycopg.Error as exc:
        report.add("db_migrations", FAIL, f"db_error_{exc.sqlstate or 'connect'}",
                   "조회 전용 계정으로 DB에 접속·조회하지 못했습니다. DB 실행·계정·마이그레이션 상태를 확인하세요.")
        return
    current = {row[0] for row in rows}
    if current == heads:
        report.add("db_migrations", PASS, "at_head", f"마이그레이션 최신({', '.join(sorted(heads))})")
    elif current <= known:
        report.add("db_migrations", WARN, "behind",
                   f"DB {sorted(current) or '없음'}, 저장소 최신 {sorted(heads)}. 먼저 "
                   "tools/db_backup.py로 백업한 뒤 README 순서대로 upgrade head를 적용하세요.")
    else:
        report.add("db_migrations", FAIL, "unknown_revision",
                   f"DB {sorted(current)}는 저장소에 없는 번호입니다. 다른 브랜치의 마이그레이션이 "
                   "적용됐는지 확인하세요(되돌리지 말고 담당자와 확인).")


def main(argv: list[str] | None = None, *, run: Callable = _run) -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description="FireLane 실행 전 점검(읽기 전용)")
    parser.add_argument("--project", help="Compose 프로젝트 이름(기본: -p 없는 docker compose와 같은 이름)")
    parser.add_argument("--with", dest="extras", action="append", default=[],
                        choices=sorted(COMPOSE_FILES), help="함께 쓸 선택 구성")
    parser.add_argument("--check-db", action="store_true", help="조회 전용 계정으로 마이그레이션 상태 확인")
    args = parser.parse_args(argv)
    report = Report()
    now = datetime.now(UTC)
    project, source = (args.project, "--project") if args.project else (
        compose_project(run, args.extras), "docker compose")
    if project:
        report.add("compose_project", PASS, "selected", f"Compose 프로젝트 '{project}'({source})")
    else:
        report.add("compose_project", WARN, "unresolved",
                   "docker compose로 프로젝트 이름을 확인하지 못해 컨테이너·DB 볼륨 확인을 건너뜁니다. "
                   "docker CLI와 Compose 파일을 확인하거나 --project로 지정하세요.")
    docker_ok = check_docker(report, run, project, args.extras)
    environment = compose_environment(run, project, args.extras) if docker_ok else None
    check_secrets(report, args.extras, now)
    check_env(report, args.extras, environment)
    check_ports(report, run, project, docker_ok, environment)
    if "scene3d-capture" in args.extras:
        check_scene3d_capture(report)
    if docker_ok and project:
        check_state(report, run, project)
    if args.check_db:
        check_migrations(report)
    return report.summary()


if __name__ == "__main__":
    raise SystemExit(main())
