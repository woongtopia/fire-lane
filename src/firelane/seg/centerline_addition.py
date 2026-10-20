"""검수한 NGII 중심선으로 누락 연결도로를 메모리에서 보충한다.

일괄 근접 연결은 하지 않는다. 원본 중심선 전체 지문, 양끝 본선과 교차
도로의 지문이 승인 기록과 같아야 한다. 도로명·관리번호·명목폭을 새로
만들거나 복사하지 않으며, 추가 위치의 폭과 통행 판정은 기존 엔진이 잰다.
"""
from __future__ import annotations

from dataclasses import dataclass

import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point
from shapely.ops import linemerge, substring, unary_union

from firelane.seg.centerline_correction import (
    RoadKey,
    _candidate_rows,
    _one_road,
    _require_metric_crs,
    centerline_fingerprint,
    geometry_sha256,
)
from firelane.seg.params import NODE_TOL


@dataclass(frozen=True)
class ConnectionRoad:
    road: RoadKey
    source_geometry_sha256: str


@dataclass(frozen=True)
class AdditionSpec:
    correction_id: str
    centerline_ids: tuple[str, ...]
    centerline_fingerprints: tuple[str, ...]
    anchors: tuple[ConnectionRoad, ConnectionRoad]
    approved_intersections: tuple[ConnectionRoad, ...]
    expected_length_m: float
    # 원천선이 본선을 지나갈 때만 실제 두 교점 사이를 사용한다.
    # None이면 기존 NODE_TOL 이내 끝점 투영이며 임의 연장은 허용하지 않는다.
    anchor_trim_m: tuple[float, float] | None = None
    approval_basis: str = "2026-10-19 사용자 요청·첨부 지도·NGII 중심선 대조; 현장 검증 아님"
    approved_junction_neighbors: tuple[ConnectionRoad, ...] = ()


@dataclass(frozen=True)
class AdditionReport:
    addition_id: str
    source: str
    centerline_ids: tuple[str, ...]
    centerline_fingerprints: tuple[str, ...]
    anchors: tuple[ConnectionRoad, ConnectionRoad]
    approved_intersections: tuple[ConnectionRoad, ...]
    original_length_m: float
    connected_length_m: float
    endpoint_shifts_m: tuple[float, float]
    endpoint_trim_m: tuple[float, float]
    source_traffic: str
    approved_junction_neighbors: tuple[ConnectionRoad, ...]
    connected_geometry_sha256: str
    approval_basis: str


