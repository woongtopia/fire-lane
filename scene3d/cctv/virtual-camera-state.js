/* 사용자 설치 CCTV의 메모리 배치. 원본 GIS 지점·실제 설치/통행 정책은 바꾸지 않는다. */
import { createRoadPlacement } from "../vehicles/playground/road-placement.js";
import { polygonsMeet } from "../core/geometry.js";
import { polygonProblem } from "../core/scene-package.js";
import { createHistory, undoTarget, EDIT_KIND, UNDO_ERROR } from "../core/history.js";

// display.js의 위치 표시용 지주 하단 반경 0.14m를 감싸는 정사각형이다.
// 실제 장비의 기초 크기나 회전하는 하우징의 충돌 외곽을 뜻하지 않는다.
export const VIRTUAL_CAMERA_BASE_HALF_M = 0.14;
const finitePoint = (p) => Array.isArray(p) && p.length === 2 && Array.from(p).every(Number.isFinite);
const validHeading = (n) => Number.isFinite(n) && n >= 0 && n < 360;
const validSession = (value) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
const failure = (code, reason) => ({ ok: false, code, reason });
const copy = (record) => record ? { ...record, position: record.position.slice() } : null;
const inputError = (reason) => { throw new Error(`가상 CCTV 입력 오류: ${reason}`); };

function immutableRecord(value) {
  const record = copy(value);
  Object.freeze(record.position);
  Object.defineProperty(record, "placement_id", { value: record.id });
  return Object.freeze(record);
}

export function virtualCameraFootprint(position) {
  if (!finitePoint(position)) return null;
  const [e, n] = position, r = VIRTUAL_CAMERA_BASE_HALF_M;
  return [[e - r, n - r], [e + r, n - r], [e + r, n + r], [e - r, n + r]];
}

function copyBuildingExteriors(buildings) {
  if (!Array.isArray(buildings)) inputError("건물 목록이 필요합니다.");
  const exteriors = [];
  for (const building of buildings) {
    if (!Array.isArray(building?.polygons) || !building.polygons.length) inputError("건물 외곽이 없습니다.");
    for (const polygon of building.polygons) {
      if (!Array.isArray(polygon) || !polygon.length) inputError("건물 링이 없습니다.");
      polygon.forEach((ring, index) => {
        if (!Array.isArray(ring) || !Array.from(ring).every(finitePoint)) inputError("건물 좌표가 유효하지 않습니다.");
        const copied = ring.map((p) => p.slice());
        if (copied.length > 1 && copied[0].every((v, i) => v === copied.at(-1)[i])) copied.pop();
        if (polygonProblem(copied)) inputError("건물 외곽이 유효하지 않습니다.");
        // 기존 차량 시험과 같이 확인되지 않은 건물 안뜰은 배치 대상으로 사용하지 않는다.
        if (index === 0) exteriors.push(copied);
      });
    }
  }
  return exteriors;
}

