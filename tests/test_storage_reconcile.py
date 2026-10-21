"""tools/storage_reconcile.py 검사. DB·S3는 가짜 객체로 대신한다.

실제 장부 SQL과 부분 인덱스 사용은 tests/test_api_postgres.py가 실제 PostgreSQL에서 확인한다.
"""
from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace

import psycopg
import pytest
import storage_reconcile


@pytest.fixture
def factory(monkeypatch):
    calls = {}

    def connection_factory(**options):
        calls["db"] = options
        return lambda: None

    monkeypatch.setattr(storage_reconcile, "local_connection_factory", connection_factory)
    monkeypatch.delenv("FIRELANE_STORAGE_CONFIG", raising=False)
    return calls


def test_dry_run_counts_without_touching_storage(factory, monkeypatch, capsys):
    seen = {}

    def count(conn_factory, dataset, *, older_than):
        seen.update(dataset=dataset, older_than=older_than)
        return {"pending": 2, "discarded": 1}

    monkeypatch.setattr(storage_reconcile, "count_unresolved", count)
    monkeypatch.setattr(storage_reconcile, "load_object_storage",
                        lambda *a: pytest.fail("dry-run이 S3에 접속"))
    code = storage_reconcile.main(["--dataset", "simulation", "--older-than-minutes", "60",
                                   "--limit", "5", "--dry-run"])
    assert code == 0
    assert seen == {"dataset": "simulation", "older_than": timedelta(minutes=60)}
    out = capsys.readouterr().out
    assert "outcome=dry_run dataset=simulation older_than_minutes=60 total=3" in out
    assert "pending=2 cleanup_failed=0 discarded=1" in out


def test_run_reuses_storage_reconcile_with_operator_values(factory, monkeypatch, tmp_path, capsys):
    calls = {}

    def reconcile(dataset, *, older_than, limit):
        calls.update(dataset=dataset, older_than=older_than, limit=limit)
        return {"discarded": 2, "deferred": 1}

    storage = SimpleNamespace(reconcile=reconcile)
    monkeypatch.setattr(storage_reconcile, "load_object_storage", lambda path, f: storage)
    code = storage_reconcile.main(["--dataset", "real", "--older-than-minutes", "30", "--limit", "10",
                                   "--storage-config", str(tmp_path / "storage.json")])
    assert code == 0
    assert calls == {"dataset": "real", "older_than": timedelta(minutes=30), "limit": 10}
    output = capsys.readouterr()
    assert "outcome=completed dataset=real older_than_minutes=30 limit=10 processed=3 deferred=1 discarded=2" \
        in output.out
    assert "deferred" in output.err  # 미룬 건은 실패가 아니지만 알려 준다


def test_cleanup_failures_are_not_reported_as_success(factory, monkeypatch, tmp_path, capsys):
    """S3 인증 만료 등으로 정리가 실패하면 compensate는 예외 없이 cleanup_failed를 돌려준다."""
    storage = SimpleNamespace(reconcile=lambda dataset, *, older_than, limit: {"cleanup_failed": 2, "discarded": 1})
    monkeypatch.setattr(storage_reconcile, "load_object_storage", lambda path, f: storage)
    code = storage_reconcile.main(["--dataset", "simulation", "--older-than-minutes", "60", "--limit", "5",
                                   "--storage-config", str(tmp_path / "storage.json")])
    assert code == 1
    output = capsys.readouterr()
    assert "outcome=partial" in output.out and "cleanup_failed=2" in output.out
    assert "2건은 S3에서 지우지 못했습니다" in output.err


@pytest.mark.parametrize("args", [
    ["--dataset", "real", "--limit", "5", "--dry-run"],
    ["--dataset", "real", "--older-than-minutes", "60", "--dry-run"],
    ["--dataset", "real", "--older-than-minutes", "0", "--limit", "5", "--dry-run"],
    ["--dataset", "real", "--older-than-minutes", "60", "--limit", "-1", "--dry-run"],
    ["--dataset", "other", "--older-than-minutes", "60", "--limit", "5", "--dry-run"],
    ["--dataset", "real", "--older-than-minutes", "60", "--limit", "5"],
])
def test_operator_values_are_required_and_real_run_needs_storage(factory, args):
    with pytest.raises(SystemExit) as caught:
        storage_reconcile.main(args)
    assert caught.value.code == 2
    assert "db" not in factory


def test_database_failure_is_reported_without_raw_error(factory, monkeypatch, capsys):
    def broken(*args, **kwargs):
        raise psycopg.OperationalError("synthetic-secret-dsn")

    monkeypatch.setattr(storage_reconcile, "count_unresolved", broken)
    code = storage_reconcile.main(["--dataset", "real", "--older-than-minutes", "60",
                                   "--limit", "5", "--dry-run"])
    assert code == 1
    output = capsys.readouterr()
    assert "outcome=failed" in output.out and "stage=ledger" in output.out
    assert "synthetic-secret" not in output.out + output.err
