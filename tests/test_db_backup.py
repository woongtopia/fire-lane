"""tools/db_backup.py의 합성 검사. Docker·실제 DB 없이 명령 순서와 실패 처리를 확인한다.

실제 PostgreSQL 백업·격리 복원 확인은 Docker가 있는 PC·서버에서 사람이 실행한다
(README의 DB 백업과 복원 확인 절). 이 검사는 그 결과를 대신하지 않는다.
"""
from __future__ import annotations

import ast
import hashlib
import json
import subprocess
from pathlib import Path

import db_backup
import pytest

ROOT = Path(__file__).resolve().parents[1]

SNAPSHOT = [
    ["database", "firelane", "firelane_admin", "UTF8", "en_US.utf8", "en_US.utf8", ""],
    ["role", "firelane_api", False, False, False, False, True, False, False, -1],
    ["relation", "simulation.api_request", "r", "firelane_migrator", "{acl}", False],
    ["column", "simulation.api_request", 1, "actor_id", "text", True, "", "", "", ""],
    ["rows", "simulation.api_request", 1, "d" * 32],
    ["alembic_version", "afc9f701b31e"],
]
ROLES_SQL = (
    b"\\restrict key\nCREATE ROLE firelane_admin;\n"
    b"ALTER ROLE firelane_admin WITH SUPERUSER;\nCREATE ROLE firelane_api;\n\\unrestrict key\n"
)


def snapshot_bytes(rows=SNAPSHOT) -> bytes:
    return "\n".join(json.dumps(row) for row in rows).encode("utf-8") + b"\n"


class FakeDocker:
    """docker 명령을 기록하고 정해 둔 결과를 돌려준다."""

    def __init__(self, *, snapshots=None, fail=None, ps_ids=(b"abc123\n",), ready_after=0,
                 image_id="sha256:" + "a" * 64):
        self.calls: list[list[str]] = []
        self.snapshots = list(snapshots or [snapshot_bytes(), snapshot_bytes()])
        self.fail = fail or set()
        self.ps_ids = list(ps_ids)
        self.ready_after = ready_after
        self.removed = False
        self.image_id = image_id

    def __call__(self, args, *, input_bytes=None, stdin=None, timeout=None):
        self.calls.append(list(args))
        sub = args[1]
        out, code = b"", 0
        if sub == "ps" and "--all" in args:
            out = b"" if self.removed else b"leftover\n"
        elif sub == "ps":
            out = self.ps_ids.pop(0) if self.ps_ids else b""
        elif sub == "inspect" and "--format" in args:
            out = b"true\n"
        elif sub == "inspect":
            out = json.dumps([{"Image": self.image_id,
                               "Config": {"Image": "postgres:18.6-bookworm"}}]).encode()
        elif sub == "exec" and "psql" in args and "--tuples-only" in args:
            out = self.snapshots.pop(0)
        elif sub == "exec" and "pg_dumpall" in args:
            out = ROLES_SQL
        elif sub == "exec" and "pg_isready" in args:
            code = 0 if self.ready_after <= 0 else 1
            self.ready_after -= 1
        elif sub == "rm":
            self.removed = True
        for step in self.fail:
            if step in args:
                code = 1
        return subprocess.CompletedProcess(args, code, out, b"synthetic-secret-detail")


class FakePopen:
    """pg_dump 출력 흉내. returncode와 내용을 정한다."""

    content = b"PGDMP-synthetic"
    returncode = 0

    def __init__(self, args, stdout=None, stderr=None):
        import io
        self.args = args
        self.stdout = io.BytesIO(self.content)
        if stderr is not None and self.returncode:
            stderr.write(b"synthetic-secret-dump-error")

    def wait(self):
        return self.returncode


@pytest.fixture
def out_dir(tmp_path):
    folder = tmp_path / "backups"
    folder.mkdir()
    return folder


@pytest.fixture
def fake_dump(monkeypatch):
    monkeypatch.setattr(db_backup.subprocess, "Popen", FakePopen)
    FakePopen.returncode = 0
    return FakePopen


