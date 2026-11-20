"""팀 추가 CCTV 지점이 공공 CCTV와 같은 25m 판정에 들어가는지 확인한다(DECISIONS §455)."""
import json

import pytest
from shapely.geometry import LineString
from shapely.ops import unary_union

from contracts.cctv import cctv_site_id
from firelane.seg.cctv import TEAM_CCTV_SITES, CctvAssessor, team_cctv_points
from firelane.seg.params import CCTV_RANGE


def _sites(path, *points, ids=None):
    features = []
    for index, (lon, lat) in enumerate(points):
        site = ids[index] if ids else cctv_site_id(lon, lat)
        features.append({"type": "Feature", "properties": {"cctv_site_id": site},
                         "geometry": {"type": "Point", "coordinates": [lon, lat]}})
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8")
    return path


def test_repository_team_site_is_read_in_the_judgment_crs():
    # 저장소의 실제 팀 추가 파일을 읽는다. 첫 지점은 동명로14번길·동계천로 교차점이다.
    value = json.loads(TEAM_CCTV_SITES.read_text(encoding="utf-8"))
    points = team_cctv_points()
    assert len(points) == len(value["features"]) >= 1
    assert all(180_000 < point.x < 210_000 and 270_000 < point.y < 300_000 for point in points)


def test_team_site_makes_a_nearby_road_a_cctv_candidate(tmp_path):
    public = team_cctv_points(_sites(tmp_path / "public.geojson", (126.930000, 35.150000)))
    team = team_cctv_points(_sites(tmp_path / "team.geojson", (126.925305, 35.149974)))
    # 팀 지점 바로 옆(동서 방향 5m)을 지나는 선. 공공 지점에서는 25m보다 멀다.
    x, y = team[0].x, team[0].y
    road = LineString([(x - 20, y + 5), (x + 20, y + 5)])
    without = CctvAssessor(unary_union(public)).assess(road, "시험길")
    with_team = CctvAssessor(unary_union([*public, *team])).assess(road, "시험길")
    assert without.distance_m > CCTV_RANGE and without.feasible is False
    assert with_team.distance_m == 5.0 and with_team.feasible is True


def test_empty_team_file_adds_no_camera(tmp_path):
    assert team_cctv_points(_sites(tmp_path / "empty.geojson")) == []


@pytest.mark.parametrize("problem", ["moved", "not-point", "no-features"])
def test_team_site_with_wrong_shape_or_stale_id_stops(tmp_path, problem):
    path = tmp_path / "team.geojson"
    if problem == "moved":
        # 좌표를 옮기고 ID를 그대로 두면 사진·판정의 지점이 갈린다.
        _sites(path, (126.925400, 35.149974), ids=[cctv_site_id(126.925305, 35.149974)])
    elif problem == "not-point":
        path.write_text(json.dumps({"features": [{"properties": {"cctv_site_id": "x"},
                                                  "geometry": {"type": "LineString", "coordinates": []}}]}),
                        encoding="utf-8")
    else:
        path.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError):
        team_cctv_points(path)


def test_judgment_input_matches_the_screen_and_api_file():
    # 판정 입력(data/field)과 화면·API 파일(web/)은 같은 지점이어야 한다. 한쪽만 고치면 색과 사진 등록이 갈린다.
    from firelane.seg.cctv import WEB_TEAM_CCTV_SITES

    assert TEAM_CCTV_SITES.read_bytes() == WEB_TEAM_CCTV_SITES.read_bytes(), (
        "data/field/team_cctv_sites.geojson 과 web/real-cctv-sites.geojson 을 함께 고쳐라(DECISIONS §455)")
