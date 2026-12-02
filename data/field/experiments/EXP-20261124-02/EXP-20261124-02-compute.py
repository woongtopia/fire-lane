"""EXP-20261124-02: 경로 20배치(EXP-20261120-04·05) 사진으로 가상환경 폭 일치율을 계산한다.

표본 규칙·정답 계산·일치율 식은 같은 폴더 inputs.md에 계산 전에 적은 것을 그대로 옮겼다.
새 촬영·새 AI 추론은 없고, 저장된 배치 좌표와 회차 기록만 읽는다.

실행(저장소 루트에서):
    python data/field/experiments/EXP-20261124-02/EXP-20261124-02-compute.py
결과는 같은 폴더의 EXP-20261124-02-width-match.json에 쓴다.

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
EXP_DIR = ROOT / "data" / "field" / "experiments"
OUT = Path(__file__).with_name("EXP-20261124-02-width-match.json")

CAR_LENGTH_M = 4.485
CAR_WIDTH_M = 2.1  # 미러 포함
TARGET_PERCENT = 95.0

# 카메라 방향 이름 → (도로 ID, 방향 ID). inputs.md의 대응표와 같다.
CAMERA = {
    "3-3": ("DM-193315-283468-1GLE", "DM-193315-283468-1GLE:south"),
    "2-1": ("DM-193315-283468-1GLE", "DM-193315-283468-1GLE:north"),
    "3-2": ("DM-193327-283490-U9HZ", "DM-193327-283490-U9HZ:east"),
    "3-1": ("DM-193322-283550-1GLE", "DM-193322-283550-1GLE:north"),
    "4-3": ("DM-193325-283628-1GLE", "DM-193325-283628-1GLE:south"),
}

# 11/20 inputs.md에 실행 전에 적어 둔 남은 폭(대조용). '약'으로 적은 값은 소수 첫째 자리까지다.
DECLARED_1120 = {
    ("H3", 0): 1.2, ("H4", 0): 1.0, ("H5", 0): 1.55, ("H6", 0): 1.0, ("H7", 0): 0.6, ("H8", 0): 2.09,
    ("H9", 0): 1.55, ("H9", 1): 2.33, ("H10", 0): 1.2, ("H10", 1): 1.49,
    ("I3", 0): 1.4, ("I3", 1): 4.53, ("I4", 0): 1.3, ("I5", 0): 1.4, ("I6", 0): 1.4, ("I6", 1): 1.55,
    ("I7", 0): 0.7, ("I8", 0): 1.89, ("I9", 0): 1.55, ("I9", 1): 2.0, ("I10", 0): 0.9, ("I10", 1): 1.1,
}


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def road_table():
    roads = {}
    for road in load(ROOT / "scene3d" / "gis" / "generated" / "expansion.json")["roads"]:
        if any(road["id"] == road_id for road_id, _ in CAMERA.values()):
            roads[road["id"]] = (road["points"], float(road["source_properties"]["width_min_m"]))
    assert len(roads) == 4, sorted(roads)
    return roads


def project(center, points):
    """차 중심을 중심선의 가장 가까운 선분에 내린다. (거리, 가로 치우침, 도로 방향 단위벡터)를 돌려준다."""
    best = None
    for (x0, y0), (x1, y1) in zip(points, points[1:], strict=False):
        dx, dy = x1 - x0, y1 - y0
        length = math.hypot(dx, dy)
        tx, ty = dx / length, dy / length
        along = max(0.0, min(length, (center[0] - x0) * tx + (center[1] - y0) * ty))
        px, py = x0 + along * tx, y0 + along * ty
        dist = math.hypot(center[0] - px, center[1] - py)
        side = (center[0] - x0) * (-ty) + (center[1] - y0) * tx  # 진행 방향 왼쪽이 +
        if best is None or dist < best[0]:
            best = (dist, side, (tx, ty))
    return best


def truth_width(car, points, road_width):
    """차가 있는 가로 단면에서 좌우 빈틈 중 넓은 쪽(정답 폭)."""
    _, side, (tx, ty) = project(car["center_m"], points)
    heading = math.radians(car["heading_deg"])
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


def first_analysis(rounds, case, direction_id):
    """그 배치의 회차 가운데 그 방향이 처음 분석된 결과와, 뒤 회차 값이 같은지."""
    entries = []
    for rd in sorted((r for r in rounds if r["case"] == case), key=lambda r: r["created_at"]):
        for d in rd["directions"]:
            if d["direction_id"] == direction_id and d["analysis_status"] in ("succeeded", "failed"):
                entries.append(d)
    if not entries:
        return None, True
    first = entries[0]
    same = all(
        (d["analysis_status"], d.get("free_width_m")) == (first["analysis_status"], first.get("free_width_m"))
        for d in entries
    )
    return first, same


def main():
    roads = road_table()
    photos, excluded = [], []
    for exp in ("EXP-20261120-04", "EXP-20261120-05"):
        placements = load(EXP_DIR / exp / f"{exp}-placements.json")["placements"]
        rounds = load(EXP_DIR / exp / f"{exp}-rounds.json")["rounds"]
        for case, plan in placements.items():
            if not plan["cars"]:
                excluded.append({"case": case, "reason": "장애물 없음(진단)"})
                continue
            labels = [part.split()[-1] for part in plan["cameras"].split(",")]
            assert len(labels) == len(plan["cars"]), (case, labels)
            for index, (car, label) in enumerate(zip(plan["cars"], labels, strict=False)):
                if label not in CAMERA:
                    excluded.append({"case": case, "car": index, "camera": label, "reason": "원래 경로 밖 도로의 차량(촬영 대상 아님)"})
                    continue
                road_id, direction_id = CAMERA[label]
                points, road_width = roads[road_id]
                nearest = min(roads, key=lambda rid: project(car["center_m"], roads[rid][0])[0])
                assert nearest == road_id, (case, index, nearest, road_id)
                analysis, same = first_analysis(rounds, case, direction_id)
                if analysis is None:
                    excluded.append({"case": case, "car": index, "camera": label, "reason": "원래 경로 밖이라 그 방향이 촬영되지 않음"})
                    continue
                row = {"experiment": exp, "case": case, "car": index, "camera": label, "direction_id": direction_id}
                row.update(truth_width(car, points, road_width))
                row["declared_1120_m"] = DECLARED_1120[(case, index)]
                row["declared_diff_m"] = round(row["truth_width_m"] - row["declared_1120_m"], 3)
                row["photo_id"] = analysis.get("photo_id")
                row["analysis_result_id"] = analysis.get("analysis_result_id")
                row["analysis_status"] = analysis["analysis_status"]
                row["later_rounds_same"] = same
                ai = analysis.get("free_width_m") if analysis["analysis_status"] == "succeeded" else None
                row["ai_raw_width_m"] = ai
                if ai is None:
                    row["reason"] = analysis.get("reason_code") or "width_unavailable"
                    row["match_percent"] = None
                elif row["truth_width_m"] <= 0:
                    row["reason"] = "정답 폭이 0 이하"
                    row["match_percent"] = None
                else:
                    row["abs_error_m"] = round(abs(ai - row["truth_width_m"]), 3)
                    row["match_percent"] = round(100 - abs(ai - row["truth_width_m"]) / row["truth_width_m"] * 100, 2)
                photos.append(row)

    valid = [p for p in photos if p["match_percent"] is not None]
    matches = [p["match_percent"] for p in valid]
    worst = min(valid, key=lambda p: p["match_percent"])
    without_worst = [p["match_percent"] for p in valid if p is not worst]
    summary = {
        "photos_total": len(photos),
        "photos_valid": len(valid),
        "photos_unavailable": len(photos) - len(valid),
        "unavailable": [{"case": p["case"], "camera": p["camera"], "reason": p["reason"]} for p in photos if p["match_percent"] is None],
        "mean_match_percent": round(statistics.fmean(matches), 2),
        "target_percent": TARGET_PERCENT,
        "meets_target": statistics.fmean(matches) >= TARGET_PERCENT,
        "worst_photo": {k: worst[k] for k in ("case", "camera", "truth_width_m", "ai_raw_width_m", "match_percent")},
        "reference_only": {
            "median_match_percent": round(statistics.median(matches), 2),
            "photos_at_or_above_target": sum(m >= TARGET_PERCENT for m in matches),
            "mean_abs_error_m": round(statistics.fmean(p["abs_error_m"] for p in valid), 3),
            "mean_without_worst_photo": round(statistics.fmean(without_worst), 2),
            "ai_narrower_than_truth": sum(p["ai_raw_width_m"] < p["truth_width_m"] for p in valid),
            "ai_wider_than_truth": sum(p["ai_raw_width_m"] > p["truth_width_m"] for p in valid),
            "by_camera": {
                label: {
                    "valid": len(group),
                    "unavailable": sum(p["camera"] == label and p["match_percent"] is None for p in photos),
                    "mean_match_percent": round(statistics.fmean(group), 2),
                }
                for label in CAMERA
                for group in [[p["match_percent"] for p in valid if p["camera"] == label]]
                if group
            },
        },
        "declared_1120_mismatch_over_0_05m": [
            {"case": p["case"], "camera": p["camera"], "truth_width_m": p["truth_width_m"], "declared_1120_m": p["declared_1120_m"]}
            for p in photos if abs(p["declared_diff_m"]) > 0.05 + 1e-9
        ],
        "later_rounds_differ": [f"{p['case']} {p['camera']}" for p in photos if not p["later_rounds_same"]],
    }
    result = {
        "experiment": "EXP-20261124-02",
        "note": "가상환경 폭 일치율. 일치율(%) = 100 - |AI 폭 - 정답 폭| / 정답 폭 * 100, AI 폭은 0.3m 빼기 전 값. 규칙은 inputs.md.",
        "summary": summary,
        "photos": photos,
        "excluded": excluded,
    }
    OUT.write_bytes((json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))

    out = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
    out.write("배치 카메라 | 도로폭 치우침 각도 | 정답 (11/20 적은 값) | AI 폭 | 오차 | 일치율\n")
    for p in photos:
        ai = "미산출" if p["ai_raw_width_m"] is None else f"{p['ai_raw_width_m']:.2f}"
        match = "-" if p["match_percent"] is None else f"{p['match_percent']:.1f}%"
        err = "-" if p["match_percent"] is None else f"{p['abs_error_m']:.2f}"
        out.write(
            f"{p['case']:>3} {p['camera']} | {p['road_width_m']:.2f} {p['lateral_offset_m']:+.2f} {p['angle_to_road_deg']:5.1f} | "
            f"{p['truth_width_m']:.3f} ({p['declared_1120_m']}) | {ai} | {err} | {match}\n"
        )
    out.write(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    out.write("제외: " + json.dumps(excluded, ensure_ascii=False) + "\n")
    out.flush()


main()