def test_backup_writes_private_files_and_manifest(out_dir, fake_dump, capsys):
    docker = FakeDocker()
    directory = db_backup.backup("fire-lane", out_dir, db_backup.Docker(docker))

    names = sorted(path.name for path in directory.iterdir())
    assert names == ["SHA256SUMS", "firelane.dump", "manifest.json", "roles.sql"]
    manifest = json.loads((directory / "manifest.json").read_text(encoding="ascii"))
    dump_sha = hashlib.sha256(FakePopen.content).hexdigest()
    assert manifest["files"]["firelane.dump"] == {"bytes": len(FakePopen.content), "sha256": dump_sha}
    assert manifest["source_stable"] is True
    assert manifest["summary"]["alembic_version"] == ["afc9f701b31e"]
    assert manifest["source_image"] == "postgres:18.6-bookworm"
    assert (directory / "SHA256SUMS").read_bytes().startswith(f"{dump_sha}  firelane.dump\n".encode())
    # 컨테이너 안 소켓 인증만 쓰고 비밀번호 인자·파일을 넘기지 않는다.
    flat = " ".join(" ".join(call) for call in docker.calls)
    assert "password=" not in flat.lower() and "PGPASSWORD" not in flat
    assert "event=db_backup outcome=succeeded" in capsys.readouterr().out


def test_backup_refuses_repository_and_missing_folder(tmp_path):
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.backup("fire-lane", ROOT / "data", db_backup.Docker(FakeDocker()))
    assert caught.value.reason == "inside_repository"
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.backup("fire-lane", tmp_path / "missing", db_backup.Docker(FakeDocker()))
    assert caught.value.reason == "missing_directory"


@pytest.mark.parametrize(("ps_ids", "reason"), [((b"",), "db_not_running"),
                                                 ((b"one\ntwo\n",), "db_ambiguous")])
def test_backup_requires_exactly_one_running_db(out_dir, ps_ids, reason):
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.backup("fire-lane", out_dir, db_backup.Docker(FakeDocker(ps_ids=ps_ids)))
    assert caught.value.reason == reason
    assert list(out_dir.iterdir()) == []


def test_failed_dump_removes_partial_and_keeps_private_diagnostics(out_dir, fake_dump, capsys):
    FakePopen.returncode = 1
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.backup("fire-lane", out_dir, db_backup.Docker(FakeDocker()))
    assert caught.value.reason == "pg_dump_failed"
    [directory] = list(out_dir.iterdir())
    assert sorted(path.name for path in directory.iterdir()) == ["diagnostics.log"]
    output = capsys.readouterr()
    assert "event=db_backup outcome=failed stage=dump" in output.out
    assert "partial_removed=true" in output.out
    # 오류 원문은 화면에 내지 않고 백업 폴더의 진단 파일에만 남긴다.
    assert "synthetic-secret" not in output.out + output.err
    assert b"synthetic-secret-dump-error" in (directory / "diagnostics.log").read_bytes()


def test_failure_after_dump_removes_written_data_files(out_dir, fake_dump, capsys):
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.backup("fire-lane", out_dir, db_backup.Docker(FakeDocker(fail={"pg_dumpall"})))
    assert caught.value.stage == "dump_roles"
    [directory] = list(out_dir.iterdir())
    assert not (directory / "firelane.dump").exists()
    assert "partial_removed=true" in capsys.readouterr().out


def test_changed_source_is_not_used_as_restore_reference(out_dir, fake_dump, capsys):
    changed = [row if row[0] != "rows" else [*row[:2], 2, "e" * 32] for row in SNAPSHOT]
    docker = FakeDocker(snapshots=[snapshot_bytes(), snapshot_bytes(changed)])
    directory = db_backup.backup("fire-lane", out_dir, db_backup.Docker(docker))
    manifest = json.loads((directory / "manifest.json").read_text(encoding="ascii"))
    assert manifest["source_stable"] is False
    assert "source_stable=false" in capsys.readouterr().out


def make_backup(out_dir, fake_dump) -> Path:
    return db_backup.backup("fire-lane", out_dir, db_backup.Docker(FakeDocker()))


