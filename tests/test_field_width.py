"""현장 실측 폭 반영(field_width.py)의 입력 검증과 폭 대체 규칙.

합성 입력 검사다. 실제 도로의 실측 정확도나 현장 통행을 검증하지 않는다.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from firelane.field_width import (
    COLUMNS,
    FIELD_WIDTH_SRC,
    MEASUREMENTS,
    FieldWidth,
    load_field_widths,
    override_width_result,
)
from firelane.seg.geom import verdict

ROOT = Path(__file__).resolve().parents[1]
HEADER = ",".join(COLUMNS)


def _write(tmp_path, *rows):
    path = tmp_path / "width_measurements.csv"
    path.write_text("\n".join([HEADER, *rows]) + "\n", encoding="utf-8")
    return path


def test_missing_file_means_no_measurements(tmp_path):
    assert load_field_widths(tmp_path / "none.csv") == {}


def test_loads_one_row_per_seg_uid(tmp_path):
    path = _write(tmp_path, "DM-1-2-ABCD,장동로43번길,4.47,2026-10-22,,미기재,담당,메모")
    loaded = load_field_widths(path)
    assert set(loaded) == {"DM-1-2-ABCD"}
    row = loaded["DM-1-2-ABCD"]
    assert row.width_m == 4.47 and row.reported_by == "담당" and row.measured_on == ""


@pytest.mark.parametrize("row,why", [
    (",장동로,4.47,2026-10-22,,,담당,", "seg_uid"),
    ("DM-1-2-ABCD,장동로,abc,2026-10-22,,,담당,", "숫자"),
    ("DM-1-2-ABCD,장동로,0,2026-10-22,,,담당,", "양의 유한수"),
    ("DM-1-2-ABCD,장동로,-1,2026-10-22,,,담당,", "양의 유한수"),
    ("DM-1-2-ABCD,장동로,inf,2026-10-22,,,담당,", "양의 유한수"),
    ("DM-1-2-ABCD,장동로,4.47,,,,담당,", "reported_on"),
    ("DM-1-2-ABCD,장동로,4.47,2026-10-22,,,,", "reported_by"),
])
def test_rejects_rows_without_value_or_provenance(tmp_path, row, why):
    with pytest.raises(ValueError, match=why):
        load_field_widths(_write(tmp_path, row))


def test_rejects_duplicate_keys(tmp_path):
    path = _write(tmp_path, "DM-1-2-ABCD,장동로,4.47,2026-10-22,,,담당,",
                  "DM-1-2-ABCD,장동로,4.50,2026-10-22,,,담당,")
    with pytest.raises(ValueError, match="중복"):
        load_field_widths(path)


def test_rejects_unexpected_columns(tmp_path):
    path = tmp_path / "width_measurements.csv"
    path.write_text("seg_uid,width_m\nDM-1-2-ABCD,4.47\n", encoding="utf-8")
    with pytest.raises(ValueError, match="열이 다르다"):
        load_field_widths(path)


def _measurement(width):
    return FieldWidth("DM-1-2-ABCD", "장동로43번길", width, "2026-10-22", "", "", "담당", "")


def _result(wmin, wmax):
    coverage = ({"ngii1k": 0.9, "ngii": None, "silpok": None}, 10, [], 9)
    return (wmin, wmax, False, "ngii1k", 0.12, None, coverage)


def test_override_replaces_lower_bound_and_marks_source():
    out = override_width_result(_result(3.56, 5.71), _measurement(4.47))
    assert out[0] == 4.47 and out[1] == 5.71 and out[3] == FIELD_WIDTH_SRC
    # 표본·커버율·실패 사유는 GIS 진단값 그대로 남긴다
    assert out[2:3] == (False,) and out[4] == 0.12 and out[5] is None and out[6] == _result(0, 0)[6]


def test_override_lifts_upper_bound_when_measured_is_wider():
    out = override_width_result(_result(2.0, 2.5), _measurement(4.47))
    assert (out[0], out[1]) == (4.47, 4.47)
    assert out[1] >= out[0]
    # 상한 없는 대로는 그대로 None 이다
    assert override_width_result(_result(2.0, None), _measurement(4.47))[1] is None


def test_verdict_reruns_on_measured_width_instead_of_being_written():
    # 폭만 바꾸고 판정은 같은 규칙이 다시 정한다: 3.0 미만 blocked 였던 상한이 올라가면 needs_cv
    before = _result(2.0, 2.5)
    assert verdict(before[0], before[1], 9) == "blocked"
    after = override_width_result(before, _measurement(4.47))
    assert verdict(after[0], after[1], 9) == "needs_cv"
    # 7.0 이상 실측은 표본이 충분하면 clear 가 된다 — 실측이 판정을 덮어쓰는 것이 아니라 규칙이 낸다
    assert verdict(*override_width_result(before, _measurement(7.2))[:2], 9) == "clear"


def test_repository_ledger_is_loadable_and_published():
    """저장소의 실측 대장이 읽히고, 발행 산출물이 그 값을 field 로 표시한다."""
    loaded = load_field_widths(MEASUREMENTS)
    assert loaded, "data/field/width_measurements.csv 가 비어 있다"
    web = ROOT / "web" / "data" / "segments.geojson"
    if not web.exists():
        pytest.skip("web/data/segments.geojson 없음")
    props = {f["properties"]["seg_uid"]: f["properties"]
             for f in json.loads(web.read_text(encoding="utf-8"))["features"]}
    for uid, row in loaded.items():
        assert uid in props, f"실측 키 {uid} 가 발행 구간에 없다"
        p = props[uid]
        assert p["width_min_m"] == pytest.approx(row.width_m, abs=1e-6)
        assert p["width_src"] == FIELD_WIDTH_SRC and p["width_verified"] is True
    verified = {uid for uid, p in props.items() if p.get("width_verified")}
    assert verified == set(loaded), "실측 대장 밖의 구간에 검증 표시가 붙었다"
