"""검토한 옆 골목 한 곳만 CCTV 위치 후보에서 제외하는 회귀 검사."""
import pytest
from shapely.affinity import translate
from shapely.geometry import LineString, Point

from firelane.seg.cctv import (
    JISAN_SIDE_ROAD,
    SIDE_ROAD_REASON,
    CctvAssessor,
)


@pytest.fixture
def reviewed_line():
    # 노드 끝점 접합 뒤 승인 지문과 대조한 EPSG:5186 선. seg_id는 사용하지 않는다.
    return LineString([
        (194017.526, 283586.582),
        (194018.70693480768, 283590.8192334399),
        (194020.08971074, 283595.32459067454),
        (194027.76353646786, 283630.53039647086),
        (194032.130, 283673.196),
    ])


@pytest.fixture
def nearby_camera():
    # 지산로56번길 18 설치 지점(EPSG:5186, mm 반올림).
    return Point(194005.394, 283584.056)


@pytest.mark.parametrize("reverse", [False, True])
def test_reviewed_side_road_keeps_distance_but_excludes_candidate(
    reviewed_line, nearby_camera, reverse,
):
    assessor = CctvAssessor(nearby_camera)
    line = LineString(list(reviewed_line.coords)[::-1]) if reverse else reviewed_line
    result = assessor.assess(line, JISAN_SIDE_ROAD.road_name)
    assert result.distance_m == 12.4
    assert result.feasible is False
    assert result.exclusion_reason == SIDE_ROAD_REASON
    assessor.validate_approved_matches()


def test_other_segment_on_same_named_road_is_not_excluded(reviewed_line, nearby_camera):
    assessor = CctvAssessor(nearby_camera)
    result = assessor.assess(translate(reviewed_line, xoff=1), JISAN_SIDE_ROAD.road_name)
    assert result.feasible is True
    assert result.exclusion_reason is None
    with pytest.raises(ValueError, match="0건"):
        assessor.validate_approved_matches()


def test_previous_unsnapped_geometry_requires_review(reviewed_line, nearby_camera):
    # 이전 끝점 형상까지 허용 범위를 넓히지 않는다. 현재 승인 형상이 없으면
    # 거리 평가만으로 발행을 계속하지 못하도록 배치 검증에서 중단한다.
    coordinates = list(reviewed_line.coords)
    coordinates[0] = (194017.52563571165, 283586.5819006257)
    coordinates[-1] = (194032.1296943358, 283673.1962753556)
    assessor = CctvAssessor(nearby_camera)
    result = assessor.assess(LineString(coordinates), JISAN_SIDE_ROAD.road_name)
    assert result.distance_m == 12.4
    assert result.exclusion_reason is None
    with pytest.raises(ValueError, match="승인 CCTV 제외 구간이 0건"):
        assessor.validate_approved_matches()


def test_changed_road_name_does_not_inherit_review(reviewed_line, nearby_camera):
    assessor = CctvAssessor(nearby_camera)
    with pytest.raises(ValueError, match="도로명이 달라"):
        assessor.assess(reviewed_line, "다른길")


def test_duplicate_reviewed_geometry_fails_batch_validation(reviewed_line, nearby_camera):
    assessor = CctvAssessor(nearby_camera)
    for _ in range(2):
        assessor.assess(reviewed_line, JISAN_SIDE_ROAD.road_name)
    with pytest.raises(ValueError, match="2건"):
        assessor.validate_approved_matches()


@pytest.mark.parametrize("distance, expected", [(24.9, True), (25.0, True), (25.1, False)])
def test_unreviewed_road_keeps_existing_distance_rule(distance, expected):
    # 합성 선으로 기존 거리 경계 규칙이 바뀌지 않았는지 확인한다.
    assessor = CctvAssessor(Point(0, 0), exclusions=())
    result = assessor.assess(LineString([(distance, 0), (distance, 10)]), "테스트길")
    assert result.distance_m == distance
    assert result.feasible is expected
    assert result.exclusion_reason is None
    assessor.validate_approved_matches()
