/* 독립 차량 조작 시험 상태. 실제 배치 승인·도로 통행 판정·공통 편집 정책이 아니다.
   site.bounds는 화면 범위일 뿐 도로/주차 허용 구역이 아니다. 건물 외곽과 차량의
   미러 포함 직사각형이 닿아도 시험 배치를 거부한다. 건물 안쪽 구멍은 출입·높이가
   확인되지 않아 이 시험에서 사용하지 않는다. 분리된 MultiPolygon 면은 따로 검사한다.
   입력 자료와 기존 GIS 객체를 수정하지 않으며 상태는 메모리에만 두고 새로고침 시 버린다. */
import { vehicleFootprint } from "../../core/placement.js";
import { convexInsidePolygon, polygonsMeet } from "../../core/geometry.js";
import { polygonProblem } from "../../core/scene-package.js";

const finitePoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const copyRecord = (record) => record ? {
  ...record, center_m: [...record.center_m], dimensions_m: { ...record.dimensions_m },
} : null;
const failure = (code, reason) => ({ ok: false, code, reason });
const failInput = (reason) => { throw new Error(`차량 시험 입력 오류: ${reason}`); };

// GIS 닫힌 링의 마지막 반복점만 제거한다. 원본 배열·좌표는 공유하지 않는다.
function copyRing(ring, path) {
  if (!Array.isArray(ring) || !ring.every(finitePoint)) failInput(`${path}의 좌표가 유효하지 않습니다.`);
  const result = ring.map((point) => [...point]);
  if (result.length > 1 && result[0].every((n, axis) => n === result.at(-1)[axis])) result.pop();
  const problem = polygonProblem(result);
  if (problem) failInput(`${path}: ${problem}`);
  return result;
}

/** site와 profile 모두 명시적으로 공급한다. 치수·좌표·방향 기본값을 추측하지 않는다. */
export function createTrialState({ site, profile } = {}) {
  const bounds = site?.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    failInput("site.bounds에 유효한 [최소 동, 최소 북, 최대 동, 최대 북]이 필요합니다.");
  }
  const trialBounds = [...bounds];
  const [minE, minN, maxE, maxN] = trialBounds;
  const area = [[minE, minN], [maxE, minN], [maxE, maxN], [minE, maxN]];
  if (polygonProblem(area)) failInput("표시 범위의 면적을 계산할 수 없습니다.");
  const inputDims = profile?.dimensions_m;
  const dims = { length: inputDims?.length, width: inputDims?.mirror_width, height: inputDims?.height };
  if (!Object.values(dims).every((value) => Number.isFinite(value) && value > 0)) {
    failInput("profile의 length·mirror_width·height에 양수 미터 치수가 필요합니다.");
  }
  if (!Array.isArray(site?.buildings)) failInput("site.buildings를 명시해야 합니다(없으면 빈 배열).");
  const buildingExteriors = [];
  site.buildings.forEach((building, i) => {
    if (!Array.isArray(building?.polygons) || building.polygons.length === 0) {
      failInput(`buildings[${i}].polygons에 건물 외곽이 없습니다.`);
    }
    building.polygons.forEach((polygon, j) => {
      if (!Array.isArray(polygon) || polygon.length === 0) failInput(`buildings[${i}].polygons[${j}]의 링이 없습니다.`);
      polygon.forEach((ring, k) => {
        const copied = copyRing(ring, `buildings[${i}].polygons[${j}][${k}]`);
        // 내부 링도 검증하되 외곽에서 빼지 않는다. 구멍/안뜰은 이 시험의 배치 대상에서 제외한다.
        if (k === 0) buildingExteriors.push(copied);
      });
    });
  });

  const records = new Map();
  let nextId = 1;

  function check(center_m, heading_deg, excludeId = null) {
    if (!finitePoint(center_m) || !Number.isFinite(heading_deg)) {
      return failure("INVALID_POSITION", "동·북 좌표와 방향을 유한한 숫자로 지정해 주세요.");
    }
    if (excludeId !== null && !records.has(excludeId)) {
      return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 이동할 수 있습니다.");
    }
    const footprint = vehicleFootprint(center_m, heading_deg, dims);
    if (polygonProblem(footprint)) {
      return failure("GEOMETRY_NOT_COMPUTABLE", "이 좌표와 방향에서 차량 외곽을 계산할 수 없습니다.");
    }
    if (!convexInsidePolygon(footprint, area)) {
      return failure("OUT_OF_TRIAL_BOUNDS", "차량 전체가 시험 화면 범위 안에 들어와야 합니다.");
    }
    if (buildingExteriors.some((exterior) => polygonsMeet(footprint, exterior))) {
      return failure("OVERLAP_BUILDING", "건물 외곽과 겹치거나 닿습니다. 건물의 구멍·안뜰도 이번 시험에서는 배치하지 않습니다.");
    }
    for (const record of records.values()) {
      if (record.id === excludeId) continue;
      if (polygonsMeet(footprint, vehicleFootprint(record.center_m, record.heading_deg, dims))) {
        return failure("OVERLAP_TRIAL_VEHICLE", "다른 시험 차량의 미러 포함 외곽과 겹치거나 닿습니다.");
      }
    }
    return { ok: true };
  }

  // 화면 적용이 실패하면 저장하지 않는다. apply는 동기 함수이며 전달된 복사본으로만 작업한다.
  function applyView(apply, record) {
    try {
      apply(copyRecord(record));
      return { ok: true };
    } catch {
      return failure("VIEW_UPDATE_FAILED", "차량 화면을 갱신하지 못해 기존 시험 배치를 유지했습니다.");
    }
  }

  function add(center_m, heading_deg, apply = () => {}) {
    const result = check(center_m, heading_deg);
    if (!result.ok) return result;
    const n = nextId;
    const record = {
      id: `trial-vehicle-${n}`, label: `시험 차량 ${n}`,
      center_m: [...center_m], heading_deg: ((heading_deg % 360) + 360) % 360,
      dimensions_m: { ...dims }, source_kind: "VEHICLE_TRIAL",
      size_basis: "WITH_MIRRORS", value_status: "TEST",
    };
    const applied = applyView(apply, record);
    if (!applied.ok) return applied;
    records.set(record.id, record);
    nextId++;
    return { ok: true, record: copyRecord(record) };
  }

  function move(id, center_m, apply = () => {}) {
    const record = records.get(id);
    if (!record) return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 이동할 수 있습니다.");
    const result = check(center_m, record.heading_deg, id);
    if (!result.ok) return result;
    const moved = { ...record, center_m: [...center_m] };
    const applied = applyView(apply, moved);
    if (!applied.ok) return applied;
    records.set(id, moved);
    return { ok: true, record: copyRecord(moved) };
  }

  function remove(id, apply = () => {}) {
    const record = records.get(id);
    if (!record) return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 삭제할 수 있습니다.");
    const applied = applyView(apply, record);
    if (!applied.ok) return applied;
    records.delete(id);
    return { ok: true, record: copyRecord(record) };
  }

  return {
    snapshot: () => ({
      placements: [...records.values()].map(copyRecord),
      source_kind: "VEHICLE_TRIAL", value_status: "TEST", storage: "MEMORY_ONLY",
      area_basis: "SITE_DISPLAY_BOUNDS", road_check: "NOT_CHECKED", bounds: [...trialBounds],
    }),
    check, add, move, remove, get: (id) => copyRecord(records.get(id)),
  };
}
