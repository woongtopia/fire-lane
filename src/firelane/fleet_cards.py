"""동부소방서 소방자동차 관리카드의 차량별 외형 제원을 웹에 발행한다.

입력은 ``data/field/fire_vehicle_cards_dongbu_20261006.csv`` 한 파일이다. 사람이
관리카드 PDF 7대(2026-10-06 정리)에서 옮겨 적은 등록 제원이라 파이프라인이
재생성할 수 없고, 해석은 ``data/field/fire_vehicle_cards_README.md`` 가 든다.

★ 정본은 차량(등록번호)별이다. 화면의 선택 단위는 센터×차종 묶음이므로
  ``web/js/ui/vehicle.js`` 가 ``CONFIG.fleet[].vehicles`` 의 등록번호로 이
  발행물을 찾아 묶음의 **최대 등록 전폭**을 계산한다. 숫자를 config.js 에
  옮겨 적지 않는다(DECISIONS 87 ③).
★ 전폭에 사이드미러가 포함되는지는 카드로 확인되지 않았다(``mirror_included``
  =unknown). 미러 보정은 폭 정책의 0.3m 단회 차감이 맡는다(DECISIONS §263).
  축거·주행 최소회전반경은 카드에 없으므로 여기서도 내지 않는다.
★ 출처 없는 행은 읽지 않는다. ``plate`` · ``registered_on`` · ``card_ref`` 가
  비거나 치수가 양의 정수가 아니면 실패한다. 등록번호 중복도 실패다.
"""
from __future__ import annotations

import csv
import json
from dataclasses import asdict, dataclass
from pathlib import Path

from firelane.paths import FIELD

CARDS = FIELD / "fire_vehicle_cards_dongbu_20261006.csv"
CARDS_REL = "data/field/fire_vehicle_cards_dongbu_20261006.csv"
README_REL = "data/field/fire_vehicle_cards_README.md"
BASIS_DATE = "2026-10-06"
COLUMNS = ("plate", "station", "unit", "fleet_type", "card_type", "callsign",
           "length_mm", "width_mm", "height_mm", "registered_on", "card_ref",
           "mirror_included", "note")
MIRROR_STATES = ("unknown", "included", "excluded")
PUBLISHED_NAME = "fleet_vehicles.json"


@dataclass(frozen=True)
class VehicleCard:
    plate: str
    station: str
    unit: str
    fleet_type: str
    card_type: str
    callsign: str
    length_mm: int
    width_mm: int
    height_mm: int
    registered_on: str
    card_ref: str
    mirror_included: str
    note: str


def _positive_int(raw: str, where: str, col: str) -> int:
    text = (raw or "").strip()
    try:
        value = int(text)
    except ValueError:
        raise ValueError(f"{where}: {col} 이 정수가 아니다 — {text!r}") from None
    if value <= 0:
        raise ValueError(f"{where}: {col} 이 양수가 아니다 — {value}")
    return value


def load_cards(path: Path = CARDS) -> list[VehicleCard]:
    """관리카드 정본을 읽는다. 파일이 없으면 빈 목록 — 카드 0건은 정상 상태다."""
    if not path.exists():
        return []
    out: list[VehicleCard] = []
    seen: set[str] = set()
    with path.open(encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        if tuple(reader.fieldnames or ()) != COLUMNS:
            raise ValueError(f"{path.name}: 열이 다르다. 기대 {COLUMNS}, 실제 {reader.fieldnames}")
        for line_no, row in enumerate(reader, start=2):
            where = f"{path.name} {line_no}행"
            plate = (row["plate"] or "").strip()
            if not plate:
                raise ValueError(f"{where}: plate 가 비어 있다")
            if plate in seen:
                raise ValueError(f"{where}: plate 중복 {plate}")
            seen.add(plate)
            for col in ("registered_on", "card_ref", "unit", "fleet_type"):
                if not (row[col] or "").strip():
                    raise ValueError(f"{where}: {col} 이 비어 있다 — 출처 없는 치수는 싣지 않는다")
            mirror = (row["mirror_included"] or "").strip() or "unknown"
            if mirror not in MIRROR_STATES:
                raise ValueError(f"{where}: mirror_included 는 {MIRROR_STATES} 중 하나다 — {mirror!r}")
            out.append(VehicleCard(
                plate=plate,
                station=(row["station"] or "").strip(),
                unit=row["unit"].strip(),
                fleet_type=row["fleet_type"].strip(),
                card_type=(row["card_type"] or "").strip(),
                callsign=(row["callsign"] or "").strip(),
                length_mm=_positive_int(row["length_mm"], where, "length_mm"),
                width_mm=_positive_int(row["width_mm"], where, "width_mm"),
                height_mm=_positive_int(row["height_mm"], where, "height_mm"),
                registered_on=row["registered_on"].strip(),
                card_ref=row["card_ref"].strip(),
                mirror_included=mirror,
                note=(row["note"] or "").strip(),
            ))
    return out


def build_payload(cards: list[VehicleCard]) -> dict:
    """발행 JSON 본문. 값은 카드 그대로이고 해석은 ``_note`` 와 README 가 든다."""
    return {
        "schemaVersion": 1,
        "source": CARDS_REL,
        "readme": README_REL,
        "basisDate": BASIS_DATE,
        "units": "mm",
        "_note": ("동부소방서 소방자동차 관리카드의 등록 제원이다. 전폭의 사이드미러 "
                  "포함 여부는 미확인이며 축거·주행 최소회전반경은 카드에 없다. "
                  "화면은 CONFIG.fleet[].vehicles 의 등록번호 묶음에서 최대 전폭을 "
                  "계산한다 — DECISIONS §302"),
        "vehicles": [asdict(c) for c in cards],
    }


def publish_fleet_vehicles(source_path: Path, target_path: Path) -> int:
    """CSV → web/data/fleet_vehicles.json. 발행한 차량 수를 돌려준다."""
    cards = load_cards(source_path)
    target_path.write_text(
        json.dumps(build_payload(cards), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8", newline="\n")
    return len(cards)
