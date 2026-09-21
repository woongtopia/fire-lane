#!/usr/bin/env python3
"""
정사영상 위에서 '구간 없는 넓은 도로' 후보를 사람이 분류하는 페이지를 만든다.

사용 예:

    uv run python tools/unmatched_wide_review.py \
      --input "C:/Users/aica_/Downloads/C_스코프안_구간없는_넓은도로.geojson"
    uv run python tools/serve.py
    # http://localhost:8000/unmatched-wide-review.html

입력 GeoJSON과 기존 판정망을 읽을 뿐 원본 GIS 자료는 바꾸지 않는다. 판정과
메모는 브라우저 localStorage에 저장되며 CSV로 내려받을 수 있다.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from datetime import UTC, datetime
from pathlib import Path

import geopandas as gpd
import pandas as pd
import shapely

from firelane.paths import PROCESSED, ROOT, WEB
from firelane.seg.params import EMD_CD
from firelane.seg.scope import judgment_scope

WEBROOT = WEB.parent
OUT = "unmatched-wide-review.html"
EXPECTED_COUNT = 51
MATCH_BUFFER_M = 12.0
CONTEXT_BUFFER_M = 50.0
COVERAGE_BUFFER_M = 3.0


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="정사영상 위에서 판정망 누락 후보를 분류하는 HTML을 만든다."
    )
    parser.add_argument(
        "--input",
        type=Path,
        required=True,
        help="검수할 후보 GeoJSON. 예: C_스코프안_구간없는_넓은도로.geojson",
    )
    parser.add_argument(
        "--expected-count",
        type=int,
        default=EXPECTED_COUNT,
        help=f"잘못된 파일 선택을 막는 예상 건수(기본 {EXPECTED_COUNT})",
    )
    return parser.parse_args()


def _tile_zooms() -> list[int]:
    tile_dir = WEB / "ortho"
    zooms = (
        sorted(int(path.name) for path in tile_dir.iterdir() if path.is_dir() and path.name.isdigit())
        if tile_dir.is_dir()
        else []
    )
    return [zooms[0], zooms[-1]] if zooms else [15, 19]


def _tile_bounds() -> list[float] | None:
    """구워진 정사영상 타일의 실제 경계를 계산한다."""
    tile_dir = WEB / "ortho"
    if not tile_dir.is_dir():
        return None
    zooms = [int(path.name) for path in tile_dir.iterdir() if path.is_dir() and path.name.isdigit()]
    if not zooms:
        return None
    zoom = max(zooms)
    xs: list[int] = []
    ys: list[int] = []
    for x_dir in (tile_dir / str(zoom)).iterdir():
        if not x_dir.is_dir() or not x_dir.name.isdigit():
            continue
        xs.append(int(x_dir.name))
        ys.extend(int(path.stem) for path in x_dir.glob("*.jpg") if path.stem.isdigit())
    if not xs or not ys:
        return None

    def lng_lat(x: int, y: int) -> tuple[float, float]:
        tile_count = 2**zoom
        lng = x / tile_count * 360 - 180
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / tile_count))))
        return lng, lat

    west, south = lng_lat(min(xs), max(ys) + 1)
    east, north = lng_lat(max(xs) + 1, min(ys))
    return [
        round(west, 6) + 1e-5,
        round(south, 6) + 1e-5,
        round(east, 6) - 1e-5,
        round(north, 6) - 1e-5,
    ]


def _as_text(value: object) -> str:
    return "" if value is None or bool(pd.isna(value)) else str(value)


def _as_number(value: object, digits: int = 2) -> float | None:
    if value is None or bool(pd.isna(value)):
        return None
    return round(float(value), digits)


def _script_json(value: object) -> str:
    """HTML script 태그를 닫는 문자열까지 안전하게 내장한다."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")


def _feature_collection(frame: gpd.GeoDataFrame) -> dict[str, object]:
    return json.loads(frame.to_json(drop_id=True, to_wgs84=True))


def _candidate_id(geometry: object, road_name: str, width_m: float) -> str:
    normalized = geometry.normalize()
    payload = normalized.wkb + road_name.encode("utf-8") + f"{width_m:.3f}".encode()
    return "WG-" + hashlib.sha256(payload).hexdigest()[:12].upper()


def _read_candidates(path: Path, expected_count: int) -> gpd.GeoDataFrame:
    if not path.is_file():
        raise SystemExit(f"입력 파일이 없습니다: {path}")
    if path.suffix.lower() not in {".geojson", ".json"}:
        raise SystemExit("--input에는 GeoJSON 파일을 지정하세요.")

    candidates = gpd.read_file(path)
    if candidates.empty:
        raise SystemExit("후보 GeoJSON에 선이 없습니다.")
    if len(candidates) != expected_count:
        raise SystemExit(
            f"후보가 {len(candidates)}건입니다. 예상한 {expected_count}건 파일이 아닙니다.\n"
            "  C_스코프안_구간없는_넓은도로.geojson을 선택했는지 확인하세요."
        )
    if candidates.geometry.isna().any() or candidates.geometry.is_empty.any():
        raise SystemExit("비어 있거나 geometry가 없는 후보가 있습니다.")
    bad_types = sorted(set(candidates.geom_type) - {"LineString", "MultiLineString"})
    if bad_types:
        raise SystemExit(f"선이 아닌 geometry가 있습니다: {', '.join(bad_types)}")
    if "도로폭" not in candidates.columns:
        raise SystemExit("후보 파일에 '도로폭' 필드가 없습니다.")

    widths = pd.to_numeric(candidates["도로폭"], errors="coerce")
    if widths.isna().any() or (widths < 6).any():
        raise SystemExit("도로폭이 비어 있거나 6m 미만인 후보가 있습니다.")

    if candidates.crs is None:
        # RFC 7946 GeoJSON 좌표는 WGS84 경도·위도다.
        candidates = candidates.set_crs(4326)
    else:
        candidates = candidates.to_crs(4326)
    return candidates


