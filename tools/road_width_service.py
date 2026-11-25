"""Local registered-photo adapter for the independent image-to-width pipeline."""
from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import threading
from pathlib import Path

import dacup_photo
import segment_photo

SCHEMA = "firelane.road-widths.v2"
MINIMUM_METHOD = "connected-road-minimum-v1"
REPOSITORY_ROOT = Path(__file__).resolve().parents[1]


def positive_number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and value > 0)


def nonnegative_integer(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def bounded_points(value, count, source):
    return (isinstance(value, list) and len(value) == count
            and all(isinstance(point, dict)
                    and all(isinstance(point.get(axis), (int, float))
                            and not isinstance(point[axis], bool)
                            and math.isfinite(point[axis])
                            and 0 <= point[axis] <= source[dimension]
                            for axis, dimension in (("x", "width"), ("y", "height")))
                    for point in value))


def validate_minimum_result(result, preview, reference):
    """Reject representative, partial-scan and inconsistent geometric evidence."""
    if not isinstance(result, dict):
        raise ValueError("Invalid width result")
    source = preview["source"]
    if (result.get("schema") != "firelane.photo-width.v2"
            or result.get("source") != source
            or result.get("reference_width_m") != reference
            or result.get("human_confirmed") is not False
            or result.get("review_required") is not True
            or result.get("method") != MINIMUM_METHOD
            or result.get("measurement_kind") != "image_roi_minimum"
            or result.get("selection_policy") != "widest_complete_corridor"
            or not isinstance(result.get("reason"), str) or not result["reason"].strip()
            or result.get("passability") is not None
            or result.get("whole_road_minimum_width_m") is not None
            or result.get("status") not in {"estimated", "unavailable"}):
        raise ValueError("Invalid minimum result identity")
    diagnostics = result.get("diagnostics")
    if (not isinstance(diagnostics, dict)
            or any(not nonnegative_integer(diagnostics.get(key))
                   for key in ("branch_rows", "dead_end_runs", "far_endpoint_count"))
            or not isinstance(diagnostics.get("multiple_complete_paths"), bool)):
        raise ValueError("Invalid corridor diagnostics")
    scan, bottleneck = result.get("scan"), result.get("bottleneck")
    if scan is not None:
        if (not isinstance(scan, dict)
                or any(not nonnegative_integer(scan.get(key))
                       for key in ("mask_y_start", "mask_y_end", "rows_checked"))
                or not 0 <= scan["mask_y_start"] < scan["mask_y_end"] < preview["mask"]["height"]
                or not 0 <= scan["rows_checked"] <= scan["mask_y_end"] - scan["mask_y_start"] + 1
                or not bounded_points(scan.get("roi_points"), 4, source)):
            raise ValueError("Invalid scan range")
        tl, tr, br, bl = scan["roi_points"]
        if (not math.isclose(tl["y"], tr["y"], abs_tol=1e-8)
                or not math.isclose(bl["y"], br["y"], abs_tol=1e-8)
                or not tl["y"] < bl["y"] or not tl["x"] < tr["x"]
                or not bl["x"] < br["x"]
                or diagnostics["branch_rows"] > scan["rows_checked"]):
            raise ValueError("Invalid scan geometry")
        mask_height = preview["mask"]["height"]
        expected_start = max(0, math.ceil(tl["y"] / source["height"] * mask_height - 0.5))
        expected_end = min(mask_height - 1,
                           math.floor(bl["y"] / source["height"] * mask_height - 0.5))
        if (scan["mask_y_start"] != expected_start or scan["mask_y_end"] != expected_end):
            raise ValueError("Scan range does not cover the complete ROI")
    if bottleneck is not None:
        if (scan is None or not isinstance(bottleneck, dict)
                or bottleneck.get("kind") not in {"row", "row_overlap"}
                or not nonnegative_integer(bottleneck.get("mask_y"))
                or not scan["mask_y_start"] <= bottleneck["mask_y"] <= scan["mask_y_end"]
                or not bounded_points(bottleneck.get("reference_line"), 2, source)
                or not bounded_points(bottleneck.get("free_line"), 2, source)):
            raise ValueError("Invalid bottleneck position")
        other = bottleneck.get("mask_y_other")
        if ((bottleneck["kind"] == "row" and other is not None)
                or (bottleneck["kind"] == "row_overlap"
                    and (not nonnegative_integer(other)
                         or abs(other - bottleneck["mask_y"]) != 1
                         or not scan["mask_y_start"] <= other <= scan["mask_y_end"]))):
            raise ValueError("Invalid adjacent-row bottleneck")
        a, b = bottleneck["reference_line"]
        c, d = bottleneck["free_line"]
        if (not tl["y"] <= a["y"] <= bl["y"]
                or any(not math.isclose(point["y"], a["y"], abs_tol=1e-8) for point in (b, c, d))
                or not a["x"] <= c["x"] < d["x"] <= b["x"]):
            raise ValueError("Bottleneck outside scan geometry")
        t = (a["y"] - tl["y"]) / (bl["y"] - tl["y"])
        expected_left = tl["x"] + (bl["x"] - tl["x"]) * t
        expected_right = tr["x"] + (br["x"] - tr["x"]) * t
        expected_row = a["y"] / source["height"] * preview["mask"]["height"]
        if (not math.isclose(a["x"], expected_left, abs_tol=1e-7)
                or not math.isclose(b["x"], expected_right, abs_tol=1e-7)
                or not math.isclose(expected_row, bottleneck["mask_y"] + 0.5,
                                    rel_tol=0, abs_tol=1e-8)):
            raise ValueError("Bottleneck does not match ROI row")
        total, free = b["x"] - a["x"], d["x"] - c["x"]
        ratio = result.get("ratio")
        if (not positive_number(ratio) or ratio > 1
                or not positive_number(bottleneck.get("total_px"))
                or not positive_number(bottleneck.get("free_px"))
                or not positive_number(bottleneck.get("ratio"))
                or not math.isclose(bottleneck["total_px"], total, rel_tol=1e-9)
                or not math.isclose(bottleneck["free_px"], free, rel_tol=1e-9)
                or not math.isclose(bottleneck["ratio"], ratio, rel_tol=1e-9)
                or not math.isclose(ratio, free / total, rel_tol=1e-9)):
            raise ValueError("Inconsistent bottleneck lengths")
    width = result.get("width_m")
    if result["status"] == "estimated":
        if (scan is None or bottleneck is None
                or scan["rows_checked"] != scan["mask_y_end"] - scan["mask_y_start"] + 1
                or diagnostics["far_endpoint_count"] < 1
                or not positive_number(width) or width > reference + 1e-8
                or not math.isclose(width, result["ratio"] * reference, rel_tol=1e-9)):
            raise ValueError("Incomplete minimum estimate")
    elif width is not None:
        raise ValueError("Unavailable minimum must not have a width")


def read_json(path, limit=12 * 1024 * 1024):
    if path.stat().st_size > limit:
        raise ValueError("Registration file too large")
    return json.loads(path.read_text(encoding="utf-8"))


def file_stamp(path):
    stat = path.stat()
    return (str(path), stat.st_mtime_ns, stat.st_size)


def analyze_photo_bytes(data, reference, segmentation, run_worker, *, node=None,
                        obstacle_analyzer=None):
    """Use the existing segmentation/ROI algorithm for immutable registered bytes.

    The registered local photo service calls this function. The complete
    photo-width.v2 evidence is returned before any vehicle-specific deduction.
    Without an obstacle analyzer the measurement is SegFormer only, the service
    default since DaCUP left the service (#436, DECISIONS §420·§431). When a
    caller does pass an analyzer, its failures propagate instead of silently
    falling back to segmentation-only measurements.
    """
    if not isinstance(data, bytes) or not 0 < len(data) <= segment_photo.MAX_PHOTO_BYTES:
        raise ValueError("Invalid image size")
    if reference is not None and not positive_number(reference):
        raise ValueError("Invalid reference width")
    digest = hashlib.sha256(data).hexdigest()
    if not segmentation.busy.acquire(timeout=120):
        raise ValueError("Analysis busy")
    try:
        preview = segmentation.analyze(data)
        if preview.get("source", {}).get("sha256") != digest:
            raise ValueError("Photo mismatch")
        payload = {"preview": preview, "reference_width_m": reference}
        if obstacle_analyzer is not None:
            payload["obstacles"] = obstacle_analyzer(data, preview, run_worker)
        request = json.dumps(payload,
                             ensure_ascii=True, allow_nan=False).encode("utf-8")
        code, output = run_worker(
            [node or os.environ.get("FIRE_LANE_NODE", "node"),
             str(REPOSITORY_ROOT / "tools" / "estimate_photo_width.mjs")],
            request, timeout=30, max_output=65536,
        )
        if code:
            raise ValueError("Width worker failed")
        result = json.loads(output)
        validate_minimum_result(result, preview, reference)
        if obstacle_analyzer is not None:
            result.update(analysis_pipeline=dacup_photo.PIPELINE,
                          models=["SegFormer", "DaCUP"],
                          _evidence={"preview": preview, "obstacles": payload["obstacles"]})
        return result
    finally:
        segmentation.busy.release()


class RoadWidthService:
    """Analyze explicitly registered local assets, caching results in RAM."""

    def __init__(self, directory, segmentation, run_worker, obstacle_analyzer=None):
        self.directory = Path(directory).resolve()
        self.segmentation = segmentation
        self.run_worker = run_worker
        # 기본은 SegFormer 단독이다(DECISIONS §431). DaCUP은 실험에서 명시적으로 넘길 때만 쓴다.
        self.obstacle_analyzer = obstacle_analyzer
        self.node = os.environ.get("FIRE_LANE_NODE", "node")
        self.algorithm_paths = tuple(REPOSITORY_ROOT / path for path in (
            "tools/estimate_photo_width.mjs", "web/js/road-minimum.js",
            "web/js/road-roi.js", "web/js/segmentation-line.js", "web/js/segmentation-preview.js",
        ))
        self._lock = threading.RLock()
        self._thread = None
        self._signature = None
        self._catalog_key = None
        self._catalog = []
        self._items = {}
        self._error = None

    def _inputs(self):
        files = [self.directory / "demo-road-photos.json",
                 self.directory / "demo-photo-sites.json",
                 self.directory / "data" / "segments.geojson"]
        key = tuple(file_stamp(path) for path in files)
        if key != self._catalog_key:
            registration, manifest, segments = (read_json(path) for path in files)
            if registration.get("schema") != "firelane.demo-road-photos.v1":
                raise ValueError("Unknown registration")
            roads = {f["properties"]["seg_uid"]: f["properties"]
                     for f in segments["features"]}
            photos = {}
            for group in manifest["groups"]:
                for photo in group["photos"]:
                    if photo["url"] in photos:
                        raise ValueError("Duplicate photo")
                    photos[photo["url"]] = {**photo, "site_id": group["siteId"]}
            entries = registration["associations"]
            if not isinstance(entries, list) or not 1 <= len(entries) <= 64:
                raise ValueError("Invalid photo count")
            catalog, seen, photo_ids = [], set(), set()
            assets = (self.directory / "assets" / "demo" / "cctv").resolve()
            if not assets.is_relative_to(self.directory):
                raise ValueError("Assets outside web root")
            for entry in entries:
                url, road_id = entry["photo_url"], entry["road_id"]
                if (url in seen or url not in photos or road_id not in roads
                        or entry.get("mapping_status") != "candidate"
                        or not url.startswith("./assets/demo/cctv/")):
                    raise ValueError("Unregistered photo or road")
                seen.add(url)
                path = (self.directory / url[2:]).resolve()
                if not path.is_relative_to(assets) or not path.is_file():
                    raise ValueError("Photo is outside allowed assets")
                if path.stem in photo_ids:
                    raise ValueError("Duplicate photo identifier")
                photo_ids.add(path.stem)
                photo, road = photos[url], roads[road_id]
                width = road.get("width_min_m")
                catalog.append({
                    "path": path, "photo_id": path.stem, "photo_url": url,
                    "road_id": road_id, "road_name": road.get("road_name", ""),
                    "label": photo["label"], "captured_at": photo["capturedAt"],
                    **({"demo_recorded_on": photo["demoRecordedOn"]} if "demoRecordedOn" in photo else {}),
                    "site_id": photo["site_id"], "mapping_status": "candidate",
                    "reference_width_m": width if positive_number(width) else None,
                })
            self._catalog, self._catalog_key = catalog, key
        stamps = [file_stamp(item["path"]) for item in self._catalog]
        model_dir = getattr(self.segmentation, "model_dir", None)
        if model_dir:
            for name in ("config.json", "preprocessor_config.json", "model.safetensors"):
                path = Path(model_dir) / name
                stamps.append(file_stamp(path) if path.exists() else (str(path), None, None))
        stamps.extend(file_stamp(path) for path in self.algorithm_paths)
        # 분석기 구성이 바뀌면 캐시한 결과를 버린다. DaCUP 파일은 그 분석기를 쓸 때만 살핀다.
        pipeline = (dacup_photo.PIPELINE, tuple(dacup_photo.signature())) if self.obstacle_analyzer else (None, ())
        return (MINIMUM_METHOD, pipeline[0], key, tuple(stamps), pipeline[1]), self._catalog

    def _refresh(self):
        try:
            signature, catalog = self._inputs()
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            self._signature, self._items = None, {}
            self._error = "사진과 도로의 연결 자료를 확인할 수 없습니다."
            return
        self._error = None
        if signature == self._signature:
            return
        self._signature = signature
        self._items = {
            item["photo_id"]: {
                **item, "status": "pending", "width_m": None,
                "reason": "이미지 분석 대기 중입니다.", "human_confirmed": False,
            } for item in catalog
        }

    def _snapshot(self):
        roads = {}
        for item in self._items.values():
            road = roads.setdefault(item["road_id"], {
                "road_id": item["road_id"], "road_name": item["road_name"],
                "observations": [],
            })
            road["observations"].append({k: v for k, v in item.items() if k not in {"path", "_evidence"}})
        for road in roads.values():
            states = {item["status"] for item in road["observations"]}
            road["status"] = ("analyzing" if "analyzing" in states else
                              "pending" if "pending" in states else
                              "ready" if "estimated" in states else
                              "failed" if "failed" in states else "unavailable")
        return copy.deepcopy({
            "schema": SCHEMA, "running": bool(self._thread and self._thread.is_alive()),
            "roads": list(roads.values()), **({"error": self._error} if self._error else {}),
        })

    def snapshot(self):
        with self._lock:
            self._refresh()
            return self._snapshot()

    def evidence(self, photo_id):
        """Read exact masks used for one registered result, never trigger inference."""
        with self._lock:
            self._refresh()
            item = self._items.get(photo_id)
            if item is None:
                return None
            return copy.deepcopy({
                "schema": "firelane.photo-evidence.v1",
                "observation": {k: v for k, v in item.items() if k not in {"path", "_evidence"}},
                **item.get("_evidence", {}),
            })

    def start(self):
        with self._lock:
            self._refresh()
            active = bool(self._thread and self._thread.is_alive())
            if not active and not self._error:
                # Explicit start (e.g. a page reload) retries transient failures once.
                # Status polling never retries and successful observations stay cached.
                for item in self._items.values():
                    if item["status"] == "failed":
                        item.update(status="pending", width_m=None, reason="이미지 분석 재시도 대기 중입니다.")
                if any(item["status"] == "pending" for item in self._items.values()):
                    self._thread = threading.Thread(target=self._analyze_pending, daemon=True)
                    self._thread.start()
            return self._snapshot()

    def _analyze_one(self, item):
        reference = item["reference_width_m"]
        if reference is None:
            return {"status": "unavailable", "width_m": None,
                    "reason": "유효한 GIS 기준 폭이 없어 미터 폭을 산출하지 않았습니다."}
        with item["path"].open("rb") as handle:
            data = handle.read(segment_photo.MAX_PHOTO_BYTES + 1)
        digest = hashlib.sha256(data).hexdigest()
        result = analyze_photo_bytes(data, reference, self.segmentation,
                                     self.run_worker, node=self.node,
                                     obstacle_analyzer=self.obstacle_analyzer)
        if segment_photo.sha256_file(item["path"]) != digest:
            raise ValueError("Photo changed")
        return {
            **{key: result[key] for key in (
                "status", "width_m", "ratio", "reason", "source", "method",
                "measurement_kind", "selection_policy", "scan", "bottleneck", "diagnostics",
            )},
            "source_sha256": digest, "human_confirmed": False,
            # SegFormer 단독 결과에는 DaCUP 파이프라인 표시와 마스크 근거가 없다.
            # 근거 계약(photo_evidence.schema.json)은 분할·장애물 마스크를 함께 요구하므로 둘 다 싣지 않는다.
            **({"analysis_pipeline": result["analysis_pipeline"]} if "analysis_pipeline" in result else {}),
            "models": result.get("models", ["SegFormer"]),
            **({"_evidence": result["_evidence"]} if "_evidence" in result else {}),
        }

    def _analyze_pending(self):
        while True:
            with self._lock:
                self._refresh()
                item = next((v for v in self._items.values() if v["status"] == "pending"), None)
                if item is None:
                    return
                signature = self._signature
                item["status"], item["reason"] = "analyzing", "이미지 분석 중입니다."
                job = dict(item)
            try:
                result = self._analyze_one(job)
            except Exception:
                result = {"status": "failed", "width_m": None,
                          "reason": "이미지 분석에 실패했습니다. 로컬 모델과 실행 환경을 확인해 주세요."}
            with self._lock:
                self._refresh()
                if signature == self._signature:
                    self._items[job["photo_id"]].update(result)
