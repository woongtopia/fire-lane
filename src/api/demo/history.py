"""로컬 시연의 측정 기록과 재판정 연결. 운영 DB 계약의 대체물이 아니다.

각 실행의 decision.json에 측정과 적용 정책을 함께 보존한다. 재실행은
측정 기록만 읽으며 관측 시각이나 유효기한을 조회 시각으로 연장하지 않는다.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict
from pathlib import Path
from uuid import uuid4

from api.obs import clock
from contracts.decision import Measurement

SCHEMA_VERSION = 1
_RESULT_ID = re.compile(r"^result-[0-9a-f]{32}$")
_POLICY_VER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_TIME_SOURCES = {"provided", "demo_clock"}


def _analysis_id(record: dict) -> str:
    canonical = json.dumps(record, ensure_ascii=False, allow_nan=False,
                           sort_keys=True, separators=(",", ":"))
    return "measurement-" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def context(measurement: Measurement, vehicle, policy, *, expires_at: str | None,
            time_source: str, evaluated_at: str, parent_result_id: str | None) -> dict:
    """새 결과의 식별자와 재판정에 필요한 원래 측정을 만든다."""
    if time_source not in _TIME_SOURCES:
        raise ValueError("관측 시각 출처가 올바르지 않다.")
    record = {"schema_version": SCHEMA_VERSION,
              "measurement": measurement.to_record(),
              "expires_at": expires_at, "time_source": time_source}
    return {
        "measurement_record": record,
        "analysis_run_id": _analysis_id(record),
        "result_id": "result-" + uuid4().hex,
        "snapshot_id": "snapshot-" + uuid4().hex,
        "route_id": "route-" + uuid4().hex,
        "parent_result_id": parent_result_id,
        "evaluated_at": evaluated_at,
        "policy": asdict(policy),
        "vehicle": asdict(vehicle),
    }


def _reject_constant(_value: str):
    raise ValueError("기록에 JSON 숫자가 아닌 값이 있다.")


def read(path: Path) -> tuple[Measurement, str | None, str, dict]:
    """현재 형식의 decision.json을 검사한다. 임의 추가 메타는 재사용하지 않는다."""
    try:
        body = json.loads(path.read_text(encoding="utf-8"), parse_constant=_reject_constant)
        meta = body["meta"]
        record = meta["measurement_record"]
        if (set(record) != {"schema_version", "measurement", "expires_at", "time_source"}
                or type(record["schema_version"]) is not int
                or record["schema_version"] != SCHEMA_VERSION):
            raise ValueError("측정 기록 형식이 맞지 않는다.")
        if meta["analysis_run_id"] != _analysis_id(record):
            raise ValueError("측정 기록 지문이 다르다.")
        if not _RESULT_ID.fullmatch(meta["result_id"]):
            raise ValueError("결과 식별자가 올바르지 않다.")
        if (not isinstance(body["policy_ver"], str)
                or not _POLICY_VER.fullmatch(body["policy_ver"])
                or body["verdict"] not in ("clear", "needs_cv", "blocked", "unknown")):
            raise ValueError("저장된 판정 또는 정책 버전이 올바르지 않다.")
        measurement = Measurement.from_record(record["measurement"])
        if record["time_source"] not in _TIME_SOURCES:
            raise ValueError("관측 시각 출처가 올바르지 않다.")
        expiry = record["expires_at"]
        if expiry is not None:
            clock.require_tz_aware_iso(expiry, field_name="expires_at")
        clock.require_tz_aware_iso(meta["evaluated_at"], field_name="evaluated_at")
        return measurement, expiry, record["time_source"], {
            "analysis_run_id": meta["analysis_run_id"],
            "result_id": meta["result_id"],
            "evaluated_at": meta["evaluated_at"],
            "policy_ver": body["policy_ver"],
            "verdict": body["verdict"],
        }
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        # 파싱 오류에 포함된 원문(자유 문자열·URL 등)을 콘솔에 복제하지 않는다.
        raise ValueError("지원하는 측정 기록이 아니거나 기록이 손상되었다.") from exc


def list_records(folder: Path) -> list[dict]:
    """측정을 다시 계산하지 않고 저장된 결과를 읽는다."""
    if not folder.is_dir():
        raise ValueError("이력 조회 폴더가 없다.")
    records = []
    for path in sorted(folder.rglob("decision.json")):
        *_, saved = read(path)
        records.append(saved)
    return sorted(records, key=lambda item: clock.parse_utc_timestamp(
        item["evaluated_at"], field_name="evaluated_at"))
