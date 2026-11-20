#!/usr/bin/env python3
"""Read-only cross-section review on existing segment geometries.

Reuses the production WidthEngine and classification/route functions.  This is
a fixed-geometry preview: it does not run pipeline noding, merging, inheritance,
continuous-run designation, terrain or publication.  Nominal width selects review
candidates only; it never supplies a replacement width.

    .venv/Scripts/python.exe tools/width_surface_review.py --output-dir <new-dir>
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import subprocess
import sys
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

import geopandas as gpd
import pandas as pd
import shapely
from shapely.geometry import LineString, Point
from shapely.ops import unary_union

from firelane.paths import DATA, PROCESSED, ROOT, WEB
from firelane.seg import graph as seg_graph
from firelane.seg.cctv import TEAM_CCTV_SITES, CctvAssessor, team_cctv_points
from firelane.seg.centerline_addition import apply_approved_centerline_additions
from firelane.seg.centerline_correction import apply_approved_centerline_corrections
from firelane.seg.geom import _seal
from firelane.seg.params import EMD_CD, MIX_SRC, OLD_SNAP, WMAX_CAP
from firelane.seg.scope import judgment_scope
from firelane.seg.width import WidthEngine
from firelane.segments import _write_route, classify_width_result, endpoint_snap, load

INPUT_KEYS = (
    "segments", "boundary_emd", "road_link", "ngii1k_center", "ngii1k",
    "ngii_road", "road_rw", "building", "ngii1k_walk", "ngii1k_xsec",
    "corridor", "cctv",
)
OUTPUT_NAMES = (
    "summary.json", "segments.csv", "candidates.csv", "candidates.geojson",
    "sample_traces.json", "preview_segments.geojson", "route_before.csv",
    "route_after.csv", "route_changes.csv",
)
LIMITATIONS = (
    "기존 구간 기하를 고정한 검토용 미리보기이며 생산 파이프라인 재산출이 아닙니다.",
    "노딩·병합·상속·연속구간 지정·고도·웹 발행은 실행하지 않습니다.",
    "명목폭은 후보 선택에만 사용하며 실측 정답이나 대체 폭으로 사용하지 않습니다.",
    "기존 계산의 폭·소스·표본 수 또는 판정·CCTV 상태가 저장값과 다른 구간은 미리보기에도 자동 반영하지 않습니다.",
    "보도 교차는 진단 지표입니다. 전역 보도 제외나 중심선 교체는 적용하지 않습니다.",
    "unknown은 현행 차량 비용 함수에서 자동 통행 차단을 의미하지 않습니다.",
)


def _clean(value):
    if isinstance(value, dict):
        return {str(k): _clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clean(v) for v in value]
    if value is None or pd.isna(value):
        return None
    return value.item() if hasattr(value, "item") else value


def _number(value):
    value = _clean(value)
    return None if value is None else float(value)


def _same(a, b, tolerance=1e-6):
    a, b = _clean(a), _clean(b)
    if a is None or b is None:
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return math.isclose(a, b, abs_tol=tolerance, rel_tol=0)
    return a == b


def source_hashes(paths):
    result = {}
    for path in sorted(set(Path(p).resolve() for p in paths)):
        with path.open("rb") as stream:
            result[str(path)] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def prepare_output_dir(path, *, inputs=(), protected_roots=None):
    """Resolve aliases before rejecting production locations and overwrites."""
    path = Path(path).resolve()
    if protected_roots is None:
        protected_roots = [ROOT / "data", WEB.parent, ROOT / "outputs"]
        if DATA is not None:
            protected_roots.append(DATA)
    for protected in protected_roots:
        protected = Path(protected).resolve()
        if path == protected or protected in path.parents:
            raise ValueError(f"생산·원천 데이터 안에는 검토 결과를 쓸 수 없습니다: {path}")
    resolved_inputs = {Path(p).resolve() for p in inputs}
    for name in OUTPUT_NAMES:
        target = path / name
        if target.resolve() in resolved_inputs or target.exists():
            raise ValueError(f"기존 파일을 덮어쓰지 않습니다: {target}")
    if path.exists() and not path.is_dir():
        raise ValueError(f"출력 경로가 디렉터리가 아닙니다: {path}")
    path.mkdir(parents=True, exist_ok=True)
    return path


def _source_paths():
    return ([PROCESSED / f"{key}_5186.gpkg" for key in INPUT_KEYS]
            + [PROCESSED / "fire_station.geojson", ROOT / "sources.yaml", Path(__file__).resolve(),
               # 팀 추가 CCTV도 생산 판정과 같은 25m 입력이다(DECISIONS §454).
               TEAM_CCTV_SITES]
            + [ROOT / "src/firelane" / name for name in
               ("segments.py", "seg/width.py", "seg/params.py", "seg/geom.py",
                "seg/graph.py", "seg/scope.py", "seg/cctv.py", "seg/vehicle.py",
                "seg/centerline_correction.py", "seg/centerline_addition.py")])


def load_review_context():
    """Production source assembly, without access_corridor or any writer."""
    if OLD_SNAP or MIX_SRC:
        raise ValueError("OLD_SNAP/MIX_SRC 실험 환경을 해제한 뒤 정본 계산과 비교하세요")
    frames = {key: load(key) for key in INPUT_KEYS}
    boundary = frames["boundary_emd"]
    poly = shapely.make_valid(boundary.loc[boundary.EMD_CD == EMD_CD, "geometry"].iloc[0])
    road, _ = apply_approved_centerline_corrections(frames["road_link"], frames["ngii1k_center"])
    road, _ = apply_approved_centerline_additions(
        road, frames["ngii1k_center"], frames["building"],
        non_vehicle=frames["ngii1k_walk"],
    )
    graph, _ = seg_graph.build_graph(road, poly, endpoint_snap)
    xn = unary_union([Point(p) for p, degree in graph.degree() if degree >= 3])
    stations = gpd.read_file(PROCESSED / "fire_station.geojson").to_crs(5186)
    keep = judgment_scope(poly, frames["corridor"].geometry, stations.geometry)
    clip = keep.buffer(20)
    masks = [_seal(frames[key].loc[frames[key].intersects(clip), "geometry"])
             for key in ("ngii1k", "ngii_road", "road_rw")]
    buildings = frames["building"]
    bld = unary_union([shapely.make_valid(g) for g in
                       buildings.loc[buildings.intersects(keep.buffer(WMAX_CAP)), "geometry"]])
    xsec = unary_union(frames["ngii1k_xsec"].geometry.buffer(0))
    sidewalks = unary_union(frames["ngii1k_walk"].geometry.buffer(0))
    args = (*masks, bld, xn, xsec)
    before = WidthEngine(*args, excluded_surface=None, reject_crossing_spans=False)
    after = WidthEngine(*args, excluded_surface=None, reject_crossing_spans=True,
                        supplemental_sidewalks=sidewalks)
    # 생산 segments와 같은 카메라 목록(공공 대장 + 팀 추가 지점, DECISIONS §454)으로 저장값과 대조한다.
    assessor = CctvAssessor(unary_union([*frames["cctv"].geometry, *team_cctv_points(crs=frames["cctv"].crs)]))
    return frames["segments"], before, after, assessor, sidewalks


def result_fields(result):
    wmin, wmax, fallback, source, disagreement, reason, coverage = result
    cov, attempts, _, accepted = coverage
    return {
        "width_min_m": wmin, "width_max_m": wmax, "midpoint_fallback": fallback,
        "width_src": source, "width_disagree_m": disagreement,
        "width_fail": reason, "n_sample": accepted, "n_try": attempts,
        "cov_ngii1k": cov["ngii1k"], "cov_ngii": cov["ngii"],
        "cov_silpok": cov["silpok"], "width_cov": cov.get(source),
    }


def _signature(result):
    fields = result_fields(result)
    return {key: fields[key] for key in
            ("width_min_m", "width_max_m", "width_src", "n_sample")}


def _different_fields(a, b):
    return [key for key in a if not _same(a[key], b[key])]


def _sample_traces(geometry, before, after, result, sidewalks):
    samples = []
    for sample in result[6][2]:
        old_trace, new_trace = {}, {}
        position = sample["s_exact"]
        before.measure(geometry, position, trace=old_trace)
        after.measure(geometry, position, trace=new_trace)
        span = old_trace.get("span")
        accepted = sample["drop"] is None and sample["w"] is not None
        sidewalk_m = (LineString(span).intersection(sidewalks).length
                      if span and sidewalks is not None else 0.0)
        samples.append({"s_m": sample["s"], "s_exact_m": position,
                        "baseline_drop": sample["drop"],
                        "baseline_accepted": accepted,
                        "sidewalk_overlap_m": round(sidewalk_m, 6),
                        "before": old_trace, "after": new_trace})
    return samples


def review_segments(segments, before, after, assessor, *, sidewalks=None,
                    candidate_ratio=2.0, progress=None):
    """Measure with both production modes; only compatible rows enter preview."""
    if not math.isfinite(candidate_ratio) or candidate_ratio <= 1:
        raise ValueError("후보 배율은 1보다 큰 유한수여야 합니다")
    if segments.crs is None or segments.crs.to_epsg() != 5186:
        raise ValueError("미터 좌표계 EPSG:5186 구간이 필요합니다")
    if not segments.seg_uid.is_unique:
        raise ValueError("중복 seg_uid로는 전후 비교할 수 없습니다")
    if (~segments.geom_type.eq("LineString") | segments.geometry.is_empty).any():
        raise ValueError("비어 있지 않은 LineString 구간이 필요합니다")
    preview = segments.copy(deep=True)
    rows, traces = [], []
    for count, (index, row) in enumerate(segments.iterrows(), 1):
        old_result, new_result = before.widths(row.geometry), after.widths(row.geometry)
        old_sig = _signature(old_result)
        published_sig = {key: row[key] for key in old_sig}
        mismatches = _different_fields(old_sig, published_sig)
        # Preserve baseline compatibility checks, but refresh every measured field.
        new_fields = result_fields(new_result)
        changes = _different_fields(result_fields(old_result), new_fields)
        nominal, published_width = _number(row.get("road_bt_m")), _number(row.width_min_m)
        old_classified = classify_width_result(row.geometry, old_result, row.get("road_name"),
                                               nominal, assessor)
        if old_classified["verdict"] == "fragment":
            old_classified.update(verdict="unknown", unknown_reason="width")
        classification_mismatches = _different_fields(
            old_classified, {key: row.get(key) for key in old_classified})
        candidate = (nominal is not None and nominal > 0 and published_width is not None
                     and published_width >= candidate_ratio * nominal)
        dropped = Counter(sample["drop"] for sample in new_result[6][2] if sample["drop"])
        classified = classify_width_result(row.geometry, new_result, row.get("road_name"),
                                           nominal, assessor)
        if classified["verdict"] == "fragment":
            classified.update(verdict="unknown", unknown_reason="width")
        classification_changes = _different_fields(old_classified, classified)
        baseline_matches = not mismatches and not classification_mismatches
        applied = bool(changes or classification_changes) and baseline_matches
        if applied:
            for key, value in {**new_fields, **classified, "width_verified": False,
                               "inherited": False}.items():
                if key in preview.columns:
                    preview.at[index, key] = value
        detail = {
            "seg_uid": row.seg_uid, "seg_id": row.seg_id, "road_name": row.get("road_name"),
            "road_bt_m": nominal, "candidate": candidate,
            "published_width_min_m": published_width,
            "published_width_max_m": _number(row.width_max_m),
            "before_width_min_m": old_result[0], "before_width_max_m": old_result[1],
            "after_width_min_m": new_result[0], "after_width_max_m": new_result[1],
            "before_width_src": old_result[3], "after_width_src": new_result[3],
            "before_n_sample": old_result[6][3], "after_n_sample": new_result[6][3],
            "after_failure": new_result[5], "baseline_matches_published": baseline_matches,
            "baseline_width_matches_published": not mismatches,
            "baseline_classification_matches_published": not classification_mismatches,
            "baseline_mismatch_fields": ",".join(mismatches),
            "baseline_classification_mismatch_fields": ",".join(classification_mismatches),
            "measurement_changed_fields": ",".join(changes),
            "classification_changed_fields": ",".join(classification_changes), "preview_applied": applied,
            "before_verdict": row.verdict, "preview_verdict": preview.at[index, "verdict"],
            "preview_unknown_reason": preview.at[index, "unknown_reason"],
            "cross_section_rejected_samples": dropped.get("cross_section_intersection", 0),
            "sidewalk_overlap_samples": None,
            "geometry_sha256": hashlib.sha256(row.geometry.wkb).hexdigest(),
        }
        if candidate:
            samples = _sample_traces(row.geometry, before, after, old_result, sidewalks)
            detail["sidewalk_overlap_samples"] = sum(
                s["baseline_accepted"] and s["sidewalk_overlap_m"] > 0 for s in samples)
            traces.append({"seg_uid": row.seg_uid, "samples": samples})
        rows.append(_clean(detail))
        if progress and (count % 100 == 0 or count == len(segments)):
            progress(count, len(segments))
    if not preview.geometry.equals(segments.geometry) or not preview.seg_uid.equals(segments.seg_uid):
        raise RuntimeError("검토 중 구간 기하 또는 UID가 변했습니다")
    return preview, rows, _clean(traces)


def compare_routes(before_path, after_path):
    before = pd.read_csv(before_path, encoding="utf-8-sig").set_index("seg_uid")
    after = pd.read_csv(after_path, encoding="utf-8-sig").set_index("seg_uid")
    if set(before.index) != set(after.index):
        raise ValueError("전후 차량 경로의 seg_uid 집합이 다릅니다")
    changes = []
    keys = ("route_vehicle", "cost", "passable", "reachable")
    for uid in before.index:
        a, b = before.loc[uid], after.loc[uid]
        changed = [key for key in keys if not _same(a[key], b[key])]
        if changed:
            changes.append(_clean({"seg_uid": uid, "changed_fields": ",".join(changed),
                                   **{f"before_{k}": a[k] for k in keys},
                                   **{f"after_{k}": b[k] for k in keys}}))
    def counts(frame):
        return {"segments": len(frame), "passable": int(frame.passable.sum()),
                "reachable": int(frame.reachable.sum()),
                "used": int((frame.route_vehicle > 0).sum())}
    return {"before": counts(before), "after": counts(after), "changed": len(changes)}, changes


def _write_json(path, data):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(_clean(data), stream, ensure_ascii=False, indent=2, allow_nan=False)


def _write_csv(path, rows, *, empty_fields=()):
    with path.open("x", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]) if rows else list(empty_fields))
        writer.writeheader()
        writer.writerows(rows)


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True,
                        help="원천·생산 데이터 밖의 검토 결과 디렉터리. 기존 파일 덮어쓰기 금지")
    parser.add_argument("--candidate-ratio", type=float, default=2.0,
                        help="명목폭 대비 과대 후보 배율(기본 2). 계산·판정에는 사용하지 않음")
    args = parser.parse_args(argv)
    if not math.isfinite(args.candidate_ratio) or args.candidate_ratio <= 1:
        parser.error("--candidate-ratio는 1보다 큰 유한수여야 합니다")
    paths = _source_paths()
    output = prepare_output_dir(args.output_dir, inputs=paths)
    before_sha = source_hashes(paths)
    summary = {"schema": "firelane.width-surface-review.v1", "status": "running",
               "created_at": datetime.now(UTC).isoformat(), "limitations": LIMITATIONS,
               "baseline_match_definition": {
                   "baseline_matches_published": "폭 관련 필드와 판정·CCTV 필드가 모두 저장값과 일치",
                   "width_fields": ["width_min_m", "width_max_m", "width_src", "n_sample"],
                   "classification_fields": ["verdict", "unknown_reason", "cctv_dist_m", "cv_feasible"],
                   "preview_application": "측정 또는 판정 변경이 있고 위 두 종류 기준이 모두 일치할 때만 반영",
               },
               "candidate_ratio": args.candidate_ratio, "source_sha256_before": before_sha,
               "git_sha": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT,
                                                  text=True).strip()}
    try:
        segments, before, after, assessor, sidewalks = load_review_context()
        preview, rows, traces = review_segments(
            segments, before, after, assessor, sidewalks=sidewalks,
            candidate_ratio=args.candidate_ratio,
            progress=lambda done, total: print(f"폭 재검토 {done}/{total}", flush=True))
        candidates = [row for row in rows if row["candidate"]]
        _write_route(segments, out_path=output / "route_before.csv")
        _write_route(preview, out_path=output / "route_after.csv")
        route_summary, route_changes = compare_routes(output / "route_before.csv",
                                                     output / "route_after.csv")
        _write_csv(output / "segments.csv", rows)
        _write_csv(output / "candidates.csv", candidates, empty_fields=list(rows[0]) if rows else ())
        _write_csv(output / "route_changes.csv", route_changes, empty_fields=("seg_uid",))
        _write_json(output / "sample_traces.json", {"crs": "EPSG:5186", "segments": traces})
        candidate_frame = segments.loc[segments.seg_uid.isin([r["seg_uid"] for r in candidates])]
        fc = json.loads(candidate_frame.to_json(drop_id=True))
        metrics = {r["seg_uid"]: r for r in candidates}
        for feature in fc["features"]:
            feature["properties"] = metrics[feature["properties"]["seg_uid"]]
        _write_json(output / "candidates.geojson", fc)
        # Continuous-run designation is intentionally omitted, not carried over as
        # if recomputed.  Geometry, identifiers and existing route_usage are kept.
        exported = preview.drop(columns=["run_length_m", "nfa_designated"], errors="ignore")
        _write_json(output / "preview_segments.geojson", json.loads(exported.to_json(drop_id=True)))
        summary.update(
            status="complete", segment_count=len(rows), candidate_count=len(candidates),
            measurement_changed=sum(bool(r["measurement_changed_fields"]) for r in rows),
            classification_changed=sum(bool(r["classification_changed_fields"]) for r in rows),
            preview_applied=sum(r["preview_applied"] for r in rows),
            baseline_mismatches=[r["seg_uid"] for r in rows if not r["baseline_matches_published"]],
            baseline_width_mismatches=[r["seg_uid"] for r in rows
                                       if not r["baseline_width_matches_published"]],
            baseline_classification_mismatches=[r["seg_uid"] for r in rows
                                                if r["baseline_classification_mismatch_fields"]],
            before_verdicts=segments.verdict.value_counts().to_dict(),
            after_verdicts=preview.verdict.value_counts().to_dict(), route=route_summary,
            preview_omitted_fields=["run_length_m", "nfa_designated"],
            geometry_unchanged=True, uid_unchanged=True,
        )
    except Exception as exc:
        summary.update(status="failed", error=f"{type(exc).__name__}: {exc}")
        raise
    finally:
        after_sha = source_hashes(paths)
        summary["source_sha256_after"] = after_sha
        summary["sources_unchanged"] = before_sha == after_sha
        if before_sha != after_sha:
            summary["status"] = "failed"
            summary["error"] = "검토 실행 중 입력 파일이 변경됐습니다. 결과를 사용하지 마세요."
        _write_json(output / "summary.json", summary)
        if before_sha != after_sha:
            raise RuntimeError(summary["error"])
    print(f"검토 결과: {output} · 후보 {summary['candidate_count']}개 · 생산 데이터 변경 없음")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
