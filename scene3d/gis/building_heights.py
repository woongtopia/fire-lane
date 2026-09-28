"""Conservative ledger/footprint matching and explicitly classified display heights."""

import csv
import hashlib
import io
import math
import re
from collections import Counter, defaultdict
from pathlib import Path

from shapely.strtree import STRtree

FLOOR_HEIGHT_M = 3.3
REQUIRED_COLUMNS = {
    "관리건축물대장PK", "건물명", "도로명대지위치", "높이(m)", "지상층수",
    "주부속구분코드", "주부속구분코드명", "대장종류코드명", "부속건축물수",
}
GIS_FLOOR_NOTE = "기존 GIS flo는 원층수 0·결측을 1로 보정한 출력이다. flo=1은 실제 1층과 보정된 1층을 구분할 수 없다."


def normalize_text(value):
    return re.sub(r"\s+", " ", value.strip()) if isinstance(value, str) else ""


def normalize_address(value):
    # Preserve the jurisdiction, road name and the full main/sub-building number.
    return re.sub(r"\s*\(동명동\)$", "", normalize_text(value)).strip()


def positive_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        result = float(value)
    except ValueError:
        return None
    return result if math.isfinite(result) and result > 0 else None


def positive_floors(value):
    result = positive_number(value)
    return result if result is not None and result.is_integer() else None


def load_ledger(path: Path):
    path = Path(path).resolve()
    raw = path.read_bytes()
    try:
        content = raw.decode("utf-8-sig")
        encoding = "utf-8-sig"
    except UnicodeDecodeError:
        content = raw.decode("cp949")
        encoding = "cp949"
    reader = csv.DictReader(io.StringIO(content, newline=""))
    if not REQUIRED_COLUMNS <= set(reader.fieldnames or []):
        missing = sorted(REQUIRED_COLUMNS - set(reader.fieldnames or []))
        raise ValueError(f"Building ledger is missing columns: {missing}")
    records = []
    for row_number, values in enumerate(reader, start=2):
        if None in values or any(value is None for value in values.values()):
            raise ValueError(f"Building ledger record {row_number}: inconsistent column count")
        records.append({
            "row_number": row_number, "physical_line_end": reader.line_num,
            "record_pk": normalize_text(values["관리건축물대장PK"]),
            "address": normalize_address(values["도로명대지위치"]),
            "name": normalize_text(values["건물명"]), "values": values,
        })
    return {
        "records": records,
        "source": {
            "path": str(path), "file_name": path.name,
            "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw),
            "role": "building_ledger", "source_stage": "user supplied building ledger CSV",
            "encoding": encoding, "record_count": len(records),
            "row_number_basis": "CSV record including header as row 1; blank physical lines excluded",
            "license_status": "local review only; redistribution conditions not established by this extract",
        },
    }


def record_reference(record):
    values = record["values"]
    return {
        "row_number": record["row_number"], "physical_line_end": record["physical_line_end"],
        "record_pk": record["record_pk"], "normalized_address": record["address"],
        "building_name": record["name"], "main_accessory_kind": values["주부속구분코드명"],
        "height_raw": values["높이(m)"], "floors_raw": values["지상층수"],
    }


