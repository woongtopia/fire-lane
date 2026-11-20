"""승인된 고립 골목 CCTV 검토만 기존 산출물에 반영한다.

    python -m firelane.cctv_review --check
    python -m firelane.cctv_review

기존 웹 지문·최신 산출 계보·golden 판정·GPKG/GeoJSON을 먼저 대조한다.
원천 데이터 재계산이나 기존 ingest 계보 오류 해소를 대신하지 않는다.
검토 구간이 다른 주황 구간과 이어지면 전체 segments 단계가 필요하므로 멈춘다.
"""
from __future__ import annotations

import argparse
import copy
import json
import shutil
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import geopandas as gpd
import pandas as pd
from shapely.geometry import Point
from shapely.ops import unary_union

from firelane import lineage, webmanifest
from firelane.paths import GOLDEN, PROCESSED, ROOT, WEB
from firelane.pipeline import STEPS, Step, expand
from firelane.publish_web import (
    publish_segment_schema,
    publish_vehicle_routes,
    refresh_web_build,
)
from firelane.seg import report
from firelane.seg.cctv import SIDE_ROAD_REASON, TEAM_CCTV_SITES, CctvAssessor, team_cctv_points
from firelane.seg.params import NODE_TOL
from firelane.segments import _write_route

REVIEW_FIELDS = ("verdict", "cv_feasible", "unknown_reason", "run_length_m", "nfa_designated")


def apply_approved_reviews(frame, cameras):
    """기하·폭·표고를 보존하고 검토한 고립 구간의 판정만 바꾼다."""
    if frame.crs is None or frame.crs.to_epsg() != 5186:
        raise ValueError("CCTV 검토 구간 CRS는 EPSG:5186이어야 합니다")
    result = frame.copy(deep=True)
    assessor = CctvAssessor(cameras)
    changed = []
    reviewed = []
    for idx, row in frame.iterrows():
        assessment = assessor.assess(row.geometry, row.road_name)
        if assessment.distance_m != row.cctv_dist_m:
            raise ValueError("CCTV 거리 입력이 기존 산출물과 다릅니다. 전체 재계산이 필요합니다")
        if assessment.exclusion_reason is None:
            if assessment.feasible != bool(row.cv_feasible):
                raise ValueError("승인 범위 밖의 CCTV 판정이 달라졌습니다")
            continue
        reviewed.append(row.seg_uid)
        already = row.verdict == "unknown" and row.unknown_reason == SIDE_ROAD_REASON
        if already:
            if row.cv_feasible or pd.notna(row.run_length_m) or row.nfa_designated:
                raise ValueError("기존 CCTV 검토 결과의 파생 필드가 일치하지 않습니다")
            continue
        if row.verdict != "needs_cv" or not row.cv_feasible or pd.notna(row.unknown_reason):
            raise ValueError("승인 검토 당시의 판정과 다릅니다. 제외 범위를 다시 확인해야 합니다")
        if row.run_length_m != row.length_m or row.nfa_designated:
            raise ValueError("검토 구간이 고립된 짧은 주황 구간이 아닙니다. 전체 재계산이 필요합니다")
        ends = [Point(row.geometry.coords[0]), Point(row.geometry.coords[-1])]
        for other_idx, other in frame[frame.verdict == "needs_cv"].iterrows():
            if other_idx == idx:
                continue
            other_ends = [Point(other.geometry.coords[0]), Point(other.geometry.coords[-1])]
            if any(a.distance(b) <= NODE_TOL for a in ends for b in other_ends):
                raise ValueError("검토 구간이 다른 주황 구간과 연결됩니다. 전체 재계산이 필요합니다")
        result.loc[idx, list(REVIEW_FIELDS)] = ["unknown", False, SIDE_ROAD_REASON, None, False]
        changed.append(row.seg_uid)
    assessor.validate_approved_matches()
    return result, tuple(changed), tuple(reviewed)


def patch_collection(collection, frame, changed):
    """기존 좌표와 나머지 속성을 직렬화 오차 없이 그대로 보존한다."""
    result = copy.deepcopy(collection)
    rows = frame.set_index("seg_uid")
    seen = set()
    for feature in result["features"]:
        props = feature["properties"]
        uid = props["seg_uid"]
        if uid not in changed:
            continue
        if uid in seen:
            raise ValueError("발행 구간 키가 중복되었습니다")
        seen.add(uid)
        for field in REVIEW_FIELDS:
            value = rows.at[uid, field]
            props[field] = None if pd.isna(value) else value.item() if hasattr(value, "item") else value
    if seen != set(changed):
        raise ValueError("기존 산출물에 승인 검토 구간이 없습니다")
    return result


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _require_latest_output(path, records):
    key = path.relative_to(ROOT).as_posix()
    candidates = [record for record in records.values() if key in record.get("outputs", {})]
    if not candidates:
        raise ValueError(f"검토 입력의 기존 산출 계보가 없습니다: {path.name}")
    latest = max(candidates, key=lambda item: datetime.fromisoformat(item["at"]))
    if lineage.fingerprint(path) != latest["outputs"][key]:
        raise ValueError(f"검토 입력이 마지막 산출 계보와 다릅니다: {path.name}")


