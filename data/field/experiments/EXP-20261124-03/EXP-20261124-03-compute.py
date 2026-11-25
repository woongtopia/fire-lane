"""EXP-20261124-03: 새 배치 20장으로 가상환경 폭 일치율을 다시 잰다.

    python data/field/experiments/EXP-20261124-03/EXP-20261124-03-compute.py design
        배치 좌표와 정답 폭을 계산해 EXP-20261124-03-placements.json에 쓴다(촬영 전에 실행).
    python data/field/experiments/EXP-20261124-03/EXP-20261124-03-compute.py score
        EXP-20261124-03-rounds.json(촬영·분석 기록)을 읽어 일치율을 EXP-20261124-03-width-match.json에 쓴다.

정답 폭 계산과 일치율 식은 EXP-20261124-02와 같다. 규칙은 같은 폴더 inputs.md에 촬영 전에 적었다.

필요한 입력: scene3d/gis/generated/expansion.json과 scene3d/cctv/generated/cameras.json(3D 기준 자료).
이 두 파일은 저장소에 넣지 않는 생성 파일이라, 3D 기준 자료를 만들어 둔 작업 폴더에서만 다시 돌릴 수 있다.
결과 JSON은 같은 폴더에 들어 있으므로 값을 읽는 데는 다시 돌릴 필요가 없다.
"""
import io
import json
import math
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).parent
EXP = "EXP-20261124-03"
PLACEMENTS = HERE / f"{EXP}-placements.json"
ROUNDS = HERE / f"{EXP}-rounds.json"
RESULT = HERE / f"{EXP}-width-match.json"

CAR_LENGTH_M = 4.485
CAR_WIDTH_M = 2.1  # 미러 포함
TARGET_PERCENT = 95.0