# 2026-10-19 사용자 첨부 지도와 원천 GIS를 대조한 동명파크맨션 북서 연결길.
# 9조각은 원래 한 선이며 폭 7.5m 속성은 실제 최소통행폭으로 사용하지 않는다.
DONGMYEONG_PARK = AdditionSpec(
    correction_id="dongmyeong-park-northwest-connection",
    centerline_ids=(
        "NC-F25812EBA6A4", "NC-641DFE4E5B39", "NC-26F0C15AF851",
        "NC-412B2CE155A8", "NC-53A09D2FC11D", "NC-12C792D4A403",
        "NC-7FC460E612B7", "NC-B202D3EAB6FD", "NC-D6BAFCF07448",
    ),
    centerline_fingerprints=(
        "F25812EBA6A41F6861ABF68E557B0C5EE23BECE58843493DA3F0CE292EE6E535",
        "641DFE4E5B396833BA0FE264E785E7E29448A4AE30983D648583BE6B59E401EF",
        "26F0C15AF851014496C0F4C1CF30FF0040DCDF7076D857148F7E11419CC70819",
        "412B2CE155A892FC70920A7578D95E617B5047E3056D17D031A1B70CBA60BF54",
        "53A09D2FC11DF965C487C23FA9DE7B85B403E5971EFAAC571741FB8D816669F9",
        "12C792D4A4038C4A634C9C5A798AA1149AE48F9F8BF94F24348E0C255B3AB667",
        "7FC460E612B74C70D869114C6564AAFDEF7B030FB572D043051651BF9E00DBB8",
        "B202D3EAB6FD842649326F487EAB11624508FBB2B287767901469E15B2E1D748",
        "D6BAFCF07448F80FC346AA6857065694759D6A30A2BCFB8023C9B56A899037A2",
    ),
    anchors=(
        ConnectionRoad(
            RoadKey("12210", 2138, "4277065", "동계로1번길"),
            "FC382BF9F43CA3001A65C15BAE26BAEC95BA76B670128C2DB23D78F84B7D22E5",
        ),
        ConnectionRoad(
            RoadKey("12210", 123, "4277063", "동계로13번길"),
            "73B41E687FA281A030B7657CEC88238379A3EFB87521168DAF9F4E6FF1AE90D8",
        ),
    ),
    approved_intersections=(
        ConnectionRoad(
            RoadKey("12210", 2196, "4277071", "동계천로95번길"),
            "F6B35B017AB665D57EEB3D2DC79B7831CBA7D8CD8D516F29CFD42DDB94EADFB3",
        ),
    ),
    expected_length_m=48.377970398387255,
)
# 원천 전체 체인의 실제 본선 교점 사이만 사용한다. 명목폭은 복사하지 않는다.
PILMUN_205_BAMSIL_43 = AdditionSpec(
    correction_id='pilmun205-bamsil43-missing-connection',
    centerline_ids=(
        'NC-60FE96145D48',
        'NC-06BF645D7ED6',
        'NC-494CC8C81930',
        'NC-46F26CAF5B86',
    ),
    centerline_fingerprints=(
        '60FE96145D4804870E6CBC8057182A063D00FC79855096EAC79EA38A579770C6',
        '06BF645D7ED6B93AA738FFFF45BC95B31A8B691BCAD1E15703B5238C7A534846',
        '494CC8C81930FBFA868D9FC605D140E2F72FA1D13CE309940F005FEAD3654131',
        '46F26CAF5B868147B480FF178D9D4FFE95A4ECDBF7908389AD975373B32D69F8',
    ),
    anchors=(
        ConnectionRoad(
            RoadKey('12210', 207, '4277112', '밤실로43번길'),
            '53DC41EF10ED5A97666544B2321B7809C2AFBC8DBC3B3BE90D8EFF0FFE5F8E29',
        ),
        ConnectionRoad(
            RoadKey('12210', 189, '4277255', '필문대로205번길'),
            '9AF176A1136E11C983B00347674AFE0598EFCEA2073ACD090FA5692260E178CD',
        ),
    ),
    approved_intersections=(),
    expected_length_m=38.12856965113363,
    anchor_trim_m=(0.9676597442583805, 2.6728728080306325),
    approval_basis="2026-10-19 사용자 추가 검수 요청·NGII 중심선/도로면·정사영상 대조; 현장 검증 아님",
    approved_junction_neighbors=(
        ConnectionRoad(
            RoadKey('12210', 307, '4277189', '준법로25번길'),
            '3D14A19023304CBDDA96E6650905D131A7020AA2ED2CB901ED0D10FBAB9B9B5A',
        ),
        ConnectionRoad(
            RoadKey('12210', 1498, '4277255', '필문대로205번길'),
            '9C88525237263F6228CFB58AB92008E65514C83278DDE0B7FD663557F6B32507',
        ),
    ),
)

# 원천 전체 체인의 실제 본선 교점 사이만 사용한다. 명목폭은 복사하지 않는다.
DONGGYE_TRAFFIC_ISLAND = AdditionSpec(
    correction_id='donggye-traffic-island-connection',
    centerline_ids=(
        'NC-EF41DE620F42',
        'NC-712FFDC8CF14',
        'NC-2D2CAD86D771',
        'NC-300873E1CCDB',
    ),
    centerline_fingerprints=(
        'EF41DE620F42386528FF15B8B179FA99DE93611A2FC3E45548CAFF31F3C3D41A',
        '712FFDC8CF142F794E61F412EFD52A4D99D7C801A197BC3B0770056E29FAF5D6',
        '2D2CAD86D77115FCDB089183E2C96D924B94B9DE893B551D3B6BA24047F4BC71',
        '300873E1CCDBE07F4A850F57D79A1780996FFAFED428F901D33FCA0A2FECE51B',
    ),
    anchors=(
        ConnectionRoad(
            RoadKey('12210', 323, '3159004', '동계로'),
            'CA275AFE9E0B7B6580923BA0E311292FDE2654D5BC7E67D3614EB088D59DF7BE',
        ),
        ConnectionRoad(
            RoadKey('12210', 124, '4277062', '동계로12번길'),
            '00A7B017F43ED49D7301EDBE2D44620DFD54CB0FD81319D8FD8CEEBCCABDEAE5',
        ),
    ),
    approved_intersections=(),
    expected_length_m=45.975838418810106,
    anchor_trim_m=(7.11885391229592, 0.7410835141787544),
    approval_basis="2026-10-19 사용자 추가 검수 요청·NGII 중심선/도로면·정사영상 대조; 현장 검증 아님",
    approved_junction_neighbors=(
        ConnectionRoad(
            RoadKey('12210', 123, '4277063', '동계로13번길'),
            '73B41E687FA281A030B7657CEC88238379A3EFB87521168DAF9F4E6FF1AE90D8',
        ),
    ),
)