def _require_same_frames(metric, display, *, key=None):
    other = display.to_crs(metric.crs)
    left = metric.sort_values(key).reset_index(drop=True) if key else metric.reset_index(drop=True)
    right = other.sort_values(key).reset_index(drop=True) if key else other.reset_index(drop=True)
    pd.testing.assert_frame_equal(left.drop(columns="geometry"), right.drop(columns="geometry"),
                                  check_dtype=False, check_exact=False, atol=1e-9, rtol=0)
    # CRS 왕복의 부동소수 오차만 허용한다. 승인 지문 자체는 원래 metric 기하로 확인한다.
    if not all(a.equals_exact(b, 1e-7) for a, b in zip(left.geometry, right.geometry, strict=True)):
        raise ValueError("GPKG와 GeoJSON 구간 기하가 다릅니다")


def validate_snapshot():
    if webmanifest.check():
        raise ValueError("기존 웹 지문이 일치하지 않습니다")
    records = lineage.load(PROCESSED)
    # 스키마는 위 웹 manifest의 source 지문으로 확인한다. 기하·카메라는
    # 추가로 마지막 terrain/검토 단계가 쓴 원본 지문과 같아야 한다.
    for name in ("segments.geojson", "cctv.geojson"):
        _require_latest_output(PROCESSED / name, records)
    frame = gpd.read_file(PROCESSED / "segments_5186.gpkg")
    _require_same_frames(frame, gpd.read_file(PROCESSED / "segments.geojson"), key="seg_uid")
    cameras = gpd.read_file(PROCESSED / "cctv_5186.gpkg")
    # 후보 계산에 사용하는 위치를 대조한다. 설치일의 드라이버별 날짜 타입은 쓰지 않는다.
    _require_same_frames(cameras[["geometry"]],
                         gpd.read_file(PROCESSED / "cctv.geojson")[["geometry"]])
    # segments와 같은 카메라 목록(공공 대장 + 팀 추가 지점, DECISIONS §454)으로 거리를 다시 잰다.
    result, changed, reviewed = apply_approved_reviews(
        frame, unary_union([*cameras.geometry, *team_cctv_points(crs=cameras.crs)]))
    original = _read(PROCESSED / "segments.geojson")
    baseline = _read(GOLDEN / "segments.fingerprint.json")["L2"]
    actual = {f["properties"]["seg_uid"]: f["properties"] for f in original["features"]}
    if len(actual) != len(original["features"]) or set(actual) != set(baseline):
        raise ValueError("구간 키가 golden 기준과 다릅니다")
    for uid, expected in baseline.items():
        for field, value in expected.items():
            if uid in reviewed and field in ("verdict", "unknown_reason"):
                continue  # 위 apply_approved_reviews가 승인 전/후 두 상태만 허용한다.
            if actual[uid].get(field) != value:
                raise ValueError(f"승인 범위 밖의 golden 판정·폭이 다릅니다: {field}")
    # 소방서 대조가 사용하는 도로에 닿으면 통계도 재계산해야 한다. 이 경로는 그 경우를 거절한다.
    nfa_names = {row["road"] for row in _read(PROCESSED / "nfa_compare.json")["rows"]}
    roads = gpd.read_file(PROCESSED / "road_link_5186.gpkg").to_crs(frame.crs)
    nfa_roads = unary_union(roads.loc[roads.RN.isin(nfa_names), "geometry"])
    if any(geom.buffer(1).intersects(nfa_roads)
           for geom in frame.loc[frame.seg_uid.isin(reviewed), "geometry"]):
        raise ValueError("승인 검토가 소방서 대조 통계에 영향을 줍니다. 전체 재계산이 필요합니다")
    published = _read(WEB / "segments.geojson")
    if {f["properties"]["seg_uid"] for f in published["features"]} != set(actual):
        raise ValueError("웹과 processed 구간 목록이 다릅니다")
    for feature in published["features"]:
        props = feature["properties"]
        if any(value != actual[props["seg_uid"]].get(field)
               for field, value in props.items() if field != "seg_no"):
            raise ValueError("웹과 processed 구간 속성이 다릅니다")
    return result, changed, reviewed, original, published