# 카메라 위치(로컬 미터: 동, 북). scene3d/cctv/generated/cameras.json의 position이다.
CAMERA_POSITION = {
    "GCTV2": (-21.227, -42.201),  # gis-cctv-site-52
    "GCTV3": (0.126, -1.833),     # gis-cctv-site-54
    "GCTV4": (7.62, 151.818),     # gis-cctv-site-56
}
# 카메라 방향 이름 → (카메라, 도로 ID, 방향 ID, 중심선을 카메라 쪽에서 멀어지게 읽으려면 뒤집는지)
VIEW = {
    "3-3": ("GCTV3", "DM-193315-283468-1GLE", "DM-193315-283468-1GLE:south", True),
    "2-1": ("GCTV2", "DM-193315-283468-1GLE", "DM-193315-283468-1GLE:north", False),
    "3-2": ("GCTV3", "DM-193327-283490-U9HZ", "DM-193327-283490-U9HZ:east", False),
    "3-1": ("GCTV3", "DM-193322-283550-1GLE", "DM-193322-283550-1GLE:north", False),
    "4-3": ("GCTV4", "DM-193325-283628-1GLE", "DM-193325-283628-1GLE:south", True),
}
# 카메라별 4장: (카메라에서 중심선까지 거리 m, 가로 치우침 m, 도로와 차의 각 °).
# 거리는 이전 20배치에서 그 카메라에 쓴 범위를 4등분한 각 칸의 가운데(0.1m 반올림)다. 2-1은 15.0~17.6m.
POSES = {
    "3-3": [(9.6, 0.0, 0), (10.3, 0.0, 10), (11.1, 0.0, -12), (11.8, 0.5, 0)],
    "2-1": [(15.3, 0.0, 0), (16.0, 0.0, 8), (16.6, 0.0, -5), (17.3, -0.4, 0)],
    "3-2": [(9.4, 0.0, 0), (10.1, 0.0, 12), (10.8, 0.9, 0), (11.5, -0.6, 0)],
    "3-1": [(12.6, 0.0, 0), (13.7, 0.0, 10), (14.8, 0.5, 0), (15.9, 0.0, -8)],
    "4-3": [(11.7, 0.0, 10), (13.7, -2.1, 0), (15.6, 0.0, 5), (17.6, 0.0, 15)],
}
# 배치: J1~J4는 도로마다 차 한 대(3-3·3-2·3-1·4-3), J5~J8은 2-1 쪽 차 한 대.
BATCHES = {f"J{i + 1}": [("3-3", i), ("3-2", i), ("3-1", i), ("4-3", i)] for i in range(4)}
BATCHES.update({f"J{i + 5}": [("2-1", i)] for i in range(4)})


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, value):
    path.write_bytes((json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def road_table():
    wanted = {road_id for _, road_id, _, _ in VIEW.values()}
    roads = {}
    for road in load(ROOT / "scene3d" / "gis" / "generated" / "expansion.json")["roads"]:
        if road["id"] in wanted:
            roads[road["id"]] = (road["points"], float(road["source_properties"]["width_min_m"]))
    assert set(roads) == wanted, sorted(roads)
    return roads


def project(center, points):
    """차 중심을 중심선의 가장 가까운 선분에 내린다. (거리, 가로 치우침, 도로 방향 단위벡터)."""
    best = None
    for (x0, y0), (x1, y1) in zip(points, points[1:], strict=False):
        dx, dy = x1 - x0, y1 - y0
        length = math.hypot(dx, dy)
        tx, ty = dx / length, dy / length
        along = max(0.0, min(length, (center[0] - x0) * tx + (center[1] - y0) * ty))
        px, py = x0 + along * tx, y0 + along * ty
        dist = math.hypot(center[0] - px, center[1] - py)
        side = (center[0] - x0) * (-ty) + (center[1] - y0) * tx  # 저장된 진행 방향의 왼쪽이 +
        if best is None or dist < best[0]:
            best = (dist, side, (tx, ty))
    return best


def truth_width(center, heading_deg, points, road_width):
    """차가 있는 가로 단면에서 좌우 빈틈 중 넓은 쪽(정답 폭). EXP-20261124-02와 같은 식."""
    _, side, (tx, ty) = project(center, points)
    heading = math.radians(heading_deg)
    hx, hy = math.sin(heading), math.cos(heading)  # 북에서 시계 방향 각도
    sin_d = abs(hx * ty - hy * tx)
    cos_d = abs(hx * tx + hy * ty)
    half = CAR_LENGTH_M / 2 * sin_d + CAR_WIDTH_M / 2 * cos_d
    left = road_width / 2 - (side + half)
    right = road_width / 2 + (side - half)
    return {
        "road_width_m": road_width,
        "lateral_offset_m": round(side, 3),
        "angle_to_road_deg": round(math.degrees(math.asin(min(1.0, sin_d))), 2),
        "car_half_extent_m": round(half, 3),
        "gap_left_m": round(left, 3),
        "gap_right_m": round(right, 3),
        "truth_width_m": round(max(left, right, 0.0), 3),
    }


def point_at_distance(camera, points, distance):
    """중심선을 카메라 쪽 끝에서부터 따라가며 카메라와의 거리가 distance가 되는 첫 점과 그 선분의 저장 방향."""
    step = 0.001
    previous = None
    for (x0, y0), (x1, y1) in zip(points, points[1:], strict=False):
        length = math.hypot(x1 - x0, y1 - y0)
        tx, ty = (x1 - x0) / length, (y1 - y0) / length
        for k in range(int(length / step) + 1):
            x, y = x0 + tx * k * step, y0 + ty * k * step
            dist = math.hypot(x - camera[0], y - camera[1])
            if previous is not None and previous < distance <= dist:
                return (x, y), (tx, ty)
            previous = dist
    raise ValueError(distance)


def design():
    roads = road_table()
    cameras = load(ROOT / "scene3d" / "cctv" / "generated" / "cameras.json")["cameras"]
    site = {"GCTV2": "gis-cctv-site-52", "GCTV3": "gis-cctv-site-54", "GCTV4": "gis-cctv-site-56"}
    for name, site_id in site.items():
        found = next(c["position"] for c in cameras if c["id"] == site_id)
        assert tuple(found) == CAMERA_POSITION[name], (name, found)
    placements = {}
    for case, cars in BATCHES.items():
        entries = []
        for label, index in cars:
            camera_name, road_id, direction_id, reverse = VIEW[label]
            stored, road_width = roads[road_id]
            outward = stored[::-1] if reverse else stored
            distance, offset, angle = POSES[label][index]
            (px, py), (ox, oy) = point_at_distance(CAMERA_POSITION[camera_name], outward, distance)
            tx, ty = (-ox, -oy) if reverse else (ox, oy)  # 저장된 중심선 방향
            center = [round(px + offset * -ty, 3), round(py + offset * tx, 3)]
            heading = round((math.degrees(math.atan2(tx, ty)) + angle) % 360, 2)
            truth = truth_width(center, heading, stored, road_width)
            assert truth["truth_width_m"] <= 2.3 or truth["truth_width_m"] >= 3.3, (case, label, truth)
            entries.append({
                "camera": label, "direction_id": direction_id, "road_id": road_id,
                "design": {"centerline_distance_m": distance, "lateral_offset_m": offset, "angle_deg": angle},
                "center_m": center, "heading_deg": heading,
                "camera_distance_m": round(math.hypot(center[0] - CAMERA_POSITION[camera_name][0], center[1] - CAMERA_POSITION[camera_name][1]), 2),
                "truth": truth,
            })
        placements[case] = {"cars": entries}
    write_json(PLACEMENTS, {
        "experiment": EXP,
        "obstacle": "car only: sportage-2020-simplified-v1 (4.485 x 2.1 m incl. mirrors)",
        "frame": "scene3d/gis/generated/expansion.json local metres (east, north), heading deg clockwise from north",
        "placements": placements,
    })
    out = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
    for case, plan in placements.items():
        for car in plan["cars"]:
            t = car["truth"]
            out.write(
                f"{case} {car['camera']} 중심 {car['center_m']} 방향 {car['heading_deg']:6.2f} 카메라거리 {car['camera_distance_m']:5.2f} | "
                f"도로폭 {t['road_width_m']} 치우침 {t['lateral_offset_m']:+.2f} 각 {t['angle_to_road_deg']:4.1f} → 정답 {t['truth_width_m']:.3f}\n"
            )
    out.flush()


def score():
    plan = load(PLACEMENTS)["placements"]
    rounds = load(ROUNDS)["rounds"]
    photos = []
    for case, batch in plan.items():
        counted = [r for r in rounds if r["case"] == case and r.get("counted")]
        assert len(counted) == 1, (case, len(counted))
        directions = {d["direction_id"]: d for d in counted[0]["directions"]}
        for car in batch["cars"]:
            analysis = directions.get(car["direction_id"])
            row = {"case": case, "camera": car["camera"], "direction_id": car["direction_id"]}
            row.update(car["truth"])
            row["camera_distance_m"] = car["camera_distance_m"]
            row["photo_id"] = analysis.get("photo_id") if analysis else None
            row["analysis_result_id"] = analysis.get("analysis_result_id") if analysis else None
            ai = analysis.get("raw_free_width_m") if analysis and analysis.get("analysis_status") == "succeeded" else None
            row["ai_raw_width_m"] = ai
            if ai is None:
                row["reason"] = (analysis or {}).get("reason_code") or "촬영·분석 기록 없음"
                row["match_percent"] = None
            else:
                row["abs_error_m"] = round(abs(ai - row["truth_width_m"]), 3)
                row["match_percent"] = round(100 - abs(ai - row["truth_width_m"]) / row["truth_width_m"] * 100, 2)
            photos.append(row)
    valid = [p for p in photos if p["match_percent"] is not None]
    matches = [p["match_percent"] for p in valid]
    summary = {
        "photos_total": len(photos),
        "photos_valid": len(valid),
        "photos_unavailable": len(photos) - len(valid),
        "unavailable": [{"case": p["case"], "camera": p["camera"], "reason": p["reason"]} for p in photos if p["match_percent"] is None],
        "target_percent": TARGET_PERCENT,
    }
    if valid:
        worst = min(valid, key=lambda p: p["match_percent"])
        summary.update({
            "mean_match_percent": round(statistics.fmean(matches), 2),
            "meets_target": statistics.fmean(matches) >= TARGET_PERCENT,
            "worst_photo": {k: worst[k] for k in ("case", "camera", "truth_width_m", "ai_raw_width_m", "match_percent")},
            "reference_only": {
                "median_match_percent": round(statistics.median(matches), 2),
                "photos_at_or_above_target": sum(m >= TARGET_PERCENT for m in matches),
                "mean_abs_error_m": round(statistics.fmean(p["abs_error_m"] for p in valid), 3),
                "ai_narrower_than_truth": sum(p["ai_raw_width_m"] < p["truth_width_m"] for p in valid),
                "ai_wider_than_truth": sum(p["ai_raw_width_m"] > p["truth_width_m"] for p in valid),
                "by_camera": {
                    label: {
                        "valid": len(group),
                        "unavailable": sum(p["camera"] == label and p["match_percent"] is None for p in photos),
                        "mean_match_percent": round(statistics.fmean(group), 2) if group else None,
                    }
                    for label in VIEW
                    for group in [[p["match_percent"] for p in valid if p["camera"] == label]]
                },
            },
        })
    write_json(RESULT, {
        "experiment": EXP,
        "note": "가상환경 폭 일치율(새 배치 20장). 일치율(%) = 100 - |AI 폭 - 정답 폭| / 정답 폭 * 100, AI 폭은 0.3m 빼기 전 값(raw_free_width_m).",
        "summary": summary,
        "photos": photos,
    })
    out = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
    for p in photos:
        ai = "미산출" if p["ai_raw_width_m"] is None else f"{p['ai_raw_width_m']:.2f}"
        match = p.get("reason", "") if p["match_percent"] is None else f"{p['match_percent']:.1f}%"
        out.write(f"{p['case']} {p['camera']} | 정답 {p['truth_width_m']:.3f} | AI {ai} | {match}\n")
    out.write(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    out.flush()


{"design": design, "score": score}[sys.argv[1]]()