# 원천 전체 체인의 실제 본선 교점 사이만 사용한다. 명목폭은 복사하지 않는다.
DONGMYEONG_TRAFFIC_ISLAND = AdditionSpec(
    correction_id='dongmyeong-traffic-island-connection',
    centerline_ids=(
        'NC-8A71358B0B08',
        'NC-F8569148B9D1',
        'NC-9A576FE8E0C0',
    ),
    centerline_fingerprints=(
        '8A71358B0B08C62451BCC2C78F0B3356E283A74EFC86EA28D8C28A1372670D2E',
        'F8569148B9D1C2830B946C8C432D93512CF4D104546B71619025ED97850117DC',
        '9A576FE8E0C00816794DA8323F8123745074BE081494F354B6DBE03A395822AF',
    ),
    anchors=(
        ConnectionRoad(
            RoadKey('12210', 322, '3159005', '동명로'),
            '35888EED3DAD0C5786EC25A60969F5A167AE47DF759A984C4006A78418D5CF74',
        ),
        ConnectionRoad(
            RoadKey('12210', 621, '4277077', '동명로67번길'),
            '2D9E2BE3812CDA11989C296299577E734A3D7070F49DD7BA43882080165E8E6A',
        ),
    ),
    approved_intersections=(),
    expected_length_m=34.84743263694373,
    anchor_trim_m=(2.9218285596690925, 0.7375409412112219),
    approval_basis="2026-10-19 사용자 추가 검수 요청·NGII 중심선/도로면·정사영상 대조; 현장 검증 아님",
)
APPROVED_ADDITIONS = (
    DONGMYEONG_PARK, PILMUN_205_BAMSIL_43,
    DONGGYE_TRAFFIC_ISLAND, DONGMYEONG_TRAFFIC_ISLAND,
)


def _connection_geometry(road, connection: ConnectionRoad, spec: AdditionSpec):
    index = _one_road(road, connection.road)
    geometry = road.at[index, "geometry"]
    if not isinstance(geometry, LineString):
        raise ValueError(f"{spec.correction_id}: 접속 도로가 LineString이 아닙니다.")
    if geometry_sha256(geometry) != connection.source_geometry_sha256:
        raise ValueError(f"{spec.correction_id}: 접속 도로 원본 geometry가 달라졌습니다.")
    return index, geometry


