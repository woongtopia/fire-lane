"""선택형 AI Python의 실제 모델 실행을 health.model에 연결한다.

모델 검사는 사진·작업 저장과 독립된 자식 프로세스로 끝난다. 제한시간은
준비 검사만의 대기 상한이며 GIS 10초 KPI나 분석 요청 기한이 아니다.
"""
from __future__ import annotations

import json
import math
import os
import signal
import subprocess
import threading
from collections.abc import Sequence
from time import monotonic

from contracts.analysis_models import is_b2_model
from contracts.model_readiness import MODEL_READINESS_FAILURE_REASONS, MODEL_READINESS_SCHEMA
from firelane_api import audit
from firelane_api.analysis_runtime import resolve_tools_dir, workers_available

# 시간 초과 뒤 검사 프로세스 묶음을 끝내고 회수하기를 기다리는 상한(로컬 점검값, tools/serve.py와 같다).
CLEANUP_SECONDS = 5.0


class ProbeCleanupFailed(subprocess.SubprocessError):
    """시간 초과 뒤 검사 프로세스 묶음을 정리 상한 안에 끝내지 못했다."""


def _stop_tree(process: subprocess.Popen) -> None:
    """실행기와 그 자식(실제 검사 Python)까지 끝낸다. tools/serve.py의 작업자 종료와 같은 방식이다."""
    if os.name == "posix":
        try:
            os.killpg(process.pid, signal.SIGKILL)  # 따로 만든 세션의 묶음 전체
        except OSError:
            pass  # 이미 끝났다. 남은 직접 프로세스는 아래 kill()이 끝낸다.
    elif process.poll() is None:
        # Windows venv·py 실행기는 실제 Python을 자식으로 둔다. 이 검사의 트리만 끝낸다.
        try:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"], stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=CLEANUP_SECONDS,
                check=False, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
    if process.poll() is None:
        try:
            process.kill()
        except OSError:
            pass


def run_probe(command: Sequence[str], *, timeout: float) -> subprocess.CompletedProcess:
    """검사 CLI를 실행한다. 시간 초과면 실행기와 실제 검사 자식을 함께 끝내고 TimeoutExpired를 낸다.

    subprocess.run(timeout)은 직접 띄운 프로세스만 끝내므로, 실제 Python을 자식으로 띄우는 실행기에서는
    자식이 stdout을 쥔 채 남아 health 응답이 늦어질 수 있었다(#317 검토). 정리 대기도 상한을 둔다.
    """
    process = subprocess.Popen(
        list(command), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        shell=False, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        start_new_session=os.name == "posix",
    )
    try:
        stdout, _ = process.communicate(timeout=timeout)
    except BaseException:
        _stop_tree(process)
        try:
            process.communicate(timeout=CLEANUP_SECONDS)  # 파이프를 닫고 회수한다
        except subprocess.TimeoutExpired:
            raise ProbeCleanupFailed("model check processes did not stop") from None
        raise
    return subprocess.CompletedProcess(process.args, process.returncode, stdout=stdout)


class ModelInferenceProbe:
    """동시 health 요청은 검사를 공유하고 결과는 최대 30초 재사용한다.

    모델 로딩을 매 health 요청마다 반복하지 않기 위한 로컬 점검값이다.
    아직 분석 작업자가 연결되지 않았으므로 worker 상태는 변경하지 않는다.
    """

    def __init__(
        self, command: Sequence[str], *, timeout_seconds: float = 30.0,
        cache_seconds: float = 30.0,
    ) -> None:
        if isinstance(command, (str, bytes)) or not command or any(
            not isinstance(part, str) or not part.strip() for part in command
        ):
            raise ValueError("model check command must contain non-empty arguments")
        if any(isinstance(value, bool) or not isinstance(value, (int, float))
               or not math.isfinite(value) or value <= 0
               for value in (timeout_seconds, cache_seconds)):
            raise ValueError("model check limits must be finite and positive")
        self.command = tuple(command)
        self.timeout_seconds = timeout_seconds
        self.cache_seconds = cache_seconds
        self._lock = threading.Lock()
        self._checked_at: float | None = None
        self._status = "unavailable"

    def __call__(self) -> str:
        with self._lock:
            if self._checked_at is not None and monotonic() - self._checked_at < self.cache_seconds:
                return self._status
            status = "unavailable"
            error = None
            try:
                result = run_probe(self.command, timeout=self.timeout_seconds)
                # 이 전용 검사 CLI는 짧은 고정 JSON만 반환한다.
                error = "probe_response_invalid"
                if result.returncode not in (0, 1):
                    error = "probe_process_failed"
                elif len(result.stdout) <= 1024:
                    payload = json.loads(result.stdout)
                    if (isinstance(payload, dict) and set(payload) in ({"schema", "ready", "reason"},
                                                                     {"schema", "ready", "reason", "model"})
                            and payload["schema"] == MODEL_READINESS_SCHEMA):
                        if (result.returncode == 0 and payload["ready"] is True
                                and payload["reason"] == "ready"
                                and is_b2_model(payload.get("model"))):
                            status, error = "ready", None
                        elif (result.returncode == 1 and payload["ready"] is False
                              and isinstance(payload["reason"], str)
                              and payload["reason"] in MODEL_READINESS_FAILURE_REASONS):
                            error = payload["reason"]
            except FileNotFoundError:
                error = "interpreter_missing"
            except subprocess.TimeoutExpired:
                error = "probe_timeout"
            except ProbeCleanupFailed:
                error = "probe_cleanup_failed"
            except OSError:
                error = "probe_start_failed"
            except ValueError:
                error = "probe_response_invalid"
            except subprocess.SubprocessError:
                error = "probe_process_failed"
            self._status = status
            self._checked_at = monotonic()
            # 실제 자식 검사 한 번의 진단이다. 캐시를 읽은 health 요청의
            # 미준비 상태는 HealthService의 dependency_check에서 따로 남긴다.
            audit.emit("model_check", reason="model", outcome=status, error=error)
            return status


class ModelReadinessProbe(ModelInferenceProbe):
    """Shared API/deployment check for the worker installation and model weights."""

    def __call__(self) -> str:
        # The probe command is [python, "-B", check_script, "--model-dir", model_dir].
        if not workers_available(resolve_tools_dir(self.command[2])):
            return "unavailable"
        return super().__call__()
