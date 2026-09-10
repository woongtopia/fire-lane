"""관측점 대장(`data/field/obs_points.csv`) 읽기. 그것만 한다.

대장의 정본은 GIS 파트다(`src/firelane/sample_design.py` 가 만든다).
여기는 **읽기만** 하고 쓰지 않는다 — 인프라가 GIS 산출물을 고치면
다음 파이프라인 실행이 그것을 덮어쓴다.
"""

from __future__ import annotations

import csv
from pathlib import Path

from api.obs.log import get_logger

_log = get_logger("ledger")


def default_obs_csv() -> Path:
    """관측점 대장의 기본 경로.

    ★ 깊이를 상수로 세지 않는다. `parents[3]` 처럼 적으면 모듈이 한 칸만
      옮겨져도 조용히 엉뚱한 곳을 가리킨다. 위로 올라가며 실물을 찾는다.
    """
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "data" / "field" / "obs_points.csv"
        if candidate.exists():
            return candidate
    return here.parent / "obs_points.csv"


def load_obs_row(obs_id: str, csv_path: Path | None = None) -> dict[str, str]:
    """관측점 한 줄. 없으면 비슷한 ID 를 같이 보여준다.

    ★ 인코딩이 `utf-8-sig` 다. `sample_design.py` 가 BOM 을 붙여 쓰는데
      `utf-8` 로 읽으면 첫 컬럼명이 `﻿obs_id` 가 되어 **모든 조회가
      실패한다.** 저장소에 커밋된 파일은 `encoding_check.py` 가 BOM 을
      막아 지금은 안 터지지만, 새로 생성한 대장으로는 터진다.
      `utf-8-sig` 는 BOM 이 없어도 정상 동작한다.
    """
    path = csv_path or default_obs_csv()
    try:
        with path.open(newline="", encoding="utf-8-sig") as file:
            rows = list(csv.DictReader(file))
    except FileNotFoundError as exc:
        raise ValueError(f"관측점 대장 파일이 없다: {path}") from exc

    for row in rows:
        if row.get("obs_id") == obs_id:
            _log.debug("관측점 %s → seg_uid=%s", obs_id, row.get("seg_uid"))
            return row
    near = [
        row.get("obs_id", "")
        for row in rows
        if row.get("obs_id", "").split("#")[0] == obs_id.split("#")[0]
    ]
    suffix = f" 비슷한 ID: {near}" if near else ""
    raise ValueError(f"obs_id {obs_id!r}가 {path.name}에 없다.{suffix}")