def test_restore_check_restores_roles_then_dump_and_removes_container(out_dir, fake_dump):
    directory = make_backup(out_dir, fake_dump)
    docker = FakeDocker(snapshots=[snapshot_bytes()], ready_after=1)
    result = db_backup.restore_check(directory, docker=db_backup.Docker(docker))

    assert result["outcome"] == "verified" and result["mismatch_count"] == 0
    assert result["container_removed"] is True
    run = next(call for call in docker.calls if call[1] == "run")
    assert ["--network", "none"] == run[run.index("--network"):run.index("--network") + 2]
    assert "--pull" in run and "never" in run
    assert run[-1] == "sha256:" + "a" * 64
    order = [call[call.index("-i") + 2] for call in docker.calls if call[1] == "exec" and "-i" in call]
    assert order[:2] == ["psql", "pg_restore"]
    assert [call[1] for call in docker.calls][-2:] == ["rm", "ps"]
    assert len(list(directory.glob("restore-check-*.json"))) == 1


def test_restore_check_reports_mismatch_by_name_only(out_dir, fake_dump):
    directory = make_backup(out_dir, fake_dump)
    changed = [row if row[0] != "rows" else [*row[:2], 1, "f" * 32] for row in SNAPSHOT]
    result = db_backup.restore_check(
        directory, docker=db_backup.Docker(FakeDocker(snapshots=[snapshot_bytes(changed)])))
    assert result["outcome"] == "mismatch"
    assert result["missing"] == ["rows:simulation.api_request"]
    assert "f" * 32 not in json.dumps(result)


CHECK_RAW = ["constraint", "simulation.example", "ck_counts", "c",
             "CHECK ((((a >= 0) AND (a <= 1000)) AND ((b >= 0) AND (b <= 1000))))"]
CHECK_RESTORED = [*CHECK_RAW[:4],
                  "CHECK (((a >= 0) AND (a <= 1000) AND ((b >= 0) AND (b <= 1000))))"]
CHECK_PRETTY = ["check_comparison", *CHECK_RAW[1:4],
                "CHECK (a >= 0 AND a <= 1000 AND b >= 0 AND b <= 1000)"]


def make_check_backup(out_dir, fake_dump):
    rows = [*SNAPSHOT, CHECK_RAW, CHECK_PRETTY]
    docker = FakeDocker(snapshots=[snapshot_bytes(rows), snapshot_bytes(rows)])
    return db_backup.backup("fire-lane", out_dir, db_backup.Docker(docker))


def test_check_comparison_is_separate_from_raw_snapshot_and_digest(out_dir, fake_dump):
    directory = make_check_backup(out_dir, fake_dump)
    manifest = json.loads((directory / "manifest.json").read_text(encoding="ascii"))
    raw = [*SNAPSHOT, CHECK_RAW]
    assert manifest["snapshot"] == raw
    assert manifest["snapshot_digest"] == db_backup.snapshot_digest(raw)
    assert manifest["constraint_comparison_version"] == "postgres-pretty-v1"
    assert manifest["check_comparison"] == [CHECK_PRETTY]
    docker = FakeDocker(snapshots=[snapshot_bytes([*raw, CHECK_PRETTY])])
    assert db_backup.Docker(docker).snapshot("db", "test") == raw


def test_raw_constraint_changes_during_backup_remain_unstable(out_dir, fake_dump):
    docker = FakeDocker(snapshots=[snapshot_bytes([*SNAPSHOT, CHECK_RAW, CHECK_PRETTY]),
                                  snapshot_bytes([*SNAPSHOT, CHECK_RESTORED, CHECK_PRETTY])])
    directory = db_backup.backup("fire-lane", out_dir, db_backup.Docker(docker))
    manifest = json.loads((directory / "manifest.json").read_text(encoding="ascii"))
    assert manifest["source_stable"] is False


