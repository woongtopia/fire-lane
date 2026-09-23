/* scene3d/core/placement.js — 공통 배치 검사(추가·이동이 함께 쓴다)
   ════════════════════════════════════════════════════════════
   규칙과 숫자는 core/policy.js 가 정책 계약에서 읽은 것만 쓴다. 이 파일에 판정
   숫자를 두지 않는다. 기하 계산은 core/geometry.js 에 있다.

   검사: 편집 구역 안(한 구역, 경계 포함) → 건물 겹침 → 이미 확정된 차량과 겹침.
   도로면은 정책상 검사하지 않는다(NOT_CHECKED). 모든 실패 이유를 모은다.
   구역을 고를 수 없으면 외곽을 만들 수 없으므로 나머지 검사는 미실행(NOT_RUN)이며
   통과로 표시하지 않는다.
   ★ 차량 외곽(여유 포함)을 계산할 수 없으면(비유한 좌표, 반올림으로 폭이 사라짐 등) 그
     외곽을 쓰는 검사를 실패로 하고 확정하지 않는다. 계산 실패를 통과로 바꾸지 않는다.
     새 상한 숫자는 두지 않고 입력 검증과 같은 다각형 검사(polygonProblem)를 쓴다.
   ★ 비교할 차량 목록은 호출자가 넘긴다. 이동 단위에서는 자기 자신을 빼고 넘긴다.
   ════════════════════════════════════════════════════════════ */
import { convexInsidePolygon, orientedRect, pointInClosedPolygon, polygonsMeet } from "./geometry.js";
import { polygonProblem } from "./scene-package.js";

export const PLACEMENT_REASON = Object.freeze({
  OUT_OF_AREA: "OUT_OF_AREA",
  AMBIGUOUS_AREA: "AMBIGUOUS_AREA",
  OVERLAP_BUILDING: "OVERLAP_BUILDING",
  OVERLAP_VEHICLE: "OVERLAP_VEHICLE",
  GEOMETRY_NOT_COMPUTABLE: "GEOMETRY_NOT_COMPUTABLE",
});

export const CHECK = Object.freeze({ PASSED: "PASSED", FAILED: "FAILED", NOT_RUN: "NOT_RUN", NOT_CHECKED: "NOT_CHECKED" });

const notRun = () => ({ edit_area: CHECK.NOT_RUN, building: CHECK.NOT_RUN, vehicle: CHECK.NOT_RUN, road: CHECK.NOT_CHECKED });

/** 클릭 점을 포함하는 편집 구역. 없거나 둘 이상이면 고르지 않는다. */
export function pickArea(point, areas) {
  const hits = areas.filter((a) => pointInClosedPolygon(point, a.polygon));
  if (hits.length === 1) return { ok: true, area: hits[0] };
  return {
    ok: false,
    checks: { ...notRun(), edit_area: CHECK.FAILED },
    reasons: [hits.length === 0
      ? { code: PLACEMENT_REASON.OUT_OF_AREA }
      : { code: PLACEMENT_REASON.AMBIGUOUS_AREA, area_ids: hits.map((a) => a.area_id) }],
  };
}

/** 치수 기준 직사각형 외곽. clearance 만큼 각 변을 바깥으로 평행 이동한다(RECT_OFFSET). */
export function vehicleFootprint(center, headingDeg, dims, clearance = 0) {
  return orientedRect(center, headingDeg, dims.length + 2 * clearance, dims.width + 2 * clearance);
}

/**
 * 후보 배치를 검사한다.
 * candidate { center, area, dims }  — area 는 pickArea 가 고른 구역, dims 는 차량 치수
 * buildings  [{ object_id, footprint }]
 * others     [{ placement_id, footprint_m }]  — 비교할 확정 차량
 * rules      rulesForMode(...).rules
 */
export function checkPlacement({ candidate, buildings, others, rules }) {
  const heading = candidate.area.vehicle_heading.deg;
  const footprint = vehicleFootprint(candidate.center, heading, candidate.dims);
  const reasons = [];
  const checks = { edit_area: CHECK.PASSED, building: CHECK.PASSED, vehicle: CHECK.PASSED, road: CHECK.NOT_CHECKED };
  // 여유는 0 보다 클 때만 이유에 붙인다(화면 문구용). 로그로는 넘기지 않는다.
  const withClearance = (reason, clearance) => (clearance > 0 ? { ...reason, clearance_m: clearance } : reason);
  /** 외곽을 계산할 수 없으면 그 검사를 실패로 두고 false. */
  const computable = (poly, check) => {
    if (polygonProblem(poly) === null) return true;
    checks[check] = CHECK.FAILED;
    reasons.push({ code: PLACEMENT_REASON.GEOMETRY_NOT_COMPUTABLE, check });
    return false;
  };

  if (computable(footprint, "edit_area") && !convexInsidePolygon(footprint, candidate.area.polygon)) {
    checks.edit_area = CHECK.FAILED;
    reasons.push({ code: PLACEMENT_REASON.OUT_OF_AREA, area_id: candidate.area.area_id });
  }
  const bc = rules.building.clearance_m;
  const forBuilding = vehicleFootprint(candidate.center, heading, candidate.dims, bc);
  if (computable(forBuilding, "building")) {
    for (const b of buildings) {
      if (polygonsMeet(forBuilding, b.footprint)) {
        checks.building = CHECK.FAILED;
        reasons.push(withClearance({ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: b.object_id }, bc));
      }
    }
  }
  const vc = rules.vehicle.clearance_m;
  const forVehicle = vehicleFootprint(candidate.center, heading, candidate.dims, vc);
  if (computable(forVehicle, "vehicle")) {
    for (const o of others) {
      if (polygonsMeet(forVehicle, o.footprint_m)) {
        checks.vehicle = CHECK.FAILED;
        reasons.push(withClearance({ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: o.placement_id }, vc));
      }
    }
  }
  return { ok: reasons.length === 0, heading, footprint, checks, reasons };
}
