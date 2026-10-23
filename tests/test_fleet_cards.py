"""관리카드 차량별 제원 정본(fleet_cards.py)의 입력 검증과 발행 사본 대응.

합성 입력 검사와 저장소 대장↔발행 산출물 대조다. 실차 치수의 정확도나
사이드미러 포함 여부, 현장 통행을 검증하지 않는다.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from firelane.fleet_cards import (
    CARDS,
    COLUMNS,
    PUBLISHED_NAME,
    build_payload,
    load_cards,
    publish_fleet_vehicles,
)

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web" / "data" / PUBLISHED_NAME
HEADER = ",".join(COLUMNS)
ROW = ("998더0001,동부소방서,지산119안전센터,펌프차(중형),중형(신규),합성 1호,"
       "7700,2400,2900,2020-01-01,P1,unknown,")


def _write(tmp_path, *rows, header=HEADER):
    path = tmp_path / "cards.csv"
    path.write_text("\n".join([header, *rows]) + "\n", encoding="utf-8")
    return path


def test_ledger_rows_are_the_seven_cards():
    """저장소 정본은 README §2.1 의 7대(펌프차 6·굴절사다리차 1)다."""
    cards = load_cards(CARDS)
    assert len(cards) == 7
    assert len({c.plate for c in cards}) == 7
    by_type = {}
    for c in cards:
        by_type.setdefault(c.fleet_type, []).append(c)
    assert sorted(by_type) == ["굴절형사다리차(27m)", "펌프차(중형)"]
    assert len(by_type["펌프차(중형)"]) == 6
    assert {c.width_mm for c in by_type["펌프차(중형)"]} == {2400, 2410, 2430}
    assert by_type["굴절형사다리차(27m)"][0].width_mm == 2480
    # 미러 포함 여부는 카드로 확인되지 않았다. 확정으로 적힌 행이 생기면 근거가 필요하다.
    assert all(c.mirror_included == "unknown" for c in cards)


def test_published_copy_matches_ledger():
    """web/data 의 발행 사본이 현재 정본과 같다. 다르면 `publish_web --fleet-only`."""
    assert WEB.exists(), f"{WEB} 가 없다 — uv run python -m firelane.publish_web --fleet-only"
    published = json.loads(WEB.read_text(encoding="utf-8"))
    assert published == build_payload(load_cards(CARDS))


def test_payload_carries_no_turning_numbers():
    """카드에 없는 축거·회전반경을 발행물이 만들어 내지 않는다."""
    payload = build_payload(load_cards(CARDS))
    for v in payload["vehicles"]:
        assert "wheelbase_mm" not in v and "turningRadius" not in v
        assert v["width_mm"] > 0 and v["registered_on"]
    assert payload["units"] == "mm"


def test_publish_roundtrip(tmp_path):
    src = _write(tmp_path, ROW)
    target = tmp_path / PUBLISHED_NAME
    assert publish_fleet_vehicles(src, target) == 1
    data = json.loads(target.read_text(encoding="utf-8"))
    assert data["vehicles"][0]["plate"] == "998더0001"
    assert data["vehicles"][0]["width_mm"] == 2400


def test_missing_file_is_zero_cards(tmp_path):
    assert load_cards(tmp_path / "none.csv") == []


@pytest.mark.parametrize("row,msg", [
    (ROW.replace("998더0001", ""), "plate"),
    (ROW.replace("2020-01-01", ""), "registered_on"),
    (ROW.replace(",P1,", ",,"), "card_ref"),
    (ROW.replace(",2400,", ",0,"), "양수"),
    (ROW.replace(",2400,", ",2.4,"), "정수"),
    (ROW.replace(",unknown,", ",maybe,"), "mirror_included"),
])
def test_rows_without_provenance_or_bad_numbers_fail(tmp_path, row, msg):
    with pytest.raises(ValueError, match=msg):
        load_cards(_write(tmp_path, row))


def test_duplicate_plate_fails(tmp_path):
    with pytest.raises(ValueError, match="중복"):
        load_cards(_write(tmp_path, ROW, ROW))


def test_wrong_columns_fail(tmp_path):
    with pytest.raises(ValueError, match="열이 다르다"):
        load_cards(_write(tmp_path, ROW, header="plate,width_mm"))
