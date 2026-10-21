"""선택형 AI Python의 실제 모델 실행을 health.model에 연결한다.

모델 검사는 사진·작업 저장과 독립된 자식 프로세스로 끝난다. 제한시간은
준비 검사만의 대기 상한이며 GIS 5초 KPI나 분석 요청 기한이 아니다.
"""
from __future__ import annotations

import json
import math
import subprocess
import threading
from collections.abc import Sequence
from time import monotonic

from contracts.model_readiness import MODEL_READINESS_FAILURE_REASONS, MODEL_READINESS_SCHEMA
from firelane_api import audit


class ModelReadinessProbe:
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
                result = subprocess.run(
                    self.command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL, timeout=self.timeout_seconds, check=False,
                )
                # 이 전용 검사 CLI는 짧은 고정 JSON만 반환한다.
                error = "probe_response_invalid"
                if result.returncode not in (0, 1):
                    error = "probe_process_failed"
                elif len(result.stdout) <= 1024:
                    payload = json.loads(result.stdout)
                    if (isinstance(payload, dict) and set(payload) == {"schema", "ready", "reason"}
                            and payload["schema"] == MODEL_READINESS_SCHEMA):
                        if (result.returncode == 0 and payload["ready"] is True
                                and payload["reason"] == "ready"):
                            status, error = "ready", None
                        elif (result.returncode == 1 and payload["ready"] is False
                              and isinstance(payload["reason"], str)
                              and payload["reason"] in MODEL_READINESS_FAILURE_REASONS):
                            error = payload["reason"]
            except FileNotFoundError:
                error = "interpreter_missing"
            except subprocess.TimeoutExpired:
                error = "probe_timeout"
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
