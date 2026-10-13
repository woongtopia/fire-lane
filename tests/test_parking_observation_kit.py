"""합성 GIS로 후보 선정·미관측 계획의 경계를 검사한다. 현장 검증이 아니다."""
import copy
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from parking_observation_kit import build_plan, select_sites  # noqa: E402


def source():
    roads = [f"road-{i}" for i in range(9)]
    features = []
    for i, road in enumerate(roads):
        for j in range(2):
            features.append({"properties": {
                "seg_uid": f"persistent-{i}-{j}", "seg_id": "unstable", "in_emd": True,
                "road_name": road, "seg_label": road, "length_m": 30 + j,
                "width_min_m": None, "cv_feasible": False,
            }, "geometry": {"type": "LineString", "coordinates": [
                [126.92 + i * .0001, 35.15], [126.9201 + i * .0001, 35.1501],
            ]}})
    return {"features": features}, roads, {road: i + 1 for i, road in enumerate(roads)}


def test_selection_keeps_six_roads_two_per_stratum_and_blinds_view():
    data, roads, counts = source()
    original = copy.deepcopy(data)
    sites, audit = select_sites(data, roads, counts)
    assert data == original
    assert len(sites) == len({s["road_name"] for s in sites}) == 6
    assert all(len(group["selected_roads"]) == 2 for group in audit["strata"])
    assert all(s["segment_id"].startswith("persistent-") for s in sites)
    assert all("pu_score" not in s and "stratum" not in s and "presence" not in s for s in sites)
    assert all(s["start_lon"] == s["coordinates"][0][0] and s["start_lat"] == s["coordinates"][0][1] for s in sites)
    assert all(s["boundary_confirmed"] is False for s in sites)
    assert select_sites(data, roads, counts) == (sites, audit)


def test_missing_width_does_not_exclude_a_presence_site():
    data, roads, counts = source()
    sites, audit = select_sites(data, roads, counts)
    assert len(sites) == 6
    assert audit["eligible_segments"] == 18


def test_row_order_does_not_change_fixed_seed_selection():
    data, roads, counts = source()
    expected = select_sites(data, roads, counts)
    data["features"].reverse()
    assert select_sites(data, list(reversed(roads)), counts) == expected


def test_plan_is_not_fake_observation_and_rotates_order():
    data, roads, counts = source()
    sites, _ = select_sites(data, roads, counts)
    plan = build_plan(sites)
    assert len(plan) == 36
    assert len({(row["visit_id"], row["segment_id"]) for row in plan}) == 36
    assert all(row["planned_date"] == row["planned_start_time"] == "" for row in plan)
    assert all("observed_at" not in row and "presence" not in row for row in plan)
    assert [row["segment_id"] for row in plan[:6]] == list(reversed([row["segment_id"] for row in plan[6:12]]))


@pytest.mark.parametrize("invalid", ["duplicate_uid", "swapped_coordinates", "bad_geometry", "no_short_sites"])
def test_rejects_incompatible_gis_without_inventing_replacements(invalid):
    data, roads, counts = source()
    if invalid == "duplicate_uid":
        data["features"][1]["properties"]["seg_uid"] = data["features"][0]["properties"]["seg_uid"]
    elif invalid == "swapped_coordinates":
        data["features"][0]["geometry"]["coordinates"][0].reverse()
    elif invalid == "bad_geometry":
        data["features"][0]["geometry"]["type"] = "Point"
    else:
        for feature in data["features"]:
            feature["properties"]["length_m"] = 10
    with pytest.raises(ValueError):
        select_sites(data, roads, counts)
