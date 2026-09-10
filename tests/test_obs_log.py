"""콘솔 장치 고장이 결과 생성과 감사 호출을 중단시키지 않는지 확인한다."""
from __future__ import annotations

import io
import logging

import pytest

from api.obs import log


def test_cli_output_survives_cp949_and_keeps_korean():
    raw = io.BytesIO()
    console = io.TextIOWrapper(raw, encoding="cp949", errors="strict")
    assert log.safe_print("출력", "\U0001f697", file=console, flush=True)
    text = raw.getvalue().decode("cp949")
    assert "출력" in text and r"\U0001f697" in text


@pytest.mark.parametrize("error", [BrokenPipeError("pipe"), ValueError("closed")])
def test_cli_output_failure_is_reported_without_raising(error):
    class Broken:
        def write(self, text):
            raise error

    assert log.safe_print("result", file=Broken()) is False


def test_configured_stderr_failure_does_not_interrupt_work(monkeypatch):
    class Broken:
        def reconfigure(self, **kwargs):
            raise ValueError("closed")

        def write(self, text):
            raise OSError("stderr unavailable")

    root = logging.getLogger(log.ROOT_LOGGER)
    old_handlers, old_level, old_propagate = root.handlers, root.level, root.propagate
    monkeypatch.setattr(log.sys, "stderr", Broken())
    root.handlers = []
    try:
        log.configure()
        with log.step(log.get_logger("test"), "처리"):
            log.audit("test.completed", count=1)
        with pytest.raises(RuntimeError, match="original"):
            with log.step(log.get_logger("test"), "처리"):
                raise RuntimeError("original")
    finally:
        root.handlers, root.level, root.propagate = old_handlers, old_level, old_propagate
