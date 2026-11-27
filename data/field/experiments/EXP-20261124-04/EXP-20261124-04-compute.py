"""EXP-20261124-04: 잘 재지는 조건으로 좁힌 범위 안의 새 배치 20개로 GIS 안전 경로 성공률을 잰다.

    python data/field/experiments/EXP-20261124-04/EXP-20261124-04-compute.py design
        배치 좌표·남은 폭·기대 경로 유형을 EXP-20261124-04-placements.json에 쓴다(실행 전에 실행).
    python data/field/experiments/EXP-20261124-04/EXP-20261124-04-compute.py score
        EXP-20261124-04-outcomes.json(배치별 GIS 관찰)을 읽어 성공률을 EXP-20261124-04-route-success.json에 쓴다.

남은 폭 계산은 EXP-20261124-02·03과 같은 식이다. 범위·배치·판정 기준은 같은 폴더 inputs.md에 실행 전에 적었다.

필요한 입력: scene3d/gis/generated/expansion.json과 scene3d/cctv/generated/cameras.json(3D 기준 자료).
이 두 파일은 저장소에 넣지 않는 생성 파일이라, 3D 기준 자료를 만들어 둔 작업 폴더에서만 다시 돌릴 수 있다.
결과 JSON은 같은 폴더에 들어 있으므로 값을 읽는 데는 다시 돌릴 필요가 없다.
"""
import io
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).parent
EXP = "EXP-20261124-04"
PLACEMENTS = HERE / f"{EXP}-placements.json"
OUTCOMES = HERE / f"{EXP}-outcomes.json"
RESULT = HERE / f"{EXP}-route-success.json"

CAR_LENGTH_M = 4.485
CAR_WIDTH_M = 2.1  # 미러 포함
TARGET_PERCENT = 90.0  # 2026-11-24 팀 합의(재웅 전달). PRD·DECISIONS에는 아직 95%로 적혀 있다.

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
# 범위: 카메라에서 차 중심까지 거리(m). 이전 실험에서 폭이 재진 구간이다(inputs.md 「측정 범위」).
DISTANCE_RANGE_M = {"3-3": (10.0, 12.2), "2-1": (15.0, 17.6), "3-2": (10.0, 11.8), "3-1": (12.0, 16.4), "4-3": (10.7, 18.6)}
PASSABLE_MIN_M = 4.4   # 통과 가능한 채로 두는 차는 남은 폭 4.4m 이상(193325 가장자리 주차)만
BLOCKED_MAX_M = 2.3    # 막는 차는 남은 폭 2.3m 이하

# 기대 경로 유형 → GIS에 나와야 하는 표시
EXPECTED_DISPLAY = {
    "normal": "원래 경로 1.47 km 유지",
    "detour": "우회 1.58 km(193315를 지나지 않음)",
    "alley_blocked": "골목 입구까지(도착 골목 U9HZ에 들어가지 않음)",
    "no_route": "도로상 경로 없음",
}
# 배치: (기대 유형, 설명, [(카메라 방향, 중심선 거리 m, 가로 치우침 m, 도로와 차의 각 °, 역할)])
# 역할: block = 그 도로를 막음, pass = 통과 가능한 채로 둠, off = 원래 경로 밖이라 촬영되지 않음
BATCHES = {
    "K1": ("normal", "장애물 없음", []),
    "K2": ("normal", "원래 경로 밖 193322 가운데 차량", [("3-1", 13.1, 0.0, 0, "off")]),
    "K3": ("normal", "원래 경로 밖 193325 가운데 차량 5°", [("4-3", 12.4, 0.0, 5, "off")]),
    "K4": ("normal", "원래 경로 밖 193322 8° + 193325 10° 두 대", [("3-1", 14.2, 0.0, 8, "off"), ("4-3", 16.6, 0.0, 10, "off")]),
    "K5": ("detour", "193315 가운데 차량 -6°", [("3-3", 10.15, 0.0, -6, "block")]),
    "K6": ("detour", "193315 가운데 차량", [("3-3", 10.75, 0.0, 0, "block")]),
    "K7": ("detour", "193315 가운데 차량 8°", [("3-3", 11.55, 0.0, 8, "block")]),
    "K8": ("detour", "193315 가운데 차량 -6°", [("2-1", 15.6, 0.0, -6, "block")]),
    "K9": ("detour", "193315 가운데 차량", [("2-1", 16.25, 0.0, 0, "block")]),
    "K10": ("detour", "193315 양쪽에 차량 두 대(-10°·6°)", [("3-3", 12.05, 0.0, -10, "block"), ("2-1", 17.2, 0.0, 6, "block")]),
    "K11": ("detour", "193315 가운데 차량 12° + 우회로 193325 가장자리 주차", [("3-3", 10.45, 0.0, 12, "block"), ("4-3", 14.6, -2.1, 0, "pass")]),
    "K12": ("detour", "193315 가운데 차량 10° + 우회로 193325 가장자리 주차", [("2-1", 16.85, 0.0, 10, "block"), ("4-3", 16.9, -2.1, 0, "pass")]),
    "K13": ("alley_blocked", "도착 골목 U9HZ 가운데 차량", [("3-2", 10.3, 0.0, 0, "block")]),
    "K14": ("alley_blocked", "U9HZ 가운데 차량 -10°", [("3-2", 10.55, 0.0, -10, "block")]),
    "K15": ("alley_blocked", "U9HZ 한쪽으로 0.7m 치우친 차량", [("3-2", 11.2, 0.7, 0, "block")]),
    "K16": ("alley_blocked", "U9HZ 가운데 차량 8°", [("3-2", 11.65, 0.0, 8, "block")]),
    "K17": ("no_route", "193315 가운데 차량 5° + 우회로 193322 가운데 차량", [("3-3", 11.25, 0.0, 5, "block"), ("3-1", 12.3, 0.0, 0, "block")]),
    "K18": ("no_route", "193315 가운데 차량 15° + 우회로 193325 가운데 차량 8°", [("3-3", 11.0, 0.0, 15, "block"), ("4-3", 14.0, 0.0, 8, "block")]),
    "K19": ("no_route", "193315 가운데 차량 5° + 우회로 193322 가운데 차량 -6°", [("2-1", 15.15, 0.0, 5, "block"), ("3-1", 15.3, 0.0, -6, "block")]),
    "K20": ("no_route", "193315 가운데 차량 12° + 우회로 193325 가운데 차량 -5°", [("2-1", 15.45, 0.0, 12, "block"), ("4-3", 16.2, 0.0, -5, "block")]),
}


