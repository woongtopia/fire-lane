"""폭 정합 검수 화면은 후보 관계만 기록하고 생산 판정을 바꾸지 않는다."""
from __future__ import annotations

import json
import shutil
import subprocess

import geopandas as gpd
import pandas as pd
import pytest
import width_alignment_review as review
from shapely.geometry import LineString, Point


def _segments(*, verdict: str = "blocked") -> gpd.GeoDataFrame:
    return gpd.GeoDataFrame(
        {
            "seg_uid": ["seg-1"],
            "seg_label": ["테스트로 1-2"],
            "road_name": ["테스트로"],
            "verdict": [verdict],
            "width_min_m": [1.2],
            "width_max_m": [2.4],
            "width_src": ["silpok"],
            "width_verified": [False],
        },
        geometry=[LineString([(0, 0), (20, 0)])],
        crs=5186,
    )


def _centers(rows: list[tuple[str, float, LineString]]) -> gpd.GeoDataFrame:
    return gpd.GeoDataFrame(
        {
            "도로명": [row[0] for row in rows],
            "도로폭": [row[1] for row in rows],
            "차로수": [1] * len(rows),
            "포장재질": ["아스팔트"] * len(rows),
            "일방통행": ["양방통행"] * len(rows),
        },
        geometry=[row[2] for row in rows],
        crs=5186,
    )


def _payload() -> dict[str, object]:
    centers = _centers(
        [
            ("테스트로", 8.0, LineString([(0, 2), (20, 2)])),
            ("테스트로", 8.0, LineString([(10, -10), (10, 10)])),
            ("다른로", 8.0, LineString([(0, 8), (20, 8)])),
            ("테스트로", 8.0, LineString([(0, 12.01), (20, 12.01)])),
            ("테스트로", 5.9, LineString([(0, 1), (20, 1)])),
        ]
    )
    return review._build_payload_from_frames(
        _segments(), centers, generated_at="2026-09-09T00:00:00+00:00"
    )


def test_builds_all_exact_pairs_but_only_for_blocked_and_wide_inputs():
    payload = _payload()
    items = payload["items"]
    statuses = {item["automatic_status"] for item in items}

    assert payload["summary"]["pair_count"] == 3
    assert payload["summary"]["segments_with_candidates"] == 1
    assert statuses == {
        "manual_topology_review",
        "auto_excluded_crossing",
        "auto_excluded_other_road",
    }
    assert all(item["center_width_m"] >= 6 for item in items)
    assert not review._build_payload_from_frames(_segments(verdict="clear"), _centers([
        ("테스트로", 8.0, LineString([(0, 2), (20, 2)])),
    ]))["items"]


def test_twelve_meter_boundary_is_inclusive():
    centers = _centers(
        [
            ("테스트로", 8.0, LineString([(0, 12), (20, 12)])),
            ("테스트로", 8.1, LineString([(0, 12.001), (20, 12.001)])),
        ]
    )
    payload = review._build_payload_from_frames(_segments(), centers)

    assert len(payload["items"]) == 1
    assert payload["items"][0]["distance_m"] == 12


def test_pair_diagnostics_preserve_current_verdict_and_input_frames():
    segments = _segments()
    centers = _centers(
        [("테스트로", 8.0, LineString([(0, 2), (20, 2)]))]
    )
    segment_columns = list(segments.columns)
    center_columns = list(centers.columns)
    payload = review._build_payload_from_frames(segments, centers)
    item = payload["items"][0]

    assert item["current_verdict"] == "blocked"
    assert item["verdict_unchanged"] is True
    assert item["segment_width_verified"] is False
    assert "new_verdict" not in item
    assert "recommended_verdict" not in item
    assert segments.loc[0, "verdict"] == "blocked"
    assert list(segments.columns) == segment_columns
    assert list(centers.columns) == center_columns


def test_center_id_is_stable_when_line_direction_is_reversed():
    centers = _centers(
        [
            ("테스트로", 8.0, LineString([(0, 2), (20, 2)])),
            ("테스트로", 8.0, LineString([(20, 2), (0, 2)])),
        ]
    )
    assert review._center_id(centers.iloc[0]) == review._center_id(centers.iloc[1])


def test_manual_storage_key_changes_with_inputs():
    first = review._build_payload_from_frames(
        _segments(),
        _centers([("테스트로", 8.0, LineString([(0, 2), (20, 2)]))]),
    )
    second = review._build_payload_from_frames(
        _segments(),
        _centers([("테스트로", 9.0, LineString([(0, 2), (20, 2)]))]),
    )
    assert first["meta"]["storage_key"] != second["meta"]["storage_key"]


def test_non_line_centers_and_exact_duplicates_are_excluded_and_reported():
    centers = _centers(
        [
            ("테스트로", 8.0, LineString([(0, 2), (20, 2)])),
            ("테스트로", 8.0, LineString([(20, 2), (0, 2)])),
        ]
    )
    point = gpd.GeoDataFrame(
        {
            "도로명": ["점 피처"],
            "도로폭": [8.0],
            "차로수": [1],
            "포장재질": ["아스팔트"],
            "일방통행": ["양방통행"],
        },
        geometry=[Point(5, 1)],
        crs=5186,
    )
    combined = gpd.GeoDataFrame(
        pd.concat([centers, point], ignore_index=True), geometry="geometry", crs=5186
    )
    payload = review._build_payload_from_frames(_segments(), combined)

    assert payload["summary"]["excluded_invalid_geometry"] == 1
    assert payload["summary"]["excluded_invalid_wide_geometry"] == 1
    assert payload["summary"]["excluded_duplicate_centers"] == 1
    assert payload["summary"]["pair_count"] == 1
    assert payload["meta"]["excluded_invalid_geometry"] == 1


def test_output_embeds_geometry_and_keeps_manual_record_separate():
    payload = _payload()
    html = review._render_html(payload)
    report = json.loads(
        json.dumps(
            {
                "meta": payload["meta"],
                "summary": payload["summary"],
                "items": payload["items"],
            }
        )
    )

    assert review.OUT == "width-alignment-review.html"
    assert review.REPORT == "width-alignment-review-report.json"
    assert "__ITEMS__" not in html
    assert "maplibre" in html.lower()
    assert "data/ortho/{z}/{x}/{y}.jpg" in html
    assert "후보 제외는 통행 가능 확정이 아닙니다" in html
    assert "localStorage" in html
    assert "manual_judgement_code" in html
    assert report["summary"]["pair_count"] == 3
    assert all(item["current_verdict"] == "blocked" for item in report["items"])


@pytest.mark.skipif(shutil.which("node") is None, reason="페이지 JS 구문 검사는 Node 필요")
def test_review_page_javascript_parses():
    script = review.TEMPLATE.split("<script>", 1)[1].split("</script>", 1)[0]
    subprocess.run(
        ["node", "-e", "new Function(" + json.dumps(script) + ")"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
