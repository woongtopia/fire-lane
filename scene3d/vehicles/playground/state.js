/* 독립 차량 조작 시험 상태. 실제 배치 승인·도로 통행 판정·공통 편집 정책이 아니다.
   site.bounds는 화면 범위일 뿐이다. 현재 표시 도로 면 안에 객체 외곽 전체가 있어야 하며 건물 외곽과 차량의
   모델별 치수의 직사각형이 닿아도 시험 배치를 거부한다. 건물 안쪽 구멍은 출입·높이가
   확인되지 않아 이 시험에서 사용하지 않는다. 분리된 MultiPolygon 면은 따로 검사한다.
   입력 자료와 기존 GIS 객체를 수정하지 않으며 상태는 메모리에 둔다. 영속 저장은 호출자가
   snapshot/prepareRestore로 연결하고 외부 기록도 현재 배치 조건을 다시 검사한다. */
import { vehicleFootprint } from "../../core/placement.js";
import { convexInsidePolygon, normalizeDeg, polygonsMeet } from "../../core/geometry.js";
import { polygonProblem } from "../../core/scene-package.js";
import { createHistory, undoTarget, EDIT_KIND, UNDO_ERROR } from "../../core/history.js";
import { isFireEngineProfile } from "../catalog.js";
import { createRoadPlacement } from "./road-placement.js";

const finitePoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const copyRecord = (record) => record ? {
  ...record, center_m: [...record.center_m], dimensions_m: { ...record.dimensions_m },
  ...(record.model_source === undefined ? {} : { model_source: structuredClone(record.model_source) }),
} : null;
const failure = (code, reason) => ({ ok: false, code, reason });
const failInput = (reason) => { throw new Error(`차량 시험 입력 오류: ${reason}`); };

