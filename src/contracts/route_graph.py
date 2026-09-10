"""GIS 발행 그래프의 입력 계약과 발행 묶음 검증.

기존 발행물은 비용 생성 당시의 정책 버전을 기록하지 않았다. 매니페스트와
차량 사본을 확인해도 그 누락을 복원할 수 없으므로 provenance에 그대로 남긴다.
이 검사는 비용을 다시 계산하거나 과거 산출물에 새 출처를 붙이지 않는다.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from contracts.decision import finite_number
from contracts.vision import SEG_UID_RE

NODE_TOL_M = 0.5
"""GIS 끝점 동일시 반경(m)의 호환 계약 사본.

정본은 firelane/seg/params.py::NODE_TOL이다. GIS 판정 지문을 바꾸지 않도록
이번에는 생산자 값을 옮기지 않았으며 계약 검사가 양쪽 값의 동일성을 강제한다.
향후 생산자가 노드 식별자와 접합 기준을 발행하면 이 사본을 제거한다.
"""

PositiveDistance = Annotated[float, Field(gt=0, allow_inf_nan=False)]


class RouteEntry(BaseModel):
    """구간 비용은 GIS가 계산한 유한한 양수이며 통행 여부는 0/1이다."""

    model_config = ConfigDict(strict=True)
    cost: PositiveDistance
    passable: Literal[0, 1]
    reachable: Literal[0, 1]
    use: Annotated[int, Field(ge=0)]

    @field_validator("passable", "reachable", mode="before")
    @classmethod
    def integer_flag(cls, value):
        if type(value) is not int:
            raise ValueError("통행/도달 플래그는 정수 0 또는 1이어야 한다")
        return value


class SegmentProperties(BaseModel):
    model_config = ConfigDict(strict=True)
    seg_uid: str
    length_m: PositiveDistance
    verdict: Literal["clear", "blocked", "needs_cv", "unknown"]
    seg_label: str | None = None

    @field_validator("seg_uid")
    @classmethod
    def uid_format(cls, value):
        if not SEG_UID_RE.fullmatch(value):
            raise ValueError("seg_uid 형식이 잘못됐다")
        return value


class SegmentGeometry(BaseModel):
    type: Literal["LineString", "MultiLineString"]
    coordinates: list

    @field_validator("coordinates")
    @classmethod
    def valid_coordinates(cls, value, info):
        lines = [value] if info.data.get("type") == "LineString" else value
        if not lines:
            raise ValueError("선 좌표가 비었다")
        for line in lines:
            if not isinstance(line, list) or len(line) < 2:
                raise ValueError("선에는 점이 두 개 이상 필요하다")
            for point in line:
                if not isinstance(point, list) or len(point) not in (2, 3):
                    raise ValueError("WGS84 점은 경도·위도와 선택 높이로 구성된다")
                if any(finite_number(v) is None for v in point):
                    raise ValueError("좌표는 유한한 숫자여야 한다")
                if not -180 <= point[0] <= 180 or not -90 <= point[1] <= 90:
                    raise ValueError("WGS84 좌표 범위를 벗어났다")
        return value


class SegmentFeature(BaseModel):
    type: Literal["Feature"]
    properties: SegmentProperties
    geometry: SegmentGeometry


class SegmentCollection(BaseModel):
    type: Literal["FeatureCollection"]
    features: Annotated[list[SegmentFeature], Field(min_length=1)]


def parse_graph(segments: dict, costs: dict) -> tuple[list[SegmentFeature], dict[str, RouteEntry]]:
    """조인 전 계약을 검사한다. 누락·중복 구간을 임의로 지우지 않는다."""
    features = SegmentCollection.model_validate(segments).features
    uids = [feature.properties.seg_uid for feature in features]
    if len(set(uids)) != len(uids):
        raise ValueError("segments.geojson에 중복 seg_uid가 있다")
    if not isinstance(costs, dict) or set(costs) != set(uids):
        raise ValueError("segments와 route_vehicle의 seg_uid 목록이 다르다")
    entries = {uid: RouteEntry.model_validate(entry) for uid, entry in costs.items()}
    for feature in features:
        prop = feature.properties
        if prop.verdict == "blocked" and entries[prop.seg_uid].passable:
            raise ValueError("blocked 구간이 통행 가능으로 발행됐다")
    return features, entries


@dataclass(frozen=True)
class GraphProvenance:
    """현재 확인한 발행 묶음. 생성 정책이 없는 경우 None을 유지한다."""

    manifest_sha256: str
    generated_at: str
    route_policy_ver: str | None = None
    limitation: str = "기존 경로 파일에는 비용 생성 당시의 정책 버전이 기록되지 않았다."


def verify_snapshot(data_dir: Path, vehicle_spec: dict) -> tuple[dict[str, dict], GraphProvenance]:
    """기록된 지문 및 현재 차량 제원과 일치하는 기존 발행 묶음을 읽는다."""
    manifest_bytes = (data_dir / "_manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    files = manifest.get("files", {})
    bodies = {}
    for name in ("segments.geojson", "route_vehicle.json", "vehicle_spec.json", "stations.geojson"):
        raw = (data_dir / name).read_bytes()
        expected = files.get(name, {})
        if (hashlib.sha256(raw).hexdigest() != expected.get("sha256")
                or len(raw) != expected.get("bytes")):
            raise ValueError(f"{name}이 발행 매니페스트와 다르다. 같은 발행 묶음이 필요하다.")
        bodies[name] = json.loads(raw)
    published = bodies["vehicle_spec.json"]
    keys = ("kind", "width_m", "clearance_m", "length_m", "height_m",
            "gradeability_pct", "verified", "wheelbase_verified", "turn_radius_verified")
    for key in keys:
        if key not in published or key not in vehicle_spec or published[key] != vehicle_spec[key]:
            raise ValueError(f"차량 제원 {key}가 현재 대장과 발행 그래프에서 다르다.")
    # 구 발행물에는 회전 치수 자체가 없다. 검증 플래그가 켜진 새 차량을 이
    # 묶음에 적용하면 어떤 회전 조건으로 비용을 계산했는지 확인할 수 없다.
    if published["wheelbase_verified"] or published["turn_radius_verified"]:
        raise ValueError("이 발행 형식에는 검증된 회전 제원의 비용 계보가 없다.")
    if vehicle_spec.get("mirror_width_m") is not None:
        raise ValueError("이 발행 형식에는 분리된 미러 제원의 비용 계보가 없다.")
    generated_at = manifest.get("generated_at")
    if not isinstance(generated_at, str) or not generated_at:
        raise ValueError("발행 매니페스트에 생성 시각이 없다")
    provenance = GraphProvenance(hashlib.sha256(manifest_bytes).hexdigest(), generated_at)
    return bodies, provenance