def match_ledger(selected_buildings, all_buildings, pois, ledger):
    """Only unique names or POIs contained in exactly one footprint may link rows."""
    records = ledger["records"]
    by_address, by_name = defaultdict(list), defaultdict(list)
    for record in records:
        if record["address"]:
            by_address[record["address"]].append(record)
        if record["name"]:
            by_name[record["name"]].append(record)
    pk_counts = Counter(record["record_pk"] for record in records)
    gis_name_counts = Counter(normalize_text(feature["properties"].get("BULD_NM")) for _, feature, _ in all_buildings)
    tree = STRtree([geometry for _, _, geometry in all_buildings])
    evidence = defaultdict(lambda: {"addresses": set(), "poi_indices": [], "uncertain_containment": False})
    address_owners = defaultdict(set)
    for poi_index, feature, point in pois:
        hits = tree.query(point, predicate="intersects")
        address = normalize_address(feature["properties"].get("addr"))
        if len(hits) != 1:
            for hit in hits:
                building_id = all_buildings[int(hit)][1]["properties"]["BUL_MAN_NO"]
                evidence[building_id]["uncertain_containment"] = True
            continue
        building_id = all_buildings[int(hits[0])][1]["properties"]["BUL_MAN_NO"]
        if not all_buildings[int(hits[0])][2].contains(point):
            evidence[building_id]["uncertain_containment"] = True
            continue
        if address:
            evidence[building_id]["addresses"].add(address)
            evidence[building_id]["poi_indices"].append(poi_index)
            address_owners[address].add(building_id)
    matches = {}
    for _, feature, _ in selected_buildings:
        building_id = feature["properties"]["BUL_MAN_NO"]
        name = normalize_text(feature["properties"].get("BULD_NM"))
        item = evidence[building_id]
        addresses = sorted(item["addresses"])
        named = by_name.get(name, []) if name and gis_name_counts[name] == 1 else []
        named = named if len(named) == 1 else []
        candidates = {record["row_number"]: record for address in addresses for record in by_address.get(address, [])}
        candidates.update({record["row_number"]: record for record in named})
        candidate_list = sorted(candidates.values(), key=lambda record: record["row_number"])
        method = "unique_name_and_contained_poi_address" if named and addresses else "unique_building_name" if named else "contained_poi_address"
        match = {
            "status": "UNMATCHED", "method": method if named or addresses else None,
            "reason": "공통 주소키가 없고 건물명·내부 POI 주소로 연결되는 대장 행을 찾지 못했다.",
            "poi_feature_indices": sorted(item["poi_indices"]), "normalized_addresses": addresses,
            "candidate_rows": [record_reference(record) for record in candidate_list],
        }
        matches[building_id] = match
        if item["uncertain_containment"] or len(addresses) > 1 or any(len(address_owners[address]) > 1 for address in addresses):
            match.update(status="AMBIGUOUS", reason="POI가 건물 경계·여러 건물에 걸치거나 건물/주소 연결이 일대일이 아니어서 대장 높이를 확정하지 않았다.")
            continue
        if len(candidate_list) > 1:
            match.update(status="AMBIGUOUS", reason="건물명 또는 내부 POI 주소가 복수 대장 행과 연결되어 주건축물 하나를 확정하지 않았다.")
            continue
        if not candidate_list:
            continue
        record = candidate_list[0]
        values = record["values"]
        if addresses and record["address"] not in addresses:
            match.update(status="AMBIGUOUS", reason="고유 건물명과 내부 POI의 도로명주소가 서로 달라 대장 연결을 확정하지 않았다.")
        elif record["address"] and len(by_address[record["address"]]) != 1:
            match.update(status="AMBIGUOUS", reason="같은 대장 주소에 주·부속 또는 복수 건축물이 있어 평면 외곽 하나와 연결하지 않았다.")
            match["candidate_rows"] = [record_reference(row) for row in by_address[record["address"]]]
        elif not record["record_pk"] or pk_counts[record["record_pk"]] != 1:
            match.update(status="REJECTED_IDENTIFIER", reason="대장 PK가 없거나 중복되어 하나의 기록을 식별할 수 없다.")
        elif values["주부속구분코드"] != "0" or values["주부속구분코드명"] != "주건축물":
            match.update(status="REJECTED_ACCESSORY", reason="연결 후보가 단일 주건축물 기록이 아니어서 대장 높이를 적용하지 않았다.")
        elif values["대장종류코드명"] not in {"일반건축물", "표제부"} or values["부속건축물수"].strip() not in {"0", "0.0"}:
            match.update(status="REJECTED_MULTI_BUILDING", reason="대장 유형 또는 부속건축물 수로 단일 주건축물 연결을 확인할 수 없다.")
        else:
            match.update(status="MATCHED", reason="고유 건물명 또는 하나의 건물 내부 POI 주소로 단일 주건축물 대장 행을 연결했다.")
            match["record"] = record
    owners = defaultdict(list)
    for building_id, match in matches.items():
        if match["status"] == "MATCHED":
            owners[match["record"]["record_pk"]].append(building_id)
    for building_ids in owners.values():
        if len(building_ids) > 1:
            for building_id in building_ids:
                matches[building_id].pop("record")
                matches[building_id].update(status="AMBIGUOUS", reason="같은 대장 행이 여러 GIS 건물 후보에 연결되어 높이를 확정하지 않았다.")
    return matches


