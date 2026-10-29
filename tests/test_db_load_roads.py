"""tools/db_load_roads.py의 DB 없는 검사(#250 1단계, DECISIONS §315·§317·§372).

실제 발행 GIS·판정 기준 차량으로 만든 행과, 합성 GeoJSON으로 규칙 위반을 멈추는지 본다.
DB에 넣고 다시 넣기·충돌 취소는 tests/test_api_postgres.py가 실제 PostgreSQL에서 확인한다.
"""
from __future__ import annotations

import hashlib
import json
import re
from unittest.mock import MagicMock

import pytest
import yaml
from db_load_roads import (  # tools/
    SOURCES,
    TEAM_VEHICLE_ID,
    VEHICLE_SPEC,
    RoadDataError,
    build_network,
    main,
    read_vehicles,
)
from pyproj import Transformer

from contracts.navigation import NARROW_VEHICLE_ID, TEAM_VEHICLE_WIDTHS_M

# 대상 지역 안의 기준점(EPSG:5186, m). 합성 구간은 여기서 m 단위로 띄운다.
BASE = (193300.0, 283500.0)
TO_LONLAT = Transformer.from_crs(5186, 4326, always_xy=True)


def lonlat(dx: float, dy: float) -> list[float]:
    return list(TO_LONLAT.transform(BASE[0] + dx, BASE[1] + dy))


def segment(uid, start, end, **props):
    return {"type": "Feature", "geometry": {"type": "LineString", "coordinates": [lonlat(*start), lonlat(*end)]},
            "properties": {"seg_uid": uid, "length_m": 10.0, "width_min_m": 4.0, "road_name": "시험로", **props}}


def write_source(tmp_path, features, *, digest=None):
    raw = json.dumps({"type": "FeatureCollection", "features": features}).encode("utf-8")
    path = tmp_path / "segments.geojson"
    path.write_bytes(raw)
    manifest = tmp_path / "_manifest.json"
    manifest.write_text(json.dumps({"files": {"segments.geojson": {
        "sha256": digest or hashlib.sha256(raw).hexdigest()}}}), encoding="utf-8")
    return path, manifest


def test_published_network_builds_one_row_per_segment_with_shared_nodes():
    network = build_network()
    assert len(network.segments) == 1290 and len(network.nodes) == 1144
    assert len({row[0] for row in network.segments}) == 1290
    assert all(re.fullmatch(r"RN-\d+-\d+", row[0]) for row in network.nodes)
    nodes = {row[0] for row in network.nodes}
    assert all(row[2] in nodes and row[3] in nodes and row[2] != row[3] for row in network.segments)
    assert {row[5] for row in network.segments} == {"both"}
    # 폭 없는 구간은 기준 폭을 비워 둔다. 0이나 임의 값으로 채우지 않는다.
    assert sum(row[7] is None for row in network.segments) == 22


def test_endpoints_within_node_tolerance_share_a_node(tmp_path):
    network = build_network(*write_source(tmp_path, [
        segment("A", (0, 0), (10, 0)),
        segment("B", (10.4, 0), (20, 0)),   # 0.4m → A의 끝과 같은 노드
        segment("C", (20.6, 0), (30, 0)),   # 0.6m → B의 끝과 다른 노드
    ]))
    ends = {row[0]: (row[2], row[3]) for row in network.segments}
    assert ends["A"][1] == ends["B"][0]
    assert ends["B"][1] != ends["C"][0]
    assert len(network.nodes) == 5


@pytest.mark.parametrize(("features", "message"), [
    ([segment("A", (0, 0), (10, 0)), segment("A", (20, 0), (30, 0))], "duplicated"),
    ([segment("A", (0, 0), (0.3, 0))], "both ends"),
    ([segment("A", (0, 0), (10, 0), length_m=0)], "length_m"),
    ([segment("A", (0, 0), (10, 0), length_m=float("nan"))], "length_m"),
    ([segment("A", (0, 0), (10, 0), width_min_m=0)], "width_min_m"),
    ([{**segment("A", (0, 0), (10, 0)), "geometry": {"type": "MultiLineString", "coordinates": []}}], "LineString"),
])
def test_rule_violations_stop_the_load(tmp_path, features, message):
    with pytest.raises(RoadDataError, match=message):
        build_network(*write_source(tmp_path, features))


def test_unpublished_file_is_refused(tmp_path):
    with pytest.raises(RoadDataError, match="manifest"):
        build_network(*write_source(tmp_path, [segment("A", (0, 0), (10, 0))], digest="0" * 64))


def test_node_id_collision_stops_the_load(tmp_path, monkeypatch):
    import db_load_roads

    # 1,000m 칸이면 기준점 y(283,500m)가 반올림 경계(283.5)에 걸려 좌표 변환의
    # 끝자리 오차에 따라 운영체제마다 결과가 갈린다. 경계에서 먼 10km 칸을 쓴다.
    monkeypatch.setattr(db_load_roads, "NODE_ID_STEP_M", 10_000.0)
    with pytest.raises(RoadDataError, match="share one ID"):
        build_network(*write_source(tmp_path, [segment("A", (0, 0), (10, 0))]))


def test_team_vehicle_reads_name_and_width_from_the_published_spec():
    # 팀 임시값(DECISIONS §317): 이름·폭은 발행 사본에서 읽고, 미러 포함 여부는 unknown이다.
    spec = json.loads(VEHICLE_SPEC.read_text(encoding="utf-8"))
    (identifier, name, width, basis, source), _ = read_vehicles()
    assert (identifier, name, width, basis) == (TEAM_VEHICLE_ID, spec["kind"], spec["width_m"], "unknown")
    assert identifier == "vehicle-midsize-pumper-team-v1" and "DECISIONS §317" in source
    # 이미 EC2·로컬 DB에 들어간 행과 같아야 새 차량을 더할 때 충돌하지 않는다(§372).
    assert source == "web/data/vehicle_spec.json(정본 sources.yaml vehicle_spec), 팀 임시값(DECISIONS §317)"