def test_restore_same_image_allows_postgres_check_parentheses_and_keeps_raw_evidence(
        out_dir, fake_dump, capsys):
    directory = make_check_backup(out_dir, fake_dump)
    rows = [*SNAPSHOT, CHECK_RESTORED, CHECK_PRETTY]
    result = db_backup.restore_check(directory, docker=db_backup.Docker(
        FakeDocker(snapshots=[snapshot_bytes(rows)])))
    assert result["outcome"] == "verified"
    assert result["mismatch_count"] == 0 and result["raw_mismatch_count"] == 2
    assert result["expected_digest"] != result["restored_digest"]
    assert result["normalized_check_constraints"] == ["constraint:simulation.example.ck_counts"]
    assert result["constraint_comparison_mode"] == "postgres-pretty-v1"
    assert result["same_postgres_image"] is True
    assert "raw_mismatches=2 normalized_checks=1" in capsys.readouterr().out


@pytest.mark.parametrize("definition", [
    "CHECK (a >= 0 AND a <= 999 AND b >= 0 AND b <= 1000)",
    "CHECK (a >= 0 OR a <= 1000 AND b >= 0 AND b <= 1000)",
    CHECK_PRETTY[4] + " NOT VALID",
    CHECK_PRETTY[4] + " NO INHERIT",
])
def test_restore_different_check_meaning_or_validity_is_not_normalized(
        out_dir, fake_dump, definition):
    directory = make_check_backup(out_dir, fake_dump)
    rows = [*SNAPSHOT, [*CHECK_RAW[:4], definition], [*CHECK_PRETTY[:4], definition]]
    result = db_backup.restore_check(directory, docker=db_backup.Docker(
        FakeDocker(snapshots=[snapshot_bytes(rows)])))
    assert result["outcome"] == "mismatch" and result["mismatch_count"] == 2
    assert result["normalized_check_constraints"] == []


def test_normalized_check_does_not_hide_changed_data(out_dir, fake_dump):
    directory = make_check_backup(out_dir, fake_dump)
    rows = [row if row[0] != "rows" else [*row[:2], 1, "f" * 32] for row in SNAPSHOT]
    rows.extend([CHECK_RESTORED, CHECK_PRETTY])
    result = db_backup.restore_check(directory, docker=db_backup.Docker(
        FakeDocker(snapshots=[snapshot_bytes(rows)])))
    assert result["outcome"] == "mismatch" and result["mismatch_count"] == 2
    assert result["raw_mismatch_count"] == 4
    assert result["missing"] == ["rows:simulation.api_request"]
    assert len(result["normalized_check_constraints"]) == 1


def test_deleted_check_is_not_hidden(out_dir, fake_dump):
    directory = make_check_backup(out_dir, fake_dump)
    result = db_backup.restore_check(directory, docker=db_backup.Docker(
        FakeDocker(snapshots=[snapshot_bytes()])))
    assert result["outcome"] == "mismatch" and result["mismatch_count"] == 1
    assert result["missing"] == ["constraint:simulation.example.ck_counts"]


def test_restore_different_image_uses_strict_raw_comparison(out_dir, fake_dump, capsys):
    directory = make_check_backup(out_dir, fake_dump)
    rows = [*SNAPSHOT, CHECK_RESTORED, CHECK_PRETTY]
    result = db_backup.restore_check(directory, image="postgres:changed", docker=db_backup.Docker(
        FakeDocker(snapshots=[snapshot_bytes(rows)], image_id="sha256:" + "b" * 64)))
    assert result["outcome"] == "mismatch" and result["raw_mismatch_count"] == 2
    assert result["constraint_comparison_mode"] == "raw-v1"
    assert result["same_postgres_image"] is False
    assert result["normalized_check_constraints"] == []
    assert "원본과 PostgreSQL 이미지가 달라" in capsys.readouterr().err


