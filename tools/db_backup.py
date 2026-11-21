#!/usr/bin/env python3
"""PostgreSQL 백업과 격리된 임시 DB 복원 확인(#255, PLAN #108).

    python tools/db_backup.py backup --project fire-lane --out-dir <저장소 밖 폴더>
    python tools/db_backup.py restore-check --backup-dir <backup이 만든 폴더>

backup은 실행 중인 Compose `db` 컨테이너 안의 pg_dump로 DB 전체를 custom 형식으로
받고, pg_dumpall로 비밀번호를 뺀 계정 정의를 함께 저장한다. 컨테이너 안의 로컬 소켓
인증을 쓰므로 비밀번호 파일을 읽지 않는다. 백업 전후에 같은 스냅숏(표별 행 수·내용
지문, 구조·소유자·권한 목록)을 만들고, 둘이 같을 때만 복원 대조의 기준으로 쓴다
(source_stable). 다르면 백업 중 쓰기가 있었다는 뜻이며 다시 받아야 한다.

restore-check는 같은 PostgreSQL 이미지로 네트워크 없는 임시 컨테이너(tmpfs)를 만들고
계정 정의 → pg_restore(한 트랜잭션, 첫 오류에서 중단) 순서로 복원한 뒤 같은 스냅숏을
계산해 manifest와 대조한다. 끝나면 임시 컨테이너를 지우고 남지 않았는지 다시 확인한다.
기존 DB·볼륨에는 쓰지 않는다.

정하지 않는 것: 백업 주기·보관기간·운영 복구 절차는 미정이다(PLAN #108). 오래된 백업을
지우거나 기존 DB에 덮어쓰는 복구 명령을 두지 않는다. 사진 파기 기록과의 대조는 파기
기능이 생긴 뒤 연결한다(#255).

백업 파일에는 서비스 자료가 들어 있다. 저장소 안에는 만들지 않으며 공유하지 않는다.
stdout에는 한 줄 key=value 사건, stderr에는 사람이 읽는 안내를 쓴다. pg_dump·psql 오류
원문은 화면에 내지 않고 백업 폴더(자료와 같은 보호 범위)의 diagnostics.log에만 남긴다.

외부 패키지 없이 표준 라이브러리와 docker CLI만 쓴다. EC2처럼 프로젝트 가상환경이 없는
서버에서도 `sudo PYTHONPATH=src python3 tools/db_backup.py ...`로 실행하도록 Python 3.9
문법을 지킨다.

IN    docker CLI, 실행 중인 Compose db 컨테이너(backup), 백업 폴더(restore-check)
OUT   백업 폴더(firelane.dump·roles.sql·manifest.json·SHA256SUMS), restore-check-*.json
PARAM SNAPSHOT_SQL(대조 항목), READY_TIMEOUT_S(임시 DB 준비 대기 상한)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

from console_output import safe_stdout

from firelane.db_config import ADMIN_ROLE, DATA_SCHEMAS, DATABASE, MIGRATION_SCHEMA

ROOT = Path(__file__).resolve().parents[1]
# EC2 기본 python3(3.9)에는 datetime.UTC가 없어 같은 값을 직접 둔다.
UTC = timezone.utc  # noqa: UP017

FORMAT = "firelane.db-backup.v1"
CONSTRAINT_COMPARISON_VERSION = "postgres-pretty-v1"
DUMP_NAME = "firelane.dump"
ROLES_NAME = "roles.sql"
MANIFEST_NAME = "manifest.json"
CHECKSUMS_NAME = "SHA256SUMS"
DIAGNOSTICS_NAME = "diagnostics.log"

# 스냅숏 대상 스키마. public은 실수로 만든 객체를 놓치지 않으려고 함께 본다.
SNAPSHOT_SCHEMAS = (*DATA_SCHEMAS, MIGRATION_SCHEMA, "public")

# 임시 DB가 연결을 받을 때까지 기다리는 상한. 작은 시험 DB 기준의 도구 값이다.
READY_TIMEOUT_S = 90
TEMP_LABEL = "firelane.purpose=db-restore-check"
CHUNK = 1024 * 1024

# 비교용 스냅숏. 한 행이 JSON 배열 한 줄이다. 행 내용은 지문(md5)만 내보낸다.
# 시간·숫자 표현을 고정해 원본과 복원본이 같은 글자로 비교되게 한다.
# 열 순서는 삭제된 열의 attnum 빈칸이 복원 때 사라지므로 살아 있는 열의 순번을 쓴다.
SNAPSHOT_SQL = r"""
SET TimeZone TO 'UTC';
SET DateStyle TO 'ISO, YMD';
SET IntervalStyle TO 'postgres';
SET extra_float_digits TO 3;
SET bytea_output TO 'hex';
SET search_path TO pg_catalog;
SELECT json_build_array('database', d.datname, pg_get_userbyid(d.datdba),
       pg_encoding_to_char(d.encoding), d.datcollate, d.datctype, coalesce(d.datacl::text, ''))::text
  FROM pg_database d WHERE d.datname = current_database();
