"""공식 도로명이 없는 신규 구간도 기존 키 규칙으로 발행한다."""
import geopandas as gpd
import pandas as pd
import pytest
from shapely.geometry import LineString

from firelane.segkey import attach_seg_uid, make_seg_uid


@pytest.mark.parametrize("missing", [None, float("nan"), pd.NA])
def test_nullable_road_names_keep_existing_unnamed_uid(missing):
    line = LineString([(192740, 283600), (192750, 283640)])
    assert make_seg_uid(line, missing) == "DM-192745-283620-X335"


@pytest.mark.parametrize(
    ("name", "suffix"),
    [("동명로82번길", "WQ35"), ("동계로13번길", "DX27"),
     (" 동계로13번길 ", "DX27"), ("", "X335"), (" ", "IIIU"), ("nan", "U87Z")],
)
def test_existing_named_and_empty_string_hashes_do_not_change(name, suffix):
    line = LineString([(192740, 283600), (192750, 283640)])
    assert make_seg_uid(line, name) == f"DM-192745-283620-{suffix}"


def test_attach_accepts_mixed_pandas_missing_names_without_changing_source():
    names = ["동계로13번길", None, float("nan"), pd.NA]
    frame = gpd.GeoDataFrame(
        {"road_name": pd.Series(names, dtype=object)},
        geometry=[LineString([(192740+i*10, 283600), (192745+i*10, 283610)])
                  for i in range(len(names))],
        crs=5186,
    )
    original = frame.copy()
    result = attach_seg_uid(frame)
    assert result.seg_uid.str.rsplit("-", n=1).str[-1].tolist() == ["DX27", "X335", "X335", "X335"]
    assert result.seg_uid.is_unique
    assert "seg_uid" not in frame.columns
    pd.testing.assert_frame_equal(frame, original)
    pd.testing.assert_series_equal(result.road_name, original.road_name)