def apply_centerline_addition(road, centers, buildings, spec: AdditionSpec, non_vehicle=None):
    """승인 선만 추가한 새 GeoDataFrame과 JSON 직렬화 가능한 계보를 반환한다.

    buildings는 건물 관통을 검사할 실제 입력이다. non_vehicle를 주면 보도 등
    비차량 면도 검사한다. NGII 중심선의 non_vehicular=False는 항상 필수다.
    """
    for frame, label in ((road, "road_link"), (centers, "ngii1k_center"),
                         (buildings, "building")):
        _require_metric_crs(frame, label)
    if non_vehicle is not None:
        _require_metric_crs(non_vehicle, "비차량 면")
    rows = _candidate_rows(centers, spec.centerline_ids)
    fingerprints = tuple(centerline_fingerprint(row) for row in rows)
    if fingerprints != spec.centerline_fingerprints:
        raise ValueError(f"{spec.correction_id}: 승인 중심선 전체 지문이 달라졌습니다.")
    if any(pd.isna(row.get("non_vehicular")) or bool(row.get("non_vehicular"))
           for row in rows):
        raise ValueError(f"{spec.correction_id}: 비차량 또는 차량 통행 속성 미확인 중심선입니다.")
    # 현 경로망은 무방향이다. 일방통행·미확인을 양방향으로 바꾸어 넣지 않는다.
    if any(pd.isna(row.get("일방통행")) or row.get("일방통행") != "양방통행"
           for row in rows):
        raise ValueError(f"{spec.correction_id}: 양방통행 근거가 없는 중심선입니다.")
    merged = unary_union([row.geometry for row in rows])
    if not isinstance(merged, LineString):
        merged = linemerge(merged)
    if not isinstance(merged, LineString) or not merged.is_simple:
        raise ValueError(f"{spec.correction_id}: 승인 중심선이 하나의 단순 연결선이 아닙니다.")
    # 지문이 형상을 고정한다. 오차 허용값은 좌표 연산 반올림만 허용한다.
    if abs(merged.length - spec.expected_length_m) > 1e-6:
        raise ValueError(f"{spec.correction_id}: 승인 중심선 길이가 달라졌습니다.")

    connections = [
        _connection_geometry(road, connection, spec)
        for connection in (*spec.anchors, *spec.approved_intersections)
    ]
    start_anchor, end_anchor = (item[1] for item in connections[:2])
    if start_anchor.distance(Point(merged.coords[-1])) < start_anchor.distance(
        Point(merged.coords[0])
    ):
        merged = LineString(list(merged.coords)[::-1])
    source_length = merged.length
    trims = (0.0, 0.0)
    if spec.anchor_trim_m is not None:
        intersections = [merged.intersection(anchor) for anchor in (start_anchor, end_anchor)]
        if not all(isinstance(point, Point) for point in intersections):
            raise ValueError(f"{spec.correction_id}: 본선과 실제 단일 교점이 없습니다.")
        start, end = (merged.project(point) for point in intersections)
        if not 0 <= start < end <= source_length:
            raise ValueError(f"{spec.correction_id}: 승인 본선 교점의 순서가 다릅니다.")
        trims = (start, source_length - end)
        if any(abs(actual - expected) > 1e-6
               for actual, expected in zip(trims, spec.anchor_trim_m, strict=True)):
            raise ValueError(f"{spec.correction_id}: 승인 본선 절단 길이가 달라졌습니다.")
        merged = substring(merged, start, end)
    coordinates = list(merged.coords)
    shifts = []
    for position, anchor in ((0, start_anchor), (-1, end_anchor)):
        endpoint = Point(coordinates[position])
        projected = anchor.interpolate(anchor.project(endpoint))
        shift = endpoint.distance(projected)
        if shift > NODE_TOL:
            raise ValueError(f"{spec.correction_id}: 끝점이 승인 본선 접속 범위를 벗어납니다.")
        coordinates[position] = projected.coords[0]
        shifts.append(shift)
    connected = LineString(coordinates)
    if not connected.is_simple:
        raise ValueError(f"{spec.correction_id}: 끝점 투영 후 연결선이 자기 교차합니다.")
    # 별개 도로의 새 접속을 승인하는 목록이 아니다. 기존 anchor 교차점이
    # 새 끝점과 같은 0.5m 노드 안일 때만 원래 가지의 근접을 인정한다.
    # 그 가지의 끝점 스냅·동일 형상 중복 제거는 기존 그래프 규칙을 따른다.
    neighbors = [_connection_geometry(road, item, spec)
                 for item in spec.approved_junction_neighbors]
    for _, geometry in neighbors:
        same_junction = False
        for endpoint, anchor in ((Point(coordinates[0]), start_anchor),
                                 (Point(coordinates[-1]), end_anchor)):
            junction = geometry.intersection(anchor)
            if isinstance(junction, Point) and junction.distance(endpoint) <= NODE_TOL:
                same_junction = True
            elif junction.is_empty:
                # 원천 끝점이 본선 위에 놓여도 연산 오차(수 nm)로 EMPTY가 될 수 있다.
                # 기존 가지의 끝점만 검사하며 새 0.5m 연결 허용으로 확대하지 않는다.
                ends = (Point(geometry.coords[0]), Point(geometry.coords[-1]))
                if any(anchor.distance(point) <= 1e-7 and point.distance(endpoint) <= NODE_TOL
                       for point in ends):
                    same_junction = True
        if not same_junction or not geometry.intersection(connected).is_empty:
            raise ValueError(f"{spec.correction_id}: 근접 도로가 승인한 기존 본선 교차로가 아닙니다.")

    if any(geometry.intersection(connected).length > 0 for geometry in
           buildings.loc[buildings.intersects(connected), "geometry"]):
        raise ValueError(f"{spec.correction_id}: 추가 연결선이 건물을 관통합니다.")
    if non_vehicle is not None and non_vehicle.intersects(connected).any():
        raise ValueError(f"{spec.correction_id}: 추가 연결선이 비차량 면과 교차합니다.")

    # 0.5m 이내의 기존 선은 endpoint_snap이 예기치 않은 T접속을 만들 수 있다.
    # 승인한 도로만 근접해야 하며 각 중간 접속은 실제 점 교차여야 한다.
    nearby = road.loc[road.distance(connected) <= NODE_TOL]
    if any(geometry.intersection(connected).length > 1e-7 for geometry in nearby.geometry):
        raise ValueError(f"{spec.correction_id}: 기존 도로와 중복되는 추가 연결선입니다.")
    if connected.difference(unary_union(nearby.geometry).buffer(NODE_TOL)).is_empty:
        raise ValueError(f"{spec.correction_id}: 기존 도로와 근접 중복되는 추가 연결선입니다.")
    expected_indices = {item[0] for item in (*connections, *neighbors)}
    if set(nearby.index) != expected_indices:
        raise ValueError(f"{spec.correction_id}: 연결선의 접속·근접 도로가 승인 목록과 다릅니다.")
    for _, geometry in connections[2:]:
        if not isinstance(geometry.intersection(connected), Point):
            raise ValueError(f"{spec.correction_id}: 승인 중간 교차가 하나의 Point가 아닙니다.")

    # 관리번호와 폭은 미상이다. 원본 속성/형상과 행 인덱스를 보존하고 1행만 추가한다.
    record = dict.fromkeys(road.columns)
    record.update(geometry=connected)
    new_index = len(road)
    while new_index in road.index:
        new_index += 1
    addition = gpd.GeoDataFrame([record], index=[new_index], crs=road.crs)
    augmented = pd.concat([road, addition])
    return augmented, AdditionReport(
        addition_id=spec.correction_id,
        source="ngii1k_center_5186.gpkg",
        centerline_ids=spec.centerline_ids,
        centerline_fingerprints=fingerprints,
        anchors=spec.anchors,
        approved_intersections=spec.approved_intersections,
        original_length_m=source_length,
        connected_length_m=connected.length,
        endpoint_shifts_m=tuple(shifts),
        endpoint_trim_m=trims,
        source_traffic="양방통행",
        approved_junction_neighbors=spec.approved_junction_neighbors,
        connected_geometry_sha256=geometry_sha256(connected),
        approval_basis=spec.approval_basis,
    )


def apply_approved_centerline_additions(road, centers, buildings, non_vehicle=None):
    """등록된 누락도로 승인 건만 추가한다. 같은 도로의 중복 적용은 실패한다."""
    augmented = road
    reports = []
    for spec in APPROVED_ADDITIONS:
        try:
            augmented, report = apply_centerline_addition(
                augmented, centers, buildings, spec, non_vehicle=non_vehicle,
            )
        except Exception as error:
            _addition_event("failed", spec.correction_id, type(error).__name__)
            raise
        _addition_event("applied", spec.correction_id)
        reports.append(report)
    return augmented, tuple(reports)


def _addition_event(status, addition_id, error_type="none"):
    """ASCII 감사 사건. 출력 실패가 원래 검사 결과를 가리지 않는다."""
    try:
        print(f"event=centerline_addition status={status} addition_id={addition_id} "
              f"error_type={error_type}")
    except (OSError, UnicodeError):
        pass