def test_narrow_vehicle_reads_the_light_pumper_upper_limit_from_the_ledger():
    # KPI 두 번째 차량(DECISIONS §372): 대장의 경형 규격 상한을 읽고 실측·미러 포함으로 올리지 않는다.
    light = yaml.safe_load(SOURCES.read_text(encoding="utf-8"))["vehicle_profiles"]["items"]["pump_light"]
    _, (identifier, name, width, basis, source) = read_vehicles()
    assert (identifier, name, width, basis) == (NARROW_VEHICLE_ID, light["label"], light["width_m"], "unknown")
    assert identifier == "vehicle-narrow-pumper-team-v1" and width == 1.9
    assert source == ("sources.yaml vehicle_profiles.items.pump_light(KFS-1-0073-2025-00 경형 전폭 "
                      "규격 상한, 실측 아님), 팀 임시값(DECISIONS §368)")


def test_api_vehicle_widths_match_the_loaded_rows():
    # API가 DB 행과 대조하는 폭(contracts)이 정본에서 읽은 폭과 갈리면 서비스가 503으로 멈춘다.
    assert {row[0]: row[2] for row in read_vehicles()} == TEAM_VEHICLE_WIDTHS_M


def write_ledger(tmp_path, item):
    path = tmp_path / "sources.yaml"
    path.write_text(yaml.safe_dump({"vehicle_profiles": {"items": {"pump_light": item}}},
                                   allow_unicode=True), encoding="utf-8")
    return path


@pytest.mark.parametrize("item", [
    {"label": "펌프차 경형", "doc": "KFS"}, {"label": "", "doc": "KFS", "width_m": 1.9},
    {"label": "펌프차 경형", "width_m": 1.9}, {"label": "펌프차 경형", "doc": "KFS", "width_m": 0},
    {"label": "펌프차 경형", "doc": "KFS", "width_m": True}, None,
])
def test_narrow_vehicle_without_a_usable_ledger_entry_is_refused(tmp_path, item):
    with pytest.raises(RoadDataError, match="pump_light"):
        read_vehicles(ledger_path=write_ledger(tmp_path, item))


def write_vehicle(tmp_path, spec, *, digest=None):
    raw = json.dumps(spec).encode("utf-8")
    path = tmp_path / "vehicle_spec.json"
    path.write_bytes(raw)
    manifest = tmp_path / "_manifest.json"
    manifest.write_text(json.dumps({"files": {"vehicle_spec.json": {
        "sha256": digest or hashlib.sha256(raw).hexdigest()}}}), encoding="utf-8")
    return path, manifest


@pytest.mark.parametrize("spec", [
    {"kind": "중형펌프차"}, {"kind": "", "width_m": 2.5}, {"kind": "중형펌프차", "width_m": 0},
    {"kind": "중형펌프차", "width_m": True}, {"width_m": 2.5},
])
def test_vehicle_without_a_usable_name_or_width_is_refused(tmp_path, spec):
    with pytest.raises(RoadDataError):
        read_vehicles(*write_vehicle(tmp_path, spec))


def test_unpublished_vehicle_spec_is_refused(tmp_path):
    with pytest.raises(RoadDataError, match="manifest"):
        read_vehicles(*write_vehicle(tmp_path, {"kind": "x", "width_m": 2.5}, digest="0" * 64))


def test_dry_run_reports_counts_without_connecting(capsys):
    assert main(["--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "event=road_source nodes=1144 segments=1290 vehicles=2 status_rows=2580" in out
    assert "outcome=skipped reason=dry_run" in out


@pytest.mark.parametrize(("column", "value"), [
    ("name", "다른 도로명"),
    ("reference_width_m", 5.0),
    ("source_ref", "another-source"),
])
def test_existing_road_with_changed_attributes_reports_conflict(tmp_path, monkeypatch, capsys, column, value):
    import db_load_roads
    import psycopg

    from firelane import db_config

    # 실제 변환 함수를 거친 geometry_json(dict)이 있는 도로 행을 비교한다.
    network = build_network(*write_source(tmp_path, [segment("A", (0, 0), (10, 0))]))
    existing = list(network.segments[0])
    existing[db_load_roads.SEGMENT_COLUMNS.index(column)] = value
    assert isinstance(existing[db_load_roads.SEGMENT_COLUMNS.index("geometry_json")], dict)
    connection = MagicMock()
    connection.__enter__.return_value = connection
    connection.execute.return_value.fetchone.return_value = ("firelane", db_config.MIGRATOR_ROLE)
    cursor = connection.cursor.return_value
    cursor.fetchall.side_effect = [network.nodes, [tuple(existing)]]
    monkeypatch.setattr(db_load_roads, "build_network", lambda: network)
    monkeypatch.setattr(db_config, "read_password_file", lambda path: "test-password")
    monkeypatch.setattr(psycopg, "connect", lambda **kwargs: connection)

    assert main([]) == 1
    assert ("event=road_load stage=load outcome=failed reason=conflict "
            "detail=real.road_segment already holds different rows") in capsys.readouterr().out
    cursor.executemany.assert_not_called()


@pytest.mark.parametrize("argv", [["--apply"], ["--update-attributes", "--dry-run"]])
def test_attribute_update_flags_are_not_mixed_with_other_modes(argv, capsys):
    """--apply는 속성 고치기에만, 속성 고치기는 DB 미리보기라 --dry-run과 함께 쓰지 않는다(§337)."""
    with pytest.raises(SystemExit) as stop:
        main(argv)
    assert stop.value.code == 2

