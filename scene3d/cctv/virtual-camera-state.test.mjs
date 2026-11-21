import assert from "node:assert/strict";
import test from "node:test";
import { createVirtualCameraState, virtualCameraFootprint } from "./virtual-camera-state.js";

// 합성 도로·건물에서 편집의 허용/거부와 이력 보존을 검사한다. 실측 설치 검증은 아니다.
const rect = (l, b, r, t) => [[l, b], [r, b], [r, t], [l, t]];
const road = (polygons = [[rect(-10, -10, 10, 10)]]) => ({ id: "road", width_display: {
  status: "GIS_DERIVED_MIN_WIDTH", width_m: 20, polygons,
} });
const state = (options = {}) => createVirtualCameraState({ roads: [road()], firstNumber: 105,
  sessionId: "test-session", bounds: [-20, -20, 20, 20], ...options });
const snapshot = (s) => ({ records: s.list(), history: s.historyInfo() });
const freeze = (value) => {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};

test("도로에 지주 전체가 포함될 때만 설치하며 경계 밖·구멍·미확인 도로를 거부한다", () => {
  const s = state({ roads: [road([[rect(-2, -2, 2, 2), rect(-0.1, -0.1, 0.1, 0.1)]])] });
  assert.equal(s.add([1, 1], 0).ok, true);
  const before = snapshot(s);
  for (const point of [[0, 0], [1.9, 0], [4, 0]]) {
    assert.equal(s.add(point, 0).code, "OUTSIDE_ROAD");
    assert.deepEqual(snapshot(s), before);
  }
  assert.equal(state({ roads: [] }).add([0, 0], 0).code, "ROAD_GEOMETRY_UNAVAILABLE");
});

test("공유 도로 경계를 지나는 지주를 허용하고 두 도로 사이의 미세 틈은 거부한다", () => {
  const left = road([[rect(-2, -2, 0, 2)]]), right = road([[rect(0, -2, 2, 2)]]);
  assert.equal(state({ roads: [left, right] }).add([0, 0], 120).ok, true);
  const gap = road([[rect(Number.EPSILON, -2, 2, 2)]]);
  assert.equal(state({ roads: [left, gap] }).add([0, 0], 120).code, "OUTSIDE_ROAD");
});

test("잘못된 좌표·방향은 설치/이동/회전 이력을 변경하지 않는다", () => {
  const s = state(), record = s.add([0, 0], 30).record, before = snapshot(s);
  for (const position of [null, [], [0], [0, 0, 0], [NaN, 0], [Infinity, 0], ["0", 0], new Array(2)]) {
    assert.equal(s.add(position, 0).code, "INVALID_POSITION");
    assert.equal(s.move(record.id, position).code, "INVALID_POSITION");
    assert.deepEqual(snapshot(s), before);
  }
  for (const heading of [-1, 360, NaN, Infinity, "20", null]) {
    assert.equal(s.add([1, 1], heading).code, "INVALID_HEADING");
    assert.equal(s.rotate(record.id, heading).code, "INVALID_HEADING");
    assert.deepEqual(snapshot(s), before);
  }
  assert.equal(s.move("missing", [1, 1]).code, "UNKNOWN_VIRTUAL_CAMERA");
  assert.equal(s.rotate("missing", 20).code, "UNKNOWN_VIRTUAL_CAMERA");
  assert.equal(s.remove("missing").code, "UNKNOWN_VIRTUAL_CAMERA");
  assert.deepEqual(snapshot(s), before);
});

test("건물 외곽·안뜰과 장면 범위를 벗어난 설치를 거부하고 원본 자료를 보존한다", () => {
  const roads = freeze([road()]), buildings = freeze([{ polygons: [[rect(1, 1, 4, 4), rect(2, 2, 3, 3)]] }]);
  const bounds = freeze([-5, -5, 5, 5]), inputs = JSON.stringify({ roads, buildings, bounds });
  const s = state({ roads, buildings, bounds });
  assert.equal(s.check([2.5, 2.5]).code, "OVERLAP_BUILDING");
  assert.equal(s.add([1, 2], 0).code, "OVERLAP_BUILDING");
  assert.equal(s.add([4.9, 0], 0).code, "OUT_OF_TRIAL_BOUNDS");
  assert.equal(s.add([0, 0], 45).ok, true);
  assert.equal(JSON.stringify({ roads, buildings, bounds }), inputs);
});