SELECT json_build_array('role', r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole,
       r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls, r.rolconnlimit)::text
  FROM pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY r.rolname;
SELECT json_build_array('membership', g.rolname, m.rolname, am.admin_option)::text
  FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
  WHERE g.rolname !~ '^pg_' ORDER BY g.rolname, m.rolname;
SELECT json_build_array('schema', n.nspname, pg_get_userbyid(n.nspowner), coalesce(n.nspacl::text, ''))::text
  FROM pg_namespace n WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) ORDER BY n.nspname;
SELECT json_build_array('relation', n.nspname || '.' || c.relname, c.relkind,
       pg_get_userbyid(c.relowner), coalesce(c.relacl::text, ''), c.relrowsecurity)::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  ORDER BY n.nspname, c.relname;
SELECT json_build_array('column', n.nspname || '.' || c.relname,
       row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum), a.attname,
       format_type(a.atttypid, a.atttypmod), a.attnotnull, coalesce(pg_get_expr(d.adbin, d.adrelid), ''),
       a.attidentity, a.attgenerated, coalesce(a.attacl::text, ''))::text
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY n.nspname, c.relname, a.attnum;
SELECT json_build_array(def.kind, n.nspname || '.' || c.relname, con.conname, con.contype,
       def.definition)::text
  FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL (VALUES
       ('constraint', pg_get_constraintdef(con.oid)),
       ('check_comparison', CASE WHEN con.contype = 'c' THEN pg_get_constraintdef(con.oid, true) END)
  ) AS def(kind, definition)
  WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND def.definition IS NOT NULL
  ORDER BY n.nspname, c.relname, con.conname, def.kind;
SELECT json_build_array('index', i.schemaname || '.' || i.indexname, i.tablename, i.indexdef)::text
  FROM pg_indexes i WHERE i.schemaname = ANY(string_to_array(:'schemas', ','))
  ORDER BY i.schemaname, i.indexname;
SELECT json_build_array('trigger', n.nspname || '.' || c.relname, t.tgname, pg_get_triggerdef(t.oid))::text
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE NOT t.tgisinternal AND n.nspname = ANY(string_to_array(:'schemas', ','))
  ORDER BY n.nspname, c.relname, t.tgname;
SELECT json_build_array('function',
       n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
       pg_get_userbyid(p.proowner), coalesce(p.proacl::text, ''), md5(pg_get_functiondef(p.oid)))::text
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prokind IN ('f', 'p') AND n.nspname = ANY(string_to_array(:'schemas', ','))
  ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid);
SELECT json_build_array('default_acl', pg_get_userbyid(d.defaclrole), coalesce(n.nspname, ''),
       d.defaclobjtype, coalesce(d.defaclacl::text, ''))::text
  FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
  ORDER BY pg_get_userbyid(d.defaclrole), n.nspname, d.defaclobjtype;
