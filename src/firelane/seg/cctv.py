"""CCTV 위치 후보와 사람이 확인한 별도 골목 제외를 함께 평가한다.

25m 최단거리는 촬영 방향이나 도로 연결을 보장하지 않는다. 2026-09-30
사진 3 검토에서 사용자가 지정한 지산로52번길 옆 골목만 후보에서 제외한다.
다른 길로 일반화하지 않으며, 승인 당시 EPSG:5186 기하와 도로명이 달라지면
다시 확인해야 한다. CCTV 거리 자체는 근거로 보존한다.
"""
from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from contracts.cctv import cctv_site_id
from firelane.paths import FIELD, ROOT
from firelane.seg.centerline_correction import geometry_sha256
from firelane.seg.params import CCTV_RANGE

# 공공 대장에 없는 팀 추가 CCTV 지점(DECISIONS §448)의 25m 판정 입력(§455). 수동 입력은 data/field 에 둔다.
# 화면·API는 같은 내용의 web/real-cctv-sites.geojson 을 읽는다. 두 파일이 다르면 tests/test_team_cctv_sites.py 가 막는다.
TEAM_CCTV_SITES = FIELD / "team_cctv_sites.geojson"
WEB_TEAM_CCTV_SITES = ROOT / "web" / "real-cctv-sites.geojson"


def team_cctv_points(path: Path = TEAM_CCTV_SITES, crs="EPSG:5186"):
    """팀 추가 지점을 판정 좌표계의 점 목록으로 읽는다. 지점이 없으면 빈 목록이다.

    ID는 공공 대장과 같은 좌표 규칙(``contracts.cctv``)이어야 한다. 좌표를 옮겼는데 ID를
    그대로 두면 사진·판정의 지점이 갈리므로 멈춘다.
    """
    import geopandas as gpd

    value = json.loads(path.read_text(encoding="utf-8"))
    features = value.get("features") if isinstance(value, dict) else None
    if not isinstance(features, list):
        raise ValueError("팀 추가 CCTV 파일에 features 목록이 없습니다")
    lons, lats = [], []
    for feature in features:
        geometry = (feature or {}).get("geometry") or {}
        coordinates = geometry.get("coordinates")
        if (geometry.get("type") != "Point" or not isinstance(coordinates, list) or len(coordinates) != 2
                or not all(isinstance(value, (int, float)) for value in coordinates)):
            raise ValueError("팀 추가 CCTV는 경도·위도 Point여야 합니다")
        lon, lat = coordinates
        if (feature.get("properties") or {}).get("cctv_site_id") != cctv_site_id(lon, lat):
            raise ValueError("팀 추가 CCTV ID가 좌표 규칙과 다릅니다")
        lons.append(lon)
        lats.append(lat)
    if not lons:
        return []
    return list(gpd.GeoSeries.from_xy(lons, lats, crs="EPSG:4326").to_crs(crs))


@dataclass(frozen=True)
class CctvExclusion:
    review_id: str
    road_name: str
    geometry_sha256: str
    published_geometry_sha256: str


JISAN_SIDE_ROAD = CctvExclusion(
    review_id="jisan-52-side-road-20260930",
    road_name="지산로52번길",
    # 2026-10-19 노드 끝점 접합(DECISIONS §294) 뒤의 EPSG:5186 지문. 끝점이 노드
    # 대표점(mm 반올림)으로 바뀌어 WKB 가 달라졌을 뿐 선형·길이(88.03m)·끝점 위치
    # (이동 0.000m)·발행 지문은 승인 당시와 같다. 이전 값은
    # 423BCCE56466BA0F7E3E1FF04CB9B2D0767741C3F26F69C6764894FB04D17750.
    geometry_sha256=(
        "DE1896ECA7E42555555690A5AFDD7326019ED90FCF73403D0DBE43265E903CA3"
    ),
    # 같은 승인 선을 publish_web PREC(EPSG:4326 소수 6자리)로 발행한 지문.
    published_geometry_sha256=(
        "3B98A61EFF619D7F3FAAEA1C476A44A082E2D83040699A1E23D40229C22D184C"
    ),
)
APPROVED_EXCLUSIONS = (JISAN_SIDE_ROAD,)
SIDE_ROAD_REASON = "no_cctv_side_road"


def approved_exclusion(geometry, road_name, *, published=False, exclusions=APPROVED_EXCLUSIONS):
    """원본 또는 공개 정밀도의 기하와 도로명이 함께 일치하는 승인 건만 찾는다."""
    fingerprint = geometry_sha256(geometry)
    for exclusion in exclusions:
        expected = exclusion.published_geometry_sha256 if published else exclusion.geometry_sha256
        if fingerprint != expected:
            continue
        if road_name != exclusion.road_name:
            raise ValueError(f"{exclusion.review_id}: 승인 CCTV 제외 구간의 도로명이 달라졌습니다.")
        return exclusion
    return None


@dataclass(frozen=True)
class CctvAssessment:
    distance_m: float
    feasible: bool
    exclusion_reason: str | None = None


class CctvAssessor:
    """EPSG:5186 구간 평가와 승인 제외 대상의 단일 적용을 확인한다."""

    def __init__(self, cameras, exclusions=APPROVED_EXCLUSIONS):
        self.cameras = cameras
        self.exclusions = tuple(exclusions)
        self._matches: Counter[str] = Counter()

    def assess(self, geometry, road_name: str | None) -> CctvAssessment:
        # 기존 반올림·25m 비교 순서를 유지한다. 승인 골목 외에는 동일하다.
        distance = round(geometry.distance(self.cameras), 1)
        exclusion = approved_exclusion(geometry, road_name, exclusions=self.exclusions)
        if exclusion:
            self._matches[exclusion.review_id] += 1
            return CctvAssessment(distance, False, SIDE_ROAD_REASON)
        return CctvAssessment(distance, distance <= CCTV_RANGE)

    def validate_approved_matches(self) -> None:
        """누락·기하 변경·중복을 조용히 넘기고 이전 색으로 돌아가지 않는다."""
        for exclusion in self.exclusions:
            count = self._matches[exclusion.review_id]
            if count != 1:
                raise ValueError(
                    f"{exclusion.review_id}: 승인 CCTV 제외 구간이 {count}건입니다. "
                    "EPSG:5186 기하·도로명과 승인 범위를 다시 확인해야 합니다."
                )
