"""한정 검토 갱신이 다른 구간·기하·근거를 바꾸지 않는지 검사한다."""
import copy

import geopandas as gpd
import pandas as pd
import pytest
from shapely.geometry import LineString, Point, mapping

from firelane.cctv_review import (
    _require_latest_output,
    _require_same_frames,
    apply_approved_reviews,
    patch_collection,
    preserve_on_failure,
)
from firelane.seg.cctv import SIDE_ROAD_REASON


@pytest.fixture
def review_inputs():
    # 승인된 실제 기하를 지키고 주변 행은 독립적인 합성 회귀 자료로 만든다.
    line = LineString([
        (194017.52563571165, 283586.5819006257),
        (194018.70693480768, 283590.8192334399),
        (194020.08971074, 283595.32459067454),
        (194027.76353646786, 283630.53039647086),
        (194032.1296943358, 283673.1962753556),
    ])
    camera = Point(194005.394, 283584.056)
    other = LineString([(194002, 283584), (194002, 283594)])
    records = [dict(seg_uid="reviewed", road_name="지산로52번길", verdict="needs_cv",
                    cv_feasible=True, cctv_dist_m=12.4, unknown_reason=None,
                    length_m=88.0, run_length_m=88.0, nfa_designated=False,
                    width_min_m=4.6, z=38.9, geometry=line),
               dict(seg_uid="other", road_name="다른길", verdict="clear",
                    cv_feasible=True, cctv_dist_m=round(other.distance(camera), 1),
                    unknown_reason=None, length_m=10.0, run_length_m=None,
                    nfa_designated=False, width_min_m=12.0, z=30.0, geometry=other)]
    return gpd.GeoDataFrame(records, crs=5186), camera


def test_review_preserves_unrelated_rows_width_geometry_and_height(review_inputs):
    frame, camera = review_inputs
    original = frame.copy(deep=True)
    result, changed, reviewed = apply_approved_reviews(frame, camera)
    assert changed == reviewed == ("reviewed",)
    pd.testing.assert_frame_equal(frame, original)
    pd.testing.assert_series_equal(result.loc[1], frame.loc[1])
    for field in ("geometry", "width_min_m", "z", "cctv_dist_m", "length_m"):
        assert result.at[0, field] == frame.at[0, field]
    assert result.at[0, "verdict"] == "unknown"
    assert result.at[0, "unknown_reason"] == SIDE_ROAD_REASON
    assert not result.at[0, "cv_feasible"]
    assert pd.isna(result.at[0, "run_length_m"])


def test_review_repeated_application_is_idempotent(review_inputs):
    frame, camera = review_inputs
    once, _, _ = apply_approved_reviews(frame, camera)
    twice, changed, _ = apply_approved_reviews(once, camera)
    assert changed == ()
    pd.testing.assert_frame_equal(once, twice)


def test_review_refuses_camera_input_changes(review_inputs):
    frame, camera = review_inputs
    with pytest.raises(ValueError, match="거리 입력"):
        apply_approved_reviews(frame, Point(camera.x + 2, camera.y))


def test_review_refuses_connected_needs_cv_component(review_inputs):
    frame, camera = review_inputs
    start = frame.at[0, "geometry"].coords[-1]
    branch = LineString([start, (start[0] + 10, start[1])])
    frame.at[1, "geometry"] = branch
    frame.at[1, "verdict"] = "needs_cv"
    frame.at[1, "cctv_dist_m"] = round(branch.distance(camera), 1)
    frame.at[1, "cv_feasible"] = False
    with pytest.raises(ValueError, match="연결"):
        apply_approved_reviews(frame, camera)


def test_review_refuses_changed_static_verdict(review_inputs):
    frame, camera = review_inputs
    frame.at[0, "verdict"] = "clear"
    with pytest.raises(ValueError, match="검토 당시"):
        apply_approved_reviews(frame, camera)


def test_collection_patch_preserves_original_coordinates_and_other_features(review_inputs):
    frame, camera = review_inputs
    result, changed, _ = apply_approved_reviews(frame, camera)
    payload = {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"seg_uid": row.seg_uid, "note": "보존"},
         "geometry": mapping(row.geometry)} for row in frame.itertuples()
    ]}
    before = copy.deepcopy(payload)
    patched = patch_collection(payload, result, changed)
    assert payload == before
    assert patched["features"][1] == before["features"][1]
    assert patched["features"][0]["geometry"] == before["features"][0]["geometry"]
    assert patched["features"][0]["properties"]["note"] == "보존"


def test_frame_pair_detects_modified_width_and_geometry(review_inputs):
    frame, _ = review_inputs
    display = frame.to_crs(4326)
    _require_same_frames(frame, display, key="seg_uid")
    display.at[0, "width_min_m"] = 7.0
    with pytest.raises(AssertionError):
        _require_same_frames(frame, display, key="seg_uid")


def test_latest_snapshot_does_not_accept_old_matching_record(tmp_path, monkeypatch):
    import firelane.cctv_review as review
    from firelane import lineage

    monkeypatch.setattr(review, "ROOT", tmp_path)
    path = tmp_path / "segments.geojson"
    path.write_text("original", encoding="utf-8")
    records = {
        "old": {"at": "2026-09-01T00:00:00+09:00", "outputs": {path.name: lineage.fingerprint(path)}},
        "new": {"at": "2026-09-30T00:00:00+09:00", "outputs": {path.name: {"kind": "bytes", "sha256": "different"}}},
    }
    with pytest.raises(ValueError, match="마지막 산출"):
        _require_latest_output(path, records)


@pytest.mark.parametrize("fail_after", [1, 4, 7])
def test_partial_install_failure_restores_outputs_and_lineage(tmp_path, fail_after):
    names = ["processed.geojson", "processed.gpkg", "processed.schema.json", "route.csv",
             "web.geojson", "view.json", "_manifest.json", "_lineage.json"]
    paths = [tmp_path / name for name in names]
    for path in paths:
        path.write_bytes(("before:" + path.name).encode())
    before = {path: path.read_bytes() for path in paths}
    with pytest.raises(OSError, match="injected"):
        with preserve_on_failure(paths):
            for number, path in enumerate(paths, start=1):
                path.write_bytes(b"changed")
                if number == fail_after:
                    raise OSError("injected publish failure")
    assert {path: path.read_bytes() for path in paths} == before


def test_check_runs_lineage_validation_before_returning(review_inputs, monkeypatch):
    import firelane.cctv_review as review

    frame, _ = review_inputs
    monkeypatch.setattr(review, "validate_snapshot", lambda: (frame, ("reviewed",), ("reviewed",), {}, {}))
    def rejected(*args, **kwargs):
        raise ValueError("lineage rejected")
    monkeypatch.setattr(review.lineage, "verify", rejected)
    with pytest.raises(ValueError, match="lineage rejected"):
        review.main(["--check"])
