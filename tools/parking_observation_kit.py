"""실제 GIS로 미관측 상태의 주정차 예비조사 키트를 만든다.

  .venv\\Scripts\\python.exe tools/parking_observation_kit.py

계획·후보만 생성한다. 실제 차량 유무, 관측 날짜, 증빙은 생성하지 않는다.
6구간 × 6회는 수집 절차 확인을 위한 제안이며 정확도 보장 표본 수가 아니다.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import os
import random
from pathlib import Path

from console_output import safe_stdout

ROOT = Path(__file__).resolve().parents[1]
EXPERIMENT = ROOT / "data/interim/parking_presence_20261013"
DEFAULT_OUTPUT = ROOT / "data/field/parking_presence_pilot_20261013"
SEED = 20261013
LENGTH_MIN_M = 20
LENGTH_MAX_M = 80


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_inputs(segments_path: Path, metadata_path: Path, events_path: Path) -> tuple[dict, dict, dict]:
    segments = json.loads(segments_path.read_text(encoding="utf-8"))
    crs = segments.get("crs", {}).get("properties", {}).get("name", "")
    if crs not in {"urn:ogc:def:crs:OGC:1.3:CRS84", "EPSG:4326", "urn:ogc:def:crs:EPSG::4326"}:
        raise ValueError("WGS84 lon/lat source CRS must be explicit")
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    counts: dict[str, int] = {}
    with gzip.open(events_path, "rt", encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            road = row["road_name"]
            counts[road] = counts.get(road, 0) + 1
    if set(counts) != set(metadata["fit_roads"]):
        raise ValueError("Positive-event road coverage differs from the saved model")
    return segments, metadata, counts


def select_sites(segments: dict, roads: list[str], event_counts: dict[str, int], seed: int = SEED) -> tuple[list[dict], dict]:
    """도로별 고유 양성 시점 수로 3층, 층마다 도로 2개/도로마다 구간 1개."""
    if len(roads) < 6 or len(roads) != len(set(roads)) or set(roads) != set(event_counts):
        raise ValueError("Need at least six distinct roads with historical event counts")
    by_road: dict[str, list[dict]] = {road: [] for road in roads}
    seen = set()
    cohort_count = 0
    for feature in segments["features"]:
        props = feature["properties"]
        road = props.get("road_name")
        if props.get("in_emd") is not True or road not in by_road:
            continue
        uid = props.get("seg_uid")
        if not uid or uid in seen:
            raise ValueError("Missing or duplicate persistent GIS segment ID")
        seen.add(uid)
        cohort_count += 1
        geometry = feature.get("geometry", {})
        coords = geometry.get("coordinates", [])
        if geometry.get("type") != "LineString" or len(coords) < 2:
            raise ValueError("Each cohort segment must have a nonempty LineString")
        for point in coords:
            if len(point) < 2 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in point[:2]):
                raise ValueError("Invalid coordinate")
            if not (126 < point[0] < 128 and 34 < point[1] < 36):
                raise ValueError("Coordinates are not plausible Gwangju longitude/latitude")
        length = props.get("length_m")
        if isinstance(length, (int, float)) and math.isfinite(length) and LENGTH_MIN_M <= length <= LENGTH_MAX_M:
            by_road[road].append(feature)
    ordered = sorted(roads, key=lambda road: (event_counts[road], road))
    strata: list[list[str]] = [[], [], []]
    for i, road in enumerate(ordered):
        strata[i * 3 // len(ordered)].append(road)
    rng = random.Random(seed)
    selected = []
    selection_audit = []
    for index, road_group in enumerate(strata):
        eligible = [road for road in road_group if by_road[road]]
        if len(eligible) < 2:
            raise ValueError("A historical-frequency stratum has fewer than two eligible roads")
        picked = rng.sample(eligible, 2)
        for road in picked:
            feature = rng.choice(sorted(by_road[road], key=lambda f: f["properties"]["seg_uid"]))
            props = feature["properties"]
            coords = [[float(p[0]), float(p[1])] for p in feature["geometry"]["coordinates"]]
            selected.append({
                "segment_id": props["seg_uid"], "road_name": road,
                "seg_label": props.get("seg_label") or road, "length_m": props["length_m"],
                "coordinates": coords,
                "start_lon": coords[0][0], "start_lat": coords[0][1],
                "end_lon": coords[-1][0], "end_lat": coords[-1][1],
                "boundary_confirmed": False,
                "start_landmark": "", "end_landmark": "",
            })
        selection_audit.append({
            "stratum": index + 1, "all_roads": road_group, "eligible_roads": eligible,
            "selected_roads": picked,
        })
    # 표시 순서만 지리적으로 정렬한다. 보행 경로·현장 접근은 확인 전이다.
    selected.sort(key=lambda site: (site["start_lon"], site["start_lat"]))
    for index, site in enumerate(selected, 1):
        site["site_id"] = f"P{index:02d}"
    return selected, {
        "seed": seed, "cohort_segments": cohort_count,
        "eligible_segments": sum(map(len, by_road.values())),
        "length_filter_m": [LENGTH_MIN_M, LENGTH_MAX_M],
        "stratification": "unique historical positive timestamps per road; not vehicle prevalence",
        "road_event_counts": event_counts, "strata": selection_audit,
        "limitation": "Length-filtered six-road convenience pilot; not representative of all roads, CCTV coverage or independent observations.",
    }


def build_plan(sites: list[dict]) -> list[dict]:
    """실제 관측 열을 갖지 않는 계획. 날짜와 시간은 사용자가 나중에 확정한다."""
    rows = []
    for index, (day_type, period) in enumerate(
        [(day, period) for day in ["평일", "주말"] for period in ["아침", "점심", "저녁"]], 1
    ):
        order = sites if index % 2 else list(reversed(sites))
        for sequence, site in enumerate(order, 1):
            rows.append({
                "visit_id": f"V{index:02d}", "day_type": day_type,
                "period": period, "planned_date": "", "planned_start_time": "",
                "visit_order": sequence, "site_id": site["site_id"],
                "segment_id": site["segment_id"], "road_name": site["road_name"],
                "plan_status": "proposed_not_observed",
            })
    return rows


def write_json(path: Path, data) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8")


def build(args) -> dict:
    from parking_observation_view import write_view

    out = args.output.resolve()
    if out.exists() and any(out.iterdir()):
        raise ValueError("Output directory is not empty; preserve existing field records")
    inputs = [args.segments, args.metadata, args.events]
    if not all(path.is_file() for path in inputs):
        raise ValueError("The real GIS, model metadata and historical positive-event files are required")
    hashes = {str(path.resolve()): digest(path) for path in inputs}
    source, metadata, counts = load_inputs(*inputs)
    sites, selection = select_sites(source, metadata["fit_roads"], counts)
    context = [{"road_name": feature["properties"].get("road_name", ""),
                "coordinates": [[point[0], point[1]] for point in feature["geometry"]["coordinates"]]}
               for feature in source["features"] if feature["properties"].get("in_emd") is True
               and feature.get("geometry", {}).get("type") == "LineString"]
    kit_id = "dongmyeong-presence-pilot-" + hashlib.sha256(
        json.dumps({"source_hashes": hashes, "site_ids": [site["segment_id"] for site in sites]}, sort_keys=True).encode()
    ).hexdigest()[:12]
    payload = {
        "kit_id": kit_id, "title": "동명동 주정차 현장 기록", "sites": sites, "context": context,
        "plan": build_plan(sites),
        "protocol": {
            "status": "prepared_not_observed", "actual_observations": 0, "rounds": 6,
            "start_date": None, "proposed_observations": 36,
            "purpose": "6개 구간을 6회 반복하는 수집 절차 예비조사. 정확도 검증을 완료하는 표본 수가 아님.",
            "target": "구간의 도로 공간을 점유한 주정차 차량. 주행 중·신호 대기·사유지 안 주차는 제외.",
            "presence": "대상 주정차 차량을 최소 1대 직접 확인하면 1. 다른 부분이 가려져도 양성 기록은 가능.",
            "absence": "시작부터 끝까지 양쪽을 모두 확인하고 대상 차량이 0대인 경우만 0.",
            "unknown": "가림·경계 불명·어둠·구별 불가에는 unknown과 사유. 미확인을 0으로 기록하지 않음.",
            "timing": "회차 날짜·시간은 미정. 각 구간의 실제 확인 시각을 입력. 이동 중 모든 구간의 시각을 같게 채우지 않음.",
            "first_visit": "첫 답사에서 시작·끝의 지물과 사진을 남겨 경계를 고정. 주소 라벨은 근사이므로 선형과 함께 확인.",
            "evidence": "CSV/JSON에는 사진 이름·참조만 저장되므로 사진 원본도 별도 보관. 승용차 외 차량은 메모에 남김.",
            "replacement": "접근 불가·잘못된 경계는 이유를 남기고 본조사 전에 후보를 재선정. 차량이 많거나 없다는 이유로 교체하지 않음.",
            "limits": "평일/주말·일부 시간대의 소규모 예비조사이며 7개 요일·모든 도로/시간의 성능을 확인하는 것이 아님.",
            "next_evaluation": "예비조사로 방법을 고친 뒤 후일 관측을 별도 보존. 같은 관측으로 임계값을 고르고 독립 평가라고 보고하지 않음.",
        },
    }
    out.mkdir(parents=True, exist_ok=True)
    write_json(out / "survey_plan.json", payload)
    write_json(out / "sampling_manifest.json", {
        "kit_id": kit_id, "input_sha256": hashes, "selection": selection,
        "actual_observation_count": 0, "field_access_verified": False,
        "source_crs": "EPSG:4326 / CRS84 longitude,latitude",
        "collection_view_excludes_model_scores_and_strata": True,
        "publication": "local_only_not_registered_as_observed_source",
    })
    write_json(out / "observation_sites.geojson", {
        "type": "FeatureCollection", "features": [
            {"type": "Feature", "geometry": {"type": "LineString", "coordinates": site["coordinates"]},
             "properties": {key: value for key, value in site.items() if key != "coordinates"}}
            for site in sites
        ],
    })
    html_path = write_view(out, payload)
    if any(digest(Path(path)) != value for path, value in hashes.items()):
        raise ValueError("Source data changed while preparing the kit")
    return {"kit_id": kit_id, "output": str(html_path), "sites": len(sites),
            "planned_rows": len(payload["plan"]), "actual_observations": 0}


def main() -> int:
    safe_stdout()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--segments", type=Path, default=ROOT / "data/processed/segments.geojson")
    parser.add_argument("--metadata", type=Path, default=EXPERIMENT / "model_metadata.json")
    parser.add_argument("--events", type=Path, default=EXPERIMENT / "positive_events.csv.gz")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    print(f"event=observation_kit_started data_root_configured={bool(os.environ.get('FIRE_LANE_DATA'))}")
    try:
        result = build(args)
    except Exception as exc:
        print(f"event=observation_kit_failed error_type={type(exc).__name__}")
        raise
    print("event=observation_kit_prepared actual_observations=0")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