// 공용 이력은 내부 확정 레코드의 identity와 placement_id를 사용한다.
// 어댑터 키는 내부에만 두어 기존 시험 화면의 id 형식·스냅샷은 유지한다.
function immutableRecord(value) {
  const record = copyRecord(value);
  Object.freeze(record.center_m);
  Object.freeze(record.dimensions_m);
  Object.defineProperty(record, "placement_id", { value: record.id });
  return Object.freeze(record);
}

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
export function createTrialState({ site, profile, profiles, roads = site?.roads } = {}) {
  const bounds = site?.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    failInput("site.bounds에 유효한 [최소 동, 최소 북, 최대 동, 최대 북]이 필요합니다.");
  }
  const trialBounds = [...bounds];
  const [minE, minN, maxE, maxN] = trialBounds;
  const area = [[minE, minN], [maxE, minN], [maxE, maxN], [minE, maxN]];
  if (polygonProblem(area)) failInput("표시 범위의 면적을 계산할 수 없습니다.");
  const inputs = profiles === undefined ? [profile] : profiles;
  if (!Array.isArray(inputs) || inputs.length === 0) failInput("profiles에 차량 모델이 필요합니다.");
  const models = new Map();
  inputs.forEach((input) => {
    const id = input?.model_id;
    if ((profiles !== undefined || id !== undefined) && (typeof id !== "string" || !id.trim())) {
      failInput("각 차량 모델에 고유한 model_id가 필요합니다.");
    }
    if (models.has(id)) failInput("차량 model_id가 중복되었습니다.");
    const sizeBasis = input?.size_basis === "BODY_ONLY" ? "BODY_ONLY" : "WITH_MIRRORS";
    const widthKey = sizeBasis === "BODY_ONLY" ? "body_width" : "mirror_width";
    const d = input?.dimensions_m;
    const dims = { length: d?.length, width: d?.[widthKey], height: d?.height };
    if (!Object.values(dims).every((value) => Number.isFinite(value) && value > 0)) {
      failInput(`profile의 length·${widthKey}·height에 양수 미터 치수가 필요합니다.`);
    }
    const objectRole = input?.object_role ?? (isFireEngineProfile(input) ? "fire_engine" : "obstruction");
    if (!["fire_engine", "obstruction"].includes(objectRole)) failInput("차량 object_role이 올바르지 않습니다.");
    models.set(id, { id, dims, sizeBasis, objectRole, label: input?.short_name || input?.name || "시험 차량",
      source: input?.source === undefined ? undefined : structuredClone(input.source) });
  });
  const defaultModelId = (profile ?? inputs[0])?.model_id;
  if (!models.has(defaultModelId)) failInput("기본 profile이 profiles에 등록되어 있지 않습니다.");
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

  let records = new Map();
  let history = createHistory();
  let roadPlacement = createRoadPlacement(roads);
  let nextId = 1;
  let applying = false;
  const busy = () => failure("VIEW_UPDATE_IN_PROGRESS", "화면 갱신을 마친 뒤 다시 조작해 주세요.");

  function check(center_m, heading_deg, excludeId = null, modelId = defaultModelId) {
    if (!finitePoint(center_m) || !Number.isFinite(heading_deg)) {
      return failure("INVALID_POSITION", "동·북 좌표와 방향을 유한한 숫자로 지정해 주세요.");
    }
    if (excludeId !== null && !records.has(excludeId)) {
      return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 이동할 수 있습니다.");
    }
    const moving = records.get(excludeId);
    if (!moving && !models.has(modelId)) return failure("UNKNOWN_VEHICLE_MODEL", "등록된 차량 모델을 선택해 주세요.");
    // 이동·회전은 현재 선택한 추가 모델이 아니라 이미 배치된 차량의 크기로 검사한다.
    const dims = moving?.dimensions_m ?? models.get(modelId).dims;
    return checkFootprint(center_m, heading_deg, dims, excludeId);
  }

  function checkFootprint(center_m, heading_deg, dims, excludeId = null,
    checker = roadPlacement, placements = records.values()) {
    if (!finitePoint(center_m) || !Number.isFinite(heading_deg)) {
      return failure("INVALID_POSITION", "동·북 좌표와 방향을 유한한 숫자로 지정해 주세요.");
    }
    const footprint = vehicleFootprint(center_m, heading_deg, dims);
    if (polygonProblem(footprint)) {
      return failure("GEOMETRY_NOT_COMPUTABLE", "이 좌표와 방향에서 객체 외곽을 계산할 수 없습니다.");
    }
    if (!convexInsidePolygon(footprint, area)) {
      return failure("OUT_OF_TRIAL_BOUNDS", "객체 전체가 시험 화면 범위 안에 들어와야 합니다.");
    }
    if (buildingExteriors.some((exterior) => polygonsMeet(footprint, exterior))) {
      return failure("OVERLAP_BUILDING", "건물 외곽과 겹치거나 닿습니다. 건물의 구멍·안뜰도 이번 시험에서는 배치하지 않습니다.");
    }
    const roadResult = checker.check(footprint);
    if (!roadResult.ok) return roadResult;
    for (const record of placements) {
      if (record.id === excludeId) continue;
      if (polygonsMeet(footprint, vehicleFootprint(record.center_m, record.heading_deg, record.dimensions_m))) {
        return record.source_kind === "OBSTACLE_TRIAL"
          ? failure("OVERLAP_TRIAL_OBSTACLE", "다른 시험 장애물의 외곽과 겹치거나 닿습니다.")
          : failure("OVERLAP_TRIAL_VEHICLE", "다른 시험 차량의 모델 치수 외곽과 겹치거나 닿습니다.");
      }
    }
    return { ok: true };
  }

  function checkObstacle(center_m, side_m) {
    if (!Number.isFinite(side_m) || side_m <= 0) {
      return failure("INVALID_OBSTACLE_SIZE", "장애물 한 변은 0보다 큰 유한한 미터 값이어야 합니다.");
    }
    return checkFootprint(center_m, 0, { length: side_m, width: side_m, height: side_m });
  }

  // 미리보기 검사도 확정 직전 검사도 현재 위치·방향에서 같은 외곽을 사용한다.
  // 차량 제원은 고정하며, 아직 확정하지 않은 치수는 기존 기록이나 이력에 쓰지 않는다.
  function checkObstacleResize(id, side_m) {
    const record = records.get(id);
    if (!record) return failure("UNKNOWN_TRIAL_OBSTACLE", "현재 시험에서 추가한 장애물을 선택해 주세요.");
    if (record.source_kind !== "OBSTACLE_TRIAL" || record.shape !== "cube") {
      return failure("OBSTACLE_RESIZE_ONLY", "정육면체 장애물만 크기를 변경할 수 있습니다. 차량 제원은 고정입니다.");
    }
    if (!Number.isFinite(side_m) || side_m <= 0) {
      return failure("INVALID_OBSTACLE_SIZE", "장애물 한 변은 0보다 큰 유한한 미터 값이어야 합니다.");
    }
    return checkFootprint(record.center_m, record.heading_deg,
      { length: side_m, width: side_m, height: side_m }, id);
  }

  function checkRecordsOnRoad(checker, placements) {
    for (const record of placements) {
      const result = checker.check(vehicleFootprint(record.center_m, record.heading_deg, record.dimensions_m));
      if (!result.ok) return { ...result, record_id: record.id, reason: `${record.label} · ${result.reason}` };
    }
    return { ok: true };
  }

  // 표시 방식마다 실제로 그리는 도로 면을 사용한다. 기존 객체가 도로를 벗어나면 전환하지 않는다.
  function setRoads(nextRoads) {
    if (applying) return busy();
    const next = createRoadPlacement(nextRoads);
    const result = checkRecordsOnRoad(next, records.values());
    if (!result.ok) return result;
    roadPlacement = next;
    return { ok: true };
  }

  // 파일의 외부 레코드를 기존 배치·이력과 분리해 검사한다. 화면 적용이 성공한 뒤에만
  // commit한다. 불러온 배치는 새 편집의 기준이며 이후 이동·회전·삭제는 기존 Undo를 쓴다.
  function prepareRestore(values, { roads: restoredRoads } = {}) {
    if (applying) return busy();
    if (!Array.isArray(values)) return failure("INVALID_RESTORE_RECORDS", "저장된 객체 목록이 올바르지 않습니다.");
    let checker;
    try { checker = restoredRoads === undefined ? roadPlacement : createRoadPlacement(restoredRoads); }
    catch { return failure("INVALID_RESTORE_ROADS", "저장 장면의 도로면을 확인할 수 없습니다."); }
    const candidates = new Map();
    let restoredNextId = nextId;
    for (const input of values) {
      const obstacle = input?.source_kind === "OBSTACLE_TRIAL";
      const idMatch = typeof input?.id === "string"
        ? input.id.match(obstacle ? /^trial-obstacle-([1-9]\d*)$/ : /^trial-vehicle-([1-9]\d*)$/) : null;
      const number = idMatch ? Number(idMatch[1]) : NaN;
      if (!idMatch || !Number.isSafeInteger(number) || number >= Number.MAX_SAFE_INTEGER || candidates.has(input.id)
          || (!obstacle && input.source_kind !== "VEHICLE_TRIAL")
          || typeof input.label !== "string" || !input.label.trim() || input.label.length > 256
          || input.value_status !== "TEST") {
        return failure("INVALID_RESTORE_RECORD", "저장된 객체의 ID·이름·종류가 올바르지 않거나 중복되었습니다.");
      }
      if (!finitePoint(input.center_m) || !Number.isFinite(input.heading_deg)
          || input.heading_deg < 0 || input.heading_deg >= 360) {
        return failure("INVALID_POSITION", "저장된 객체의 좌표·방향이 올바르지 않습니다.");
      }
      const dims = input.dimensions_m;
      if (!dims || ![dims.length, dims.width, dims.height].every(value => Number.isFinite(value) && value > 0)) {
        return failure("INVALID_RESTORE_SIZE", "저장된 객체 치수는 양수 미터 값이어야 합니다.");
      }
      let metadata;
      if (obstacle) {
        if (input.shape !== "cube" || input.object_role !== "obstruction"
            || dims.length !== dims.width || dims.width !== dims.height) {
          return failure("INVALID_OBSTACLE_SIZE", "저장된 장애물은 세 변이 같은 정육면체여야 합니다.");
        }
        metadata = { shape: "cube", object_role: "obstruction" };
      } else {
        const model = models.get(input.model_id);
        if (!model) return failure("UNKNOWN_VEHICLE_MODEL", "저장된 차량 모델이 현재 장면에 없습니다.");
        if (input.size_basis !== model.sizeBasis || input.object_role !== model.objectRole
            || Object.keys(model.dims).some(key => dims[key] !== model.dims[key])) {
          return failure("VEHICLE_DIMENSIONS_MISMATCH", "저장된 차량의 치수·역할이 현재 차종의 고정 제원과 다릅니다.");
        }
        metadata = { ...(model.id === undefined ? {} : { model_id: model.id }),
          size_basis: model.sizeBasis, object_role: model.objectRole,
          ...(model.source === undefined ? {} : { model_source: model.source }) };
      }
      const result = checkFootprint(input.center_m, input.heading_deg, dims, null, checker, candidates.values());
      if (!result.ok) return { ...result, record_id: input.id };
      const record = immutableRecord({ id: input.id, label: input.label,
        center_m: input.center_m, heading_deg: input.heading_deg,
        dimensions_m: { length: dims.length, width: dims.width, height: dims.height },
        source_kind: input.source_kind, value_status: "TEST", ...metadata });
      candidates.set(record.id, record);
      restoredNextId = Math.max(restoredNextId, number + 1);
    }
    const restoredHistory = createHistory();
    let committed = false;
    return { ok: true, records: [...candidates.values()].map(copyRecord), commit() {
      if (committed) return;
      records = candidates;
      history = restoredHistory;
      roadPlacement = checker;
      nextId = restoredNextId;
      committed = true;
    } };
  }

  // 화면 적용이 실패하면 저장하지 않는다. apply는 동기 함수이며 전달된 복사본으로만 작업한다.
  function applyView(apply, record) {
    try {
      applying = true;
      apply(copyRecord(record));
      return { ok: true };
    } catch {
      return failure("VIEW_UPDATE_FAILED", "차량 화면을 갱신하지 못해 기존 시험 배치를 유지했습니다.");
    } finally {
      applying = false;
    }
  }

  function add(center_m, heading_deg, apply = () => {}, modelId = defaultModelId) {
    if (applying) return busy();
    if (!Number.isSafeInteger(nextId) || nextId >= Number.MAX_SAFE_INTEGER) {
      return failure("OBJECT_ID_EXHAUSTED", "이 장면에서 사용할 객체 번호를 모두 사용했습니다.");
    }
    const result = check(center_m, heading_deg, null, modelId);
    if (!result.ok) return result;
    const model = models.get(modelId);
    const n = nextId;
    const record = immutableRecord({
      id: `trial-vehicle-${n}`, label: `${model.label} ${n}`,
      ...(model.id === undefined ? {} : { model_id: model.id }),
      center_m: [...center_m], heading_deg: normalizeDeg(heading_deg),
      dimensions_m: { ...model.dims }, source_kind: "VEHICLE_TRIAL",
      size_basis: model.sizeBasis, value_status: "TEST", object_role: model.objectRole,
      ...(model.source === undefined ? {} : { model_source: model.source }),
    });
    const applied = applyView(apply, record);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.ADD, null, record, records.size);
    records.set(record.id, record);
    nextId++;
    return { ok: true, record: copyRecord(record) };
  }

  /** 드래그로 정한 한 변을 세 축에 같이 적용하는 시험 정육면체. 실물 제원이 아니다. */
  function addObstacle(center_m, side_m, apply = () => {}) {
    if (applying) return busy();
    if (!Number.isSafeInteger(nextId) || nextId >= Number.MAX_SAFE_INTEGER) {
      return failure("OBJECT_ID_EXHAUSTED", "이 장면에서 사용할 객체 번호를 모두 사용했습니다.");
    }
    const result = checkObstacle(center_m, side_m);
    if (!result.ok) return result;
    const record = immutableRecord({
      id: `trial-obstacle-${nextId}`, label: `정육면체 장애물 ${nextId}`,
      center_m: [...center_m], heading_deg: 0,
      dimensions_m: { length: side_m, width: side_m, height: side_m },
      source_kind: "OBSTACLE_TRIAL", object_role: "obstruction", shape: "cube", value_status: "TEST",
    });
    const applied = applyView(apply, record);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.ADD, null, record, records.size);
    records.set(record.id, record);
    nextId++;
    return { ok: true, record: copyRecord(record) };
  }

  /** 정육면체의 한 변을 세 축에 같이 적용한다. 중심·방향·ID는 바꾸지 않는다. */
  function resizeObstacle(id, side_m, apply = () => {}) {
    if (applying) return busy();
    const result = checkObstacleResize(id, side_m);
    if (!result.ok) return result;
    const record = records.get(id);
    if (Object.values(record.dimensions_m).every((value) => value === side_m)) {
      return { ok: true, record: copyRecord(record), changed: false };
    }
    const resized = immutableRecord({ ...record,
      dimensions_m: { length: side_m, width: side_m, height: side_m } });
    const applied = applyView(apply, resized);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.RESIZE, record, resized, [...records.keys()].indexOf(id));
    records.set(id, resized);
    return { ok: true, record: copyRecord(resized), changed: true };
  }

  function move(id, center_m, apply = () => {}) {
    if (applying) return busy();
    const record = records.get(id);
    if (!record) return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 이동할 수 있습니다.");
    const result = check(center_m, record.heading_deg, id);
    if (!result.ok) return result;
    if (record.center_m.every((coordinate, axis) => coordinate === center_m[axis])) {
      return { ok: true, record: copyRecord(record), changed: false };
    }
    const moved = immutableRecord({ ...record, center_m: [...center_m] });
    const applied = applyView(apply, moved);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.MOVE, record, moved, [...records.keys()].indexOf(id));
    records.set(id, moved);
    return { ok: true, record: copyRecord(moved) };
  }

  function remove(id, apply = () => {}) {
    if (applying) return busy();
    const record = records.get(id);
    if (!record) return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 삭제할 수 있습니다.");
    const applied = applyView(apply, record);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.DELETE, record, null, [...records.keys()].indexOf(id));
    records.delete(id);
    return { ok: true, record: copyRecord(record) };
  }

  /** 같은 중심에서 절대 방위각(북 0, 시계 방향)으로 돌린다. 회전 단계는 UI가 정한다. */
  function rotate(id, heading_deg, apply = () => {}) {
    if (applying) return busy();
    const record = records.get(id);
    if (!record) return failure("UNKNOWN_TRIAL_VEHICLE", "현재 시험에서 추가한 차량만 회전할 수 있습니다.");
    // 잘못된 입력을 0 등으로 강제 변환하지 않고 기존 check의 입력 검사로 보낸다.
    const heading = Number.isFinite(heading_deg) ? normalizeDeg(heading_deg) : heading_deg;
    const result = check(record.center_m, heading, id);
    if (!result.ok) return result;
    if (record.heading_deg === heading) {
      return { ok: true, record: copyRecord(record), changed: false };
    }
    const rotated = immutableRecord({ ...record, heading_deg: heading });
    const applied = applyView(apply, rotated);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.ROTATE, record, rotated, [...records.keys()].indexOf(id));
    records.set(id, rotated);
    return { ok: true, record: copyRecord(rotated), changed: true };
  }

  function undo(apply = () => {}) {
    if (applying) return busy();
    const entry = history.peek();
    if (!entry) return failure(UNDO_ERROR.EMPTY, "되돌릴 차량 조작이 없습니다.");
    const before = [...records.values()];
    // 역연산과 순서 검증은 기존 공용 구현을 그대로 사용한다.
    const target = undoTarget(entry, before);
    if (!target) return failure("UNDO_STATE_MISMATCH", "현재 차량 상태가 이력과 달라 되돌릴 수 없습니다.");
    // 표시 전환 뒤 과거 위치를 복원할 때도 현재 도로를 벗어나는 배치를 만들지 않는다.
    const roadResult = checkRecordsOnRoad(roadPlacement, target);
    if (!roadResult.ok) return roadResult;
    const record = entry.kind === EDIT_KIND.ADD ? entry.after : entry.before;
    try {
      applying = true;
      apply({ kind: entry.kind, record: copyRecord(record), index: entry.index,
        before: before.map(copyRecord), target: target.map(copyRecord) });
    } catch {
      return failure(UNDO_ERROR.VIEW_UNDO_FAILED, "화면을 복원하지 못해 차량 상태와 되돌리기 이력을 유지했습니다.");
    } finally {
      applying = false;
    }
    history.consume(entry);
    records.clear();
    target.forEach((placement) => records.set(placement.id, placement));
    // ID 발급 순서는 되돌리지 않는다. 삭제를 복원할 때에는 기존 ID와 배열 순서가 살아난다.
    return { ok: true, operation: entry.kind, record: copyRecord(record) };
  }

  return {
    snapshot: () => ({
      placements: [...records.values()].map(copyRecord),
      source_kind: "VEHICLE_TRIAL", value_status: "TEST", storage: "MEMORY_ONLY",
      area_basis: "DISPLAY_ROAD_SURFACE", road_check: "DISPLAY_ROAD_UNION_CONTAINMENT", bounds: [...trialBounds],
    }),
    check, add, checkObstacle, addObstacle, checkObstacleResize, resizeObstacle,
    move, rotate, remove, undo, setRoads, prepareRestore, undoInfo: () => history.info(),
    get: (id) => copyRecord(records.get(id)),
  };
}