/** check는 미리보기용 순수 검사다. 변경은 유효한 확정과 화면 적용 성공 뒤에만 기록한다. */
export function createVirtualCameraState({ roads, firstNumber, sessionId, bounds, buildings = [],
  createSessionId = () => globalThis.crypto.randomUUID() } = {}) {
  if (!Number.isInteger(firstNumber) || firstNumber < 1 || firstNumber > 999999) inputError("첫 CCTV 번호가 유효하지 않습니다.");
  if (!validSession(sessionId)) inputError("유효한 설치 세션 ID가 필요합니다.");
  if (typeof createSessionId !== "function") inputError("설치 세션 ID 생성기가 필요합니다.");
  if (bounds !== undefined && (!Array.isArray(bounds) || bounds.length !== 4
      || !Array.from(bounds).every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3])) {
    inputError("장면 범위가 유효하지 않습니다.");
  }
  const sceneBounds = bounds?.slice(), buildingExteriors = copyBuildingExteriors(buildings);
  let records = new Map(), history = createHistory();
  const issuedIds = new Set();
  let roadPlacement = createRoadPlacement(roads), nextNumber = firstNumber, nextDisplayNumber = 1, applying = false;
  const busy = () => failure("VIEW_UPDATE_IN_PROGRESS", "CCTV 화면 갱신을 마친 뒤 다시 조작해 주세요.");
  const unknown = () => failure("UNKNOWN_VIRTUAL_CAMERA", "현재 설치한 가상 CCTV를 선택해 주세요.");

  function check(position, checker = roadPlacement) {
    if (!finitePoint(position)) return failure("INVALID_POSITION", "유효한 동·북 좌표가 필요합니다.");
    const footprint = virtualCameraFootprint(position);
    if (polygonProblem(footprint)) return failure("GEOMETRY_NOT_COMPUTABLE", "이 좌표에서 CCTV 지주 외곽을 계산할 수 없습니다.");
    if (sceneBounds && footprint.some(([e, n]) => e < sceneBounds[0] || n < sceneBounds[1]
        || e > sceneBounds[2] || n > sceneBounds[3])) {
      return failure("OUT_OF_TRIAL_BOUNDS", "CCTV 지주가 장면 범위 안에 있어야 합니다.");
    }
    if (buildingExteriors.some((exterior) => polygonsMeet(footprint, exterior))) {
      return failure("OVERLAP_BUILDING", "CCTV 지주가 건물 외곽과 겹치거나 닿습니다.");
    }
    const result = checker.check(footprint);
    return result.ok ? result : { ...result, reason: `CCTV 설치 불가 · ${result.reason}` };
  }

  function applyView(apply, value) {
    try {
      applying = true;
      apply(Array.isArray(value) ? value.map(copy) : copy(value));
      return { ok: true };
    } catch {
      return failure("VIEW_UPDATE_FAILED", "CCTV 화면을 갱신하지 못해 기존 배치와 이력을 유지했습니다.");
    } finally { applying = false; }
  }

  function add(position, heading, apply = () => {}) {
    if (applying) return busy();
    if (!validHeading(heading)) return failure("INVALID_HEADING", "방향은 0° 이상 360° 미만의 유한한 값이어야 합니다.");
    const result = check(position);
    if (!result.ok) return result;
    if (nextNumber > 999999 || nextDisplayNumber > 999999) {
      return failure("CAMERA_NUMBER_EXHAUSTED", "이 세션에서 사용할 CCTV 번호를 모두 사용했습니다.");
    }
    // 저장 번호는 기존 GCTV와 분리하고, 화면에서 보이는 가상 CCTV 번호만 1부터 시작한다.
    const record = immutableRecord({ id: `virtual-cctv-${sessionId}-${nextNumber}`, number: nextNumber,
      display_number: nextDisplayNumber,
      session_id: sessionId, position, heading_deg: heading });
    const applied = applyView(apply, record);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.ADD, null, record, records.size);
    records.set(record.id, record);
    issuedIds.add(record.id);
    nextNumber++;
    nextDisplayNumber++;
    return { ok: true, record: copy(record), changed: true };
  }

  function edit(id, position, heading, kind, apply) {
    if (applying) return busy();
    const before = records.get(id);
    if (!before) return unknown();
    if (!validHeading(heading)) return failure("INVALID_HEADING", "방향은 0° 이상 360° 미만의 유한한 값이어야 합니다.");
    const result = check(position);
    if (!result.ok) return result;
    if (before.heading_deg === heading && before.position.every((v, i) => v === position[i])) {
      return { ok: true, record: copy(before), changed: false };
    }
    // 서버에 등록한 위치·방향은 덮어쓰지 않는다. 확정 편집은 새 설치 ID를 쓰되
    // 화면 번호·촬영 폴더 번호는 유지하고 Undo는 이전 레코드와 ID를 복원한다.
    let nextSession;
    try { nextSession = createSessionId(); } catch { /* 실패는 배치와 이력을 보존한다. */ }
    const nextId = validSession(nextSession) ? `virtual-cctv-${nextSession}-${before.number}` : null;
    if (!nextId || issuedIds.has(nextId)) {
      return failure("CAMERA_ID_UNAVAILABLE", "새 CCTV 설치 ID를 만들지 못해 기존 배치를 유지했습니다.");
    }
    const after = immutableRecord({ ...before, id: nextId, session_id: nextSession, position, heading_deg: heading });
    const applied = applyView(apply, after);
    if (!applied.ok) return applied;
    history.record(kind, before, after, [...records.keys()].indexOf(id));
    records = new Map([...records].map(([key, record]) => key === id ? [after.id, after] : [key, record]));
    issuedIds.add(after.id);
    return { ok: true, record: copy(after), changed: true };
  }

  function remove(id, apply = () => {}) {
    if (applying) return busy();
    const before = records.get(id);
    if (!before) return unknown();
    const applied = applyView(apply, before);
    if (!applied.ok) return applied;
    history.record(EDIT_KIND.DELETE, before, null, [...records.keys()].indexOf(id));
    records.delete(id);
    return { ok: true, record: copy(before), changed: true };
  }

  function checkRecords(checker, values) {
    for (const record of values) {
      const result = check(record.position, checker);
      if (!result.ok) return { ...result, record_id: record.id };
    }
    return { ok: true };
  }

  function undo(apply = () => {}) {
    if (applying) return busy();
    const entry = history.peek();
    if (!entry) return failure(UNDO_ERROR.EMPTY, "되돌릴 CCTV 편집이 없습니다.");
    const target = undoTarget(entry, [...records.values()]);
    if (!target) return failure("UNDO_STATE_MISMATCH", "CCTV 배치와 이력이 맞지 않아 되돌릴 수 없습니다.");
    const result = checkRecords(roadPlacement, target);
    if (!result.ok) return result;
    const applied = applyView(apply, target);
    if (!applied.ok) return applied;
    records.clear();
    for (const record of target) records.set(record.id, record);
    history.consume(entry);
    return { ok: true, records: target.map(copy), kind: entry.kind, record: copy(entry.before), changed: true };
  }

  // 위치를 먼저 모두 검사하고 ID·설치 세션을 보존한 후보만 만든다.
  // 호출자는 화면 복원 후 commit한다. 준비 실패/취소는 현재 배치와 Undo에 영향을 주지 않는다.
  function prepareRestore(values, { roads: restoredRoads } = {}) {
    if (applying) return busy();
    if (!Array.isArray(values)) return failure("INVALID_RESTORE_CAMERAS", "저장된 가상 CCTV 목록이 올바르지 않습니다.");
    let checker;
    try { checker = restoredRoads === undefined ? roadPlacement : createRoadPlacement(restoredRoads); }
    catch { return failure("INVALID_RESTORE_ROADS", "저장 장면의 CCTV 설치 도로면을 확인할 수 없습니다."); }
    const candidates = new Map(), numbers = new Set(), displayNumbers = new Set();
    let restoredNextNumber = nextNumber, restoredNextDisplayNumber = nextDisplayNumber;
    for (const input of values) {
      if (!input || !validSession(input.session_id)
          || !Number.isInteger(input.number) || input.number < firstNumber || input.number > 999999
          || !Number.isInteger(input.display_number) || input.display_number < 1 || input.display_number > 999999
          || input.id !== `virtual-cctv-${input.session_id}-${input.number}`
          || candidates.has(input.id) || numbers.has(input.number) || displayNumbers.has(input.display_number)) {
        return failure("INVALID_RESTORE_CAMERA", "저장된 가상 CCTV의 ID·번호·설치 세션이 올바르지 않거나 중복되었습니다.");
      }
      if (!validHeading(input.heading_deg)) return failure("INVALID_HEADING", "저장된 CCTV 방향이 올바르지 않습니다.");
      const result = check(input.position, checker);
      if (!result.ok) return { ...result, record_id: input.id };
      const record = immutableRecord({ id: input.id, number: input.number, display_number: input.display_number,
        session_id: input.session_id, position: input.position, heading_deg: input.heading_deg });
      candidates.set(record.id, record);
      numbers.add(record.number);
      displayNumbers.add(record.display_number);
      restoredNextNumber = Math.max(restoredNextNumber, record.number + 1);
      restoredNextDisplayNumber = Math.max(restoredNextDisplayNumber, record.display_number + 1);
    }
    const restoredHistory = createHistory();
    let committed = false;
    return { ok: true, records: [...candidates.values()].map(copy), commit() {
      if (committed) return;
      records = candidates;
      for (const record of candidates.values()) issuedIds.add(record.id);
      history = restoredHistory;
      roadPlacement = checker;
      nextNumber = restoredNextNumber;
      nextDisplayNumber = restoredNextDisplayNumber;
      committed = true;
    } };
  }

  return {
    list: () => [...records.values()].map(copy),
    get: (id) => copy(records.get(id)),
    check: (position) => check(position),
    add,
    move: (id, position, apply = () => {}) => edit(id, position, records.get(id)?.heading_deg, EDIT_KIND.MOVE, apply),
    rotate: (id, heading, apply = () => {}) => edit(id, records.get(id)?.position, heading, EDIT_KIND.ROTATE, apply),
    remove, undo, prepareRestore,
    canUndo: () => history.peek() !== null,
    historyInfo: () => history.info(),
    setRoads(nextRoads) {
      if (applying) return busy();
      const next = createRoadPlacement(nextRoads), result = checkRecords(next, records.values());
      if (!result.ok) return result;
      roadPlacement = next;
      return { ok: true };
    },
  };
}