test("미리보기·거부·동일 위치/방향은 기록하지 않고 성공한 이동·회전만 역순으로 되돌린다", () => {
  const s = state(), record = s.add([0, 0], 30).record, original = snapshot(s);
  assert.equal(s.check([1, 1]).ok, true);
  assert.equal(s.check([11, 11]).ok, false);
  assert.equal(s.move(record.id, [0, 0]).changed, false);
  assert.equal(s.rotate(record.id, 30).changed, false);
  assert.equal(s.move(record.id, [10, 10]).ok, false);
  assert.deepEqual(snapshot(s), original);
  const moved = s.move(record.id, [2, 3]);
  assert.equal(moved.ok, true);
  assert.notEqual(moved.record.id, record.id);
  assert.notEqual(moved.record.session_id, record.session_id);
  assert.equal(s.get(record.id), null);
  const rotated = s.rotate(moved.record.id, 210);
  assert.equal(rotated.ok, true);
  assert.notEqual(rotated.record.id, moved.record.id);
  assert.equal(rotated.record.number, record.number);
  assert.equal(rotated.record.display_number, record.display_number);
  assert.equal(s.undo().kind, "ROTATE");
  assert.deepEqual(s.get(moved.record.id), moved.record);
  assert.equal(s.get(rotated.record.id), null);
  assert.equal(s.undo().kind, "MOVE");
  assert.deepEqual(snapshot(s), original);
  assert.equal(s.undo().kind, "ADD");
  assert.deepEqual(s.list(), []);
  assert.equal(s.canUndo(), false);
  assert.equal(s.undo().code, "UNDO_HISTORY_EMPTY");
});

test("삭제 Undo는 ID·번호·세션·위치·방향과 목록 순서를 복원한다", () => {
  const s = state(), a = s.add([0, 0], 0).record;
  s.add([1, 0], 80); s.add([2, 0], 130);
  const before = snapshot(s);
  assert.equal(s.remove(a.id).ok, true);
  assert.equal(s.undo().kind, "DELETE");
  assert.deepEqual(snapshot(s), before);
});

test("표시 번호는 1부터 시작하고 저장 번호와 함께 삭제·설치 Undo 뒤에도 재사용하지 않는다", () => {
  const s = state();
  const first = s.add([0, 0], 0).record;
  assert.equal(first.number, 105);
  assert.equal(first.display_number, 1);
  assert.equal(first.id, "virtual-cctv-test-session-105");
  s.undo();
  const second = s.add([0, 0], 0).record;
  assert.equal(second.number, 106);
  assert.equal(second.display_number, 2);
  s.remove(second.id);
  const third = s.add([0, 0], 0).record;
  assert.equal(third.number, 107);
  assert.equal(third.display_number, 3);
  const last = state({ firstNumber: 999999 });
  const lastRecord = last.add([0, 0], 0).record;
  assert.equal(lastRecord.number, 999999);
  assert.equal(lastRecord.display_number, 1);
  last.undo();
  const before = snapshot(last);
  assert.equal(last.add([0, 0], 0).code, "CAMERA_NUMBER_EXHAUSTED");
  assert.deepEqual(snapshot(last), before);
});

test("중간 CCTV의 새 설치 ID는 목록 순서와 다른 CCTV를 보존하며 Undo 뒤 ID를 재사용하지 않는다", () => {
  const sessions = ["moved-session", "rotated-session", "moved-session"];
  const s = state({ createSessionId: () => sessions.shift() });
  const a = s.add([0, 0], 0).record, b = s.add([1, 0], 80).record, c = s.add([2, 0], 130).record;
  const before = snapshot(s), moved = s.move(b.id, [1, 1]);
  assert.equal(moved.ok, true);
  assert.deepEqual(s.list(), [a, moved.record, c]);
  assert.equal(moved.record.id, `virtual-cctv-moved-session-${b.number}`);
  const rotated = s.rotate(moved.record.id, 90);
  assert.equal(rotated.ok, true);
  assert.deepEqual(s.list(), [a, rotated.record, c]);
  s.undo(); s.undo();
  assert.deepEqual(snapshot(s), before);
  assert.equal(s.move(b.id, [1, 2]).code, "CAMERA_ID_UNAVAILABLE");
  assert.deepEqual(snapshot(s), before);
});

test("ID 생성 실패·잘못된 세션은 화면과 이력을 바꾸지 않고 미리보기·거부·무변경은 ID를 발급하지 않는다", () => {
  let calls = 0;
  const s = state({ createSessionId: () => { calls++; throw new Error("ID unavailable"); } });
  const record = s.add([0, 0], 10).record, before = snapshot(s);
  s.check([1, 1]); s.move(record.id, [0, 0]); s.rotate(record.id, 10); s.move(record.id, [20, 20]);
  assert.equal(calls, 0);
  let applied = false;
  assert.equal(s.move(record.id, [1, 1], () => { applied = true; }).code, "CAMERA_ID_UNAVAILABLE");
  assert.equal(applied, false);
  assert.deepEqual(snapshot(s), before);
  for (const sessionId of [undefined, null, "", "bad session", "bad/id", "a".repeat(129), "test-session"]) {
    const invalid = state({ createSessionId: () => sessionId });
    const camera = invalid.add([0, 0], 10).record, initial = snapshot(invalid);
    assert.equal(invalid.rotate(camera.id, 20).code, "CAMERA_ID_UNAVAILABLE");
    assert.deepEqual(snapshot(invalid), initial);
  }
});