def _load_judgment_scope():
    """구간 생성과 같은 정본 함수로 범위를 재현한다(EPSG:5186)."""
    boundary = gpd.read_file(PROCESSED / "boundary_emd_5186.gpkg").to_crs(5186)
    selected = boundary.loc[boundary["EMD_CD"].astype(str) == str(EMD_CD)]
    if selected.empty:
        raise SystemExit(f"동 경계에 EMD_CD={EMD_CD}가 없습니다.")
    corridor = gpd.read_file(PROCESSED / "corridor_5186.gpkg").to_crs(5186)
    stations = gpd.read_file(PROCESSED / "fire_station.geojson").to_crs(5186)
    return judgment_scope(
        shapely.make_valid(selected.geometry.iloc[0]),
        list(corridor.geometry),
        list(stations.geometry),
    )


def _candidate_diagnostics(geometry, segments_m: gpd.GeoDataFrame, scope) -> dict:
    """근접 여부는 연결 검토의 단서이며 동일 도로/통행 가능 확정이 아니다."""
    in_scope = bool(geometry.intersects(scope))
    length = float(geometry.length)
    scope_coverage = float(geometry.intersection(scope).length / length) if length else 0.0
    valid = segments_m.loc[segments_m.geometry.notna() & ~segments_m.geometry.is_empty]
    nearest = None
    distance = None
    coverage = 0.0
    nearby_count = 0
    if not valid.empty:
        distances = valid.geometry.distance(geometry)
        nearest_index = distances.idxmin()
        nearest = valid.loc[nearest_index]
        distance = float(distances.loc[nearest_index])
        nearby = valid.loc[distances <= MATCH_BUFFER_M]
        nearby_count = len(nearby)
        if not nearby.empty and length:
            near_union = nearby.geometry.buffer(COVERAGE_BUFFER_M).union_all()
            coverage = float(geometry.intersection(near_union).length / length)
    status = (
        "out_of_scope" if not in_scope else
        "in_scope_nearby" if distance is not None and distance <= MATCH_BUFFER_M else
        "in_scope_unmatched"
    )
    labels = {
        "out_of_scope": "자동 D · 현재 판정 범위 밖",
        "in_scope_nearby": "12m 근접 후보 · 연결 검토",
        "in_scope_unmatched": "범위 안 · 12m 근접 구간 없음",
    }
    return {
        "in_judgment_scope": in_scope,
        "scope_distance_m": round(float(geometry.distance(scope)), 2),
        "scope_coverage_pct": round(scope_coverage * 100, 1),
        "automatic_status": status,
        "automatic_label": labels[status],
        "automatic_decision": "D" if not in_scope else "",
        "needs_connection_review": in_scope,
        "nearby_segment_count": nearby_count,
        "coverage_3m_pct": round(coverage * 100, 1),
        "nearest_seg_uid": _as_text(nearest.get("seg_uid")) if nearest is not None else "",
        "nearest_seg_label": _as_text(nearest.get("seg_label")) if nearest is not None else "",
        "nearest_road_name": _as_text(nearest.get("road_name")) if nearest is not None else "",
        "nearest_distance_m": round(distance, 2) if distance is not None else None,
        "nearest_verdict": _as_text(nearest.get("verdict")) if nearest is not None else "",
        "nearest_width_m": _as_number(nearest.get("width_min_m")) if nearest is not None else None,
    }


def _automatic_summary(rows: list[dict]) -> dict:
    return {
        "total": len(rows),
        "in_scope": sum(row["in_judgment_scope"] for row in rows),
        "out_of_scope": sum(row["automatic_status"] == "out_of_scope" for row in rows),
        "in_scope_nearby": sum(row["automatic_status"] == "in_scope_nearby" for row in rows),
        "in_scope_unmatched": sum(row["automatic_status"] == "in_scope_unmatched" for row in rows),
        "warning": "12m 근접·3m 길이 겹침률은 동일 도로 연결이나 통행 가능을 확정하지 않습니다.",
    }


