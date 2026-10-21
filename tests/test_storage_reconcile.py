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
    assert "outcome=completed dataset=real older_than_minutes=30 limit=10 processed=3 deferred=1 discarded=2" \
        in capsys.readouterr().out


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