def display_height(properties, match, ledger_source=None):
    record = match.get("record")
    public_match = {key: value for key, value in match.items() if key != "record"}
    source = {
        "kind": "unknown", "source_field": None, "source_value": None,
        "floors": None, "height_per_floor_m": None,
        "ledger_file_name": ledger_source["file_name"] if ledger_source else None,
        "ledger_sha256": ledger_source["sha256"] if ledger_source else None,
        "row_number": record["row_number"] if record else None,
        "record_pk": record["record_pk"] if record else None,
        "match": public_match,
    }
    if record:
        values = record["values"]
        height = positive_number(values["높이(m)"])
        floors = positive_floors(values["지상층수"])
        if height is not None:
            source.update(kind="building_ledger", source_field="높이(m)", source_value=values["높이(m)"], floors=floors,
                          reason="단일 주건축물 대장에 기록된 양수 높이를 사용했다. 현장 실측을 새로 수행한 값은 아니다.", source_note="건축물대장 등록 높이; 층수×3.3으로 덮어쓰지 않음.")
            return {"height_m": height, "height_status": "REGISTERED_HEIGHT", "height_source": source}
        if floors is not None:
            source.update(kind="building_ledger", source_field="지상층수", source_value=values["지상층수"], floors=floors, height_per_floor_m=FLOOR_HEIGHT_M,
                          reason="연결된 대장의 높이가 없거나 유효하지 않아 지상층수×3.3m로 추정했다.", source_note="층당 3.3m는 사용자 요청의 표시 가정이며 실제 층고가 아니다.")
            return {"height_m": round(floors * FLOOR_HEIGHT_M, 3), "height_status": "LEDGER_FLOORS_ESTIMATE", "height_source": source}
    floors = positive_floors(properties.get("flo"))
    if floors is not None:
        source.update(kind="gis_floors", source_field="flo", source_value=properties["flo"], floors=floors, height_per_floor_m=FLOOR_HEIGHT_M,
                      reason="사용 가능한 대장 높이·층수 연결이 없어 기존 GIS 층수×3.3m로 추정했다.", source_note=GIS_FLOOR_NOTE)
        return {"height_m": round(floors * FLOOR_HEIGHT_M, 3), "height_status": "GIS_FLOORS_ESTIMATE", "height_source": source}
    source.update(reason="연결된 대장 높이·층수와 기존 GIS의 유효한 양수 층수가 없어 높이를 미확인으로 유지한다.", source_note=GIS_FLOOR_NOTE)
    return {"height_m": None, "height_status": "UNKNOWN_HEIGHT", "height_source": source}


def prepare_heights(selected_buildings, all_buildings, pois, ledger=None):
    if ledger:
        matches = match_ledger(selected_buildings, all_buildings, pois, ledger)
    else:
        matches = {
            feature["properties"]["BUL_MAN_NO"]: {
                "status": "LEDGER_NOT_SUPPLIED", "method": None,
                "reason": "건축물대장 CSV를 지정하지 않아 기존 GIS 층수만 사용한다.",
                "poi_feature_indices": [], "normalized_addresses": [], "candidate_rows": [],
            }
            for _, feature, _ in selected_buildings
        }
    output = {
        feature["properties"]["BUL_MAN_NO"]: display_height(feature["properties"], matches[feature["properties"]["BUL_MAN_NO"]], ledger["source"] if ledger else None)
        for _, feature, _ in selected_buildings
    }
    counts = Counter(value["height_status"] for value in output.values())
    match_counts = Counter(value["status"] for value in matches.values())
    summary = {
        "total_buildings": len(output), "registered_height_count": counts["REGISTERED_HEIGHT"],
        "ledger_floor_estimate_count": counts["LEDGER_FLOORS_ESTIMATE"],
        "gis_floor_estimate_count": counts["GIS_FLOORS_ESTIMATE"], "unknown_height_count": counts["UNKNOWN_HEIGHT"],
        "estimated_count": counts["LEDGER_FLOORS_ESTIMATE"] + counts["GIS_FLOORS_ESTIMATE"],
        "ledger_matched_count": match_counts["MATCHED"], "ledger_ambiguous_count": match_counts["AMBIGUOUS"],
        "ledger_unmatched_count": match_counts["UNMATCHED"] + match_counts["LEDGER_NOT_SUPPLIED"],
        "ledger_rejected_count": sum(value for key, value in match_counts.items() if key.startswith("REJECTED_")),
        "ledger_supplied": ledger is not None,
        "ledger_file_name": ledger["source"]["file_name"] if ledger else None,
        "ledger_sha256": ledger["source"]["sha256"] if ledger else None,
        "height_per_floor_m": FLOOR_HEIGHT_M,
    }
    return output, summary