SELECT format('SELECT json_build_array(%L, %L, count(*), coalesce(md5(string_agg(h, %L ORDER BY h)), %L))::text'
              ' FROM (SELECT md5(t::text) AS h FROM %I.%I AS t) AS s',
              'rows', n.nspname || '.' || c.relname, '', '', n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND c.relkind IN ('r', 'p', 'm')
  ORDER BY n.nspname, c.relname
\gexec
SELECT format('SELECT json_build_array(%L, %L, last_value, is_called)::text FROM %I.%I',
              'sequence_state', n.nspname || '.' || c.relname, n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ANY(string_to_array(:'schemas', ',')) AND c.relkind = 'S'
  ORDER BY n.nspname, c.relname
\gexec
SELECT format('SELECT json_build_array(%L, version_num)::text FROM %I.%I ORDER BY version_num',
              'alembic_version', :'migration_schema', 'alembic_version')
 WHERE to_regclass(format('%I.%I', :'migration_schema', 'alembic_version')) IS NOT NULL
\gexec
"""


class ToolError(Exception):
    """사용자에게 고정 사유 코드와 안내만 보여 주는 실패. reported면 사건을 이미 남겼다."""

    def __init__(self, stage: str, reason: str, hint: str) -> None:
        super().__init__(reason)
        self.stage = stage
        self.reason = reason
        self.hint = hint
        self.reported = False


Runner = Callable[..., "subprocess.CompletedProcess[bytes]"]


def _run(args: list[str], *, input_bytes: bytes | None = None, stdin=None,
         timeout: float | None = None) -> subprocess.CompletedProcess[bytes]:
    """docker CLI를 바이트로 실행한다. Windows 콘솔 인코딩으로 바꾸지 않는다."""
    if input_bytes is not None and stdin is not None:
        raise ValueError("pass either input_bytes or stdin")
    return subprocess.run(
        args, input=input_bytes, stdin=stdin, capture_output=True, timeout=timeout, check=False,
    )


def emit(event: str, **fields: object) -> None:
    """기계가 읽는 사건 한 줄. 공통 감사 로그(firelane_api.audit)처럼 영문·숫자와
    ._:/@+- 밖의 글자(공백·줄바꿈·= 포함)를 퍼센트 인코딩해 사건·필드를 위조하지 못하게 한다."""
    parts = [f"event={event}"]
    for key, value in fields.items():
        if value is None:
            continue
        text = str(value).lower() if isinstance(value, bool) else str(value)
        text = re.sub(r"[^A-Za-z0-9._:/@+-]", lambda m: "".join(
            f"%{byte:02X}" for byte in m.group(0).encode("utf-8")), text)
        parts.append(f"{key}={text or '-'}")
    try:
        print(" ".join(parts), flush=True)
    except (OSError, ValueError):
        pass  # 출력 실패가 백업·정리를 멈추지 않게 한다(AGENTS §4)


def say(message: str) -> None:
    try:
        print(message, file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def utc_stamp() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")


def utc_now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _inside(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def check_out_dir(out_dir: Path) -> Path:
    """백업 위치는 이미 있는 저장소 밖 폴더여야 한다. 자료가 Git에 섞이지 않게 한다."""
    resolved = out_dir.expanduser().resolve()
    if _inside(resolved, ROOT):
        raise ToolError("out_dir", "inside_repository",
                        "백업에는 서비스 자료가 들어 있습니다. 저장소 밖의 폴더를 지정하세요.")
    if not resolved.is_dir():
        raise ToolError("out_dir", "missing_directory",
                        "백업을 둘 폴더를 먼저 만들고 다시 실행하세요.")
    return resolved


def _private_write(path: Path, data: bytes) -> None:
    """새 파일만 만든다. POSIX에서는 소유자만 읽게 한다(Windows는 상위 폴더 권한을 따른다)."""
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)


def _diagnose(directory: Path | None, stage: str, stderr: bytes) -> None:
    """도구 오류 원문은 화면 대신 백업 폴더(자료와 같은 보호 범위)에만 남긴다."""
    if directory is None:
        return
    try:
        with (directory / DIAGNOSTICS_NAME).open("ab") as handle:
            handle.write(f"--- {utc_now()} stage={stage}\n".encode("ascii"))
            handle.write(stderr[-20000:])
            handle.write(b"\n")
    except OSError:
        pass


class Docker:
    """docker CLI 호출을 한곳에 모은다. 시험에서는 runner를 바꿔 끼운다."""

    def __init__(self, runner: Runner = _run) -> None:
        self.run = runner

    def check(self, args: list[str], stage: str, reason: str, hint: str, *,
              diagnostics: Path | None = None, **kwargs) -> bytes:
        try:
            result = self.run(["docker", *args], **kwargs)
        except FileNotFoundError:
            raise ToolError(stage, "docker_cli_missing",
                            "docker 명령을 찾지 못했습니다. Docker를 설치·시작한 뒤 다시 실행하세요.") from None
        except subprocess.TimeoutExpired:
            raise ToolError(stage, "docker_timeout", hint) from None
        if result.returncode != 0:
            _diagnose(diagnostics, stage, result.stderr or b"")
            raise ToolError(stage, reason, hint)
        return result.stdout

    def find_db_container(self, project: str) -> str:
        output = self.check(
            ["ps", "--filter", f"label=com.docker.compose.project={project}",
             "--filter", "label=com.docker.compose.service=db", "--format", "{{.ID}}"],
            "find_db", "docker_unavailable",
            "Docker 엔진에 연결하지 못했습니다. Docker Desktop(또는 서버의 docker)을 확인하세요.",
            timeout=30,
        )
        ids = [line.strip() for line in output.decode("ascii", "replace").splitlines() if line.strip()]
        if not ids:
            raise ToolError("find_db", "db_not_running",
                            f"실행 중인 '{project}' 프로젝트의 db 컨테이너가 없습니다. "
                            "Compose로 db를 시작한 뒤 다시 실행하세요(기존 볼륨은 그대로 사용).")
        if len(ids) != 1:
            raise ToolError("find_db", "db_ambiguous",
                            "같은 프로젝트의 db 컨테이너가 둘 이상입니다. 프로젝트 이름을 확인하세요.")
        return ids[0]

    def inspect(self, ref: str, stage: str) -> dict:
        output = self.check(["inspect", ref], stage, "inspect_failed",
                            "컨테이너 정보를 읽지 못했습니다. 컨테이너 상태를 확인하세요.", timeout=30)
        data = json.loads(output.decode("utf-8"))
        if not isinstance(data, list) or len(data) != 1:
            raise ToolError(stage, "inspect_failed", "컨테이너 정보를 읽지 못했습니다.")
        return data[0]

    def snapshot(self, container: str, stage: str, diagnostics: Path | None = None, *,
                 include_checks: bool = False) -> list:
        """psql로 스냅숏을 받아 JSON 배열 목록으로 돌려준다."""
        output = self.check(
            ["exec", "-i", container, "psql", "--no-psqlrc", "--quiet", "--tuples-only",
             "--no-align", f"--username={ADMIN_ROLE}", f"--dbname={DATABASE}",
             "--set=ON_ERROR_STOP=1", f"--set=schemas={','.join(SNAPSHOT_SCHEMAS)}",
             f"--set=migration_schema={MIGRATION_SCHEMA}", "--file=-"],
            stage, "snapshot_failed",
            "DB 상태 목록을 읽지 못했습니다. db 컨테이너의 상태와 관리자 계정을 확인하세요.",
            diagnostics=diagnostics, input_bytes=SNAPSHOT_SQL.encode("utf-8"), timeout=300,
        )
        rows = [json.loads(line) for line in output.decode("utf-8").splitlines() if line.strip()]
        if not any(row and row[0] == "database" for row in rows):
            raise ToolError(stage, "snapshot_incomplete", "DB 상태 목록이 비어 있습니다.")
        return rows if include_checks else [row for row in rows if row[0] != "check_comparison"]

    def snapshot_with_checks(self, container: str, stage: str,
                             diagnostics: Path | None = None) -> tuple[list, list]:
        """한 관측의 원시 목록과 PostgreSQL CHECK 비교값을 분리한다."""
        rows = self.snapshot(container, stage, diagnostics, include_checks=True)
        raw = [row for row in rows if row[0] != "check_comparison"]
        checks = [row for row in rows if row[0] == "check_comparison"]
        _check_definitions(raw, checks, stage)
        return raw, checks


def _canonical(rows: list) -> list[str]:
    return sorted(json.dumps(row, ensure_ascii=True, separators=(",", ":")) for row in rows)


def snapshot_digest(rows: list) -> str:
    return hashlib.sha256("\n".join(_canonical(rows)).encode("ascii")).hexdigest()


def _label(row: list) -> str:
    """불일치 항목의 이름. 행 내용 지문·값은 넣지 않는다."""
    kind = row[0]
    if kind == "column":
        return f"column:{row[1]}.{row[3]}"
    if kind in ("constraint", "trigger"):
        return f"{kind}:{row[1]}.{row[2]}"
    if kind in ("membership", "default_acl"):
        return f"{kind}:{row[1]}:{row[2]}"
    return f"{kind}:{row[1]}" if len(row) > 1 else str(kind)


def compare_snapshots(expected: list, actual: list) -> dict:
    """빠진 항목·더 생긴 항목을 이름으로 돌려준다."""
    expected_set, actual_set = set(_canonical(expected)), set(_canonical(actual))
    missing = sorted(_label(json.loads(item)) for item in expected_set - actual_set)
    unexpected = sorted(_label(json.loads(item)) for item in actual_set - expected_set)
    return {"missing": missing, "unexpected": unexpected, "match": not missing and not unexpected}


def _check_definitions(snapshot: list, checks: list, stage: str) -> dict:
    """보조값은 원시 CHECK 목록 전체와 일대일이어야 한다. 불완전하면 통과시키지 않는다."""
    raw_checks = [row for row in snapshot if row and row[0] == "constraint"
                  and len(row) == 5 and row[3] == "c"]
    valid = isinstance(checks, list) and all(
        isinstance(row, list) and len(row) == 5 and row[0] == "check_comparison"
        and row[3] == "c" and all(isinstance(value, str) for value in row)
        and bool(row[4]) for row in checks
    )
    if valid:
        definitions = {(row[1], row[2]): row[4] for row in checks}
        keys = {(row[1], row[2]) for row in raw_checks}
        valid = len(definitions) == len(checks) == len(raw_checks) and set(definitions) == keys
    if not valid:
        raise ToolError(stage, "check_comparison_incomplete",
                        "CHECK 비교 근거가 원시 목록과 맞지 않습니다. 원본 백업을 보존하고 다시 백업하세요.")
    return definitions


def compare_restore_snapshots(expected: list, actual: list, expected_checks: list,
                              actual_checks: list) -> tuple[dict, list[str]]:
    """같은 이미지의 PostgreSQL이 만든 CHECK 보조값만 비교한다. 원시 목록은 바꾸지 않는다."""
    before = _check_definitions(expected, expected_checks, "compare")
    after = _check_definitions(actual, actual_checks, "compare")
    actual_rows = {(row[1], row[2]): row for row in actual
                   if row[0] == "constraint" and len(row) == 5 and row[3] == "c"}
    adjusted, normalized = [], []
    for row in expected:
        if row[0] == "constraint" and len(row) == 5 and row[3] == "c":
            key = (row[1], row[2])
            if key in actual_rows and row != actual_rows[key] and before[key] == after[key]:
                normalized.append(_label(row))
                row = actual_rows[key]
        adjusted.append(row)
    return compare_snapshots(adjusted, actual), sorted(normalized)


def summarize(rows: list) -> dict:
    tables = [{"table": row[1], "rows": row[2]} for row in rows if row[0] == "rows"]
    return {
        "tables": tables,
        "table_count": len(tables),
        "row_total": sum(item["rows"] for item in tables),
        "alembic_version": sorted(row[1] for row in rows if row[0] == "alembic_version"),
        "roles": sorted(row[1] for row in rows if row[0] == "role"),
    }


def backup(project: str, out_dir: Path, docker: Docker | None = None) -> Path:
    """DB 전체를 받아 새 백업 폴더를 만든다. 실패하면 이번에 만든 자료 파일을 지우고 남긴다."""
    docker = docker or Docker()
    out_dir = check_out_dir(out_dir)
    container = docker.find_db_container(project)
    info = docker.inspect(container, "inspect_db")
    started = utc_now()
    before, _ = docker.snapshot_with_checks(container, "snapshot_before")

    backup_id = f"firelane-db-backup-{utc_stamp()}-{secrets.token_hex(3)}"
    directory = out_dir / backup_id
    directory.mkdir(mode=0o700)
    created = [directory / (DUMP_NAME + ".partial"), directory / DUMP_NAME, directory / ROLES_NAME,
               directory / MANIFEST_NAME, directory / CHECKSUMS_NAME]
    try:
        dump_sha, dump_bytes = _stream_dump(container, directory)
        roles = docker.check(
            ["exec", container, "pg_dumpall", f"--username={ADMIN_ROLE}", "--roles-only",
             "--no-role-passwords", "--no-password"],
            "dump_roles", "pg_dumpall_failed",
            "계정 정의를 받지 못했습니다. 백업 폴더의 diagnostics.log를 확인하세요.",
            diagnostics=directory, timeout=120,
        )
        _private_write(directory / ROLES_NAME, roles)
        after, checks = docker.snapshot_with_checks(container, "snapshot_after", directory)
        stable = snapshot_digest(before) == snapshot_digest(after)
        roles_sha = hashlib.sha256(roles).hexdigest()
        manifest = {
            "format": FORMAT,
            "backup_id": backup_id,
            "created_at": started,
            "completed_at": utc_now(),
            "compose_project": project,
            "database": DATABASE,
            "source_image": info.get("Config", {}).get("Image", ""),
            "source_image_id": info.get("Image", ""),
            "files": {
                DUMP_NAME: {"bytes": dump_bytes, "sha256": dump_sha},
                ROLES_NAME: {"bytes": len(roles), "sha256": roles_sha},
            },
            "source_stable": stable,
            "summary": summarize(after),
            "snapshot_digest": snapshot_digest(after),
            "snapshot": after,
            "constraint_comparison_version": CONSTRAINT_COMPARISON_VERSION,
            "check_comparison": checks,
            "policy": "on-demand backup; schedule, retention and production restore are undecided (PLAN #108)",
        }
        _private_write(directory / MANIFEST_NAME, (json.dumps(
            manifest, ensure_ascii=True, indent=2, sort_keys=True) + "\n").encode("ascii"))
        _private_write(directory / CHECKSUMS_NAME,
                       f"{dump_sha}  {DUMP_NAME}\n{roles_sha}  {ROLES_NAME}\n".encode("ascii"))
    except BaseException as exc:
        removed = _remove_files(created)
        stage = exc.stage if isinstance(exc, ToolError) else "write"
        reason = exc.reason if isinstance(exc, ToolError) else type(exc).__name__
        emit("db_backup", outcome="failed", stage=stage, reason=reason,
             backup_id=backup_id, partial_removed=removed)
        if isinstance(exc, ToolError):
            exc.reported = True
        raise
    emit("db_backup", outcome="succeeded", backup_id=backup_id, bytes=dump_bytes, sha256=dump_sha,
         tables=manifest["summary"]["table_count"], rows=manifest["summary"]["row_total"],
         source_stable=stable)
    if not stable:
        say("백업 중에 DB 내용이 바뀌었습니다. 이 백업은 복원 대조 기준으로 쓸 수 없으니 "
            "쓰기가 없는 시간에 다시 백업하세요.")
    return directory


def _stream_dump(container: str, directory: Path) -> tuple[str, int]:
    """pg_dump 출력을 .partial에 받으며 지문을 계산하고, 성공하면 최종 이름으로 바꾼다."""
    partial = directory / (DUMP_NAME + ".partial")
    digest = hashlib.sha256()
    size = 0
    args = ["docker", "exec", container, "pg_dump", f"--username={ADMIN_ROLE}",
            f"--dbname={DATABASE}", "--format=custom", "--no-password"]
    fd = os.open(str(partial), os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
    # 오류 출력은 임시 파일로 받아 출력 파이프가 꽉 차서 서로 기다리는 일을 막는다.
    with os.fdopen(fd, "wb") as handle, tempfile.TemporaryFile() as errors:
        try:
            process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=errors)
        except FileNotFoundError:
            raise ToolError("dump", "docker_cli_missing", "docker 명령을 찾지 못했습니다.") from None
        assert process.stdout is not None
        with process.stdout:
            for chunk in iter(lambda: process.stdout.read(CHUNK), b""):
                handle.write(chunk)
                digest.update(chunk)
                size += len(chunk)
        returncode = process.wait()
        errors.seek(0)
        stderr = errors.read()
    if returncode != 0 or size == 0:
        _diagnose(directory, "dump", stderr)
        raise ToolError("dump", "pg_dump_failed",
                        "pg_dump가 실패했습니다. 백업 폴더의 diagnostics.log를 확인하세요.")
    partial.replace(directory / DUMP_NAME)
    return digest.hexdigest(), size


def _remove_files(paths: list[Path]) -> bool:
    """이번 실행이 만든 자료 파일만 지운다. diagnostics.log는 실패 근거로 남긴다."""
    ok = True
    for path in paths:
        try:
            if path.exists():
                path.unlink()
        except OSError:
            ok = False
        ok = ok and not path.exists()
    return ok


def load_backup(directory: Path) -> dict:
    """manifest와 파일 지문을 확인한다. 손상·변조된 백업은 복원하지 않는다."""
    try:
        manifest = json.loads((directory / MANIFEST_NAME).read_text(encoding="ascii"))
    except (OSError, ValueError):
        raise ToolError("load", "manifest_unreadable",
                        "manifest.json을 읽지 못했습니다. backup이 만든 폴더를 지정하세요.") from None
    if (not isinstance(manifest, dict) or manifest.get("format") != FORMAT
            or not isinstance(manifest.get("files"), dict) or not isinstance(manifest.get("snapshot"), list)):
        raise ToolError("load", "manifest_format", "지원하지 않는 백업 형식입니다.")
    version = manifest.get("constraint_comparison_version")
    if version is not None or "check_comparison" in manifest:
        if version != CONSTRAINT_COMPARISON_VERSION:
            raise ToolError("load", "manifest_format", "지원하지 않는 CHECK 비교 형식입니다.")
        if snapshot_digest(manifest["snapshot"]) != manifest.get("snapshot_digest"):
            raise ToolError("load", "snapshot_digest_mismatch",
                            "원시 스냅숏의 SHA-256이 manifest와 다릅니다. 원본 백업을 확인하세요.")
        _check_definitions(manifest["snapshot"], manifest.get("check_comparison"), "load")
    for name in (DUMP_NAME, ROLES_NAME):
        expected = manifest["files"].get(name) or {}
        path = directory / name
        if not path.is_file() or path.stat().st_size != expected.get("bytes"):
            raise ToolError("load", "file_size_mismatch", f"{name} 파일이 없거나 크기가 다릅니다.")
        if sha256_file(path) != expected.get("sha256"):
            raise ToolError("load", "file_hash_mismatch",
                            f"{name}의 SHA-256이 manifest와 다릅니다. 손상·변조 가능성이 있어 복원하지 않습니다.")
    return manifest


_ADMIN_CREATE = re.compile(rf'^CREATE ROLE "?{re.escape(ADMIN_ROLE)}"?;\s*$')


def roles_for_restore(roles_sql: bytes) -> bytes:
    """임시 DB에는 관리자 계정이 이미 있으므로 그 생성 문장만 뺀다. 나머지는 그대로다."""
    lines = roles_sql.decode("utf-8").splitlines()
    kept = [line for line in lines if not _ADMIN_CREATE.match(line)]
    return ("\n".join(kept) + "\n").encode("utf-8")


def restore_check(directory: Path, image: str | None = None,
                  docker: Docker | None = None) -> dict:
    """격리된 임시 DB에 복원해 manifest의 스냅숏과 대조한다. 임시 DB는 항상 지운다."""
    docker = docker or Docker()
    directory = directory.expanduser().resolve()
    manifest = load_backup(directory)
    image = image or manifest.get("source_image_id") or manifest.get("source_image")
    if not image:
        raise ToolError("load", "image_unknown", "--image로 같은 PostgreSQL 이미지를 지정하세요.")
    name = f"firelane-restore-check-{secrets.token_hex(4)}"
    started = time.monotonic()
    result: dict = {
        "backup_id": manifest.get("backup_id"), "checked_at": utc_now(), "temp_container": name,
        "image": image, "network": "none", "storage": "tmpfs",
    }
    try:
        docker.check(
            ["run", "--detach", "--pull", "never", "--name", name, "--label", TEMP_LABEL,
             "--label", f"firelane.backup-id={manifest.get('backup_id')}", "--network", "none",
             "--tmpfs", "/var/lib/postgresql:rw,size=1g",
             "--env", f"POSTGRES_USER={ADMIN_ROLE}", "--env", f"POSTGRES_DB={DATABASE}",
             # 네트워크가 없고 곧 지울 임시 DB라 비밀번호를 만들거나 저장하지 않는다.
             "--env", "POSTGRES_HOST_AUTH_METHOD=trust", image],
            "start_temp", "temp_start_failed",
            "임시 PostgreSQL을 시작하지 못했습니다. 같은 이미지가 이 PC에 있는지 확인하세요"
            "(--pull never로 내려받지 않습니다).", diagnostics=directory, timeout=120,
        )
        _wait_ready(docker, name)
        restored_image_id = docker.inspect(name, "inspect_restore").get("Image")
        same_image = bool(manifest.get("source_image_id")) and (
            manifest["source_image_id"] == restored_image_id)
        roles = roles_for_restore((directory / ROLES_NAME).read_bytes())
        docker.check(
            ["exec", "-i", name, "psql", "--no-psqlrc", "--quiet", f"--username={ADMIN_ROLE}",
             "--dbname=postgres", "--set=ON_ERROR_STOP=1", "--file=-"],
            "restore_roles", "restore_failed",
            "계정 정의 복원 중 오류가 났습니다. 백업 폴더의 diagnostics.log를 확인하세요.",
            diagnostics=directory, input_bytes=roles, timeout=300,
        )
        with (directory / DUMP_NAME).open("rb") as dump:
            docker.check(
                ["exec", "-i", name, "pg_restore", f"--username={ADMIN_ROLE}", f"--dbname={DATABASE}",
                 "--exit-on-error", "--single-transaction", "--no-password"],
                "restore_dump", "restore_failed",
                "DB 복원 중 오류가 났습니다. 백업 폴더의 diagnostics.log를 확인하세요.",
                diagnostics=directory, stdin=dump, timeout=1800,
            )
        restored, checks = docker.snapshot_with_checks(name, "snapshot_restored", directory)
        raw_comparison = compare_snapshots(manifest["snapshot"], restored)
        comparison, normalized = raw_comparison, []
        version = manifest.get("constraint_comparison_version")
        comparison_mode = "raw-v1"
        if version == CONSTRAINT_COMPARISON_VERSION and same_image:
            comparison, normalized = compare_restore_snapshots(
                manifest["snapshot"], restored, manifest["check_comparison"], checks)
            comparison_mode = version
        result.update(
            source_stable=bool(manifest.get("source_stable")),
            restored_digest=snapshot_digest(restored),
            expected_digest=manifest.get("snapshot_digest"),
            summary=summarize(restored),
            missing=comparison["missing"][:50],
            unexpected=comparison["unexpected"][:50],
            mismatch_count=len(comparison["missing"]) + len(comparison["unexpected"]),
            raw_mismatch_count=len(raw_comparison["missing"]) + len(raw_comparison["unexpected"]),
            normalized_check_constraints=normalized,
            constraint_comparison_mode=comparison_mode,
            same_postgres_image=same_image,
        )
        if not manifest.get("source_stable"):
            result["outcome"] = "restored_unverified"
        else:
            result["outcome"] = "verified" if comparison["match"] else "mismatch"
        if result["outcome"] == "mismatch" and version is None:
            say("기존 백업에는 CHECK 비교 보조값이 없어 원문 그대로 대조했습니다. "
                "원본 백업은 보존하고 최신 도구로 새 백업을 만들어 복원 확인하세요.")
        elif result["outcome"] == "mismatch" and not same_image:
            say("백업 원본과 PostgreSQL 이미지가 달라 CHECK 보조 비교를 사용하지 않았습니다. "
                "원본 이미지로 다시 복원 확인하세요.")
    except BaseException as exc:
        if isinstance(exc, ToolError):
            result.update(outcome="failed", stage=exc.stage, reason=exc.reason)
            exc.reported = True
        else:
            result.update(outcome="failed", stage="restore_check", reason=type(exc).__name__)
        raise
    finally:
        # docker run은 컨테이너를 만든 뒤 시작에 실패하거나 시간 초과돼도 실패를 돌려준다.
        # 이 이름은 이번 실행만 쓰므로 결과와 관계없이 지우고 남았는지 다시 조회한다.
        result["container_removed"] = _remove_temp(docker, name)
        result["elapsed_s"] = round(time.monotonic() - started, 1)
        _write_result(directory, result)
        summary = result.get("summary") or {}
        emit("db_restore_check", outcome=result.get("outcome"), backup_id=result.get("backup_id"),
             stage=result.get("stage"), reason=result.get("reason"), tables=summary.get("table_count"),
             rows=summary.get("row_total"), mismatches=result.get("mismatch_count"),
             raw_mismatches=result.get("raw_mismatch_count"),
             normalized_checks=len(result.get("normalized_check_constraints", [])),
             container_removed=result["container_removed"])
        if not result["container_removed"]:
            say(f"임시 DB 컨테이너 {name}이 지워졌는지 확인하지 못했습니다. "
                f"docker ps -a --filter label={TEMP_LABEL}로 확인하고 남아 있으면 docker rm -f {name}으로 지우세요.")
    return result


def _wait_ready(docker: Docker, name: str) -> None:
    """TCP loopback 응답을 기다린다. 초기화용 임시 서버(소켓만 사용)는 준비로 세지 않는다."""
    deadline = time.monotonic() + READY_TIMEOUT_S
    while time.monotonic() < deadline:
        result = docker.run(["docker", "exec", name, "pg_isready", "--host=127.0.0.1", "--port=5432",
                             f"--username={ADMIN_ROLE}", f"--dbname={DATABASE}"], timeout=30)
        if result.returncode == 0:
            return
        state = docker.run(["docker", "inspect", "--format", "{{.State.Running}}", name], timeout=30)
        if state.returncode != 0 or state.stdout.strip() != b"true":
            raise ToolError("start_temp", "temp_exited", "임시 PostgreSQL이 시작 중에 종료됐습니다.")
        time.sleep(1)
    raise ToolError("start_temp", "temp_not_ready", "임시 PostgreSQL이 준비되지 않았습니다.")


def _remove_temp(docker: Docker, name: str) -> bool:
    """이번에 만든 임시 컨테이너만 지우고, 이름으로 다시 조회해 남지 않았는지 확인한다."""
    try:
        docker.run(["docker", "rm", "--force", "--volumes", name], timeout=120)
        left = docker.run(["docker", "ps", "--all", "--quiet", "--filter", f"name=^/{name}$"], timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return left.returncode == 0 and not left.stdout.strip()


def _write_result(directory: Path, result: dict) -> None:
    path = directory / f"restore-check-{utc_stamp()}-{secrets.token_hex(2)}.json"
    try:
        _private_write(path, (json.dumps(result, ensure_ascii=True, indent=2, sort_keys=True) + "\n")
                       .encode("ascii"))
    except OSError:
        say("복원 확인 결과 파일을 쓰지 못했습니다. 위의 event 줄을 기록으로 사용하세요.")


def main(argv: list[str] | None = None) -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description="FireLane PostgreSQL 백업과 격리된 복원 확인")
    sub = parser.add_subparsers(dest="command", required=True)
    make = sub.add_parser("backup", help="실행 중인 Compose db를 백업한다")
    make.add_argument("--project", required=True, help="Compose 프로젝트 이름(예: fire-lane)")
    make.add_argument("--out-dir", required=True, type=Path, help="저장소 밖의 이미 있는 폴더")
    check = sub.add_parser("restore-check", help="백업을 네트워크 없는 임시 DB에 복원해 대조한다")
    check.add_argument("--backup-dir", required=True, type=Path, help="backup이 만든 폴더")
    check.add_argument("--image", help="기본: 백업 원본과 같은 이미지 ID")
    args = parser.parse_args(argv)
    event = "db_backup" if args.command == "backup" else "db_restore_check"
    try:
        if args.command == "backup":
            directory = backup(args.project, args.out_dir)
            say(f"백업 완료: {directory}")
            say("복원 확인: python tools/db_backup.py restore-check --backup-dir <위 폴더>")
            return 0
        result = restore_check(args.backup_dir, args.image)
    except ToolError as exc:
        if not exc.reported:
            emit(event, outcome="failed", stage=exc.stage, reason=exc.reason)
        say(f"실패({exc.stage}/{exc.reason}): {exc.hint}")
        return 1
    except KeyboardInterrupt:
        say("중단했습니다. 위의 event 줄로 정리 결과를 확인하세요.")
        return 130
    if result["outcome"] == "verified":
        if not result["container_removed"]:
            # 대조는 통과했어도 정리를 확인하지 못한 실행을 성공으로 끝내지 않는다.
            say("복원 대조는 통과했지만 임시 DB 정리를 확인하지 못해 실패로 끝냅니다(위 안내).")
            return 1
        say("복원 확인 통과: 행 수·내용 지문·구조·권한이 백업 원본과 같습니다. 임시 DB는 지웠습니다.")
        return 0
    if result["outcome"] == "restored_unverified":
        say("복원은 됐지만 백업 중 원본이 바뀌어 대조 기준이 없습니다. 쓰기가 없을 때 다시 백업하세요.")
    else:
        say("복원본이 백업 원본과 다릅니다. restore-check-*.json의 missing/unexpected를 확인하세요.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