@pytest.mark.parametrize("changed", [False, True])
def test_legacy_backup_keeps_strict_comparison_and_is_not_rewritten(
        out_dir, fake_dump, capsys, changed):
    directory = make_check_backup(out_dir, fake_dump)
    path = directory / "manifest.json"
    manifest = json.loads(path.read_text(encoding="ascii"))
    del manifest["constraint_comparison_version"], manifest["check_comparison"]
    path.write_text(json.dumps(manifest), encoding="ascii")
    original = path.read_bytes()
    rows = [*SNAPSHOT, CHECK_RESTORED if changed else CHECK_RAW, CHECK_PRETTY]
    result = db_backup.restore_check(directory, docker=db_backup.Docker(
        FakeDocker(snapshots=[snapshot_bytes(rows)])))
    assert result["outcome"] == ("mismatch" if changed else "verified")
    assert result["mismatch_count"] == (2 if changed else 0)
    assert result["constraint_comparison_mode"] == "raw-v1"
    assert path.read_bytes() == original
    warning = "기존 백업에는 CHECK 비교 보조값이 없어" in capsys.readouterr().err
    assert warning is changed


@pytest.mark.parametrize("damage", ["unknown_version", "missing", "duplicate", "wrong_name"])
def test_invalid_check_metadata_is_rejected_before_restore(out_dir, fake_dump, damage):
    directory = make_check_backup(out_dir, fake_dump)
    path = directory / "manifest.json"
    manifest = json.loads(path.read_text(encoding="ascii"))
    if damage == "unknown_version":
        manifest["constraint_comparison_version"] = "other"
    elif damage == "missing":
        del manifest["check_comparison"]
    elif damage == "duplicate":
        manifest["check_comparison"].append(CHECK_PRETTY)
    else:
        manifest["check_comparison"][0][2] = "unknown_check"
    path.write_text(json.dumps(manifest), encoding="ascii")
    docker = FakeDocker()
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.restore_check(directory, docker=db_backup.Docker(docker))
    assert caught.value.stage == "load"
    assert docker.calls == []


def test_incomplete_restore_check_metadata_fails_and_removes_temp(out_dir, fake_dump):
    directory = make_check_backup(out_dir, fake_dump)
    docker = FakeDocker(snapshots=[snapshot_bytes([*SNAPSHOT, CHECK_RESTORED])])
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.restore_check(directory, docker=db_backup.Docker(docker))
    assert caught.value.reason == "check_comparison_incomplete"
    assert docker.removed


def test_changed_raw_manifest_is_not_hidden_by_stale_pretty_value(out_dir, fake_dump):
    directory = make_check_backup(out_dir, fake_dump)
    path = directory / "manifest.json"
    manifest = json.loads(path.read_text(encoding="ascii"))
    manifest["snapshot"][-1][-1] = CHECK_RAW[-1].replace("1000", "999")
    path.write_text(json.dumps(manifest), encoding="ascii")
    docker = FakeDocker()
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.restore_check(directory, docker=db_backup.Docker(docker))
    assert caught.value.reason == "snapshot_digest_mismatch"
    assert docker.calls == []


def test_restore_failure_still_removes_temp_container(out_dir, fake_dump, capsys):
    directory = make_backup(out_dir, fake_dump)
    docker = FakeDocker(fail={"pg_restore"})
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.restore_check(directory, docker=db_backup.Docker(docker))
    assert caught.value.stage == "restore_dump"
    assert docker.removed
    out = capsys.readouterr().out
    assert "outcome=failed" in out and "container_removed=true" in out
    [result_file] = list(directory.glob("restore-check-*.json"))
    assert json.loads(result_file.read_text(encoding="ascii"))["reason"] == "restore_failed"


@pytest.mark.parametrize("failure", ["exit", "timeout"])
def test_failed_temp_start_still_removes_the_created_container(out_dir, fake_dump, capsys, failure):
    """docker run은 컨테이너를 Created로 남긴 채 실패하거나 시간 초과될 수 있다."""
    directory = make_backup(out_dir, fake_dump)
    docker = FakeDocker(fail={"run"} if failure == "exit" else None)

    def runner(args, **kwargs):
        if failure == "timeout" and args[1] == "run":
            docker.calls.append(list(args))
            raise subprocess.TimeoutExpired(args, 120)
        return docker(args, **kwargs)

    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.restore_check(directory, docker=db_backup.Docker(runner))
    assert caught.value.stage == "start_temp"
    assert docker.removed
    assert [call[1] for call in docker.calls][-2:] == ["rm", "ps"]
    assert "container_removed=true" in capsys.readouterr().out