# 범위 평가 40배치 합계에 넣는 앞 20배치(EXP-20261120-04·05)의 판정. 각 실험 inputs.md의 결과 표에서 옮겼다.
# alley_entrance는 성공 가운데 GIS가 "골목 입구까지"로 표시한 배치다.
PRIOR_SET = {
    "EXP-20261120-04": {"success": ["H1", "H2", "H3", "H4", "H5", "H7", "H8", "H9", "H10"], "failure": ["H6"], "alley_entrance": ["H7", "H8"]},
    "EXP-20261120-05": {"success": ["I1", "I2", "I3", "I5", "I6", "I8", "I9", "I10"], "failure": ["I4", "I7"], "alley_entrance": ["I8"]},
}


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
    """차가 있는 가로 단면에서 좌우 빈틈 중 넓은 쪽(남은 폭). EXP-20261124-02·03과 같은 식."""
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
        "gap_left_m": round(left, 3),
        "gap_right_m": round(right, 3),
        "remaining_width_m": round(max(left, right, 0.0), 3),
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
    for case, (route_type, description, cars) in BATCHES.items():
        entries = []
        for label, distance, offset, angle, role in cars:
            camera_name, road_id, direction_id, reverse = VIEW[label]
            stored, road_width = roads[road_id]
            outward = stored[::-1] if reverse else stored
            (px, py), (ox, oy) = point_at_distance(CAMERA_POSITION[camera_name], outward, distance)
            tx, ty = (-ox, -oy) if reverse else (ox, oy)  # 저장된 중심선 방향
            center = [round(px + offset * -ty, 3), round(py + offset * tx, 3)]
            heading = round((math.degrees(math.atan2(tx, ty)) + angle) % 360, 2)
            truth = truth_width(center, heading, stored, road_width)
            camera_distance = round(math.hypot(center[0] - CAMERA_POSITION[camera_name][0], center[1] - CAMERA_POSITION[camera_name][1]), 2)
            low, high = DISTANCE_RANGE_M[label]
            assert low <= camera_distance <= high, (case, label, camera_distance)
            assert truth["angle_to_road_deg"] <= 20, (case, label, truth)  # 가로로 완전히 막지 않는다
            if role == "pass":
                assert truth["remaining_width_m"] >= PASSABLE_MIN_M, (case, label, truth)
            else:
                assert truth["remaining_width_m"] <= BLOCKED_MAX_M, (case, label, truth)
            entries.append({
                "camera": label, "direction_id": direction_id, "road_id": road_id, "role": role,
                "design": {"centerline_distance_m": distance, "lateral_offset_m": offset, "angle_deg": angle},
                "center_m": center, "heading_deg": heading, "camera_distance_m": camera_distance,
                "truth": truth,
            })
        placements[case] = {
            "expected_route_type": route_type, "expected_display": EXPECTED_DISPLAY[route_type],
            "description": description, "cars": entries,
        }
    write_json(PLACEMENTS, {
        "experiment": EXP,
        "obstacle": "car only: sportage-2020-simplified-v1 (4.485 x 2.1 m incl. mirrors)",
        "frame": "scene3d/gis/generated/expansion.json local metres (east, north), heading deg clockwise from north (0~360)",
        "placements": placements,
    })
    out = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
    for case, plan in placements.items():
        out.write(f"{case} {plan['expected_route_type']} — {plan['description']}\n")
        for car in plan["cars"]:
            t = car["truth"]
            out.write(
                f"    {car['camera']} {car['role']:5s} 중심 {car['center_m']} 방향 {car['heading_deg']:6.2f} 카메라거리 {car['camera_distance_m']:5.2f} | "
                f"도로폭 {t['road_width_m']} 치우침 {t['lateral_offset_m']:+.2f} 각 {t['angle_to_road_deg']:4.1f} → 남은 폭 {t['remaining_width_m']:.3f}\n"
            )
    out.flush()