def _build_payload(input_path: Path, expected_count: int) -> dict[str, object]:
    candidates_wgs = _read_candidates(input_path, expected_count)
    candidates_m = candidates_wgs.to_crs(5186)

    segments_path = PROCESSED / "segments_5186.gpkg"
    if not segments_path.is_file():
        raise SystemExit(f"기존 판정망이 없습니다: {segments_path}")
    segments_m = gpd.read_file(segments_path)
    if segments_m.crs is None:
        raise SystemExit(f"기존 판정망 CRS가 없습니다: {segments_path}")
    segments_m = segments_m.to_crs(5186)
    scope = _load_judgment_scope()

    context_union = candidates_m.geometry.buffer(CONTEXT_BUFFER_M).union_all()
    context_segments_m = segments_m[segments_m.geometry.intersects(context_union)].copy()

    center_path = PROCESSED / "ngii1k_center_5186.gpkg"
    context_centers_m = gpd.GeoDataFrame(geometry=[], crs=5186)
    if center_path.is_file():
        centers_m = gpd.read_file(center_path).to_crs(5186)
        context_centers_m = centers_m[centers_m.geometry.intersects(context_union)][
            ["geometry"]
        ].copy()

    candidate_rows: list[dict[str, object]] = []
    ids: list[str] = []
    display_ids: list[str] = []
    nearest_uids: list[str] = []
    for index, ((_, row_wgs), (_, row_m)) in enumerate(
        zip(candidates_wgs.iterrows(), candidates_m.iterrows(), strict=True), start=1
    ):
        width_m = float(row_wgs["도로폭"])
        road_name = _as_text(row_wgs.get("도로명")) or "도로명 없음"
        candidate_id = _candidate_id(row_wgs.geometry, road_name, width_m)
        display_id = f"C{index:02d}"

        diagnostics = _candidate_diagnostics(row_m.geometry, segments_m, scope)
        nearest_uid = diagnostics["nearest_seg_uid"]

        view_bounds = gpd.GeoSeries(
            [row_m.geometry.buffer(CONTEXT_BUFFER_M)], crs=5186
        ).to_crs(4326).total_bounds.tolist()
        midpoint = gpd.GeoSeries(
            [row_m.geometry.interpolate(0.5, normalized=True)], crs=5186
        ).to_crs(4326).iloc[0]

        ids.append(candidate_id)
        display_ids.append(display_id)
        nearest_uids.append(nearest_uid)
        candidate_rows.append(
            {
                "id": candidate_id,
                "display_id": display_id,
                "road_name": road_name,
                "width_m": round(width_m, 2),
                "lanes": _as_number(row_wgs.get("차로수"), 0),
                "paving": _as_text(row_wgs.get("포장재질")),
                "oneway": _as_text(row_wgs.get("일방통행")),
                "divider": _as_text(row_wgs.get("eola")) or _as_text(row_wgs.get("분리대유무")),
                "source": _as_text(row_wgs.get("src")),
                "length_m": round(float(row_m.geometry.length), 2),
                **diagnostics,
                "view_bounds": [round(float(value), 7) for value in view_bounds],
                "midpoint": [round(float(midpoint.x), 7), round(float(midpoint.y), 7)],
            }
        )

    candidates_map = candidates_wgs.copy()
    candidates_map["candidate_id"] = ids
    candidates_map["display_id"] = display_ids
    candidates_map["road_name"] = [row["road_name"] for row in candidate_rows]
    candidates_map["width_m"] = [row["width_m"] for row in candidate_rows]
    candidates_map = candidates_map[
        ["candidate_id", "display_id", "road_name", "width_m", "geometry"]
    ]

    buffers_map = gpd.GeoDataFrame(
        {"candidate_id": ids, "display_id": display_ids},
        geometry=candidates_m.geometry.buffer(MATCH_BUFFER_M),
        crs=5186,
    ).to_crs(4326)

    midpoints_map = gpd.GeoDataFrame(
        {"candidate_id": ids, "display_id": display_ids},
        geometry=candidates_m.geometry.interpolate(0.5, normalized=True),
        crs=5186,
    ).to_crs(4326)

    keep_segment_fields = [
        name
        for name in (
            "seg_uid",
            "seg_label",
            "road_name",
            "verdict",
            "width_min_m",
            "road_bt_m",
            "geometry",
        )
        if name in context_segments_m.columns
    ]
    context_segments_map = context_segments_m[keep_segment_fields].copy()
    if "seg_uid" not in context_segments_map:
        context_segments_map["seg_uid"] = ""
    context_segments_map["seg_uid"] = context_segments_map["seg_uid"].fillna("")
    context_segments_map["nearest_for"] = ""
    for candidate_id, seg_uid in zip(ids, nearest_uids, strict=True):
        if not seg_uid:
            continue
        mask = context_segments_map["seg_uid"] == seg_uid
        current = context_segments_map.loc[mask, "nearest_for"].astype(str)
        context_segments_map.loc[mask, "nearest_for"] = (
            current + "," + candidate_id
        ).str.lstrip(",")

    view = json.loads((WEB / "view.json").read_text(encoding="utf-8"))
    view["orthoBounds"] = _tile_bounds() or view.get("orthoBounds")
    view["orthoZoom"] = _tile_zooms()
    file_hash = hashlib.sha256(input_path.read_bytes()).hexdigest()

    return {
        "items": candidate_rows,
        "candidates": _feature_collection(candidates_map),
        "buffers": _feature_collection(buffers_map),
        "midpoints": _feature_collection(midpoints_map),
        "segments": _feature_collection(context_segments_map),
        "centers": _feature_collection(context_centers_m),
        "judgment_scope": _feature_collection(gpd.GeoDataFrame(geometry=[scope], crs=5186)),
        "summary": _automatic_summary(candidate_rows),
        "view": view,
        "meta": {
            "source_name": input_path.name,
            "source_path": str(input_path),
            "source_hash": file_hash[:12],
            "generated_at": datetime.now(UTC).isoformat(),
            "feature_count": len(candidate_rows),
            "expected_count": expected_count,
            "match_buffer_m": MATCH_BUFFER_M,
            "context_buffer_m": CONTEXT_BUFFER_M,
            "coverage_buffer_m": COVERAGE_BUFFER_M,
            "segment_count": len(context_segments_map),
            "storage_key": f"unmatched_wide_review_{file_hash[:16]}",
            "legacy_storage_prefix": f"unmatched_wide_review_{file_hash[:16]}_",
        },
    }