def test_container_left_behind_is_not_reported_as_removed(out_dir, fake_dump, capsys):
    directory = make_backup(out_dir, fake_dump)
    docker = FakeDocker(fail={"run"})

    def runner(args, **kwargs):
        if args[1] == "rm":
            docker.calls.append(list(args))
            return subprocess.CompletedProcess(args, 1, b"", b"synthetic")
        return docker(args, **kwargs)

    with pytest.raises(db_backup.ToolError):
        db_backup.restore_check(directory, docker=db_backup.Docker(runner))
    output = capsys.readouterr()
    assert "container_removed=false" in output.out
    assert "docker rm -f firelane-restore-check-" in output.err


def test_verified_restore_with_leftover_container_does_not_exit_successfully(
        out_dir, fake_dump, capsys, monkeypatch):
    """대조가 통과해도 임시 DB 정리를 확인하지 못하면 '지웠습니다'·종료 코드 0을 내지 않는다."""
    directory = make_backup(out_dir, fake_dump)
    docker = FakeDocker(snapshots=[snapshot_bytes()])

    def runner(args, **kwargs):
        if args[1] == "rm":
            return subprocess.CompletedProcess(args, 1, b"", b"synthetic")
        return docker(args, **kwargs)

    real = db_backup.restore_check
    monkeypatch.setattr(db_backup, "restore_check",
                        lambda path, image=None: real(path, image, docker=db_backup.Docker(runner)))
    code = db_backup.main(["restore-check", "--backup-dir", str(directory)])
    output = capsys.readouterr()
    assert code == 1
    assert "outcome=verified" in output.out and "container_removed=false" in output.out
    assert "임시 DB는 지웠습니다" not in output.err and "실패로 끝냅니다" in output.err


@pytest.mark.parametrize("damage", ["size", "hash", "format"])
def test_damaged_backup_is_not_restored(out_dir, fake_dump, damage):
    directory = make_backup(out_dir, fake_dump)
    if damage == "size":
        (directory / "firelane.dump").write_bytes(b"x")
    elif damage == "hash":
        (directory / "roles.sql").write_bytes(ROLES_SQL.replace(b"api", b"apx"))
    else:
        (directory / "manifest.json").write_text('{"format": "other"}', encoding="ascii")
    docker = FakeDocker()
    with pytest.raises(db_backup.ToolError) as caught:
        db_backup.restore_check(directory, docker=db_backup.Docker(docker))
    assert caught.value.stage == "load"
    assert not any(call[1] == "run" for call in docker.calls)


def test_roles_restore_skips_only_existing_admin_creation():
    restored = db_backup.roles_for_restore(ROLES_SQL).decode()
    assert "CREATE ROLE firelane_admin;" not in restored
    assert "ALTER ROLE firelane_admin WITH SUPERUSER;" in restored
    assert "CREATE ROLE firelane_api;" in restored
    assert "\\restrict key" in restored


def test_events_cannot_be_split_by_values(capsys):
    db_backup.emit("db_backup", outcome="failed", reason="a b\nevent=fake", partial_removed=True)
    line = capsys.readouterr().out.strip()
    assert line.count("event=") == 1
    assert "partial_removed=true" in line


def test_main_reports_preflight_failure_once(capsys, tmp_path):
    code = db_backup.main(["backup", "--project", "fire-lane", "--out-dir", str(tmp_path / "missing")])
    assert code == 1
    output = capsys.readouterr()
    assert output.out.count("event=db_backup") == 1
    assert "missing_directory" in output.err


@pytest.mark.parametrize("path", ["tools/db_backup.py", "tools/console_output.py",
                                  "src/firelane/db_config.py", "src/firelane/__init__.py"])
def test_server_tool_keeps_python39_grammar(path):
    """EC2 기본 python3(3.9)로도 실행하는 도구와 의존 파일의 문법 범위를 지킨다."""
    source = (ROOT / path).read_text(encoding="utf-8")
    ast.parse(source, filename=path, feature_version=(3, 9))
    if path.endswith("db_config.py"):
        assert "from __future__ import annotations" in source