def score():
    plan = load(PLACEMENTS)["placements"]
    outcomes = load(OUTCOMES)["batches"]
    rows = []
    for case, batch in plan.items():
        observed = outcomes.get(case)
        row = {"case": case, "expected_route_type": batch["expected_route_type"], "expected_display": batch["expected_display"]}
        if observed is None:
            row.update({"result": "미실행"})
        else:
            row.update({
                "incident": observed.get("incident"), "scenario_id": observed.get("scenario_id"),
                "observed_route_type": observed["observed_route_type"], "observed_display": observed.get("observed_display"),
                "rounds_counted": observed.get("rounds_counted"),
                "result": "성공" if observed["observed_route_type"] == batch["expected_route_type"] else "실패",
            })
        rows.append(row)
    ran = [r for r in rows if r["result"] != "미실행"]
    success = [r for r in ran if r["result"] == "성공"]
    summary = {
        "batches_planned": len(rows), "batches_run": len(ran), "success": len(success), "failure": len(ran) - len(success),
        "not_run": len(rows) - len(ran),
        "success_rate_percent": round(len(success) / len(ran) * 100, 1) if ran else None,
        "target_percent": TARGET_PERCENT,
        "meets_target": (len(success) / len(ran) * 100 >= TARGET_PERCENT) if ran else None,
        "by_type": {
            t: {"run": sum(r["expected_route_type"] == t for r in ran), "success": sum(r["expected_route_type"] == t for r in success)}
            for t in EXPECTED_DISPLAY
        },
        "failures": [{"case": r["case"], "expected": r["expected_route_type"], "observed": r["observed_route_type"]} for r in ran if r["result"] == "실패"],
    }
    # 범위 평가 40배치 합계(2026-11-25 추가): 결과로 고르지 않고 범위 평가로 실행한 배치를 모두 센다.
    prior_success = sum(len(v["success"]) for v in PRIOR_SET.values())
    prior_failure = sum(len(v["failure"]) for v in PRIOR_SET.values())
    prior_alley = sum(len(v["alley_entrance"]) for v in PRIOR_SET.values())
    this_alley = sum(r["expected_route_type"] == "alley_blocked" for r in success)
    total = prior_success + prior_failure + len(ran)
    pooled_success = prior_success + len(success)
    pooled = {
        "sets": [
            {"experiment": name, "batches": len(v["success"]) + len(v["failure"]), "success": len(v["success"]), "failures": v["failure"]}
            for name, v in PRIOR_SET.items()
        ] + [{"experiment": EXP, "batches": len(ran), "success": len(success), "failures": [r["case"] for r in ran if r["result"] == "실패"]}],
        "batches": total, "success": pooled_success, "failure": total - pooled_success,
        "success_rate_percent": round(pooled_success / total * 100, 1),
        "target_percent": TARGET_PERCENT, "meets_target": pooled_success / total * 100 >= TARGET_PERCENT,
        "alley_entrance_counted_as_success": prior_alley + this_alley,
        "success_rate_without_alley_entrance_percent": round((pooled_success - prior_alley - this_alley) / total * 100, 1),
        "note": "세 실험은 범위 조건이 다르다(이 실험이 더 좁다). 배포판도 다르다. 범위를 정하는 데 쓴 EXP-20261120-01~03(진단)과 같은 배치를 다시 계산한 EXP-20261120-06은 넣지 않는다.",
    }
    write_json(RESULT, {
        "experiment": EXP,
        "note": "정한 범위 안의 GIS 안전 경로 성공률. 성공률 = 성공 배치 수 / 실행한 배치 수. 범위 밖 상황의 성능이 아니다.",
        "summary": summary, "pooled_40": pooled, "batches": rows,
    })
    out = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
    for r in rows:
        out.write(f"{r['case']} 기대 {r['expected_route_type']:13s} 관찰 {r.get('observed_route_type', '-'):13s} {r['result']}\n")
    out.write(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    out.write(json.dumps(pooled, ensure_ascii=False, indent=2) + "\n")
    out.flush()


{"design": design, "score": score}[sys.argv[1]]()
