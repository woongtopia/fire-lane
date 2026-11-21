"""합성 조회표로 주정차 점수 조회 HTML 저장의 경계를 검사한다.

실제 모델 점수나 현장 관측을 입증하는 검사가 아니다. 실제 실행은
`tools/parking_presence.py train` 이 이 모듈을 불러 수행한다.
"""

import itertools
import json

import pandas as pd
import pytest
from parking_presence_view import write_view


def full_lookup(roads=("합성A로", "합성<B>로")):
    rows = [
        {"road_name": road, "month": month, "weekday": weekday, "hour": hour,
         "pu_score": 0.25, "bag_std": 0.05}
        for road, month, weekday, hour in itertools.product(roads, range(1, 13), range(7), range(24))
    ]
    return pd.DataFrame(rows)


def meta(**changes):
    base = {"train_end": "2024-12-27", "positive_events": 12, "source_records": 20,
            "occupancy_width_m": 2.0, "limitations": ["합성 자료"]}
    return {**base, **changes}


def test_write_view_saves_standalone_html_with_escaped_payload(tmp_path):
    scenarios = [{"seg_uid": "s1", "road_name": "합성A로", "base_width_m": 5.5,
                  "width_src": "도면", "width_verified": False, "reason": "</script><b>"}]
    target = write_view(tmp_path / "out", full_lookup(), scenarios, meta())
    text = target.read_text(encoding="utf-8")
    assert target.name == "presence_explorer.html"
    assert "__MODEL_PAYLOAD__" not in text
    assert "connect-src 'none'" in text
    # 데이터 블록 안에는 꺾쇠가 남지 않아 스크립트 블록을 닫지 못하고, JSON 으로는 원문이 복원된다.
    opener = '<script id="model-data" type="application/json">'
    block = text.split(opener, 1)[1].split("</script>", 1)[0]
    assert "<" not in block and ">" not in block
    payload = json.loads(block)
    assert payload["roads"] == ["합성<B>로", "합성A로"]
    assert payload["widths"][0]["reason"] == "</script><b>"
    assert len(payload["scores"][0]) == 12 * 7 * 24 and None not in payload["scores"][0]
    assert payload["meta"]["occupancy_width_m"] == 2.0


@pytest.mark.parametrize("break_lookup, message", [
    (lambda df: df.iloc[:-1], "완전하지"),
    (lambda df: df.assign(pu_score=df.pu_score.where(df.index != 0, 1.5)), "0~1"),
    (lambda df: pd.concat([df, df.iloc[:1]]), "중복"),
    (lambda df: df.assign(hour=df.hour.where(df.index != 0, 24)), "범위"),
    (lambda df: df.drop(columns=["bag_std"]), "필수 열"),
])
def test_write_view_rejects_incomplete_or_out_of_range_lookup(tmp_path, break_lookup, message):
    with pytest.raises(ValueError, match=message):
        write_view(tmp_path, break_lookup(full_lookup()), [], meta())


def test_write_view_rejects_bad_scenarios_and_occupancy(tmp_path):
    lookup = full_lookup()
    duplicated = [{"seg_uid": "s1", "road_name": "합성A로"}, {"seg_uid": "s1", "road_name": "합성A로"}]
    with pytest.raises(ValueError, match="중복"):
        write_view(tmp_path, lookup, duplicated, meta())
    with pytest.raises(ValueError, match="점유 폭"):
        write_view(tmp_path, lookup, [], meta(occupancy_width_m=0))
    assert not (tmp_path / "presence_explorer.html").exists()
