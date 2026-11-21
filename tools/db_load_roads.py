"""GIS 도로망과 판정 기준 차량을 PostgreSQL 기준 자료로 넣는다(#250 1단계, DECISIONS §315).

real·simulation 두 스키마에 같은 자료를 넣는다. 넣는 표와 원천은 다음과 같다.
    road_node        web/data/segments.geojson 끝점을 NODE_TOL 안에서 묶은 대표점
    road_segment     같은 파일의 1구간 = 1행. ID는 기존 seg_uid를 그대로 쓴다
    vehicle_profile  팀 임시 차량 2대. 중형은 web/data/vehicle_spec.json(DECISIONS §317),
                     경형은 sources.yaml vehicle_profiles.items.pump_light(DECISIONS §372)
    road_status      도로 × 차량마다 한 행. 버전 0, 관측 없음(missing)

노드 ID는 묶음 대표점의 EPSG:5186 좌표를 0.1m 단위 정수로 적은 `RN-<x>-<y>`다.
서로 다른 묶음이 같은 ID가 되거나 한 구간의 양 끝이 같은 노드가 되면 넣지 않고 멈춘다.
일방통행 자료가 없어 방향은 모두 both로 넣는다(방향 제한 미반영).

이미 같은 자료가 있으면 아무것도 바꾸지 않는다. 표에 다른 자료가 있으면 덮어쓰지 않고
전체를 취소한다. 새 차량 ID만 늘었으면 기존 행은 그대로 두고 그 차량 행과 도로 상태 행만
더한다(outcome=added, DECISIONS §372). 표 소유 계정(firelane_migrator)으로 접속하며 API 계정에는
쓰기 권한을 주지 않는다. 출력은 한 줄에 한 사건(key=value)이며 비밀번호·DSN은 출력하지 않는다.

발행 파일의 새 판이 같은 도로망(구간·노드 ID, 양 끝, 방향, 형상이 같음)이고 이름·길이·
기준 폭·출처만 바뀌었으면 --update-attributes로 그 열만 고친다(DECISIONS §337). 먼저 그대로
실행해 바뀌는 행 수를 보고(미리보기, 바꾸지 않음), 백업 뒤 --apply로 확정한다. 구조가 바뀌었거나
분석 결과 표가 있으면 바꾸지 않고 멈춘다.

    uv run --no-sync python tools/db_load_roads.py --dry-run
    uv run --no-sync python tools/db_load_roads.py
    uv run --no-sync python tools/db_load_roads.py --update-attributes
    uv run --no-sync python tools/db_load_roads.py --update-attributes --apply

IN    web/data/segments.geojson, web/data/vehicle_spec.json, web/data/_manifest.json, sources.yaml
OUT   real·simulation의 road_node, road_segment, vehicle_profile, road_status 행
PARAM --dry-run, --dataset, --update-attributes, --apply
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path

import yaml
from console_output import safe_stdout

from contracts.navigation import NARROW_VEHICLE_ID, TEMPORARY_VEHICLE_ID
from firelane.db_config import DATA_SCHEMAS, MIGRATOR_ROLE
from firelane.seg.params import NODE_TOL

ROOT = Path(__file__).resolve().parents[1]
SEGMENTS = ROOT / "web" / "data" / "segments.geojson"
MANIFEST = ROOT / "web" / "data" / "_manifest.json"
# 판정 기준 차량의 발행 사본. 이름·폭의 정본은 sources.yaml의 vehicle_spec이다.
VEHICLE_SPEC = ROOT / "web" / "data" / "vehicle_spec.json"
# 차량별 제원 확인 전 팀 임시 차량(DECISIONS §317). 제원을 확인하면 새 ID로 발행한다(03 §3.4).
TEAM_VEHICLE_ID = TEMPORARY_VEHICLE_ID
# 원문 폭의 미러 포함 여부를 확인하기 전이다. 사이드미러는 분석의 0.3m 단회 차감이 고려한다.
TEAM_WIDTH_BASIS = "unknown"
# 경로 성공률 KPI의 두 번째 차량(DECISIONS §372). 발행 사본이 없어 대장의 차종별 표에서 읽는다.
# 값은 KFS 규격 상한("이하")이며 동부소방서 차량 실측이 아니다.
SOURCES = ROOT / "sources.yaml"
NARROW_LEDGER_ITEM = "pump_light"

# 노드 ID의 좌표 단위(m). 묶음 반경 NODE_TOL(0.5m)보다 작아 서로 다른 묶음을 구분한다.
NODE_ID_STEP_M = 0.1

# road_status의 초기 관측 상태(03 §3.19). 분석·판단이 아직 없다.
INITIAL_OBSERVATION = "missing"


class RoadDataError(ValueError):
    """원천 자료가 기준 자료 규칙을 지키지 않는다. 넣지 않고 멈춘다."""


class LoadConflict(RuntimeError):
    """DB 표에 이번 자료와 다른 행이 있다. 덮어쓰지 않는다."""


@dataclass(frozen=True)
class Network:
    nodes: list[tuple]  # (id, label, longitude, latitude)
    segments: list[tuple]  # (id, name, from, to, length_m, direction, geometry, width, source_ref)
    graph_sha256: str


def _finite(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _transformers():
    from pyproj import Transformer

    return (
        Transformer.from_crs(4326, 5186, always_xy=True),
        Transformer.from_crs(5186, 4326, always_xy=True),
    )


def _cluster(points: list[tuple[float, float]], tolerance: float) -> list[int]:
    """NODE_TOL 안의 점을 이어서 같은 묶음으로 만든다(union-find). 묶음 번호를 돌려준다."""
    parent = list(range(len(points)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    cells: dict[tuple[int, int], list[int]] = {}
    for i, (x, y) in enumerate(points):
        cx, cy = math.floor(x / tolerance), math.floor(y / tolerance)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in cells.get((cx + dx, cy + dy), ()):
                    if math.dist(points[i], points[j]) <= tolerance:
                        parent[find(i)] = find(j)
        cells.setdefault((cx, cy), []).append(i)
    return [find(i) for i in range(len(points))]


def node_id(x: float, y: float) -> str:
    """EPSG:5186 대표점 → `RN-<x>-<y>`(0.1m 단위 정수)."""
    return f"RN-{round(x / NODE_ID_STEP_M)}-{round(y / NODE_ID_STEP_M)}"


def build_network(segments_path: Path = SEGMENTS, manifest_path: Path = MANIFEST) -> Network:
    """GeoJSON을 검사해 노드·구간 행을 만든다. 규칙을 어기면 RoadDataError."""
    raw = segments_path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    published = manifest.get("files", {}).get(segments_path.name, {}).get("sha256")
    if published != digest:
        raise RoadDataError("segments.geojson does not match the published manifest sha256")

    features = json.loads(raw.decode("utf-8")).get("features")
    if not isinstance(features, list) or not features:
        raise RoadDataError("segments.geojson has no features")

    forward, inverse = _transformers()
    ends: list[tuple[float, float]] = []
    rows: list[dict] = []
    seen: set[str] = set()
    for index, feature in enumerate(features):
        props = feature.get("properties") or {}
        geometry = feature.get("geometry") or {}
        uid = props.get("seg_uid")
        if not isinstance(uid, str) or not uid or uid in seen:
            raise RoadDataError(f"feature {index}: seg_uid is missing or duplicated")
        seen.add(uid)
        coords = geometry.get("coordinates")
        if (
            geometry.get("type") != "LineString" or not isinstance(coords, list) or len(coords) < 2
            or not all(isinstance(c, list) and len(c) >= 2 and _finite(c[0]) and _finite(c[1])
                       for c in coords)
        ):
            raise RoadDataError(f"{uid}: geometry must be a LineString with finite coordinates")
        length = props.get("length_m")
        if not _finite(length) or length <= 0:
            raise RoadDataError(f"{uid}: length_m must be a positive finite number")
        width = props.get("width_min_m")
        if width is not None and (not _finite(width) or width <= 0):
            raise RoadDataError(f"{uid}: width_min_m must be null or a positive finite number")
        name = props.get("road_name")
        if name is not None and not isinstance(name, str):
            raise RoadDataError(f"{uid}: road_name must be text or null")
        for lon, lat in (coords[0][:2], coords[-1][:2]):
            ends.append(forward.transform(lon, lat))
        source = f"{segments_path.name} sha256:{digest}"
        if isinstance(props.get("width_src"), str) and props["width_src"]:
            source += f"; width_src={props['width_src']}"
        rows.append({
            "id": uid, "name": name or None, "length": float(length), "geometry": geometry,
            "width": None if width is None else float(width), "source": source,
        })

    groups = _cluster(ends, NODE_TOL)
    members: dict[int, list[int]] = {}
    for point, group in enumerate(groups):
        members.setdefault(group, []).append(point)
    group_ids: dict[int, str] = {}
    nodes: list[tuple] = []
    for group, points in members.items():
        x = sum(ends[i][0] for i in points) / len(points)
        y = sum(ends[i][1] for i in points) / len(points)
        identifier = node_id(x, y)
        if identifier in group_ids.values():
            raise RoadDataError(f"{identifier}: two node groups share one ID")
        group_ids[group] = identifier
        lon, lat = inverse.transform(x, y)
        nodes.append((identifier, None, lon, lat))

    segments: list[tuple] = []
    for index, row in enumerate(rows):
        start, end = group_ids[groups[2 * index]], group_ids[groups[2 * index + 1]]
        if start == end:
            raise RoadDataError(f"{row['id']}: both ends fall on one node")
        segments.append((row["id"], row["name"], start, end, row["length"], "both",
                         row["geometry"], row["width"], row["source"]))
    nodes.sort()
    segments.sort(key=lambda segment: segment[0])
    return Network(nodes, segments, digest)


def read_vehicles(spec_path: Path = VEHICLE_SPEC, manifest_path: Path = MANIFEST,
                  ledger_path: Path = SOURCES) -> list[tuple]:
    """팀 임시 차량 2대 → [(id, name, input_width_m, width_basis, source_ref)].

    중형의 이름·폭은 발행 사본에서 읽고 발행 manifest의 해시와 대조한다(§317). 경형은 발행
    사본이 없어 대장 sources.yaml의 vehicle_profiles.items.pump_light에서 읽는다(§372). 숫자를
    코드에 다시 적지 않는다. 두 폭 모두 미러 포함 여부를 모른다. 생성 시각은 DB가 정한다.
    """
    raw = spec_path.read_bytes()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    published = manifest.get("files", {}).get(spec_path.name, {}).get("sha256")
    if published != hashlib.sha256(raw).hexdigest():
        raise RoadDataError("vehicle_spec.json does not match the published manifest sha256")
    spec = json.loads(raw.decode("utf-8"))
    name, width = spec.get("kind"), spec.get("width_m")
    if not isinstance(name, str) or not name:
        raise RoadDataError("vehicle_spec.json: kind is required")
    if not _finite(width) or width <= 0:
        raise RoadDataError("vehicle_spec.json: width_m must be a positive finite number")

    item = f"vehicle_profiles.items.{NARROW_LEDGER_ITEM}"
    ledger = yaml.safe_load(ledger_path.read_text(encoding="utf-8")) or {}
    light = ((ledger.get("vehicle_profiles") or {}).get("items") or {}).get(NARROW_LEDGER_ITEM) or {}
    label, light_width, doc = light.get("label"), light.get("width_m"), light.get("doc")
    if not isinstance(label, str) or not label or not isinstance(doc, str) or not doc:
        raise RoadDataError(f"sources.yaml {item}: label and doc are required")
    if not _finite(light_width) or light_width <= 0:
        raise RoadDataError(f"sources.yaml {item}: width_m must be a positive finite number")
    return [
        (TEAM_VEHICLE_ID, name, float(width), TEAM_WIDTH_BASIS,
         "web/data/vehicle_spec.json(정본 sources.yaml vehicle_spec), 팀 임시값(DECISIONS §317)"),
        # 기존 DB 행과의 호환을 위해 출처의 옛 §368 표기는 유지한다(현재 결정은 §372).
        (NARROW_VEHICLE_ID, label, float(light_width), TEAM_WIDTH_BASIS,
         f"sources.yaml {item}({doc} 경형 전폭 규격 상한, 실측 아님), 팀 임시값(DECISIONS §368)"),
    ]


# ── DB ───────────────────────────────────────────────────────────

NODE_COLUMNS = ("id", "label", "longitude", "latitude")
SEGMENT_COLUMNS = ("id", "name", "from_node_id", "to_node_id", "length_m", "direction",
                   "geometry_json", "reference_width_m", "source_ref")
VEHICLE_COLUMNS = ("id", "name", "input_width_m", "width_basis", "source_ref")


def _fill_table(cursor, schema: str, table: str, columns: tuple[str, ...], rows: list[tuple],
                *, compare=None, addable=None) -> tuple[str, int]:
    """비어 있으면 넣고, 같으면 그대로 두고, 다르면 LoadConflict.

    addable이 있으면 기존 행이 모두 이번 자료에 그대로 있고 빠진 행이 모두 addable일 때만 빠진
    행을 더한다(새 차량 ID, DECISIONS §372). 기존 행은 바꾸지 않는다.
    """
    from psycopg import sql
    from psycopg.types.json import Jsonb

    target = sql.Identifier(schema, table)
    names = sql.SQL(", ").join(map(sql.Identifier, columns))
    cursor.execute(sql.SQL("SELECT {} FROM {}").format(names, target))
    existing = cursor.fetchall()
    normalize = compare or (lambda row: tuple(row))
    outcome = "inserted"
    if existing:
        if sorted(map(normalize, existing)) == sorted(map(normalize, rows)):
            return "unchanged", len(existing)
        if addable is None:
            raise LoadConflict(f"{schema}.{table} already holds different rows")
        known = set(map(normalize, existing))
        missing = [row for row in rows if normalize(row) not in known]
        if not known <= set(map(normalize, rows)) or not all(map(addable, missing)):
            raise LoadConflict(f"{schema}.{table} already holds different rows")
        rows, outcome = missing, "added"
    values = [tuple(Jsonb(v) if isinstance(v, dict) else v for v in row) for row in rows]
    cursor.executemany(
        sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
            target, names, sql.SQL(", ").join(sql.Placeholder() * len(columns))),
        values,
    )
    return outcome, len(rows)


def load(connection, network: Network, vehicles: list[tuple], schemas: tuple[str, ...]) -> list[tuple]:
    """한 트랜잭션으로 모든 스키마를 채운다. 하나라도 충돌하면 전부 취소된다."""
    from psycopg import sql

    results = []
    with connection.transaction():
        cursor = connection.cursor()
        for schema in schemas:
            tables = ("road_node", "road_segment", "vehicle_profile", "road_status")
            # 동시에 실행한 다른 넣기와 섞이지 않게 표를 잠근다. 조회는 막지 않는다.
            cursor.execute(sql.SQL("LOCK TABLE {} IN SHARE ROW EXCLUSIVE MODE").format(
                sql.SQL(", ").join(sql.Identifier(schema, t) for t in tables)))
            results.append((schema, "road_node",
                            *_fill_table(cursor, schema, "road_node", NODE_COLUMNS, network.nodes)))
            results.append((schema, "road_segment",
                            *_fill_table(cursor, schema, "road_segment", SEGMENT_COLUMNS, network.segments)))
            # 이미 넣은 차량은 그대로 두고, 새 차량 ID만 그 차량 행과 상태 행을 더한다(§372).
            cursor.execute(sql.SQL("SELECT id FROM {}").format(sql.Identifier(schema, "vehicle_profile")))
            new_ids = {vehicle[0] for vehicle in vehicles} - {row[0] for row in cursor.fetchall()}
            results.append((schema, "vehicle_profile",
                            *_fill_table(cursor, schema, "vehicle_profile", VEHICLE_COLUMNS, vehicles,
                                         compare=tuple, addable=_of_vehicles(new_ids, 0))))
            pairs = [(segment[0], vehicle[0], INITIAL_OBSERVATION)
                     for segment in network.segments for vehicle in vehicles]
            # 상태 행은 이후 분석·판단이 버전과 상태를 바꾼다. 도로·차량 쌍만 비교한다.
            results.append((schema, "road_status", *_fill_table(
                cursor, schema, "road_status",
                ("road_segment_id", "vehicle_profile_id", "observation_state"), pairs,
                compare=lambda row: (row[0], row[1]), addable=_of_vehicles(new_ids, 1),
            )))
    return results


def _of_vehicles(ids: set[str], position: int):
    """행의 position 열이 ids의 차량인지 본다(_fill_table의 addable)."""
    return lambda row: row[position] in ids


# 속성 고치기(DECISIONS §337)에서 같아야 하는 구간 열과 바꿀 수 있는 열.
STRUCTURE_COLUMNS = ("from_node_id", "to_node_id", "direction", "geometry_json")
ATTRIBUTE_COLUMNS = ("name", "length_m", "reference_width_m", "source_ref")
# 분석 결과가 기준 폭에 기대는 표. 실제 결과가 있으면 재검토 규칙 없이 기준 폭을 바꾸지 않는다.
WIDTH_DEPENDENT_TABLES = ("analysis_result",)


class StructureChanged(LoadConflict):
    """도로·노드의 ID·연결·형상이 바뀌었다. 속성 고치기로 처리하지 않는다."""


def update_attributes(connection, network: Network, vehicles: list[tuple], schemas: tuple[str, ...],
                      *, apply: bool) -> list[dict]:
    """같은 도로망에서 구간의 속성(이름·길이·기준 폭·출처)만 고친다. apply가 아니면 미리보기다.

    노드·차량 행과 구간의 ID·양 끝·방향·형상이 모두 같아야 한다. 하나라도 다르면 구조 변경이므로
    아무것도 바꾸지 않고 StructureChanged다. road_status는 건드리지 않는다(관측 상태가 아니다).
    과거 경로는 접수 때 남긴 근거 파일로 재현하므로 덮어쓰지 않는다(03 §5 스냅샷).
    """
    from psycopg import sql

    names = ("id", *STRUCTURE_COLUMNS, *ATTRIBUTE_COLUMNS)
    width = len(STRUCTURE_COLUMNS)
    incoming = {s[0]: (s[2], s[3], s[5], s[6], s[1], s[4], s[7], s[8]) for s in network.segments}
    results = []
    with connection.transaction(force_rollback=not apply):
        cursor = connection.cursor()
        for schema in schemas:
            # 결과 표가 생겼다는 사실만으로 초기 기준 자료 수정을 막지 않는다. 먼저 표를
            # 잠가 이 검사와 폭 갱신 사이에 새 결과가 게시되는 경합을 막는다.
            for table in WIDTH_DEPENDENT_TABLES:
                if cursor.execute("SELECT to_regclass(%s)", (f"{schema}.{table}",)).fetchone()[0]:
                    cursor.execute(sql.SQL("LOCK TABLE {} IN SHARE ROW EXCLUSIVE MODE").format(
                        sql.Identifier(schema, table)))
                    if cursor.execute(sql.SQL("SELECT 1 FROM {} LIMIT 1").format(
                            sql.Identifier(schema, table))).fetchone():
                        raise LoadConflict(
                            f"{schema}.{table} has results; decide how they follow a new width")
            tables = ("road_node", "road_segment", "vehicle_profile", "road_status")
            cursor.execute(sql.SQL("LOCK TABLE {} IN SHARE ROW EXCLUSIVE MODE").format(
                sql.SQL(", ").join(sql.Identifier(schema, t) for t in tables)))
            cursor.execute(sql.SQL("SELECT {} FROM {}").format(
                sql.SQL(", ").join(map(sql.Identifier, NODE_COLUMNS)), sql.Identifier(schema, "road_node")))
            if sorted(map(tuple, cursor.fetchall())) != sorted(network.nodes):
                raise StructureChanged(f"{schema}.road_node differs")
            cursor.execute(sql.SQL("SELECT {} FROM {}").format(
                sql.SQL(", ").join(map(sql.Identifier, VEHICLE_COLUMNS)),
                sql.Identifier(schema, "vehicle_profile")))
            if sorted(map(tuple, cursor.fetchall())) != sorted(vehicles):
                # 차량 조건이 바뀌면 새 차량 ID로 발행한다(03 §3.4). 새 ID는 옵션 없는 넣기가 더한다(§372).
                raise LoadConflict(f"{schema}.vehicle_profile differs; publish a new vehicle id "
                                   "or load new vehicle ids first")
            cursor.execute(sql.SQL("SELECT {} FROM {}").format(
                sql.SQL(", ").join(map(sql.Identifier, names)), sql.Identifier(schema, "road_segment")))
            current = {row[0]: tuple(row[1:]) for row in cursor.fetchall()}
            added, removed = incoming.keys() - current.keys(), current.keys() - incoming.keys()
            moved = [i for i in incoming.keys() & current.keys()
                     if current[i][:width] != incoming[i][:width]]
            if added or removed or moved:
                raise StructureChanged(f"{schema}.road_segment added={len(added)} "
                                       f"removed={len(removed)} moved={len(moved)}")
            changed = {column: 0 for column in ATTRIBUTE_COLUMNS}
            rows = 0
            for segment_id in sorted(incoming):
                before, after = current[segment_id][width:], incoming[segment_id][width:]
                if before == after:
                    continue
                rows += 1
                for column, old, new in zip(ATTRIBUTE_COLUMNS, before, after, strict=True):
                    changed[column] += old != new
                cursor.execute(sql.SQL("UPDATE {} SET {} WHERE id = %s").format(
                    sql.Identifier(schema, "road_segment"),
                    sql.SQL(", ").join(sql.SQL("{} = %s").format(sql.Identifier(c))
                                       for c in ATTRIBUTE_COLUMNS)), (*after, segment_id))
            results.append({"dataset": schema, "rows": rows, **changed})
    return results


def main(argv: list[str] | None = None) -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="자료만 검사하고 DB에 접속하지 않는다")
    parser.add_argument("--dataset", choices=("all", *DATA_SCHEMAS), default="all")
    parser.add_argument("--update-attributes", action="store_true",
                        help="같은 도로망의 구간 속성만 고친다. --apply 없이는 미리보기(바꾸지 않음)")
    parser.add_argument("--apply", action="store_true", help="--update-attributes의 변경을 확정한다")
    args = parser.parse_args(argv)
    if args.apply and not args.update_attributes:
        parser.error("--apply is only used with --update-attributes")
    if args.dry_run and args.update_attributes:
        parser.error("--update-attributes previews against the DB; use it without --dry-run")
    schemas = DATA_SCHEMAS if args.dataset == "all" else (args.dataset,)

    try:
        network = build_network()
        vehicles = read_vehicles()
    except (RoadDataError, OSError, json.JSONDecodeError) as exc:
        print(f"event=road_load stage=source outcome=failed error={type(exc).__name__} detail={exc}")
        return 1
    print(f"event=road_source nodes={len(network.nodes)} segments={len(network.segments)} "
          f"vehicles={len(vehicles)} status_rows={len(network.segments) * len(vehicles)} "
          f"graph_sha256={network.graph_sha256}")
    if args.dry_run:
        print("event=road_load outcome=skipped reason=dry_run")
        return 0

    import psycopg

    from firelane.db_config import local_db_connect_args, password_file, read_password_file

    stage = "password_file"
    try:
        password = read_password_file(password_file(ROOT, MIGRATOR_ROLE))
        stage = "connect"
        with psycopg.connect(
            **local_db_connect_args(user=MIGRATOR_ROLE, password=password),
            options="-c search_path=pg_catalog -c lock_timeout=5000 -c statement_timeout=60000",
        ) as connection:
            stage = "validate_target"
            if connection.execute("SELECT current_database(), current_user").fetchone() != (
                "firelane", MIGRATOR_ROLE
            ):
                print("event=road_load stage=validate_target outcome=failed reason=unexpected_target")
                return 1
            connection.commit()
            if args.update_attributes:
                stage = "update"
                outcome = "updated" if args.apply else "previewed"
                for result in update_attributes(connection, network, vehicles, schemas, apply=args.apply):
                    counts = " ".join(f"{key}={value}" for key, value in result.items() if key != "dataset")
                    print(f"event=road_update dataset={result['dataset']} outcome={outcome} {counts}")
                if not args.apply:
                    print("event=road_update outcome=not_applied reason=preview hint=--apply")
                return 0
            stage = "load"
            for schema, table, outcome, rows in load(connection, network, vehicles, schemas):
                print(f"event=road_load dataset={schema} table={table} outcome={outcome} rows={rows}")
    except StructureChanged as exc:
        print(f"event=road_update stage=update outcome=failed reason=structure_changed detail={exc}")
        return 1
    except LoadConflict as exc:
        print(f"event=road_load stage={stage} outcome=failed reason=conflict detail={exc}")
        return 1
    except (ValueError, psycopg.Error) as exc:
        sqlstate = getattr(exc, "sqlstate", None) or "unknown"
        # DB 오류 상세에는 SQL·값이 들어갈 수 있어 종류와 SQLSTATE만 출력한다.
        print(f"event=road_load stage={stage} outcome=failed error={type(exc).__name__} sqlstate={sqlstate}")
        return 1
    print("event=road_load outcome=succeeded")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