test("새 도로면이 기존 CCTV를 제외하면 전환을 거부하고 이전 검사기·배치·이력을 보존한다", () => {
  const s = state(), record = s.add([8, 0], 10).record, before = snapshot(s);
  assert.equal(s.setRoads([road([[rect(-2, -2, 2, 2)]])]).ok, false);
  assert.deepEqual(snapshot(s), before);
  assert.equal(s.check([8, 1]).ok, true);
  assert.equal(s.move(record.id, [8, 1]).ok, true);
});

test("삭제한 CCTV를 현재 도로에 복원할 수 없으면 Undo 이력을 소비하지 않는다", () => {
  const s = state(), record = s.add([8, 0], 10).record;
  s.remove(record.id);
  assert.equal(s.setRoads([road([[rect(-2, -2, 2, 2)]])]).ok, true);
  const before = snapshot(s);
  assert.equal(s.undo().code, "OUTSIDE_ROAD");
  assert.deepEqual(snapshot(s), before);
  assert.equal(s.canUndo(), true);
  s.setRoads([road()]);
  assert.equal(s.undo().ok, true);
  assert.deepEqual(s.get(record.id), record);
});

test("화면 적용 실패와 재진입은 배치·이력·번호 발급을 변경하지 않는다", () => {
  const s = state(), fails = () => { throw new Error("renderer failure"); };
  assert.equal(s.add([0, 0], 0, fails).code, "VIEW_UPDATE_FAILED");
  assert.equal(s.canUndo(), false);
  const record = s.add([0, 0], 0, () => {
    assert.equal(s.add([1, 1], 0).code, "VIEW_UPDATE_IN_PROGRESS");
    assert.equal(s.setRoads([]).code, "VIEW_UPDATE_IN_PROGRESS");
  }).record;
  assert.equal(record.number, 105);
  assert.equal(record.display_number, 1);
  const before = snapshot(s);
  for (const action of [() => s.move(record.id, [1, 1], fails), () => s.rotate(record.id, 90, fails),
    () => s.remove(record.id, fails), () => s.undo(fails)]) {
    assert.equal(action().code, "VIEW_UPDATE_FAILED");
    assert.deepEqual(snapshot(s), before);
  }
});

test("반환값·입력·화면 콜백의 복사본을 바꿔도 확정 위치와 Undo 원본은 유지한다", () => {
  const s = state(), position = [0, 0];
  const record = s.add(position, 20, (value) => { value.position[0] = 9; }).record;
  position[0] = 8; record.position[0] = 7;
  s.list()[0].position[0] = 6; s.get(record.id).position[0] = 5;
  assert.deepEqual(s.get(record.id).position, [0, 0]);
  s.move(record.id, [1, 1]);
  s.undo((values) => { values[0].position[0] = 4; });
  assert.deepEqual(s.get(record.id).position, [0, 0]);
});

test("공용 Undo 최대 100건을 지키고 이력 밖의 원래 배치는 유지한다", () => {
  const s = state(), record = s.add([0, 0], 0).record;
  let current = record;
  for (let i = 1; i <= 105; i++) {
    const rotated = s.rotate(current.id, i);
    assert.equal(rotated.ok, true); current = rotated.record;
  }
  assert.equal(s.historyInfo().count, 100);
  for (let i = 0; i < 100; i++) assert.equal(s.undo().ok, true);
  assert.equal(s.list()[0].heading_deg, 5);
  assert.equal(s.list()[0].number, record.number);
  assert.equal(s.list()[0].display_number, record.display_number);
  assert.equal(s.canUndo(), false);
});

test("필수 입력과 계산 불가능한 좌표를 거부한다", () => {
  for (const firstNumber of [0, 1.5, 1000000, null]) assert.throws(() => state({ firstNumber }), /첫 CCTV 번호/);
  for (const sessionId of [null, "", " ", "bad/id", "bad id", "a".repeat(129)]) assert.throws(() => state({ sessionId }), /세션 ID/);
  assert.throws(() => state({ createSessionId: null }), /세션 ID 생성기/);
  assert.throws(() => state({ bounds: [0, 0, 0, 1] }), /장면 범위/);
  assert.throws(() => state({ buildings: [{}] }), /건물 외곽/);
  assert.equal(state().check([Number.MAX_VALUE, 0]).code, "GEOMETRY_NOT_COMPUTABLE");
  assert.equal(virtualCameraFootprint(null), null);
  assert.deepEqual(virtualCameraFootprint([0, 0]), rect(-0.14, -0.14, 0.14, 0.14));
});
