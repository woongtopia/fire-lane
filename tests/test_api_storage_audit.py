"""재정리 로그의 요청 추적·실패 기록. DB와 S3는 대역이며 실제 삭제 시험이 아니다."""
from __future__ import annotations

import hashlib
import logging
from contextlib import contextmanager
from datetime import timedelta
from unittest.mock import Mock

import psycopg
import pytest

from firelane_api import audit
from firelane_api.storage import ObjectStorage
from firelane_api.testing import MemoryObjectStore

KEYS = ("real/manifest/" + "a" * 32, "real/manifest/" + "b" * 32)
CONTENT = b'{"synthetic": true}'
DIGEST = hashlib.sha256(CONTENT).hexdigest()


@pytest.fixture
def service():
    store = MemoryObjectStore()
    for key in KEYS:
        store.put(key, CONTENT, media_type="application/json", sha256=DIGEST)
    return ObjectStorage(
        store=store, connection_factory=lambda: pytest.fail("real DB must not be used"),
        max_bytes={"photo": 1000, "manifest": 1000},
    )


def install_ledgers(monkeypatch, service, *results):
    """각 장부 트랜잭션의 행 또는 예외만 대역으로 제공한다."""
    remaining = iter(results)

    @contextmanager
    def ledger():
        result = next(remaining)
        if isinstance(result, Exception):
            raise result
        yield result

    monkeypatch.setattr(service, "_ledger", ledger)


def row_cursor(request_id):
    cursor = Mock()
    cursor.fetchone.return_value = ("pending", None, request_id)
    return cursor


def events(caplog):
    return [record.getMessage() for record in caplog.records if record.name == audit.AUDIT_LOGGER]


def test_background_compensation_links_success_and_failure_to_original_requests(
    service, monkeypatch, caplog,
):
    install_ledgers(monkeypatch, service, row_cursor("req-first"), row_cursor("req-second"))
    with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER):
        assert service.compensate("real", KEYS[0], reason="orphan_reconciled") == "discarded"
        service.store.fail("delete", "access_denied")
        assert service.compensate("real", KEYS[1], reason="orphan_reconciled") == "cleanup_failed"
    lines = events(caplog)
    assert len(lines) == 2
    assert "request_id=req-first" in lines[0] and "outcome=discarded" in lines[0]
    assert "request_id=req-second" in lines[1] and "reason=access_denied" in lines[1]
    assert KEYS[0] not in service.store.objects and KEYS[1] in service.store.objects
    assert not any(secret in line for secret in (*KEYS, DIGEST) for line in lines)
    assert audit.CURRENT_REQUEST_ID.get() is None


def test_http_compensation_keeps_current_request_instead_of_old_ledger_request(
    service, monkeypatch, caplog,
):
    install_ledgers(monkeypatch, service, row_cursor("req-original"))
    token = audit.CURRENT_REQUEST_ID.set("req-current")
    try:
        with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER):
            service.compensate("real", KEYS[0], reason="registration_failed")
        assert audit.CURRENT_REQUEST_ID.get() == "req-current"
    finally:
        audit.CURRENT_REQUEST_ID.reset(token)
    assert "request_id=req-current" in events(caplog)[0]
    assert "req-original" not in caplog.text


@pytest.mark.parametrize(("error_type", "reason"), [
    (psycopg.OperationalError, "ledger_unavailable"),
    (psycopg.InterfaceError, "ledger_unavailable"),
    (RuntimeError, "reconciliation_failed"),
])
def test_reconciliation_logs_initial_ledger_failure_without_swallowing_or_leaking_it(
    service, monkeypatch, caplog, error_type, reason,
):
    secret = "synthetic-private-connection-string"
    failure = error_type(secret)
    install_ledgers(monkeypatch, service, failure)
    with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER), pytest.raises(error_type) as caught:
        service.reconcile("real", older_than=timedelta(minutes=30), limit=10)
    assert caught.value is failure
    assert events(caplog) == [
        f"event=storage_reconciliation dataset=real outcome=failed reason={reason}",
    ]
    assert secret not in caplog.text
    assert set(service.store.objects) == set(KEYS)


def test_reconciliation_preserves_completed_object_log_when_later_cleanup_aborts(
    service, monkeypatch, caplog,
):
    candidates = Mock()
    candidates.fetchall.return_value = [(key,) for key in KEYS]
    failure = RuntimeError("synthetic-private-database-detail")
    install_ledgers(monkeypatch, service, candidates, row_cursor("req-first"), failure)
    with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER), pytest.raises(RuntimeError) as caught:
        service.reconcile("real", older_than=timedelta(minutes=30), limit=10)
    assert caught.value is failure
    assert events(caplog) == [
        "event=storage_compensation request_id=req-first dataset=real "
        "outcome=discarded reason=orphan_reconciled",
        "event=storage_reconciliation dataset=real outcome=failed reason=reconciliation_failed",
    ]
    assert KEYS[0] not in service.store.objects and KEYS[1] in service.store.objects
    assert not any(secret in caplog.text for secret in (*KEYS, DIGEST, str(failure)))


def test_compensation_keeps_original_request_when_ledger_commit_fails_after_delete(
    service, monkeypatch, caplog,
):
    @contextmanager
    def ledger():
        yield row_cursor("req-first")
        raise psycopg.OperationalError("synthetic-private-commit-detail")

    monkeypatch.setattr(service, "_ledger", ledger)
    with caplog.at_level(logging.INFO, logger=audit.AUDIT_LOGGER):
        result = service.compensate("real", KEYS[0], reason="orphan_reconciled")
    assert result == "deferred"
    assert events(caplog) == [
        "event=storage_compensation request_id=req-first dataset=real "
        "outcome=deferred reason=ledger_unavailable",
    ]
    assert "synthetic-private" not in caplog.text
