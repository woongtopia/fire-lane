/* scene3d/core/placement.js — 공통 배치 검사(추가·이동이 함께 쓴다)
   ════════════════════════════════════════════════════════════
   규칙과 숫자는 core/policy.js 가 정책 계약에서 읽은 것만 쓴다. 이 파일에 판정
   숫자를 두지 않는다. 외곽 생성은 geometry.js, 입력 좌표의 정확한 다각형 판정은
   exact-polygon.js, 생성 외곽의 반올림 구간과 배치 증명은 placement-certainty.js가 맡는다.

   검사: 편집 구역 안(한 구역, 경계 포함) → 건물 겹침 → 이미 확정된 차량과 겹침.
   도로면은 정책상 검사하지 않는다(NOT_CHECKED). 모든 실패 이유를 모은다.
   구역을 고를 수 없으면 외곽을 만들 수 없으므로 나머지 검사는 미실행(NOT_RUN)이며
   통과로 표시하지 않는다.
   ★ 차량 외곽(여유 포함)을 계산할 수 없으면(비유한 좌표, 반올림으로 폭이 사라짐 등) 그
     외곽을 쓰는 검사를 실패로 하고 확정하지 않는다. 계산 실패를 통과로 바꾸지 않는다.
     새 상한 숫자는 두지 않고 입력 검증과 같은 다각형 검사(polygonProblem)를 쓴다.
   ★ 계산 가능한 외곽도 분리·포함·겹침을 증명하지 못하면 CONTACT_UNCERTAIN으로 막는다.
     증명하지 못한 상태를 겹침이나 구역 밖이라고 단정하지 않는다.
   ★ 비교할 차량 목록은 호출자가 넘긴다. 이동·회전에서는 자기 자신을 빼고 넘긴다.
   ★ 차량 방향은 호출자가 넘긴 heading 이고, 없으면 구역의 기본 방향이다(회전한 차량과 그
     차량의 이동은 방향을 넘긴다. core/editor.js HEADING_BASIS).
   ════════════════════════════════════════════════════════════ */
import { orientedRect } from "./geometry.js";
import { exactPointInClosedPolygon } from "./exact-polygon.js";
import { CERTAINTY, rectangleEnvelope, fixedPolygon, contactCertainty, containmentCertainty } from "./placement-certainty.js";
import { polygonProblem } from "./scene-package.js";

export const PLACEMENT_REASON = Object.freeze({
  OUT_OF_AREA: "OUT_OF_AREA",
  AMBIGUOUS_AREA: "AMBIGUOUS_AREA",
  OVERLAP_BUILDING: "OVERLAP_BUILDING",
  OVERLAP_VEHICLE: "OVERLAP_VEHICLE",
  GEOMETRY_NOT_COMPUTABLE: "GEOMETRY_NOT_COMPUTABLE",
  CONTACT_UNCERTAIN: "CONTACT_UNCERTAIN",
});

export const CHECK = Object.freeze({ PASSED: "PASSED", FAILED: "FAILED", NOT_RUN: "NOT_RUN", NOT_CHECKED: "NOT_CHECKED" });

const notRun = () => ({ edit_area: CHECK.NOT_RUN, building: CHECK.NOT_RUN, vehicle: CHECK.NOT_RUN, road: CHECK.NOT_CHECKED });

// 편집기의 확정 기록은 깊게 동결된다. 그 기록만 재사용해 미리보기마다 같은 외곽의
// 삼각함수를 다시 계산하지 않는다. 이동/Undo의 새 기록은 새 키이며 수거를 막지 않는다.
const frozenEnvelopes = new WeakMap();
function otherEnvelope(record) {
  if (frozenEnvelopes.has(record)) return frozenEnvelopes.get(record);
  const hasPose = ["center_m", "heading_deg", "dimensions_m"].some((key) => Object.hasOwn(record, key));
  if (!hasPose) return fixedPolygon(record.footprint_m);
  if (!Array.isArray(record.center_m) || !Number.isFinite(record.heading_deg) || !record.dimensions_m) return null;
  const envelope = rectangleEnvelope(record.center_m, record.heading_deg, record.dimensions_m, 0, record.footprint_m);
  if (Object.isFrozen(record) && Object.isFrozen(record.center_m) && Object.isFrozen(record.dimensions_m)
    && Object.isFrozen(record.footprint_m) && record.footprint_m.every(Object.isFrozen)) {
    frozenEnvelopes.set(record, envelope);
  }
  return envelope;
}