def _event(status, **values):
    try:
        print("event=cctv_review status=" + status + " " + " ".join(f"{k}={v}" for k, v in values.items()))
    except (OSError, UnicodeError):
        pass  # 감사 출력 실패로 검토·보존 작업을 중단하지 않는다.


@contextmanager
def preserve_on_failure(paths):
    """검토·부분 발행 중 실패하면 계보·버전을 포함한 원래 바이트를 복원한다."""
    originals = {path: path.read_bytes() for path in paths}
    try:
        yield
    except BaseException:
        failed = []
        for path, content in originals.items():
            try:
                path.write_bytes(content)
            except OSError:
                failed.append(path.name)
        _event("rollback_failed" if failed else "rolled_back", files=len(originals), failures=len(failed))
        if failed:
            raise RuntimeError("검토 갱신 복원 실패: " + ", ".join(failed)) from None
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="입력과 승인 변경을 대조만 한다")
    args = parser.parse_args(argv)
    try:
        frame, changed, reviewed, original, published = validate_snapshot()
        proc_names = ("segments.geojson", "segments_5186.gpkg", "segments.schema.json", "route_vehicle.csv")
        web_names = ("segments.geojson", "segments.schema.json", "route_vehicle.json")
        review_step = Step("cctv-review", "cctv_review", "승인된 고립 골목 CCTV 검토", PROCESSED / proc_names[0],
                           reads=(PROCESSED / "cctv.geojson", PROCESSED / "cctv_5186.gpkg", TEAM_CCTV_SITES,
                                  PROCESSED / "road_link_5186.gpkg", PROCESSED / "nfa_compare.json",
                                  GOLDEN / "segments.fingerprint.json", ROOT / "sources.yaml"),
                           mutates=tuple(PROCESSED / name for name in proc_names))
        publish_step = Step("publish-cctv-review", "cctv_review", "승인 판정·경로 한정 발행", WEB / web_names[0],
                            reads=tuple(PROCESSED / name for name in proc_names),
                            mutates=tuple(WEB / name for name in (*web_names, "view.json", "_manifest.json")))
        steps = [*STEPS, review_step, publish_step]
        lineage.verify(PROCESSED, ROOT, review_step, expand, steps)
        _event("validated", reviewed=len(reviewed), changed=len(changed))
        if args.check or not changed:
            return 0
        with TemporaryDirectory(prefix="firelane-cctv-review-") as directory:
            staging = Path(directory)
            proc, web = staging / "processed", staging / "web"
            proc.mkdir()
            web.mkdir()
            for target, payload in ((proc / "segments.geojson", original), (web / "segments.geojson", published)):
                target.write_text(json.dumps(patch_collection(payload, frame, changed), ensure_ascii=False),
                                  encoding="utf-8")
            frame.to_file(proc / "segments_5186.gpkg", layer="segments", driver="GPKG")
            report.write_schema(frame, proc / "segments.geojson", proc / "segments.schema.json")
            # 현행 경로 코드·차량 제원이 기존 비용을 재현해야 승인 변화만 반영할 수 있다.
            before_route = staging / "route-before.csv"
            _write_route(gpd.read_file(PROCESSED / "segments_5186.gpkg"), out_path=before_route)
            pd.testing.assert_frame_equal(pd.read_csv(before_route),
                                          pd.read_csv(PROCESSED / "route_vehicle.csv"), check_dtype=False)
            _write_route(frame, out_path=proc / "route_vehicle.csv")
            publish_segment_schema(proc / "segments.schema.json", web / "segments.schema.json",
                                   set(published["features"][0]["properties"]))
            publish_vehicle_routes(proc / "route_vehicle.csv", web / "route_vehicle.json")
            destinations = [*(PROCESSED / name for name in proc_names),
                            *(WEB / name for name in (*web_names, "view.json", "_manifest.json")),
                            PROCESSED / lineage.LINEAGE]
            with preserve_on_failure(destinations):
                for name in proc_names:
                    shutil.copyfile(proc / name, PROCESSED / name)
                lineage.record(PROCESSED, ROOT, review_step, expand)
                lineage.verify(PROCESSED, ROOT, publish_step, expand, steps, fresh={review_step.name})
                for name in web_names:
                    shutil.copyfile(web / name, WEB / name)
                refresh_web_build()
                webmanifest.write()
                lineage.record(PROCESSED, ROOT, publish_step, expand)
        _event("complete", changed=len(changed))
        return 0
    except Exception as exc:
        _event("failed", error=type(exc).__name__)
        raise


if __name__ == "__main__":
    raise SystemExit(main())
