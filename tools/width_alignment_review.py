#!/usr/bin/env python3
"""Generate a read-only review page for blocked/wide-centerline pairs.

The page is a diagnostic aid.  It embeds all geometry and UI code in one HTML
file, records manual notes only in browser localStorage, and never writes a
FireLane verdict or any processed GIS input.

Usage::

    .venv/Scripts/python.exe tools/width_alignment_review.py
    .venv/Scripts/python.exe tools/serve.py
    # http://localhost:8000/width-alignment-review.html
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

import geopandas as gpd
import pandas as pd

from firelane.paths import PROCESSED, ROOT, WEB
from firelane.seg.centerline_correction import (
    centerline_fingerprint as _center_fingerprint,
)
from firelane.seg.centerline_correction import centerline_id as _center_id
from firelane.width_alignment import MATCH_RADIUS_M, evaluate_pair

WEBROOT = WEB.parent
OUT = "width-alignment-review.html"
REPORT = "width-alignment-review-report.json"
MIN_CENTER_WIDTH_M = 6.0
VIEW_BUFFER_M = 24.0

STATUS_LABELS = {
    "auto_excluded_crossing": "자동 제외 · 교차선",
    "auto_excluded_other_road": "자동 제외 · 다른 도로",
    "manual_topology_review": "수동 검토 · 정합 후보",
    "ambiguous": "애매 · 수동 확인",
}
STATUS_ORDER = {
    "manual_topology_review": 0,
    "ambiguous": 1,
    "auto_excluded_crossing": 2,
    "auto_excluded_other_road": 3,
}


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="blocked 구간과 폭 6m 이상 중심선의 관계를 읽기 전용으로 검수합니다."
    )
    parser.add_argument(
        "--segments",
        type=Path,
        default=PROCESSED / "segments_5186.gpkg",
        help="판정 구간 GPKG (기본 data/processed/segments_5186.gpkg)",
    )
    parser.add_argument(
        "--centers",
        type=Path,
        default=PROCESSED / "ngii1k_center_5186.gpkg",
        help="NGII 1:1,000 중심선 GPKG",
    )
    return parser.parse_args()


def _as_text(value: object) -> str:
    return "" if value is None or bool(pd.isna(value)) else str(value)


def _as_number(value: object, digits: int = 2) -> float | None:
    if value is None or bool(pd.isna(value)):
        return None
    return round(float(value), digits)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _script_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace(
        "</", "<\\/"
    )


def _feature_collection(frame: gpd.GeoDataFrame) -> dict[str, object]:
    return json.loads(frame.to_json(drop_id=True, to_wgs84=True))


def _pair_id(seg_uid: str, center_id: str) -> str:
    payload = f"{seg_uid}|{center_id}".encode()
    return "WA-" + hashlib.sha256(payload).hexdigest()[:12].upper()


def _validate_inputs(
    segments: gpd.GeoDataFrame, centers: gpd.GeoDataFrame
) -> tuple[gpd.GeoDataFrame, gpd.GeoDataFrame, dict[str, int]]:
    required_segments = {
        "seg_uid",
        "road_name",
        "verdict",
        "width_min_m",
        "width_verified",
        "geometry",
    }
    required_centers = {"도로명", "도로폭", "geometry"}
    missing_segments = sorted(required_segments - set(segments.columns))
    missing_centers = sorted(required_centers - set(centers.columns))
    if missing_segments:
        raise SystemExit(f"판정 구간 필드가 없습니다: {', '.join(missing_segments)}")
    if missing_centers:
        raise SystemExit(f"중심선 필드가 없습니다: {', '.join(missing_centers)}")
    if segments.crs is None or centers.crs is None:
        raise SystemExit("입력 GPKG에 CRS가 없습니다.")
    segments = segments.to_crs(5186)
    centers = centers.to_crs(5186)
    segment_invalid = segments.geometry.isna() | segments.geometry.is_empty
    if segment_invalid.any():
        raise SystemExit(
            f"판정 구간에 비어 있는 geometry가 {int(segment_invalid.sum())}건 있습니다."
        )
    bad_segment_types = sorted(
        set(segments.geom_type) - {"LineString", "MultiLineString"}
    )
    if bad_segment_types:
        raise SystemExit(
            "판정 구간에 선이 아닌 geometry가 있습니다: "
            + ", ".join(bad_segment_types)
        )

    # NGII 레이어에는 도로 중심선 외 Point 피처가 섞여 있다. 검수기 전체를
    # 중단하지 않고 후보 모집단에서만 제외하되, 빠진 수를 보고서에 남긴다.
    center_invalid = (
        centers.geometry.isna()
        | centers.geometry.is_empty
        | ~centers.geom_type.isin({"LineString", "MultiLineString"})
    )
    center_widths = pd.to_numeric(centers["도로폭"], errors="coerce")
    quality = {
        "excluded_invalid_geometry": int(center_invalid.sum()),
        "excluded_invalid_wide_geometry": int(
            (center_invalid & center_widths.ge(MIN_CENTER_WIDTH_M)).sum()
        ),
    }
    return segments, centers.loc[~center_invalid].copy(), quality


def _tile_zooms() -> list[int]:
    tile_dir = WEB / "ortho"
    zooms = (
        sorted(
            int(path.name)
            for path in tile_dir.iterdir()
            if path.is_dir() and path.name.isdigit()
        )
        if tile_dir.is_dir()
        else []
    )
    return [zooms[0], zooms[-1]] if zooms else [15, 19]


def _tile_bounds() -> list[float] | None:
    tile_dir = WEB / "ortho"
    if not tile_dir.is_dir():
        return None
    zooms = [
        int(path.name)
        for path in tile_dir.iterdir()
        if path.is_dir() and path.name.isdigit()
    ]
    if not zooms:
        return None
    zoom = max(zooms)
    xs: list[int] = []
    ys: list[int] = []
    for x_dir in (tile_dir / str(zoom)).iterdir():
        if not x_dir.is_dir() or not x_dir.name.isdigit():
            continue
        xs.append(int(x_dir.name))
        ys.extend(
            int(path.stem)
            for path in x_dir.glob("*.jpg")
            if path.stem.isdigit()
        )
    if not xs or not ys:
        return None

    def lng_lat(x: int, y: int) -> tuple[float, float]:
        count = 2**zoom
        lng = x / count * 360 - 180
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / count))))
        return lng, lat

    west, south = lng_lat(min(xs), max(ys) + 1)
    east, north = lng_lat(max(xs) + 1, min(ys))
    return [west, south, east, north]


def _view() -> dict[str, object]:
    path = WEB / "view.json"
    view = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    view.setdefault("center", [126.926648, 35.151206])
    view.setdefault("minZoom", 13.6)
    view.setdefault(
        "maxBounds", [[126.9095, 35.1431], [126.9438, 35.1593]]
    )
    view["orthoBounds"] = _tile_bounds() or view.get("orthoBounds")
    view["orthoZoom"] = _tile_zooms()
    return view


def _storage_key(
    segments: gpd.GeoDataFrame,
    centers: gpd.GeoDataFrame,
    source_meta: dict[str, object] | None,
) -> str:
    if source_meta and source_meta.get("segments_sha256") and source_meta.get(
        "centers_sha256"
    ):
        source = (
            f"{source_meta['segments_sha256']}|{source_meta['centers_sha256']}"
        ).encode()
    else:
        # 테스트·라이브러리 호출도 입력이 달라지면 다른 저장소를 쓰게 한다.
        segment_bits = sorted(
            f"{row.get('seg_uid')}|{row.get('verdict')}|{row.geometry.normalize().wkb_hex}"
            for _, row in segments.iterrows()
        )
        center_bits = sorted(_center_fingerprint(row) for _, row in centers.iterrows())
        source = "\n".join(segment_bits + center_bits).encode()
    suffix = hashlib.sha256(source).hexdigest()[:16]
    return f"width_alignment_review_{suffix}"


def _build_payload_from_frames(
    segments: gpd.GeoDataFrame,
    centers: gpd.GeoDataFrame,
    *,
    generated_at: str | None = None,
    source_meta: dict[str, object] | None = None,
) -> dict[str, object]:
    segments, centers, quality = _validate_inputs(segments, centers)
    blocked = segments.loc[segments["verdict"].eq("blocked")].copy()
    widths = pd.to_numeric(centers["도로폭"], errors="coerce")
    wide = centers.loc[widths.ge(MIN_CENTER_WIDTH_M)].copy()
    wide["center_fingerprint"] = [
        _center_fingerprint(row) for _, row in wide.iterrows()
    ]
    wide["center_id"] = [_center_id(row) for _, row in wide.iterrows()]
    collision_counts = wide.groupby("center_id")["center_fingerprint"].nunique()
    collisions = collision_counts.loc[collision_counts > 1]
    if not collisions.empty:
        raise RuntimeError(
            "중심선 ID 해시 충돌이 있습니다: " + ", ".join(collisions.index)
        )
    duplicate_mask = wide.duplicated("center_fingerprint", keep="first")
    quality["excluded_duplicate_centers"] = int(duplicate_mask.sum())
    wide = wide.loc[~duplicate_mask].copy()

    rows: list[dict[str, object]] = []
    used_segment_ids: set[str] = set()
    used_center_ids: set[str] = set()
    center_index = wide.sindex
    for _, segment in blocked.sort_values("seg_uid").iterrows():
        geometry = segment.geometry
        indexes = sorted(
            int(index)
            for index in center_index.query(
                geometry.buffer(MATCH_RADIUS_M), predicate="intersects"
            )
        )
        for index in indexes:
            center = wide.iloc[index]
            if geometry.distance(center.geometry) > MATCH_RADIUS_M + 1e-9:
                continue
            seg_uid = _as_text(segment["seg_uid"])
            center_id = _as_text(center["center_id"])
            result = evaluate_pair(
                geometry,
                center.geometry,
                segment.get("road_name"),
                center.get("도로명"),
                segment_key=seg_uid,
                candidate_key=center_id,
            )
            relation = asdict(result)
            status = relation["status"]
            if status not in STATUS_LABELS:
                raise RuntimeError(f"알 수 없는 매칭 상태입니다: {status}")
            pair_geometry = gpd.GeoSeries(
                [geometry.union(center.geometry).buffer(VIEW_BUFFER_M)], crs=5186
            ).to_crs(4326)
            bounds = pair_geometry.total_bounds.tolist()
            row = {
                "pair_id": _pair_id(seg_uid, center_id),
                "seg_uid": seg_uid,
                "seg_label": _as_text(segment.get("seg_label")),
                "segment_road_name": _as_text(segment.get("road_name")),
                "current_verdict": _as_text(segment.get("verdict")),
                "verdict_unchanged": True,
                "segment_width_min_m": _as_number(segment.get("width_min_m")),
                "segment_width_max_m": _as_number(segment.get("width_max_m")),
                "segment_width_src": _as_text(segment.get("width_src")),
                "segment_width_verified": bool(segment.get("width_verified", False)),
                "segment_length_m": round(float(geometry.length), 2),
                "center_id": center_id,
                "center_road_name": _as_text(center.get("도로명")),
                "center_width_m": _as_number(center.get("도로폭")),
                "center_length_m": round(float(center.geometry.length), 2),
                "center_lanes": _as_number(center.get("차로수"), 0),
                "center_paving": _as_text(center.get("포장재질")),
                "center_oneway": _as_text(center.get("일방통행")),
                "short_center_warning": bool(center.geometry.length < 20.0),
                "distance_m": round(float(relation["distance_m"]), 2),
                "name_match": bool(relation["name_match"]),
                "heading_delta_deg": round(float(relation["heading_delta_deg"]), 1),
                "coverage_3m_pct": round(float(relation["coverage_3m_pct"]), 1),
                "longitudinal_overlap_pct": round(
                    float(relation["longitudinal_overlap_pct"]), 1
                ),
                "automatic_status": status,
                "automatic_label": STATUS_LABELS[status],
                "automatic_reason": _as_text(relation["reason"]),
                "needs_manual_review": status
                in {"manual_topology_review", "ambiguous"},
                "view_bounds": [round(float(value), 7) for value in bounds],
            }
            rows.append(row)
            used_segment_ids.add(seg_uid)
            used_center_ids.add(center_id)

    rows.sort(
        key=lambda row: (
            STATUS_ORDER[row["automatic_status"]],
            row["seg_uid"],
            row["center_id"],
        )
    )
    selected_segments = blocked.loc[
        blocked["seg_uid"].astype(str).isin(used_segment_ids)
    ].copy()
    selected_segments["seg_uid"] = selected_segments["seg_uid"].astype(str)
    segment_fields = [
        name
        for name in ("seg_uid", "seg_label", "road_name", "verdict", "geometry")
        if name in selected_segments.columns
    ]
    selected_centers = wide.loc[wide["center_id"].isin(used_center_ids)].copy()
    center_fields = [
        name
        for name in ("center_id", "도로명", "도로폭", "geometry")
        if name in selected_centers.columns
    ]
    counts = pd.Series(
        [row["automatic_status"] for row in rows], dtype="object"
    ).value_counts()
    summary = {
        "blocked_segments": int(len(blocked)),
        "wide_centers": int(len(wide)),
        **quality,
        "pair_count": len(rows),
        "segments_with_candidates": len(used_segment_ids),
        "manual_topology_review": int(counts.get("manual_topology_review", 0)),
        "ambiguous": int(counts.get("ambiguous", 0)),
        "auto_excluded_crossing": int(counts.get("auto_excluded_crossing", 0)),
        "auto_excluded_other_road": int(counts.get("auto_excluded_other_road", 0)),
        "warning": "후보 제외는 통행 가능 확정이 아니며 기존 verdict를 변경하지 않습니다.",
    }
    meta = {
        "generated_at": generated_at or datetime.now(UTC).isoformat(),
        "match_radius_m": MATCH_RADIUS_M,
        "minimum_center_width_m": MIN_CENTER_WIDTH_M,
        "storage_key": _storage_key(segments, centers, source_meta),
        **quality,
        **(source_meta or {}),
    }
    return {
        "items": rows,
        "segments": _feature_collection(selected_segments[segment_fields]),
        "centers": _feature_collection(selected_centers[center_fields]),
        "summary": summary,
        "meta": meta,
        "view": _view(),
    }


def _build_payload(segments_path: Path, centers_path: Path) -> dict[str, object]:
    for path in (segments_path, centers_path):
        if not path.is_file():
            raise SystemExit(f"입력 파일이 없습니다: {path}")
    source_meta = {
        "segments_path": str(segments_path.resolve()),
        "segments_sha256": _sha256(segments_path),
        "centers_path": str(centers_path.resolve()),
        "centers_sha256": _sha256(centers_path),
    }
    return _build_payload_from_frames(
        gpd.read_file(segments_path),
        gpd.read_file(centers_path),
        source_meta=source_meta,
    )


def _render_html(payload: dict[str, object]) -> str:
    html = TEMPLATE
    for marker, value in (
        ("__ITEMS__", payload["items"]),
        ("__SEGMENTS__", payload["segments"]),
        ("__CENTERS__", payload["centers"]),
        ("__SUMMARY__", payload["summary"]),
        ("__META__", payload["meta"]),
        ("__VIEW__", payload["view"]),
    ):
        html = html.replace(marker, _script_json(value))
    return html


def _write_outputs(payload: dict[str, object]) -> tuple[Path, Path]:
    output_path = WEBROOT / OUT
    report_path = WEBROOT / REPORT
    output_path.write_text(_render_html(payload), encoding="utf-8")
    report_path.write_text(
        json.dumps(
            {
                "meta": payload["meta"],
                "summary": payload["summary"],
                "items": payload["items"],
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return output_path, report_path


def main() -> int:
    args = _parse_args()
    payload = _build_payload(args.segments.resolve(), args.centers.resolve())
    output_path, report_path = _write_outputs(payload)
    summary = payload["summary"]
    print(
        f"→ {output_path.relative_to(ROOT)} · {summary['pair_count']}쌍 "
        f"({summary['segments_with_candidates']}개 blocked 구간)"
    )
    print(f"→ {report_path.relative_to(ROOT)}")
    print("  후보 관계만 기록했습니다. 기존 verdict는 변경하지 않았습니다.")
    print("  http://localhost:8000/width-alignment-review.html")
    return 0


TEMPLATE = r"""<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>폭 불일치 중심선 검수</title>
  <link href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" rel="stylesheet">
  <script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>
  <style>
    :root{color-scheme:dark;--bg:#07111f;--panel:#101c2d;--line:#2b3d56;--text:#f5f7fb;--muted:#9db0c8;--red:#fb7185;--violet:#c084fc;--cyan:#22d3ee;--amber:#fbbf24}
    *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,"Noto Sans KR",sans-serif}button,textarea{font:inherit}button{color:inherit}
    #app{height:100vh;display:grid;grid-template-columns:360px 1fr;grid-template-rows:1fr 150px}.side{grid-row:1/3;border-right:1px solid var(--line);background:#0b1625;display:flex;flex-direction:column;min-height:0}
    header{padding:16px 17px 12px;border-bottom:1px solid var(--line)}h1{font-size:19px;margin:0 0 4px}header p,.muted{margin:0;color:var(--muted);font-size:12px}.warning{margin:10px 12px;padding:10px 11px;border:1px solid #9a5d16;border-radius:9px;background:#2a1c0d;color:#fde3ad}.summary{padding:2px 13px 10px;color:#dce8f7;font-size:12px}.filters{display:flex;gap:5px;flex-wrap:wrap;padding:9px 12px;border-block:1px solid var(--line)}.filters button,.nav button,.action{border:1px solid var(--line);background:#15243a;border-radius:7px;padding:6px 8px;cursor:pointer}.filters button.on{border-color:var(--cyan);background:#12344a}.list{overflow:auto;min-height:0}.item{width:100%;text-align:left;border:0;border-bottom:1px solid #1c2b40;background:transparent;padding:10px 12px;cursor:pointer}.item.on{background:#172a42;box-shadow:inset 3px 0 var(--cyan)}.top{display:flex;align-items:center;gap:6px}.pair{font:700 11px ui-monospace,monospace;color:#a7c4e8}.road{font-weight:750;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tag{margin-left:auto;border-radius:999px;padding:2px 6px;font-size:10px;background:#334155}.tag.review{background:#14532d}.tag.ambiguous{background:#713f12}.tag.excluded{background:#334155;color:#cbd5e1}.meta{display:flex;gap:9px;color:var(--muted);font-size:11px;margin-top:4px}.map-wrap{position:relative;overflow:hidden;background:radial-gradient(circle at 50% 40%,#1a2b3d,#07101b)}#map{width:100%;height:100%}.grid{stroke:#21344a;stroke-width:1}.context-segment{fill:none;stroke:#7f1d1d;stroke-width:2;opacity:.36}.context-center{fill:none;stroke:#64748b;stroke-width:1.5;opacity:.35}.selected-segment{fill:none;stroke:var(--red);stroke-width:8;stroke-linecap:round;stroke-linejoin:round}.selected-center{fill:none;stroke:var(--violet);stroke-width:6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:12 7}.map-label{position:absolute;left:14px;top:14px;background:#08111ee8;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:12px}.sw{display:inline-block;width:24px;height:4px;border-radius:3px;margin-right:7px;vertical-align:middle}.sw.seg{background:var(--red)}.sw.center{background:var(--violet)}.card{position:absolute;right:14px;top:14px;width:min(370px,42%);background:#0b1625f2;border:1px solid var(--line);border-radius:11px;padding:13px;box-shadow:0 10px 30px #0008}.card h2{font-size:17px;margin:0}.status{display:inline-block;margin:8px 0;padding:4px 8px;border-radius:999px;background:#334155;font-weight:750}.facts{display:grid;grid-template-columns:1fr 1fr;gap:7px}.fact{padding:7px;background:#111f32;border-radius:7px}.fact small{display:block;color:var(--muted)}.fact b{font-size:13px}.reason{margin-top:8px;color:#c8d6e7}.short{color:#fbbf24}.judge{grid-column:2;padding:10px 13px;border-top:1px solid var(--line);background:#0b1625}.judge-head{display:flex;align-items:center;gap:9px;margin-bottom:7px}.nav{margin-left:auto;display:flex;gap:5px}.choices{display:flex;gap:6px;flex-wrap:wrap}.choice{border:1px solid var(--line);background:#15243a;border-radius:7px;padding:7px 10px;cursor:pointer}.choice.on{border-color:var(--cyan);box-shadow:inset 0 0 0 1px var(--cyan)}.note-row{display:flex;gap:7px;margin-top:7px}textarea{flex:1;resize:none;height:37px;border:1px solid var(--line);border-radius:7px;background:#07111f;color:var(--text);padding:7px}.action.primary{border-color:#0ea5e9;background:#075985}
    #tile-warning{display:none;position:absolute;left:14px;bottom:14px;background:#451a1a;color:#fecaca;border:1px solid #b91c1c;border-radius:7px;padding:6px 9px;z-index:3}
    @media(max-width:820px){#app{display:block;height:auto}.side{height:46vh;border-right:0}.map-wrap{height:48vh}.judge{position:sticky;bottom:0}.card{width:calc(100% - 28px);max-height:45%;overflow:auto;top:auto;bottom:12px}}
  </style>
</head>
<body><div id="app">
  <aside class="side"><header><h1>폭 불일치 중심선 검수</h1><p id="source"></p></header>
    <div class="warning"><b>읽기 전용 진단</b><br>후보 제외는 통행 가능 확정이 아닙니다. 이 화면은 기존 <code>verdict</code>를 변경하지 않습니다.</div>
    <div class="summary" id="summary"></div>
    <div class="filters"><button data-filter="review">수동 검토</button><button data-filter="ambiguous">애매</button><button data-filter="excluded">자동 제외</button><button data-filter="all">전체</button></div>
    <div class="list" id="list"></div>
  </aside>
  <main class="map-wrap"><div id="map"></div><div id="tile-warning">정사영상 타일을 읽지 못했습니다. <code>tools/serve.py</code>로 여세요.</div>
    <div class="map-label"><div><i class="sw seg"></i>현재 판정 구간 · 빨강 유지</div><div><i class="sw center"></i>폭 6m 이상 후보 중심선</div></div>
    <section class="card"><div class="muted" id="card-id"></div><h2 id="card-title"></h2><span class="status" id="status"></span><div class="facts" id="facts"></div><div class="reason" id="reason"></div></section>
  </main>
  <section class="judge"><div class="judge-head"><b>수동 판정 · 생산 데이터와 별도 저장</b><span class="muted" id="manual-count"></span><div class="nav"><button id="prev">← 이전</button><button id="next">다음 →</button></div></div>
    <div class="choices" id="choices"></div><div class="note-row"><textarea id="note" placeholder="같은 물리적 도로인지, 연결·현장 확인 근거를 적으세요"></textarea><button class="action primary" id="export">CSV 내려받기</button><button class="action" id="clear">이 항목 지우기</button></div>
  </section>
</div><script>
const ITEMS=__ITEMS__,SEGMENTS=__SEGMENTS__,CENTERS=__CENTERS__,SUMMARY=__SUMMARY__,META=__META__,VIEW=__VIEW__;
const DECISIONS={A:{label:"같은 길·중심선 보정",short:"생산 반영 전 별도 승인 필요"},B:{label:"별도 통행로·신규 구간",short:"기존 빨간 길은 유지"},C:{label:"다른 길·교차선",short:"이 후보 쌍만 제외"},E:{label:"판단 보류",short:"현장·위상 추가 확인"}};
const firstReview=ITEMS.find(x=>x.automatic_status==="manual_topology_review"),firstAmbiguous=ITEMS.find(x=>x.automatic_status==="ambiguous"),initial=firstReview||firstAmbiguous||ITEMS[0];
let answers=readAnswers(),selected=initial?.pair_id||null,filter=firstReview?"review":firstAmbiguous?"ambiguous":"excluded",mapReady=false,tileErrors=0;
function readAnswers(){try{return JSON.parse(localStorage.getItem(META.storage_key)||"{}")||{}}catch{return {}}}
function saveAnswers(){localStorage.setItem(META.storage_key,JSON.stringify(answers))}
function answer(id){return answers[id]||{decision:"",note:""}}
function esc(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c])}
function cls(status){return status.startsWith("auto_excluded")?"excluded":status==="ambiguous"?"ambiguous":"review"}
function visible(){if(filter==="all")return ITEMS;if(filter==="excluded")return ITEMS.filter(x=>x.automatic_status.startsWith("auto_excluded"));return ITEMS.filter(x=>x.automatic_status===(filter==="review"?"manual_topology_review":"ambiguous"))}
function current(){return ITEMS.find(x=>x.pair_id===selected)||ITEMS[0]}
function renderList(){const rows=visible();document.getElementById("list").innerHTML=rows.map(x=>{const a=answer(x.pair_id);return `<button class="item ${x.pair_id===selected?"on":""}" data-id="${x.pair_id}"><div class="top"><span class="pair">${x.pair_id}</span><span class="road">${esc(x.seg_label||x.segment_road_name)}</span><span class="tag ${cls(x.automatic_status)}">${esc(x.automatic_label)}</span></div><div class="meta"><span>거리 ${x.distance_m}m</span><span>방향차 ${x.heading_delta_deg}°</span><span>3m 겹침 ${x.coverage_3m_pct}%</span>${a.decision?`<span>수동 ${a.decision}</span>`:""}</div></button>`}).join("")||`<div class="muted" style="padding:20px">해당 후보가 없습니다.</div>`;document.querySelectorAll(".item").forEach(n=>n.onclick=()=>select(n.dataset.id))}
function renderMap(){const x=current();if(!x||!mapReady)return;map.setFilter("selected-segment",["==",["get","seg_uid"],x.seg_uid]);map.setFilter("selected-center",["==",["get","center_id"],x.center_id]);const b=x.view_bounds;map.fitBounds([[b[0],b[1]],[b[2],b[3]]],{padding:{top:75,right:70,bottom:70,left:70},maxZoom:20.5,duration:350})}
function renderCard(){const x=current();if(!x)return;const a=answer(x.pair_id);document.getElementById("card-id").textContent=`${x.pair_id} · ${x.seg_uid}`;document.getElementById("card-title").textContent=`${x.segment_road_name||"도로명 없음"} ↔ ${x.center_road_name||"도로명 없음"}`;document.getElementById("status").textContent=x.automatic_label;document.getElementById("facts").innerHTML=`<div class="fact"><small>현재 산출 폭 / 판정</small><b>${x.segment_width_min_m??"?"}~${x.segment_width_max_m??"?"}m · ${x.current_verdict} 유지</b></div><div class="fact"><small>후보 대장 폭 / 길이</small><b>${x.center_width_m}m · ${x.center_length_m}m</b></div><div class="fact"><small>도로명 / 방향</small><b>${x.name_match?"일치":"불일치"} · ${x.heading_delta_deg}°</b></div><div class="fact"><small>3m 겹침 / 종방향</small><b>${x.coverage_3m_pct}% · ${x.longitudinal_overlap_pct}%</b></div>`;document.getElementById("reason").innerHTML=`자동 근거 <code>${esc(x.automatic_reason)}</code>${x.short_center_warning?`<div class="short">짧은 중심선 조각입니다. 본선 폭 속성이 붙었을 수 있습니다.</div>`:""}<div class="muted">후보 관계 판정일 뿐, 통행 가능 여부를 확정하지 않습니다.</div>`;document.getElementById("note").value=a.note||"";document.querySelectorAll(".choice").forEach(n=>n.classList.toggle("on",n.dataset.code===a.decision))}
function renderCount(){document.getElementById("manual-count").textContent=`수동 기록 ${ITEMS.filter(x=>answer(x.pair_id).decision).length}/${ITEMS.length}`}
function select(id){if(!ITEMS.some(x=>x.pair_id===id))return;selected=id;renderList();renderCard();renderMap()}
function move(step){const rows=visible();if(!rows.length)return;let i=rows.findIndex(x=>x.pair_id===selected);i=(i+step+rows.length)%rows.length;select(rows[i].pair_id)}
function decide(code){if(!selected||!DECISIONS[code])return;const old=answer(selected);answers[selected]={decision:code,note:old.note||"",updated_at:new Date().toISOString()};saveAnswers();renderCount();renderList();renderCard()}
function csv(v){const s=String(v??"");return /[",\n]/.test(s)?`"${s.replaceAll('"','""')}"`:s}
function exportCsv(){const fields=["pair_id","seg_uid","seg_label","segment_road_name","current_verdict","verdict_unchanged","segment_width_min_m","segment_width_max_m","segment_width_src","segment_width_verified","center_id","center_road_name","center_width_m","center_length_m","center_lanes","center_paving","distance_m","name_match","heading_delta_deg","coverage_3m_pct","longitudinal_overlap_pct","automatic_status","automatic_reason","short_center_warning"];const head=[...fields,"manual_judgement_code","manual_judgement","memo","updated_at"],rows=ITEMS.map(x=>{const a=answer(x.pair_id);return [...fields.map(k=>x[k]),a.decision,DECISIONS[a.decision]?.label||"",a.note||"",a.updated_at||""]});const body="\ufeff"+[head,...rows].map(r=>r.map(csv).join(",")).join("\r\n"),url=URL.createObjectURL(new Blob([body],{type:"text/csv;charset=utf-8"})),a=document.createElement("a");a.href=url;a.download="폭불일치_중심선_검수.csv";a.click();setTimeout(()=>URL.revokeObjectURL(url),0)}
document.getElementById("source").textContent=`blocked ${SUMMARY.blocked_segments}개 · 폭 6m 이상 중심선 ${SUMMARY.wide_centers}개 · 12m 이내 ${SUMMARY.pair_count}쌍`;
document.getElementById("summary").textContent=`수동 검토 ${SUMMARY.manual_topology_review} · 애매 ${SUMMARY.ambiguous} · 교차 자동 제외 ${SUMMARY.auto_excluded_crossing} · 다른 도로 자동 제외 ${SUMMARY.auto_excluded_other_road}`;
document.querySelectorAll(".filters button").forEach(n=>n.classList.toggle("on",n.dataset.filter===filter));
document.getElementById("choices").innerHTML=Object.entries(DECISIONS).map(([k,v])=>`<button class="choice" data-code="${k}"><b>${k} ${v.label}</b><br><span class="muted">${v.short}</span></button>`).join("");document.querySelectorAll(".choice").forEach(n=>n.onclick=()=>decide(n.dataset.code));document.querySelectorAll(".filters button").forEach(n=>n.onclick=()=>{filter=n.dataset.filter;document.querySelectorAll(".filters button").forEach(b=>b.classList.toggle("on",b===n));const rows=visible();if(rows.length&&!rows.some(x=>x.pair_id===selected))selected=rows[0].pair_id;renderList();renderCard();renderMap()});document.getElementById("prev").onclick=()=>move(-1);document.getElementById("next").onclick=()=>move(1);document.getElementById("note").oninput=e=>{if(!selected)return;const old=answer(selected);answers[selected]={decision:old.decision||"",note:e.target.value,updated_at:new Date().toISOString()};saveAnswers();renderList()};document.getElementById("clear").onclick=()=>{if(!selected)return;delete answers[selected];saveAnswers();renderCount();renderList();renderCard()};document.getElementById("export").onclick=exportCsv;window.onkeydown=e=>{if(["TEXTAREA","INPUT"].includes(document.activeElement?.tagName))return;if(DECISIONS[e.key.toUpperCase()])decide(e.key.toUpperCase());else if(e.key==="ArrowRight")move(1);else if(e.key==="ArrowLeft")move(-1)};
const map=new maplibregl.Map({container:"map",center:VIEW.center,zoom:17,minZoom:VIEW.minZoom||13.6,maxZoom:21,maxBounds:VIEW.maxBounds,style:{version:8,sources:{ortho:{type:"raster",tiles:["data/ortho/{z}/{x}/{y}.jpg"],tileSize:256,minzoom:VIEW.orthoZoom[0],maxzoom:VIEW.orthoZoom[1],bounds:VIEW.orthoBounds},segments:{type:"geojson",data:SEGMENTS},centers:{type:"geojson",data:CENTERS}},layers:[{id:"background",type:"background",paint:{"background-color":"#182536"}},{id:"ortho",type:"raster",source:"ortho",paint:{"raster-opacity":1,"raster-contrast":.08}},{id:"all-centers",type:"line",source:"centers",paint:{"line-color":"#94a3b8","line-width":2,"line-opacity":.55}},{id:"all-segments",type:"line",source:"segments",paint:{"line-color":"#991b1b","line-width":3,"line-opacity":.55}},{id:"selected-segment",type:"line",source:"segments",filter:["==",["get","seg_uid"],""],paint:{"line-color":"#fb7185","line-width":8,"line-opacity":1}},{id:"selected-center",type:"line",source:"centers",filter:["==",["get","center_id"],""],paint:{"line-color":"#c084fc","line-width":7,"line-opacity":1,"line-dasharray":[2,1]}}]}});map.addControl(new maplibregl.NavigationControl({showCompass:false}),"bottom-right");map.on("load",()=>{mapReady=true;renderMap()});map.on("error",event=>{if(event?.error?.message?.includes("tile")){tileErrors++;if(tileErrors>2)document.getElementById("tile-warning").style.display="block"}});
renderCount();renderList();renderCard();
</script></body></html>"""


if __name__ == "__main__":
    raise SystemExit(main())