/** 클릭 점을 포함하는 편집 구역. 없거나 둘 이상이면 고르지 않는다. */
export function pickArea(point, areas) {
  const hits = areas.filter((a) => exactPointInClosedPolygon(point, a.polygon));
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
 * candidate { center, area, dims, heading? } — area 는 pickArea 가 고른 구역, dims 는 차량 치수,
 *            heading 은 방위각(도). 없으면(undefined·null) 구역의 기본 방향을 쓴다
 * buildings  [{ object_id, footprint }]
 * others     [{ placement_id, center_m, heading_deg, dimensions_m, footprint_m }]
 *            확정 차량은 생성 입력에서 구간을 다시 만든다. footprint_m만 있는 호출은
 *            주어진 Number 외곽 자체를 원천 다각형으로 해석한다(생성 차량의 대용이 아님).
 * rules      rulesForMode(...).rules
 */
export function checkPlacement({ candidate, buildings, others, rules }) {
  const heading = candidate.heading ?? candidate.area.vehicle_heading.deg;
  const footprint = vehicleFootprint(candidate.center, heading, candidate.dims);
  const reasons = [];
  const checks = { edit_area: CHECK.PASSED, building: CHECK.PASSED, vehicle: CHECK.PASSED, road: CHECK.NOT_CHECKED };
  // 여유는 0 보다 클 때만 이유에 붙인다(화면 문구용). 로그로는 넘기지 않는다.
  const withClearance = (reason, clearance) => (clearance > 0 ? { ...reason, clearance_m: clearance } : reason);
  const uncertain = (check, details = {}) => {
    checks[check] = CHECK.FAILED;
    reasons.push({ code: PLACEMENT_REASON.CONTACT_UNCERTAIN, check, ...details });
  };
  const envelopes = new Map();
  const envelope = (clearance, poly) => {
    if (!envelopes.has(clearance)) envelopes.set(clearance,
      rectangleEnvelope(candidate.center, heading, candidate.dims, clearance, poly));
    return envelopes.get(clearance);
  };
  /** 외곽을 계산할 수 없으면 그 검사를 실패로 두고 false. */
  const computable = (poly, check) => {
    if (polygonProblem(poly) === null) return true;
    checks[check] = CHECK.FAILED;
    reasons.push({ code: PLACEMENT_REASON.GEOMETRY_NOT_COMPUTABLE, check });
    return false;
  };

  if (computable(footprint, "edit_area")) {
    const containment = containmentCertainty(envelope(0, footprint), candidate.area.polygon);
    if (containment === CERTAINTY.NO) {
      checks.edit_area = CHECK.FAILED;
      reasons.push({ code: PLACEMENT_REASON.OUT_OF_AREA, area_id: candidate.area.area_id });
    } else if (containment === CERTAINTY.UNCERTAIN) uncertain("edit_area", { area_id: candidate.area.area_id });
  }
  const bc = rules.building.clearance_m;
  const forBuilding = vehicleFootprint(candidate.center, heading, candidate.dims, bc);
  if (computable(forBuilding, "building")) {
    for (const b of buildings) {
      const contact = contactCertainty(envelope(bc, forBuilding), fixedPolygon(b.footprint));
      if (contact === CERTAINTY.YES) {
        checks.building = CHECK.FAILED;
        reasons.push(withClearance({ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: b.object_id }, bc));
      } else if (contact === CERTAINTY.UNCERTAIN) uncertain("building", { against_id: b.object_id });
    }
  }
  const vc = rules.vehicle.clearance_m;
  const forVehicle = vehicleFootprint(candidate.center, heading, candidate.dims, vc);
  if (computable(forVehicle, "vehicle")) {
    for (const o of others) {
      // 값이 일부만 있으면 원천 외곽으로 둔갑시키지 않고 불확실로 막는다.
      const contact = contactCertainty(envelope(vc, forVehicle), otherEnvelope(o));
      if (contact === CERTAINTY.YES) {
        checks.vehicle = CHECK.FAILED;
        reasons.push(withClearance({ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: o.placement_id }, vc));
      } else if (contact === CERTAINTY.UNCERTAIN) uncertain("vehicle", { against_id: o.placement_id });
    }
  }
  return { ok: reasons.length === 0, heading, footprint, checks, reasons };
}
