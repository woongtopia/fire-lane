"""현장 실측 폭을 구간 폭 산출에 반영한다.

입력은 ``data/field/width_measurements.csv`` 한 파일이다. 행마다 ``seg_uid`` 로
구간을 가리키고 ``measured_width_m`` 이 그 구간의 ``width_min_m`` 을 대체한다.
반영된 구간은 ``width_src="field"`` · ``width_verified=true`` 가 된다.

★ 판정은 여기서 쓰지 않는다. 폭 엔진 결과 튜플의 하한만 바꾸고, 바뀐
  튜플이 ``segments.classify_width_result`` 의 같은 규칙을 탄다. 실측값이
  GIS 상한(담~담)보다 넓으면 상한도 실측값으로 올린다 — 하한이 상한보다
  큰 모순을 산출물에 남기지 않기 위해서다.
★ 출처 없는 값은 읽지 않는다. ``reported_on`` · ``reported_by`` 가 비면 실패한다.
★ 키가 이번 산출 구간에 없으면 조용히 버리지 않는다 — 호출 쪽(segments)이
  반영되지 않은 키를 보고 멈춘다. seg_uid 는 실측이 붙는 영구 키라 어긋남은
  노딩·도로명 변화의 신호다.
"""
from __future__ import annotations

import csv
import math
from dataclasses import dataclass
from pathlib import Path

from firelane.paths import FIELD

FIELD_WIDTH_SRC = "field"
MEASUREMENTS = FIELD / "width_measurements.csv"
COLUMNS = ("seg_uid", "road_name", "measured_width_m", "reported_on",
           "measured_on", "method", "reported_by", "note")


@dataclass(frozen=True)
class FieldWidth:
    seg_uid: str
    road_name: str
    width_m: float
    reported_on: str
    measured_on: str
    method: str
    reported_by: str
    note: str


def load_field_widths(path: Path = MEASUREMENTS) -> dict[str, FieldWidth]:
    """실측 폭 대장을 읽는다. 파일이 없으면 빈 dict — 실측 0건은 정상 상태다."""
    if not path.exists():
        return {}
    out: dict[str, FieldWidth] = {}
    with path.open(encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        if tuple(reader.fieldnames or ()) != COLUMNS:
            raise ValueError(f"{path.name}: 열이 다르다. 기대 {COLUMNS}, 실제 {reader.fieldnames}")
        for line_no, row in enumerate(reader, start=2):
            where = f"{path.name} {line_no}행"
            uid = (row["seg_uid"] or "").strip()
            if not uid:
                raise ValueError(f"{where}: seg_uid 가 비어 있다")
            if uid in out:
                raise ValueError(f"{where}: seg_uid 중복 {uid}")
            try:
                width = float((row["measured_width_m"] or "").strip())
            except ValueError:
                raise ValueError(f"{where}: measured_width_m 가 숫자가 아니다 "
                                 f"{row['measured_width_m']!r}") from None
            if not math.isfinite(width) or width <= 0:
                raise ValueError(f"{where}: measured_width_m 는 양의 유한수여야 한다 ({width})")
            reported_on = (row["reported_on"] or "").strip()
            reported_by = (row["reported_by"] or "").strip()
            if not reported_on or not reported_by:
                raise ValueError(f"{where}: reported_on · reported_by 없는 실측값은 쓰지 않는다")
            out[uid] = FieldWidth(
                seg_uid=uid, road_name=(row["road_name"] or "").strip(), width_m=width,
                reported_on=reported_on, measured_on=(row["measured_on"] or "").strip(),
                method=(row["method"] or "").strip(), reported_by=reported_by,
                note=(row["note"] or "").strip())
    return out


def override_width_result(result, measurement: FieldWidth):
    """폭 엔진 결과 튜플 ``(wmin, wmax, fallback, src, disagree, failure, coverage)``
    의 하한을 실측값으로 바꾼다. 나머지(표본·커버율·실패 사유)는 GIS 진단값
    그대로 둔다 — 실측이 GIS 표본을 대신 설명하지는 않는다."""
    wmin, wmax, fallback, _source, disagree, failure, coverage = result
    width = measurement.width_m
    new_max = wmax if wmax is None or wmax >= width else width
    return (width, new_max, fallback, FIELD_WIDTH_SRC, disagree, failure, coverage)