def main() -> int:
    args = _parse_args()
    input_path = args.input.expanduser().resolve()
    payload = _build_payload(input_path, args.expected_count)

    html = TEMPLATE
    for marker, value in (
        ("__ITEMS__", payload["items"]),
        ("__CANDIDATES__", payload["candidates"]),
        ("__BUFFERS__", payload["buffers"]),
        ("__MIDPOINTS__", payload["midpoints"]),
        ("__SEGMENTS__", payload["segments"]),
        ("__CENTERS__", payload["centers"]),
        ("__SCOPE__", payload["judgment_scope"]),
        ("__SUMMARY__", payload["summary"]),
        ("__VIEW__", payload["view"]),
        ("__META__", payload["meta"]),
    ):
        html = html.replace(marker, _script_json(value))

    output_path = WEBROOT / OUT
    output_path.write_text(html, encoding="utf-8")
    report_path = output_path.with_name("unmatched-wide-review-report.json")
    report_path.write_text(json.dumps({
        "meta": payload["meta"], "summary": payload["summary"], "items": payload["items"],
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    relative = output_path.relative_to(ROOT)
    meta = payload["meta"]
    print(f"→ {relative} ({meta['feature_count']}건, 주변 판정망 {meta['segment_count']}개)")
    print(f"  자동 재검사 {payload['summary']}")
    print("\n  uv run python tools/serve.py")
    print("  http://localhost:8000/unmatched-wide-review.html")
    return 0


TEMPLATE = r"""<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>넓은 도로 누락 후보 검수</title>
  <link href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" rel="stylesheet">
  <script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>
  <style>
    :root{
      color-scheme:dark;--bg:#08111f;--panel:#101c2d;--panel2:#162338;
      --line:#2a3a52;--text:#f4f7fb;--muted:#9cacbf;--accent:#e879f9;
      --blue:#38bdf8;--green:#34d399;--amber:#fbbf24;--red:#fb7185
    }
    *{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden}
    body{font:13px/1.45 Inter,Pretendard,"Noto Sans KR",system-ui,sans-serif;background:var(--bg);color:var(--text)}
    button,input,textarea{font:inherit}button{color:inherit}
    #app{height:100%;display:grid;grid-template-columns:360px minmax(0,1fr)}
    #side{min-height:0;display:flex;flex-direction:column;background:var(--panel);border-right:1px solid var(--line);z-index:5}
    header{padding:18px 18px 14px;background:linear-gradient(140deg,#111d30,#0a1321);border-bottom:1px solid var(--line)}
    h1{font-size:18px;line-height:1.25;margin:0 0 6px}header p{margin:0;color:var(--muted);font-size:12px}
    .notice{margin:12px 14px 8px;padding:10px 12px;border:1px solid #7e5a16;background:#36280f;border-radius:9px;color:#fde7a7;font-size:12px}
    .auto-summary{margin:4px 14px 8px;padding:10px 12px;background:#0d2936;border:1px solid #23576c;border-radius:9px;font-size:12px}.auto-summary b{color:#67e8f9}.auto-summary small{display:block;color:#a5bbc8;margin-top:4px}.auto-status{padding:8px 14px;background:#173044;border-bottom:1px solid #2a3a52;font-size:12px}.auto-status small{display:block;color:#a5bbc8;margin-top:3px}.auto-status.out{background:#2d2041}.auto-status.unmatched{background:#493013}.auto-tag{font-size:10px;margin-top:4px;color:#67e8f9}.auto-tag.out{color:#c4b5fd}.auto-tag.unmatched{color:#fbbf24}.history-note{font-size:10px;color:#a5bbc8;margin:5px 0 0}.report-link{color:#67e8f9}
    .progress{padding:8px 14px 10px}.progress-row{display:flex;justify-content:space-between;align-items:center;margin-bottom:7px}
    .progress-row b{font-size:14px}.track{height:7px;background:#26354a;border-radius:9px;overflow:hidden}.fill{height:100%;width:0;background:linear-gradient(90deg,#22d3ee,#a78bfa,#e879f9);transition:width .2s}
    #counts{display:flex;gap:5px;flex-wrap:wrap;margin-top:9px}.count-chip{padding:2px 7px;background:#1d2c42;border:1px solid #30435f;border-radius:999px;color:#cbd6e5;font-size:11px}
    .toolbar{padding:0 14px 10px;display:grid;grid-template-columns:1fr auto;gap:8px}.filters{display:flex;gap:5px;flex-wrap:wrap}.filter{border:1px solid #33465f;background:#16263b;border-radius:7px;padding:6px 9px;cursor:pointer;font-size:11px}.filter.on{background:#155e75;border-color:#22d3ee}.mini{border:1px solid #33465f;background:#16263b;border-radius:7px;padding:6px 9px;cursor:pointer;align-self:end}
    #list{flex:1;overflow:auto;border-top:1px solid var(--line)}.item{width:100%;display:block;text-align:left;border:0;border-bottom:1px solid #223149;background:transparent;padding:10px 14px;cursor:pointer}.item:hover{background:#17263b}.item.on{background:#253250;box-shadow:inset 3px 0 var(--accent)}.item.done{opacity:.72}.item-top{display:flex;align-items:center;gap:8px}.cid{font-weight:800;color:#f0abfc}.road{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.item .meta{margin-top:3px;color:var(--muted);font-size:11px;display:flex;gap:7px}.result{margin-left:auto;flex:none;padding:1px 6px;border-radius:999px;background:#334155;font-size:10px;font-weight:700}.r-A{background:#14532d;color:#bbf7d0}.r-B{background:#164e63;color:#a5f3fc}.r-C{background:#713f12;color:#fef3c7}.r-D{background:#4c1d95;color:#ede9fe}.r-E{background:#374151;color:#e5e7eb}
    #map{position:relative;min-width:0}.maplibregl-ctrl-attrib{font-size:10px}
    #legend{position:absolute;z-index:3;top:12px;left:12px;background:#0e1928ee;border:1px solid #34455d;border-radius:9px;padding:9px 11px;box-shadow:0 8px 24px #0006;font-size:11px}.legend-row{display:flex;align-items:center;gap:7px;margin:3px 0}.sw{width:24px;height:4px;border-radius:4px}.sw.cand{background:#e879f9}.sw.buffer{height:10px;background:#d946ef44;border:1px dashed #f0abfc}.sw.clear{background:#34d399}.sw.cv{background:#fbbf24}.sw.block{background:#fb7185}.sw.unknown{background:#94a3b8}
    #tile-warning{display:none;position:absolute;z-index:5;top:12px;right:52px;max-width:360px;background:#4c1d1dee;border:1px solid #fb7185;border-radius:8px;padding:9px 12px;color:#fecdd3}
    #card{position:absolute;z-index:4;top:12px;right:52px;width:min(410px,calc(100% - 90px));background:#0d1726f2;border:1px solid #3a4d68;border-radius:12px;box-shadow:0 12px 36px #0008;overflow:hidden}.card-head{padding:12px 14px 10px;border-bottom:1px solid #2a3a52;display:flex;gap:9px;align-items:start}.card-head .badge{padding:3px 8px;border-radius:6px;background:#86198f;color:#fae8ff;font-weight:800}.card-title{font-size:16px;font-weight:800}.card-sub{color:var(--muted);font-size:11px;margin-top:2px}.facts{display:grid;grid-template-columns:repeat(3,1fr);gap:1px;background:#2a3a52}.fact{background:#111d2e;padding:8px 10px}.fact span{display:block;color:var(--muted);font-size:10px}.fact b{display:block;margin-top:2px;font-size:13px}.nearest{padding:9px 14px;background:#102235;color:#c9eafa}.nearest b{color:#67e8f9}.nearest small{display:block;color:#91a7bb;margin-top:2px}
    #judge{position:absolute;z-index:4;left:12px;right:12px;bottom:12px;background:#0c1625f2;border:1px solid #3a4d68;border-radius:12px;box-shadow:0 12px 36px #0008;padding:11px}.judge-top{display:flex;gap:8px;align-items:center;margin-bottom:8px}.judge-top strong{font-size:13px}.hint{color:var(--muted);font-size:11px}.nav{margin-left:auto;display:flex;gap:5px}.nav button{border:1px solid #3b4d66;background:#17263b;border-radius:7px;padding:5px 9px;cursor:pointer}.choices{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:7px}.choice{border:1px solid #3c4d65;background:#142238;border-radius:9px;padding:7px 8px;text-align:left;min-height:58px;cursor:pointer}.choice:hover{border-color:#94a3b8;transform:translateY(-1px)}.choice.on{border-color:#e879f9;background:#3b1b49;box-shadow:0 0 0 1px #e879f9}.choice b{display:block;font-size:12px}.choice b kbd{display:inline-grid;place-items:center;width:18px;height:18px;margin-right:4px;background:#26354a;border:1px solid #52657e;border-radius:4px}.choice span{display:block;margin-top:3px;color:#9fb0c4;font-size:10px;line-height:1.25}.note-row{display:grid;grid-template-columns:minmax(180px,1fr) auto auto;gap:7px;margin-top:8px}textarea{height:35px;resize:none;background:#0b1421;border:1px solid #3b4d66;color:#fff;border-radius:8px;padding:7px 9px}textarea:focus{outline:2px solid #22d3ee77;border-color:#22d3ee}.action{border:1px solid #3b4d66;background:#17263b;border-radius:8px;padding:7px 10px;cursor:pointer}.action.primary{background:#0e7490;border-color:#22d3ee}.kbd-help{position:absolute;z-index:3;right:12px;bottom:164px;background:#0c1625dd;border:1px solid #354860;border-radius:7px;padding:5px 8px;color:#aab8c9;font-size:10px}
    @media(max-width:960px){#app{grid-template-columns:300px minmax(0,1fr)}#side{font-size:12px}.choices{grid-template-columns:repeat(3,1fr)}#judge{max-height:260px;overflow:auto}.kbd-help{display:none}}
    @media(max-width:700px){
      #app{grid-template-columns:1fr;grid-template-rows:43% 57%}
      #side{width:100%;border-right:0;border-bottom:1px solid var(--line)}
      header{padding:10px 12px 8px}h1{font-size:15px;margin-bottom:2px}.notice{display:none}
      .progress{padding:6px 10px}.progress-row{margin-bottom:4px}.track{height:5px}
      #counts{margin-top:5px;gap:3px}.count-chip{font-size:9px;padding:1px 4px}
      .toolbar{padding:0 10px 6px}.filter,.mini{padding:4px 7px}
      .item{padding:7px 10px}.item .meta{margin-top:1px}
      #legend,.kbd-help{display:none}#card{top:6px;left:6px;right:6px;width:auto}
      .card-head{padding:7px 9px 6px}.card-title{font-size:13px}.card-sub{font-size:9px}
      .facts{display:none}.nearest{padding:5px 9px;font-size:10px}.nearest small{font-size:9px}
      #judge{left:6px;right:6px;bottom:6px;padding:6px;max-height:none;overflow:visible}
      .judge-top{margin-bottom:5px}.judge-top .hint{display:none}.nav button{padding:3px 6px}
      .choices{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:3px}
      .choice{min-height:39px;padding:4px;text-align:center}.choice b{font-size:9px;line-height:1.15}
      .choice b kbd{display:block;width:16px;height:16px;margin:0 auto 2px}.choice span{display:none}
      .note-row{grid-template-columns:minmax(0,1fr) auto;margin-top:5px;gap:4px}
      textarea{height:31px;padding:5px 7px}.action{padding:5px 7px}#clear-one{display:none}
    }
  </style>
</head>
<body>
<div id="app">
  <aside id="side">
    <header><h1>넓은 도로 누락 후보 검수</h1><p id="source"></p></header>
    <div class="notice"><b>과거 후보 재검사</b> · 안전센터 300m를 포함한 현재 범위와 재생성된 판정망을 비교합니다. 근접 구간이 있어도 같은 도로인지 연결 검토가 필요합니다.</div>
    <div class="auto-summary" id="auto-summary"></div>
    <section class="progress">
      <div class="progress-row"><b id="progress-label">0 / 51 판정</b><span id="remaining">51건 남음</span></div>
      <div class="track"><div id="progress-fill" class="fill"></div></div><div id="counts"></div>
    </section>
    <div class="toolbar"><div class="filters"><button class="filter on" data-filter="review">범위 안 · 검토</button><button class="filter" data-filter="unmatched">근접 없음</button><button class="filter" data-filter="outside">자동 D</button><button class="filter" data-filter="all">원본 전체 · 이력</button><button class="filter" data-filter="pending">범위 안 · 미검수</button></div><button id="reset" class="mini">수동 초기화</button></div>
    <div id="list"></div>
  </aside>
  <main id="map">
    <div id="legend">
      <div class="legend-row"><i class="sw cand"></i>누락 후보 / 선택 후보</div>
      <div class="legend-row"><i class="sw buffer"></i>선 전체 12m 검색 범위</div>
      <div class="legend-row"><i class="sw" style="background:#22d3ee"></i>현재 판정 범위 경계 · 안전센터 300m 포함</div>
      <div class="legend-row"><i class="sw clear"></i>통행 가능</div>
      <div class="legend-row"><i class="sw cv"></i>현장 확인 필요</div>
      <div class="legend-row"><i class="sw block"></i>통행 불가</div>
      <div class="legend-row"><i class="sw unknown"></i>영상판정 불가</div>
    </div>
    <div id="tile-warning">정사영상 타일을 불러오지 못했습니다. <code>tools/serve.py</code>로 열었는지 확인하세요.</div>
    <section id="card">
      <div class="card-head"><span id="card-id" class="badge">C01</span><div><div id="card-title" class="card-title"></div><div id="card-sub" class="card-sub"></div></div></div>
      <div id="auto-status" class="auto-status"></div>
      <div class="facts"><div class="fact"><span>대장 폭</span><b id="fact-width"></b></div><div class="fact"><span>차로 / 포장</span><b id="fact-road"></b></div><div class="fact"><span>후보 길이</span><b id="fact-length"></b></div></div>
      <div class="nearest"><b id="nearest-main"></b><small id="nearest-sub"></small></div>
    </section>
    <div class="kbd-help">A–E 판정 · ←/→ 이동</div>
    <section id="judge">
      <div class="judge-top"><strong>수동 검수</strong><span class="hint">자동 결과와 별도 저장 · 선택하면 현재 목록의 다음 미검수 후보로 이동합니다.</span><div class="nav"><button id="prev">← 이전</button><button id="next">다음 →</button></div></div>
      <div id="choices" class="choices"></div>
      <div class="note-row"><textarea id="note" placeholder="판정 근거·확인할 점 메모"></textarea><button id="export" class="action primary">CSV 내려받기</button><button id="clear-one" class="action">이 항목 지우기</button></div>
    </section>
  </main>
</div>
<script>
const ITEMS=__ITEMS__,CANDIDATES=__CANDIDATES__,BUFFERS=__BUFFERS__,MIDPOINTS=__MIDPOINTS__,SEGMENTS=__SEGMENTS__,CENTERS=__CENTERS__,SCOPE=__SCOPE__,SUMMARY=__SUMMARY__,VIEW=__VIEW__,META=__META__;
const DECISIONS={
  A:{label:"실제 누락",short:"운영 도로인데 판정망이 없음"},
  B:{label:"매칭 실패",short:"동일 도로 확인 후 매칭 보정"},
  C:{label:"다른 길·중복",short:"서비스도로·측구·중복 중심선"},
  D:{label:"스코프 제외",short:"운영 범위 밖·경계 근사 오탐"},
  E:{label:"판단 보류",short:"영상·형상만으로 확정 불가"}
};
let answers=readAnswers(),selected=ITEMS.find(item=>item.in_judgment_scope)?.id||ITEMS[0]?.id||null,filter="review",mapReady=false,tileErrors=0;
function readAnswers(){
  try{
    const saved=localStorage.getItem(META.storage_key);
    if(saved!==null)return JSON.parse(saved)||{};
    const merged={};
    for(let i=0;i<localStorage.length;i++){
      const key=localStorage.key(i);if(!key?.startsWith(META.legacy_storage_prefix))continue;
      let old;try{old=JSON.parse(localStorage.getItem(key)||"{}")}catch{continue}
      for(const [id,value] of Object.entries(old||{})){
        if(!ITEMS.some(item=>item.id===id)||!value||typeof value!=="object")continue;
        if(!merged[id]||String(value.updated_at||"")>String(merged[id].updated_at||""))merged[id]=value;
      }
    }
    localStorage.setItem(META.storage_key,JSON.stringify(merged));return merged;
  }catch{return {}}
}
function saveAnswers(){localStorage.setItem(META.storage_key,JSON.stringify(answers))}
function answerFor(id){return answers[id]||{decision:"",note:""}}
function current(){return ITEMS.find(item=>item.id===selected)||ITEMS[0]}
function esc(value){return String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[ch])}
function renderChoices(){document.getElementById("choices").innerHTML=Object.entries(DECISIONS).map(([key,value])=>`<button class="choice" data-decision="${key}"><b><kbd>${key}</kbd>${value.label}</b><span>${value.short}</span></button>`).join("")}
function visibleItems(){
  if(filter==="review")return ITEMS.filter(item=>item.in_judgment_scope);
  if(filter==="unmatched")return ITEMS.filter(item=>item.automatic_status==="in_scope_unmatched");
  if(filter==="outside")return ITEMS.filter(item=>!item.in_judgment_scope);
  if(filter==="pending")return ITEMS.filter(item=>item.in_judgment_scope&&!answerFor(item.id).decision);
  return ITEMS;
}
function autoClass(item){return !item.in_judgment_scope?"out":item.automatic_status==="in_scope_unmatched"?"unmatched":""}
function renderList(){
  const rows=visibleItems();
  document.getElementById("list").innerHTML=rows.map(item=>{const answer=answerFor(item.id),choice=DECISIONS[answer.decision];return `<button class="item ${item.id===selected?"on":""} ${choice?"done":""}" data-id="${item.id}"><div class="item-top"><span class="cid">${item.display_id}</span><span class="road">${esc(item.road_name)}</span>${choice?`<span class="result r-${answer.decision}">수동 ${choice.label}</span>`:""}</div><div class="meta"><span>대장 ${item.width_m}m</span><span>길이 ${item.length_m}m</span><span>최근접 ${item.nearest_distance_m??"없음"}${item.nearest_distance_m===null?"":"m"}</span></div><div class="auto-tag ${autoClass(item)}">${esc(item.automatic_label)}</div></button>`}).join("")||`<div style="padding:24px 16px;text-align:center;color:#9cacbf">조건에 맞는 후보가 없습니다. ‘원본 전체 · 이력’에서 기존 후보를 볼 수 있습니다.</div>`;
  document.querySelectorAll(".item").forEach(node=>node.addEventListener("click",()=>select(node.dataset.id)));
}
function renderProgress(){
  const done=ITEMS.filter(item=>answerFor(item.id).decision).length,total=ITEMS.length;
  document.getElementById("progress-label").textContent=`수동 검수 기록 ${done} / ${total}`;
  document.getElementById("remaining").textContent=`범위 안 미검수 ${ITEMS.filter(item=>item.in_judgment_scope&&!answerFor(item.id).decision).length}건`;
  document.getElementById("progress-fill").style.width=`${total?done/total*100:0}%`;
  document.getElementById("counts").innerHTML=Object.entries(DECISIONS).map(([key,value])=>`<span class="count-chip">${key} ${value.label} ${ITEMS.filter(item=>answerFor(item.id).decision===key).length}</span>`).join("");
}
function renderCard(){
  const item=current();if(!item)return;const answer=answerFor(item.id);
  document.getElementById("card-id").textContent=item.display_id;
  document.getElementById("card-title").textContent=item.road_name;
  document.getElementById("card-sub").textContent=`${item.id} · ${item.oneway||"통행 방향 미상"} · 원본 ${item.source||"미상"}`;
  document.getElementById("fact-width").textContent=`${item.width_m}m`;
  document.getElementById("fact-road").textContent=`${item.lanes??"?"}차로 · ${item.paving||"미상"}`;
  document.getElementById("fact-length").textContent=`${item.length_m}m`;
  const status=document.getElementById("auto-status");status.className=`auto-status ${autoClass(item)}`;
  status.innerHTML=`<b>${esc(item.automatic_label)}</b><small>${item.in_judgment_scope?`범위 내 길이 ${item.scope_coverage_pct}% · 3m 이내 길이 비율 ${item.coverage_3m_pct}% · 12m 근접 ${item.nearby_segment_count}개`:`범위까지 ${item.scope_distance_m}m · 검토 대상에서 제외, 원본 이력 유지`}</small><small>${item.in_judgment_scope?"끝점·방향·실제 연결을 확인하세요. 겹침률만으로 동일 도로를 확정하지 않습니다.":"자동 D는 기존 수동 검수 기록을 덮어쓰지 않습니다."}</small>`;
  document.getElementById("nearest-main").textContent=`최근접 판정망 ${item.nearest_distance_m??"없음"}${item.nearest_distance_m===null?"":"m"} · ${item.nearest_seg_label||item.nearest_road_name||"라벨 없음"}`;
  document.getElementById("nearest-sub").textContent=`주변 구간 참고값: ${item.nearest_seg_uid||"UID 없음"} · ${item.nearest_verdict||"판정 없음"} · 폭 ${item.nearest_width_m??"?"}m. 후보의 통행 판정이 아닙니다.`;
  document.getElementById("note").value=answer.note||"";
  document.querySelectorAll(".choice").forEach(node=>node.classList.toggle("on",node.dataset.decision===answer.decision));
}
function updateMapSelection(){
  if(!mapReady||!selected)return;
  const filterExpr=["==",["get","candidate_id"],selected];
  ["selected-buffer","selected-buffer-line","selected-halo","selected-line","selected-point","selected-label"].forEach(id=>map.setFilter(id,filterExpr));
  map.setFilter("nearest-segment",["in",selected,["get","nearest_for"]]);
}
function select(id,fly=true){
  if(!ITEMS.some(item=>item.id===id))return;selected=id;renderList();renderCard();updateMapSelection();
  document.querySelector(`.item[data-id="${id}"]`)?.scrollIntoView({block:"nearest"});
  if(fly&&mapReady){const item=current(),b=item.view_bounds,compact=innerWidth<=700,padding=compact?{top:95,right:28,bottom:115,left:28}:{top:120,right:80,bottom:190,left:80};map.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding,maxZoom:compact?19.8:20.5,duration:500})}
}
function nextItem(direction=1,pendingOnly=false){
  const rows=visibleItems();if(!rows.length)return;const currentIndex=rows.findIndex(item=>item.id===selected),start=currentIndex<0?(direction>0?-1:0):currentIndex;
  for(let step=1;step<=rows.length;step++){const index=(start+direction*step+rows.length)%rows.length,item=rows[index];if(!pendingOnly||!answerFor(item.id).decision){select(item.id);return}}
}
function decide(code){
  if(!selected||!DECISIONS[code])return;const old=answerFor(selected);answers[selected]={decision:code,note:old.note||"",updated_at:new Date().toISOString()};saveAnswers();renderProgress();renderList();renderCard();setTimeout(()=>nextItem(1,true),180);
}
function saveNote(){if(!selected)return;const old=answerFor(selected);answers[selected]={decision:old.decision||"",note:document.getElementById("note").value,updated_at:new Date().toISOString()};saveAnswers();renderList()}
function clearCurrent(){if(!selected)return;delete answers[selected];saveAnswers();renderProgress();renderList();renderCard()}
function csvCell(value){const text=String(value??"");return /[",\n]/.test(text)?`"${text.replaceAll('"','""')}"`:text}
function exportCsv(){
  const head=["candidate_id","display_id","road_name","ledger_width_m","lanes","paving","oneway","candidate_length_m","nearest_seg_uid","nearest_seg_label","nearest_distance_m","nearest_verdict","automatic_status","automatic_decision","in_judgment_scope","scope_coverage_pct","coverage_3m_pct","nearby_segment_count","manual_judgement_code","manual_judgement","memo","updated_at"];
  const rows=ITEMS.map(item=>{const answer=answerFor(item.id);return [item.id,item.display_id,item.road_name,item.width_m,item.lanes,item.paving,item.oneway,item.length_m,item.nearest_seg_uid,item.nearest_seg_label,item.nearest_distance_m,item.nearest_verdict,item.automatic_status,item.automatic_decision,item.in_judgment_scope,item.scope_coverage_pct,item.coverage_3m_pct,item.nearby_segment_count,answer.decision,DECISIONS[answer.decision]?.label||"",answer.note||"",answer.updated_at||""]});
  const csv="\ufeff"+[head,...rows].map(row=>row.map(csvCell).join(",")).join("\r\n"),blob=new Blob([csv],{type:"text/csv;charset=utf-8"}),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=`넓은도로_누락후보_검수_${META.source_hash}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),0);
}
renderChoices();
document.getElementById("source").textContent=`${META.source_name} · ${META.feature_count}건 · 주변 판정망 ${META.segment_count}개`;
document.getElementById("auto-summary").innerHTML=`<b>현재 범위 안 ${SUMMARY.in_scope}건</b> · 자동 D ${SUMMARY.out_of_scope}건<br>12m 근접·연결 검토 ${SUMMARY.in_scope_nearby}건 · 근접 없음 ${SUMMARY.in_scope_unmatched}건<small>자동 재검사 ${esc(META.generated_at.slice(0,10))} · 원본 ID와 수동 기록 유지<br><a class="report-link" href="unmatched-wide-review-report.json" download>자동 재검사 보고서 내려받기</a></small>`;
document.querySelectorAll(".filter").forEach(node=>node.addEventListener("click",()=>{filter=node.dataset.filter;document.querySelectorAll(".filter").forEach(button=>button.classList.toggle("on",button===node));const rows=visibleItems();if(rows.length&&!rows.some(item=>item.id===selected))select(rows[0].id);else renderList()}));
document.querySelectorAll(".choice").forEach(node=>node.addEventListener("click",()=>decide(node.dataset.decision)));
document.getElementById("note").addEventListener("input",saveNote);
document.getElementById("prev").addEventListener("click",()=>nextItem(-1));document.getElementById("next").addEventListener("click",()=>nextItem(1));
document.getElementById("clear-one").addEventListener("click",clearCurrent);document.getElementById("export").addEventListener("click",exportCsv);
document.getElementById("reset").addEventListener("click",()=>{if(confirm("이 후보 파일의 수동 판정과 메모를 모두 지울까요? 자동 재검사 결과는 유지됩니다.")){answers={};saveAnswers();renderProgress();renderList();renderCard()}});
window.addEventListener("keydown",event=>{if(["INPUT","TEXTAREA"].includes(document.activeElement?.tagName))return;const key=event.key.toUpperCase();if(DECISIONS[key])decide(key);else if(event.key==="ArrowRight"){event.preventDefault();nextItem(1)}else if(event.key==="ArrowLeft"){event.preventDefault();nextItem(-1)}});
renderProgress();renderList();renderCard();
const map=new maplibregl.Map({container:"map",center:VIEW.center,zoom:18,minZoom:VIEW.minZoom||13.6,maxZoom:22,maxBounds:VIEW.maxBounds,style:{version:8,glyphs:"https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",sources:{ortho:{type:"raster",tiles:["data/ortho/{z}/{x}/{y}.jpg"],tileSize:256,minzoom:VIEW.orthoZoom[0],maxzoom:VIEW.orthoZoom[1],bounds:VIEW.orthoBounds,attribution:"국토정보플랫폼 정사영상 2025"},centers:{type:"geojson",data:CENTERS},segments:{type:"geojson",data:SEGMENTS},buffers:{type:"geojson",data:BUFFERS},candidates:{type:"geojson",data:CANDIDATES},midpoints:{type:"geojson",data:MIDPOINTS}},layers:[{id:"background",type:"background",paint:{"background-color":"#263241"}},{id:"ortho",type:"raster",source:"ortho",paint:{"raster-opacity":1,"raster-contrast":.08}},{id:"context-centers",type:"line",source:"centers",paint:{"line-color":"#cbd5e1","line-width":1,"line-opacity":.35,"line-dasharray":[2,2]}},{id:"selected-buffer",type:"fill",source:"buffers",filter:["==",["get","candidate_id"],""],paint:{"fill-color":"#d946ef","fill-opacity":.18}},{id:"selected-buffer-line",type:"line",source:"buffers",filter:["==",["get","candidate_id"],""],paint:{"line-color":"#f0abfc","line-width":2,"line-opacity":.95,"line-dasharray":[3,2]}},{id:"segments-line",type:"line",source:"segments",paint:{"line-color":["match",["get","verdict"],"clear","#34d399","needs_cv","#fbbf24","blocked","#fb7185","#94a3b8"],"line-width":3,"line-opacity":.8}},{id:"nearest-segment",type:"line",source:"segments",filter:["in","",["get","nearest_for"]],paint:{"line-color":"#22d3ee","line-width":6,"line-opacity":1,"line-dasharray":[2,1]}},{id:"candidate-lines",type:"line",source:"candidates",paint:{"line-color":"#e879f9","line-width":4,"line-opacity":.55}},{id:"selected-halo",type:"line",source:"candidates",filter:["==",["get","candidate_id"],""],paint:{"line-color":"#080b10","line-width":11,"line-opacity":.8}},{id:"selected-line",type:"line",source:"candidates",filter:["==",["get","candidate_id"],""],paint:{"line-color":"#fdf4ff","line-width":7,"line-opacity":1}},{id:"selected-point",type:"circle",source:"midpoints",filter:["==",["get","candidate_id"],""],paint:{"circle-radius":17,"circle-color":"#a21caf","circle-stroke-color":"#fff","circle-stroke-width":3}},{id:"selected-label",type:"symbol",source:"midpoints",filter:["==",["get","candidate_id"],""],layout:{"text-field":["get","display_id"],"text-size":11,"text-font":["Noto Sans Regular"]},paint:{"text-color":"#fff","text-halo-color":"#701a75","text-halo-width":1}}]}});
map.addControl(new maplibregl.NavigationControl({showCompass:false}),"bottom-right");
map.on("load",()=>{
  map.addSource("judgment-scope",{type:"geojson",data:SCOPE});
  map.addLayer({id:"judgment-scope-fill",type:"fill",source:"judgment-scope",paint:{"fill-color":"#22d3ee","fill-opacity":.035}},"context-centers");
  map.addLayer({id:"judgment-scope-line",type:"line",source:"judgment-scope",paint:{"line-color":"#22d3ee","line-width":2,"line-dasharray":[4,2]}},"context-centers");
  mapReady=true;updateMapSelection();select(selected,true);
});
map.on("error",event=>{const message=String(event?.error?.message||"");if(message.includes("ortho")||message.includes("jpg")){tileErrors++;if(tileErrors>2){document.getElementById("tile-warning").style.display="block";document.getElementById("card").style.top="64px"}}});
map.on("click","candidate-lines",event=>{const id=event.features?.[0]?.properties?.candidate_id;if(id)select(id)});
map.on("click","segments-line",event=>{const p=event.features?.[0]?.properties||{};new maplibregl.Popup().setLngLat(event.lngLat).setHTML(`<b>${esc(p.seg_label||p.road_name||"판정 구간")}</b><br>${esc(p.seg_uid||"")}<br>판정 ${esc(p.verdict||"")} · 폭 ${esc(p.width_min_m??"?")}m`).addTo(map)});
["candidate-lines","segments-line"].forEach(layer=>{map.on("mouseenter",layer,()=>map.getCanvas().style.cursor="pointer");map.on("mouseleave",layer,()=>map.getCanvas().style.cursor="")});
</script>
</body>
</html>
"""


if __name__ == "__main__":
    raise SystemExit(main())
