"""측정 구간을 보존하면서 공유 정점의 경로 접속만 복원한다.

폭 산출용 병합은 교차점을 선 내부에 남길 수 있다. 서로 다른 피처에 이미
기록된 동일 XY 정점에서만 경로용 선을 나누며 새 교차점·근접 투영은 만들지
않는다. 원본 폭·곡률·비용 평가는 호출자가 부모 구간 단위로 유지한다.
"""
from __future__ import annotations

from dataclasses import dataclass

from shapely.geometry import LineString


@dataclass(frozen=True)
class RoutePart:
    parent_index: int
    geometry: LineString
    length_fraction: float


def split_route_parts(geometries):
    """다른 피처가 공유하는 내부 정점에서만 경로용 사본을 나눈다.

    한 피처 안의 반복 정점은 별도 도로가 아니다. MultiLineString은 기존
    경로 코드와 같이 가장 긴 선을 쓰며 측정 원본 자체를 변경하지 않는다.
    """
    lines = [geometry if geometry.geom_type == "LineString" else
             max(geometry.geoms, key=lambda line: line.length)
             for geometry in geometries]
    owners = {}
    for index, line in enumerate(lines):
        for coordinate in line.coords:
            owners.setdefault(tuple(coordinate[:2]), set()).add(index)
    parts = []
    for index, line in enumerate(lines):
        if line.length <= 0:
            continue
        coordinates = list(line.coords)
        cuts = [0] + [position for position in range(1, len(coordinates) - 1)
                      if len(owners[tuple(coordinates[position][:2])]) > 1]
        cuts.append(len(coordinates) - 1)
        for first, last in zip(cuts, cuts[1:], strict=False):
            piece = LineString(coordinates[first:last + 1])
            if piece.length > 0:
                parts.append(RoutePart(index, piece, piece.length / line.length))
    return tuple(parts)
