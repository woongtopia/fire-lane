import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

import { orientedRect, simplePolygonProblem, sinCosDeg } from "../scene3d/core/geometry.js";
// 포함·겹침 회귀는 제품이 현재 쓰는 정확 판정에 연결한다. 옛 부동소수 판정은 제거했다.
import {
  exactConvexInsidePolygon as convexInsidePolygon, exactPointInClosedPolygon as pointInClosedPolygon,
  exactPolygonsMeet as polygonsMeet,
} from "../scene3d/core/exact-polygon.js";
import { CHECK, PLACEMENT_REASON, checkPlacement, pickArea, vehicleFootprint } from "../scene3d/core/placement.js";
import { POLICY_BASIS, POLICY_ERROR, loadPolicy, readPolicy, rulesForMode } from "../scene3d/core/policy.js";
import { ADD_ERROR, EDIT_BLOCK, PICK_CAUSE, PLACEMENT_BASIS, createEditor } from "../scene3d/core/editor.js";
import { EVENT, FIELDS, createEventLog } from "../scene3d/core/events.js";
import { ISSUE, readContract, validateScenePackage } from "../scene3d/core/scene-package.js";
import { STATE } from "../scene3d/core/readiness.js";
import {
  BLOCKING_ROLES, boxPose, decideGroundPick, groundToWorldXYZ, worldToGround,
} from "../scene3d/view/ground-frame.js";
import * as press from "../scene3d/app/press.js";
import * as recover from "../scene3d/app/recover.js";
// 선택 단위의 새 이름은 모듈 전체로 읽는다. 구현 전에는 새 테스트만 하나씩 실패한다.
import * as editorMod from "../scene3d/core/editor.js";
import * as frame from "../scene3d/view/ground-frame.js";
import { showRotateHandle as showHandle } from "../scene3d/view/rotate-handle.js";
import * as text from "../scene3d/app/status-text.js";
import {
  checksLine, describeAddResult, describePlacements, describeTools, placementReasonText,
} from "../scene3d/app/status-text.js";

// 차량 추가 단위의 회귀. 모든 장면과 정책 값은 합성 시험 입력이다.
// 합성 장면에서의 확정은 실제 배치 검증·통행 판정·TC-09 통과가 아니다.

const read = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const CONTRACT = read("../src/contracts/scene_package_draft.json");
const POLICY = read("../src/contracts/placement_policy_draft.json");
const BASE = read("../scene3d/fixtures/synthetic-straight-road.scene.json");
const EDGES = read("../scene3d/fixtures/synthetic-area-edges.scene.json");
const clone = (x) => structuredClone(x);
const policyOk = () => {
  const r = readPolicy(clone(POLICY), CONTRACT.contract_version);
  assert.equal(r.ok, true, r.message);
  return r;
};
const isAscii = (line) => [...line].every((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) <= 0x7e);
const sortPts = (pts) => pts.map(([e, n]) => [e, n]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);

function logStub() {
  const lines = [];
  const log = createEventLog((line) => lines.push(line));
  const events = () => lines.map((l) => l.split(" ")[0].slice("event=".length));
  return { log, lines, events };
}

/**
 * 가짜 화면. before: 붙이기 전에 던짐, after: 붙인 뒤 던짐(원자성을 어긴 화면),
 * silent: 예외 없이 붙이지 않음, initial: 처음부터 화면에 있는 차량 ID(어긋난 화면).
 */
function fakeView({ before = false, after = false, silent = false, initial = [] } = {}) {
  const ids = [...initial];
  return {
    ids,
    addVehicle(record) {
      if (before) throw new TypeError("WebGL context lost");
      if (silent) return;
      ids.push(record.placement_id);
      if (after) throw new RangeError("render failed");
    },
    vehicleIds: () => [...ids],
  };
}

function readyResult(scene = BASE, mode = "fixture") {
  return {
    state: STATE.READY, editable: true, mode, scene,
    sceneInfo: { scene_id: scene.scene_id, scene_version: scene.scene_version, source_kind: scene.source_kind },
    contract: { version: CONTRACT.contract_version, status: CONTRACT.status },
  };
}

function editorFor({ scene = BASE, mode = "fixture", policyRead = policyOk(), view = fakeView(), log } = {}) {
  return { editor: createEditor({ result: readyResult(scene, mode), policyRead, view, log }), view };
}

// 정확 기하의 증명 함수. 반올림한 외적을 재사용하지 않고 입력 Number 자체를 판정한다.
test("정확 기하의 볼록 껍질은 중복·공선점을 빼고 극소·극대 유한 좌표에서도 넓이를 보존한다", async () => {
  const { exactConvexHull, exactConvexInsidePolygon } = await import("../scene3d/core/exact-polygon.js");
  const points = [[0, 0], [2, 0], [4, 0], [4, 4], [0, 4], [2, 2], [0, 0]];
  const before = clone(points);
  const hull = exactConvexHull(points);
  assert.deepEqual(hull, [[0, 0], [4, 0], [4, 4], [0, 4]]);
  assert.deepEqual(points, before, "껍질 계산이 입력을 정렬하거나 수정하지 않는다");
  hull[0][0] = -1;
  assert.deepEqual(points, before, "결과 좌표도 입력 배열과 공유하지 않는다");
  for (const polygon of [[], [[1, 1]], [[0, 0], [1, 1], [2, 2]], [[0, 0], [1, 0], [NaN, 1]]]) {
    assert.equal(exactConvexHull(polygon), null, "면적이 없거나 무효인 입력으로 껍질을 만들지 않는다");
  }
  const q = Number.MIN_VALUE, m = Number.MAX_VALUE;
  for (const polygon of [[[0, 0], [q, 0], [q, q], [0, q]], [[-m, -m], [m, -m], [m, m], [-m, m]]]) {
    const extreme = exactConvexHull(polygon);
    assert.equal(extreme.length, 4, "외적의 underflow·overflow로 면적이 사라지지 않는다");
    assert.equal(exactConvexInsidePolygon(extreme, polygon), true);
  }
});

test("정확 기하는 닫힌 경계 닿음과 한 Number 간격의 분리를 구별하고 구역 경계를 포함한다", async () => {
  const { exactPolygonsMeet, exactConvexInsidePolygon } = await import("../scene3d/core/exact-polygon.js");
  const square = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const edgeTouch = [[4, 0], [5, 0], [5, 1], [4, 1]];
  const cornerTouch = [[4, 4], [5, 4], [5, 5], [4, 5]];
  const gap = 4 + 4 * Number.EPSILON;  // 4 바로 다음 Number. 물리적 허용 거리값이 아니다.
  const separated = [[gap, 0], [5, 0], [5, 1], [gap, 1]];
  for (const boundary of [square, [...square].reverse()]) {
    assert.equal(exactPolygonsMeet(boundary, edgeTouch), true);
    assert.equal(exactPolygonsMeet(boundary, cornerTouch), true);
    assert.equal(exactPolygonsMeet(boundary, separated), false);
    assert.equal(exactConvexInsidePolygon([[0, 0], [2, 0], [2, 4], [0, 4]], boundary), true);
    assert.equal(exactConvexInsidePolygon([[-1, 0], [2, 0], [2, 4], [-1, 4]], boundary), false);
  }
});

test("정확 구역 포함은 오목한 홈을 가로지르는 반례를 거부하고 경계 안의 배치만 받는다", async () => {
  const { exactConvexInsidePolygon } = await import("../scene3d/core/exact-polygon.js");
  const U = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 2], [4, 2], [4, 10], [0, 10]];
  const cases = [
    [[[1, 2], [9, 2], [9, 10], [1, 10]], false],  // 꼭짓점은 안에 있어도 홈을 덮는다.
    [[[1, 1], [3, 1], [3, 9], [1, 9]], true],
    [[[0, 0], [4, 0], [4, 10], [0, 10]], true],
    [[[3, 1], [7, 1], [7, 2], [3, 2]], true],
    [[[3, 1], [7, 1], [7, 3], [3, 3]], false],
    [[[20, 0], [22, 0], [22, 4], [20, 4]], false],
    [[[-1, -1], [11, -1], [11, 11], [-1, 11]], false],
  ];
  for (const [R, wanted] of cases) {
    assert.equal(exactConvexInsidePolygon(R, U), wanted);
    assert.equal(exactConvexInsidePolygon([...R].reverse(), [...U].reverse()), wanted, "방향을 뒤집어도 같다");
  }
});

test("정확 점 포함은 꼭짓점·변·가까운 점을 양쪽 순서와 정확한 평행이동에서 구별한다", async () => {
  const { exactPointInClosedPolygon } = await import("../scene3d/core/exact-polygon.js");
  const P = [[0, 0], [1, 3], [-2, 3], [-2, 0]];
  for (const polygon of [P, [...P].reverse()]) {
    for (const point of [[0, 0], [1, 3], [0.5, 1.5], [-1, 1], [0.01041666665696539, 0.03125]]) {
      assert.equal(exactPointInClosedPolygon(point, polygon), true);
    }
    for (const point of [[2, 3], [0, -1], [0.011, 0.03125]]) assert.equal(exactPointInClosedPolygon(point, polygon), false);
  }
  for (const [offset, relative] of [
    [[201234.5, 512345.5], [0.01041666665696539, 0.03125]],
    [[1073741824, 1073741824], [0.005208253860473633, 0.015625]],
  ]) {
    const point = [relative[0] + offset[0], relative[1] + offset[1]];
    const polygon = P.map(([x, y]) => [x + offset[0], y + offset[1]]);
    assert.deepEqual([point[0] - offset[0], point[1] - offset[1]], relative, "입력 자체가 정확히 옮겨졌다");
    assert.equal(exactPointInClosedPolygon(point, polygon), true);
    assert.equal(exactPointInClosedPolygon([offset[0] + 2, offset[1] + 3], polygon), false);
  }
});

const at = (point) => ({ ok: true, point });

// 접촉 불확실 회귀: 허용 거리 정책이 아니라 계산 정밀도를 검사한다.
test("회전 차량의 정확 접촉은 추가·이동 미리보기와 확정에서 판정 불가로 차단한다", () => {
  const scene = clone(BASE);
  scene.vehicle_asset.dimensions_m = { ...DIMS };
  scene.base_objects = [];
  scene.edit_areas = [areaAt([0, 0], [[-100, -100], [100, -100], [100, 100], [-100, 100]], 15)];
  const rad = 15 * Math.PI / 180;
  for (const target of [[2 * Math.cos(rad), -2 * Math.sin(rad)], [4 * Math.sin(rad), 4 * Math.cos(rad)]]) {
    const stub = logStub();
    const view = moveView();
    const { editor } = editorFor({ scene, view, log: stub.log });
    editor.beginAdd();
    assert.equal(editor.requestAdd(at([0, 0])).ok, true);
    editor.beginAdd();
    for (const result of [editor.previewAdd(at(target)), editor.requestAdd(at(target))]) {
      assert.equal(result.ok, false);
      assert.ok(result.reasons.some((r) => r.code === "CONTACT_UNCERTAIN" && r.check === "vehicle"));
    }
    editor.beginAdd();
    assert.equal(editor.requestAdd(at([0, -30])).ok, true);
    editor.requestSelect(veh("veh-2"));
    editor.beginMove("veh-2");
    const before = editor.snapshot();
    for (const result of [editor.previewMove(at(target)), editor.commitMove(at(target))]) {
      assert.equal(result.ok, false);
      assert.ok(result.reasons.some((r) => r.code === "CONTACT_UNCERTAIN" && r.check === "vehicle"));
    }
    assert.deepEqual(editor.snapshot(), before, "거부한 이동은 확정 기록을 바꾸지 않는다");
    assert.equal(view.moveCalls, 0);
    assert.ok(stub.lines.some((line) => /code=CONTACT_UNCERTAIN .*check=vehicle/.test(line)));
    assert.ok(stub.lines.every((line) => !/center_m|footprint_m|https:|1\.931851/.test(line)));
    assert.match(placementReasonText({ code: "CONTACT_UNCERTAIN" }), /정밀도.*접촉.*확정하지 못/);
  }
});

test("90도 방향이어도 중심 더하기가 반올림되면 구역 이탈을 통과시키지 않는다", () => {
  const e = 2 ** 52;
  const area = areaAt([e, 0], [[-2, -10], [0, -10], [0, 10], [-2, 10]], 0);
  const r = checkPlacement({ candidate: { center: [e, 0], area, dims: { length: 4, width: 1, height: 1 } },
    buildings: [], others: [], rules: RULES() });
  assert.equal(r.ok, false);
  assert.equal(r.checks.edit_area, CHECK.FAILED);
  assert.ok(r.reasons.some((reason) => reason.code === "CONTACT_UNCERTAIN" || reason.code === "OUT_OF_AREA"));
});

test("접촉 차단은 방향·좌표 크기·앞뒤에 공통 적용하고 명확한 간격과 겹침은 구분한다", () => {
  // 15/30/45/60/75도는 Math.sin/cos 대신 대수식으로 만든 독립 비교 입력이다.
  // 0.01m는 이 테스트의 명확한 대조 간격이며 제품 허용오차가 아니다.
  const s15 = (Math.sqrt(6) - Math.sqrt(2)) / 4, c15 = (Math.sqrt(6) + Math.sqrt(2)) / 4;
  const angles = [[0, 0, 1], [15, s15, c15], [30, 0.5, Math.sqrt(3) / 2],
    [45, Math.SQRT1_2, Math.SQRT1_2], [60, Math.sqrt(3) / 2, 0.5], [75, c15, s15], [90, 1, 0]];
  for (const offset of [[0, 0], [2 ** 20, -(2 ** 20)], [2 ** 28, 2 ** 28], [1e12, -1e12]]) {
    for (const [heading, sin, cos] of angles) {
      const area = areaAt(offset, [[-50, -50], [50, -50], [50, 50], [-50, 50]], heading);
      const other = { placement_id: "veh-1", center_m: offset, heading_deg: heading, dimensions_m: DIMS,
        footprint_m: vehicleFootprint(offset, heading, DIMS) };
      for (const [distance, vector] of [[2, [cos, -sin]], [4, [sin, cos]]]) {
        for (const sign of [-1, 1]) for (const gap of [-0.01, 0, 0.01]) {
          const center = offset.map((v, i) => v + sign * (distance + gap) * vector[i]);
          const r = checkPlacement({ candidate: { center, area, dims: DIMS }, buildings: [], others: [other], rules: RULES() });
          const context = JSON.stringify({ offset, heading, distance, sign, gap, reasons: r.reasons });
          assert.equal(r.ok, gap > 0, context);
          if (gap < 0) assert.deepEqual(r.reasons.map((v) => v.code), [PLACEMENT_REASON.OVERLAP_VEHICLE], context);
          if (gap === 0) assert.ok(r.reasons.every((v) => ["CONTACT_UNCERTAIN", "OVERLAP_VEHICLE"].includes(v.code)), context);
        }
      }
    }
  }
});

test("건물 접촉과 구역 경계에도 같은 수치 인증을 쓰며 정확한 경계 포함은 보존한다", () => {
  const area = areaAt([0, 0], [[-50, -50], [50, -50], [50, 50], [-50, 50]], 15);
  const building = { object_id: "building-1", footprint: vehicleFootprint([0, 0], 15, DIMS) };
  const rad = 15 * Math.PI / 180, center = [2 * Math.cos(rad), -2 * Math.sin(rad)];
  const r = checkPlacement({ candidate: { center, area, dims: DIMS }, buildings: [building], others: [], rules: RULES() });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((v) => v.code === "CONTACT_UNCERTAIN" && v.check === "building"));
  for (const heading of [0, 90, 180, 270]) {
    const boundary = { ...area, polygon: vehicleFootprint([0, 0], heading, DIMS), vehicle_heading: { deg: heading } };
    assert.equal(checkPlacement({ candidate: { center: [0, 0], area: boundary, dims: DIMS },
      buildings: [], others: [], rules: RULES() }).ok, true, `정확한 닫힌 경계 ${heading}`);
  }
  const uncertainBoundary = { ...area, polygon: vehicleFootprint([0, 0], 15, DIMS) };
  const uncertain = checkPlacement({ candidate: { center: [0, 0], area: uncertainBoundary, dims: DIMS },
    buildings: [], others: [], rules: RULES() });
  assert.equal(uncertain.ok, false);
  assert.deepEqual(uncertain.reasons, [{ code: "CONTACT_UNCERTAIN", check: "edit_area", area_id: area.area_id }]);
});

test("구역 선택도 반올림한 교점 대신 입력 Number의 정확한 포함 판정을 쓴다", () => {
  const polygon = [[-2.874854300171137, -43.24719507712871], [34.3461853209883, 7.33501261472702],
    [-2.874854300171137, 7.33501261472702]];
  const point = [14.941027372155961, -19.035979159052104];
  const area = { area_id: "boundary", polygon };
  assert.equal(pickArea(point, [area]).area, area);
  assert.deepEqual(pickArea(point, [area, { ...area, area_id: "second" }]).reasons[0].area_ids, ["boundary", "second"]);
});

test("상대 차량 인증 재사용은 동결 기록만 대상으로 하고 자세 일부 누락은 통과시키지 않는다", () => {
  const area = areaAt([0, 0], [[-50, -50], [50, -50], [50, 50], [-50, 50]], 15);
  const other = { placement_id: "v", center_m: [10, 10], heading_deg: 15, dimensions_m: { ...DIMS },
    footprint_m: vehicleFootprint([10, 10], 15, DIMS) };
  const check = () => checkPlacement({ candidate: { center: [0, 0], area, dims: DIMS }, buildings: [], others: [other], rules: RULES() });
  assert.equal(check().ok, true);
  Object.freeze(other);  // 안쪽 값이 변할 수 있으므로 캐시하면 안 된다.
  other.center_m.splice(0, 2, 0, 0);
  other.footprint_m.splice(0, 4, ...vehicleFootprint([0, 0], 15, DIMS));
  assert.deepEqual(check().reasons.map((r) => r.code), ["OVERLAP_VEHICLE"]);
  const incomplete = { placement_id: "partial", center_m: [10, 10], footprint_m: vehicleFootprint([10, 10], 15, DIMS) };
  const refused = checkPlacement({ candidate: { center: [0, 0], area, dims: DIMS }, buildings: [], others: [incomplete], rules: RULES() });
  assert.deepEqual(refused.reasons, [{ code: "CONTACT_UNCERTAIN", check: "vehicle", against_id: "partial" }]);
});

// ── 기하 ──────────────────────────────────────────────────

test("방위각 90° 배수의 sin·cos 는 정확한 값이라 0°·180°·360° 표기가 같은 판정을 낸다", () => {
  assert.deepEqual(sinCosDeg(0), [0, 1]);
  assert.deepEqual(sinCosDeg(90), [1, 0]);
  assert.deepEqual(sinCosDeg(180), [0, -1]);
  assert.deepEqual(sinCosDeg(270), [-1, 0]);
  assert.deepEqual(sinCosDeg(360), [0, 1]);
  assert.deepEqual(sinCosDeg(-90), [-1, 0]);
  assert.deepEqual(sinCosDeg(450), [1, 0]);
  const area = [[-3, -40], [3, -40], [3, 40], [-3, 40]];
  // 폭 2m 차량을 동쪽 경계에 딱 붙인다(e 1..3).
  const results = [0, 180, 360, -180, 540].map((h) => convexInsidePolygon(orientedRect([2, 0], h, 4, 2), area));
  assert.deepEqual(results, [true, true, true, true, true]);
  assert.deepEqual(sortPts(orientedRect([0, 0], 90, 4, 2)), [[-2, -1], [-2, 1], [2, -1], [2, 1]]);
});

test("오목 편집 구역에서 구역 밖 면적을 덮는 배치는 구역 안이 아니다", () => {
  const U = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 2], [4, 2], [4, 10], [0, 10]];
  // 설계 검토의 반례: 네 꼭짓점이 모두 구역 안(경계)이지만 홈 [4..6]×[2..10] 을 덮는다.
  assert.equal(convexInsidePolygon([[1, 2], [9, 2], [9, 10], [1, 10]], U), false);
  assert.equal(convexInsidePolygon([[1, 1], [3, 1], [3, 9], [1, 9]], U), true);
  assert.equal(convexInsidePolygon([[0, 0], [4, 0], [4, 10], [0, 10]], U), true, "경계에 닿아도 안이다");
  assert.equal(convexInsidePolygon([[3, 1], [7, 1], [7, 2], [3, 2]], U), true, "구역 꼭짓점이 차량 변 위");
  assert.equal(convexInsidePolygon([[3, 1], [7, 1], [7, 3], [3, 3]], U), false);
  assert.equal(convexInsidePolygon([[9, 9], [11, 9], [11, 11], [9, 11]], U), false);
});

test("겹침은 닫힌 판정이다 — 닿음·통째 포함·꼭짓점 맞닿음도 겹침", () => {
  const building = [[2, 0], [6, 0], [6, 4], [2, 4]];
  assert.equal(polygonsMeet([[0, 0], [2, 0], [2, 2], [0, 2]], building), true, "변 닿음");
  assert.equal(polygonsMeet([[0, -2], [2, -2], [2, 0], [0, 0]], building), true, "꼭짓점 맞닿음");
  assert.equal(polygonsMeet([[3, 1], [4, 1], [4, 2], [3, 2]], building), true, "차량이 건물 안");
  assert.equal(polygonsMeet([[1, -1], [7, -1], [7, 5], [1, 5]], building), true, "차량이 건물을 감쌈");
  assert.equal(polygonsMeet([[-2, 0], [1.5, 0], [1.5, 2], [-2, 2]], building), false);
});

test("자기교차·되돌아감·중복 꼭짓점 다각형은 입력 검증에서 막는다", () => {
  assert.match(simplePolygonProblem([[0, 0], [4, 4], [4, 0], [0, 4]]), /자기교차/);
  assert.match(simplePolygonProblem([[0, 0], [4, 0], [2, 0], [2, 3]]), /되돌아가/);
  assert.match(simplePolygonProblem([[0, 0], [4, 0], [4, 0], [0, 4]]), /같다/);
  assert.equal(simplePolygonProblem([[0, 0], [10, 0], [10, 10], [6, 10], [6, 2], [4, 2], [4, 10], [0, 10]]), null);
  // 넓이가 0이 아닌 자기교차 다각형이라야 넓이 검사보다 뒤의 자기교차 검사까지 간다.
  const pkg = clone(BASE);
  pkg.edit_areas[0].polygon = [[0, 0], [10, 0], [10, 10], [4, -5]];
  const c = readContract(clone(CONTRACT));
  const v = validateScenePackage(pkg, c.contract);
  assert.deepEqual(v.issues.map((x) => [x.code, x.path]), [[ISSUE.POLYGON, "edit_areas[0].polygon"]]);
  assert.match(v.issues[0].message, /자기교차/);
});

test("차량 방향이 없거나 미정이면 편집 필수 입력 누락이다", () => {
  const c = readContract(clone(CONTRACT)).contract;
  const none = clone(BASE);
  delete none.edit_areas[0].vehicle_heading;
  assert.deepEqual(validateScenePackage(none, c).issues.map((x) => x.path), ["edit_areas[0].vehicle_heading"]);
  const pending = clone(BASE);
  pending.edit_areas[0].vehicle_heading = { deg: null, value_status: "PENDING", source: "진욱 인계 대기" };
  assert.deepEqual(validateScenePackage(pending, c).issues.map((x) => x.code), [ISSUE.PENDING]);
  const drift = clone(CONTRACT);
  drift.frame.azimuth = { zero: "east", direction: "counterclockwise", unit: "deg" };
  assert.equal(readContract(drift).ok, false);
});

// ── 정책 ──────────────────────────────────────────────────

test("저장소 정책 초안은 합의 전이라 합성 모드만 시험 조건을 쓰고 실제 모드는 거부한다", () => {
  const { policy } = policyOk();
  assert.equal(policy.status, "DRAFT_UNAGREED");
  assert.equal(policy.agreed, null);
  assert.deepEqual(rulesForMode(policy, "fixture").basis, POLICY_BASIS.TEST_CONDITION);
  const real = rulesForMode(policy, "real");
  assert.equal(real.ok, false);
  assert.equal(real.code, POLICY_ERROR.NOT_AGREED);
});

test("정책은 코드가 구현한 규칙과 유효한 값만 받고 기본값으로 채우지 않는다", () => {
  const cases = [
    [(p) => { p.test_condition.building.touching_rule = "INTERIOR_ONLY"; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.test_condition.vehicle.clearance_rule = "EUCLIDEAN"; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.test_condition.footprint_rule = "MIRROR_HULL"; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.test_condition.building.clearance_m = -0.1; }, POLICY_ERROR.INVALID],
    [(p) => { p.test_condition.vehicle.clearance_m = Number.NaN; }, POLICY_ERROR.INVALID],
    [(p) => { delete p.test_condition.building; }, POLICY_ERROR.INVALID],
    [(p) => { delete p.test_condition.source; }, POLICY_ERROR.INVALID],
    [(p) => { delete p.rules.touching; }, POLICY_ERROR.INVALID],
    [(p) => { p.agreed = clone(p.test_condition); }, POLICY_ERROR.INVALID],
    [(p) => { p.status = "AGREED"; }, POLICY_ERROR.INVALID],
    [(p) => { p.applies_to_scene_contract = "scene-package/9.9"; }, POLICY_ERROR.SCENE_CONTRACT_MISMATCH],
    [(p) => { delete p.agreed; }, POLICY_ERROR.INVALID],
    // 코드가 쓰지 않는 규칙·숫자를 조용히 버리지 않는다(버리면 그 규칙 없이 판정한다).
    [(p) => { p.test_condition.edit_area_tolerance_m = 0.1; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.test_condition.building.touching_tolerance_m = 0.05; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.rules.tolerance = { EDGE_TOLERANCE: "x" }; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.cctv = {}; }, POLICY_ERROR.NOT_IMPLEMENTED],
    [(p) => { p.contract = "ScenePackage"; }, POLICY_ERROR.INVALID],
    [(p) => { delete p.contract; }, POLICY_ERROR.INVALID],
    [(p) => { p.contract_version = null; }, POLICY_ERROR.INVALID],
    [(p) => { p.status = "garbage"; }, POLICY_ERROR.INVALID],
  ];
  for (const [change, code] of cases) {
    const p = clone(POLICY);
    change(p);
    const r = readPolicy(p, CONTRACT.contract_version);
    assert.equal(r.ok, false, change.toString());
    assert.equal(r.code, code, change.toString());
  }
  const agreed = clone(POLICY);
  agreed.status = "AGREED";
  agreed.agreement_ref = "DECISIONS §999(시험용 가상 참조)";
  agreed.agreed = clone(POLICY.test_condition);
  const r = readPolicy(agreed, CONTRACT.contract_version);
  assert.equal(r.ok, true, r.message);
  assert.equal(rulesForMode(r.policy, "real").basis, POLICY_BASIS.AGREED);
  for (const mode of ["Real", "REAL", undefined, "toString", "__proto__"]) {
    const m = rulesForMode(r.policy, mode);
    assert.equal(m.ok, false, String(mode));
    assert.equal(m.code, POLICY_ERROR.INVALID, String(mode));
  }
});

test("정책 파일을 못 읽으면 policy_unavailable 을 남기고 추가를 막는다", async () => {
  const stub = logStub();
  const read1 = await loadPolicy({ mode: "fixture", sceneContractVersion: CONTRACT.contract_version, log: stub.log,
    fetchPolicy: async () => { throw Object.assign(new Error("HTTP 404"), { status: 404 }); } });
  assert.equal(read1.code, POLICY_ERROR.UNREADABLE);
  assert.deepEqual(stub.events(), [EVENT.POLICY_UNAVAILABLE]);
  const { editor } = editorFor({ policyRead: read1 });
  assert.deepEqual(editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.POLICY_UNAVAILABLE]);
  assert.equal(editor.beginAdd().ok, false);
  assert.equal(editor.isAdding(), false);
  // 화면에는 원인 문장까지 보인다. 사건 로그(policy_unavailable)는 코드만 남긴다.
  const p = clone(POLICY);
  p.test_condition.building.touching_rule = "INTERIOR_ONLY";
  const notImplLog = logStub();
  const notImpl = await loadPolicy({ mode: "fixture", sceneContractVersion: CONTRACT.contract_version,
    log: notImplLog.log, fetchPolicy: async () => p });
  const blocked = editorFor({ policyRead: notImpl }).editor;
  assert.ok(describeTools(blocked.gate(), false).hint.includes("INTERIOR_ONLY 은 구현되지 않았다"));
  assert.deepEqual(notImplLog.lines, ["event=policy_unavailable mode=fixture code=POLICY_NOT_IMPLEMENTED"]);
});

// ── 배치 검사 ─────────────────────────────────────────────

const RULES = () => rulesForMode(policyOk().policy, "fixture").rules;
const AREA = () => ({ area_id: "a1", polygon: [[-3, -40], [3, -40], [3, 40], [-3, 40]],
  vehicle_heading: { deg: 0, value_status: "TEST", source: "s" } });
const DIMS = { length: 4, width: 2, height: 1.5 };

test("클릭 점이 구역 밖이면 나머지 검사는 미실행이고, 여러 구역에 걸치면 고르지 않는다", () => {
  const out = pickArea([10, 0], [AREA()]);
  assert.equal(out.ok, false);
  assert.deepEqual(out.reasons.map((x) => x.code), [PLACEMENT_REASON.OUT_OF_AREA]);
  assert.deepEqual(out.checks, { edit_area: CHECK.FAILED, building: CHECK.NOT_RUN, vehicle: CHECK.NOT_RUN, road: CHECK.NOT_CHECKED });
  const b = { ...AREA(), area_id: "a2", polygon: [[0, -40], [6, -40], [6, 40], [0, 40]] };
  const amb = pickArea([1, 0], [AREA(), b]);
  assert.deepEqual(amb.reasons, [{ code: PLACEMENT_REASON.AMBIGUOUS_AREA, area_ids: ["a1", "a2"] }]);
  assert.equal(pickArea([-1, 0], [AREA(), b]).area.area_id, "a1");
});

test("배치 검사는 구역 이탈·건물 닿음·차량 겹침을 모두 모으고 정책의 여유를 쓴다", () => {
  const building = { object_id: "b1", footprint: [[2, 0], [6, 0], [6, 5], [2, 5]] };
  const ok = checkPlacement({ candidate: { center: [0, 2], area: AREA(), dims: DIMS }, buildings: [building], others: [], rules: RULES() });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.checks, { edit_area: CHECK.PASSED, building: CHECK.PASSED, vehicle: CHECK.PASSED, road: CHECK.NOT_CHECKED });
  const touch = checkPlacement({ candidate: { center: [1, 2], area: AREA(), dims: DIMS }, buildings: [building], others: [], rules: RULES() });
  assert.deepEqual(touch.reasons, [{ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: "b1" }], "e 0..2 가 건물 e=2 에 닿는다");
  const wide = { ...RULES(), building: { clearance_m: 0.5 } };
  const near = checkPlacement({ candidate: { center: [0.5, 2], area: AREA(), dims: DIMS }, buildings: [building], others: [], rules: wide });
  assert.deepEqual(near.reasons.map((x) => x.code), [PLACEMENT_REASON.OVERLAP_BUILDING], "여유 0.5m 로 부풀리면 닿는다");
  const other = { placement_id: "veh-1", footprint_m: vehicleFootprint([1, 10], 0, DIMS) };  // e 0..2
  const all = checkPlacement({ candidate: { center: [2.5, 11], area: AREA(), dims: DIMS }, buildings: [building], others: [other], rules: RULES() });
  assert.deepEqual(all.reasons.map((x) => x.code), [PLACEMENT_REASON.OUT_OF_AREA, PLACEMENT_REASON.OVERLAP_VEHICLE]);
  assert.equal(all.checks.building, CHECK.PASSED);
});

test("차량 사이 여유도 정책 값을 쓰고, 구역 밖에 통째로 있는 외곽은 구역 안이 아니다", () => {
  // 0.5m 는 시험 비교용 값이다. 판정 숫자가 아니다.
  const other = { placement_id: "veh-1", footprint_m: vehicleFootprint([1, 10], 0, DIMS) };  // n 8..12
  const candidate = { center: [1, 14.3], area: AREA(), dims: DIMS };  // n 12.3..16.3, 0.3m 떨어짐
  assert.equal(checkPlacement({ candidate, buildings: [], others: [other], rules: RULES() }).ok, true);
  const spaced = { ...RULES(), vehicle: { clearance_m: 0.5 } };
  const near = checkPlacement({ candidate, buildings: [], others: [other], rules: spaced });
  assert.deepEqual(near.reasons, [{ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: "veh-1", clearance_m: 0.5 }]);
  assert.equal(placementReasonText(near.reasons[0]), "이미 놓인 차량과 겹치거나 닿는다 (대상 veh-1 · 정책 여유 0.5 m 포함)");
  assert.equal(convexInsidePolygon([[20, 0], [22, 0], [22, 4], [20, 4]], AREA().polygon), false);
});

test("차량 외곽을 계산할 수 없으면 그 검사를 실패로 두고 확정하지 않는다", () => {
  const building = { object_id: "b1", footprint: [[2, 0], [6, 0], [6, 5], [2, 5]] };
  const other = { placement_id: "veh-1", footprint_m: vehicleFootprint([0, 2], 0, DIMS) };
  const huge = { ...RULES(), building: { clearance_m: 1e308 }, vehicle: { clearance_m: 1e308 } };
  const r = checkPlacement({ candidate: { center: [0, 2], area: AREA(), dims: DIMS }, buildings: [building], others: [other], rules: huge });
  assert.equal(r.ok, false);
  assert.deepEqual(r.checks, { edit_area: CHECK.PASSED, building: CHECK.FAILED, vehicle: CHECK.FAILED, road: CHECK.NOT_CHECKED });
  assert.deepEqual(r.reasons, [
    { code: PLACEMENT_REASON.GEOMETRY_NOT_COMPUTABLE, check: "building" },
    { code: PLACEMENT_REASON.GEOMETRY_NOT_COMPUTABLE, check: "vehicle" },
  ]);
  // 폭이 반올림으로 사라지는 치수(30°)는 구역 포함 검사도 통과로 두지 않는다.
  const thin = { ...AREA(), vehicle_heading: { deg: 30, value_status: "TEST", source: "s" } };
  const t = checkPlacement({ candidate: { center: [0, 0], area: thin, dims: { length: 1e20, width: 2, height: 1 } },
    buildings: [], others: [], rules: RULES() });
  assert.equal(t.ok, false);
  assert.equal(t.checks.edit_area, CHECK.FAILED);
  assert.ok(t.reasons.every((x) => x.code === PLACEMENT_REASON.GEOMETRY_NOT_COMPUTABLE));
});

// ── 좌표 크기와 평행이동 ──────────────────────────────────
// 원점, 평면직각좌표 규모, 그보다 큰 좌표. 소수점이 있어야 절대 좌표끼리 곱한 값의
// 반올림이 드러난다. 판정은 평행이동에 따라 달라지면 안 된다.
const OFFSETS = [[0, 0], [201234.56, 512345.67], [456789012.6, 345678901.2], [1234567890.3, 1234567890.7]];
const HEADINGS = [0, 30, 60, 90, 137];
const GRID = [0.1, 0.3, 0.5, 0.7, 0.9];
const shift = ([ox, oy]) => (poly) => poly.map(([e, n]) => [e + ox, n + oy]);
const areaAt = (off, poly, deg) => ({ area_id: "t", polygon: shift(off)(poly), vehicle_heading: { deg, value_status: "TEST", source: "s" } });

test("1×1m 구역에는 4×2m 차량을 원점 근처와 큰 좌표 모두 놓지 않는다", () => {
  const accepted = [];
  for (const off of OFFSETS) {
    for (const deg of HEADINGS) {
      const area = areaAt(off, [[0, 0], [1, 0], [1, 1], [0, 1]], deg);
      for (const cx of GRID) {
        for (const cy of GRID) {
          const center = [off[0] + cx, off[1] + cy];
          const r = checkPlacement({ candidate: { center, area, dims: DIMS }, buildings: [], others: [], rules: RULES() });
          if (r.ok || r.checks.edit_area !== CHECK.FAILED) accepted.push(`${off} ${deg}° (${cx}, ${cy})`);
        }
      }
    }
  }
  assert.deepEqual(accepted, []);
});

test("충분히 큰 구역에는 정상 차량을 원점 근처와 큰 좌표 모두 놓는다", () => {
  const rejected = [];
  for (const off of OFFSETS) {
    for (const deg of HEADINGS) {
      const area = areaAt(off, [[0, 0], [20, 0], [20, 20], [0, 20]], deg);
      for (const [cx, cy] of [[10, 10], [3.5, 3.5], [16.5, 16.5]]) {  // 가장자리 점도 외곽 반대각선(√5 m)보다 안쪽
        const center = [off[0] + cx, off[1] + cy];
        const r = checkPlacement({ candidate: { center, area, dims: DIMS }, buildings: [], others: [], rules: RULES() });
        if (!r.ok) rejected.push(`${off} ${deg}° (${cx}, ${cy}) ${r.reasons.map((x) => x.code)}`);
      }
    }
  }
  assert.deepEqual(rejected, []);
});

test("같은 형상을 다른 좌표로 평행이동해도 구역 포함·겹침 판정이 같다", () => {
  const U = [[0, 0], [10, 0], [10, 10], [6, 10], [6, 2], [4, 2], [4, 10], [0, 10]];
  const building = [[2, 0], [6, 0], [6, 4], [2, 4]];
  // [판정, 차량 외곽, 상대 다각형, 원점 기대값]. 오목 구역·경계 닿음·꼭짓점 맞닿음·회전 차량을 포함한다.
  const cases = [
    ["inside", [[1, 2], [9, 2], [9, 10], [1, 10]], U, false],
    ["inside", [[1, 1], [3, 1], [3, 9], [1, 9]], U, true],
    ["inside", [[0, 0], [4, 0], [4, 10], [0, 10]], U, true],
    ["inside", [[3, 1], [7, 1], [7, 2], [3, 2]], U, true],
    ["inside", [[3, 1], [7, 1], [7, 3], [3, 3]], U, false],
    ["inside", [[20, 0], [22, 0], [22, 4], [20, 4]], U, false],
    ["inside", orientedRect([2, 5], 30, 4, 2), U, true],
    ["inside", orientedRect([5, 5], 137, 4, 2), U, false],
    ["meet", [[0, 0], [2, 0], [2, 2], [0, 2]], building, true],
    ["meet", [[0, -2], [2, -2], [2, 0], [0, 0]], building, true],
    ["meet", [[3, 1], [4, 1], [4, 2], [3, 2]], building, true],
    ["meet", [[1, -1], [7, -1], [7, 5], [1, 5]], building, true],
    ["meet", [[-2, 0], [1.5, 0], [1.5, 2], [-2, 2]], building, false],
    ["meet", orientedRect([0, 8], 45, 4, 2), building, false],
  ];
  const judge = (kind, R, P) => (kind === "inside" ? convexInsidePolygon(R, P) : polygonsMeet(R, P));
  // 여기서는 이미 생성된 Number 외곽의 평행이동을 비교한다. 생성 과정의 반올림에 따른
  // 접촉 불확실 차단은 별도의 배치·수치 회귀에서 확인한다.
  const differ = [];
  for (const off of OFFSETS) {
    const move = shift(off);
    cases.forEach(([kind, R, P, want], i) => {
      const got = judge(kind, move(R), move(P));
      if (got !== want) differ.push(`${off} #${i} ${kind}: ${got}`);
    });
  }
  assert.deepEqual(differ, []);
});

test("점 포함은 정확히 평행이동한 입력에서 변에 아주 가까운 점도 원점과 같다", () => {
  const P = [[0, 0], [1, 3], [-2, 3], [-2, 0]];
  // 오프셋마다 그 좌표에서 정확히 표현되는 상대 점을 쓴다(변까지 1e-11~1e-7 m).
  // 교차점 x 를 절대 좌표로 만들던 옛 식은 이 점을 밖으로 판정했다.
  const cases = [
    [[0, 0], [0.01041666665696539, 0.03125]],
    [[201234.5, 512345.5], [0.01041666665696539, 0.03125]],
    [[1073741824, 1073741824], [0.005208253860473633, 0.015625]],
  ];
  for (const [off, rel] of cases) {
    const p = [off[0] + rel[0], off[1] + rel[1]];
    assert.deepEqual([p[0] - off[0], p[1] - off[1]], rel, "평행이동이 정확해야 비교가 의미 있다");
    assert.equal(pointInClosedPolygon(rel, P), true, `원점 ${rel}`);
    assert.equal(pointInClosedPolygon(p, shift(off)(P)), true, `${off}`);
  }
});

// ── 편집기 ────────────────────────────────────────────────

test("추가 모드가 아닐 때의 클릭은 요청으로 받지 않고 사건도 남기지 않는다", () => {
  const stub = logStub();
  const { editor, view } = editorFor({ log: stub.log });
  assert.equal(editor.requestAdd(at([0, 0])).ignored, true);
  assert.deepEqual(stub.lines, []);
  assert.deepEqual(view.ids, []);
});

test("유효한 추가만 화면과 메모리에 함께 확정하고 같은 자리 재추가는 차량 겹침으로 거부한다", () => {
  const stub = logStub();
  const { editor, view } = editorFor({ log: stub.log });
  assert.equal(editor.beginAdd().ok, true);
  const first = editor.requestAdd(at([0, 10]));
  assert.equal(first.ok, true);
  assert.equal(first.record.placement_id, "veh-1");
  assert.equal(first.record.basis, PLACEMENT_BASIS.TEST_CONDITION);
  assert.equal(editor.isAdding(), false, "한 번 요청하면 모드가 끝난다");
  editor.beginAdd();
  const again = editor.requestAdd(at([0, 10]));
  assert.deepEqual(again.reasons, [{ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: "veh-1" }]);
  editor.beginAdd();
  const second = editor.requestAdd(at([0, -10]));
  assert.equal(second.record.placement_id, "veh-2", "거부는 ID 를 쓰지 않는다");
  assert.deepEqual(view.ids, ["veh-1", "veh-2"]);
  assert.deepEqual(editor.snapshot().placements.map((p) => p.placement_id), ["veh-1", "veh-2"]);
  assert.deepEqual(stub.events(), [
    EVENT.PLACEMENT_REQUESTED, EVENT.PLACEMENT_COMMITTED,
    EVENT.PLACEMENT_REQUESTED, EVENT.PLACEMENT_REJECTED,
    EVENT.PLACEMENT_REQUESTED, EVENT.PLACEMENT_COMMITTED,
  ]);
});

test("구역 밖·건물 클릭·하늘 클릭은 확정하지 않고 이전 확정 배치를 그대로 둔다", () => {
  const { editor, view } = editorFor();
  for (const pick of [at([20, 0]), { ok: false, cause: "BUILDING_HIT" }, { ok: false, cause: "NO_GROUND_HIT" }, at([Number.NaN, 0])]) {
    editor.beginAdd();
    const r = editor.requestAdd(pick);
    assert.equal(r.ok, false, JSON.stringify(pick));
  }
  assert.deepEqual(view.ids, []);
  assert.deepEqual(editor.snapshot().placements, []);
  editor.beginAdd();
  assert.deepEqual(editor.requestAdd({ ok: false, cause: "BUILDING_HIT" }).reasons,
    [{ code: ADD_ERROR.NO_GROUND_POINT, cause: "BUILDING_HIT" }]);
});

test("화면 붙이기가 실패하면 확정하지 않고, 화면만 바뀐 어긋남은 감지해 편집을 막는다", () => {
  const stub = logStub();
  const { editor, view } = editorFor({ view: fakeView({ before: true }), log: stub.log });
  editor.beginAdd();
  const r = editor.requestAdd(at([0, 10]));
  assert.deepEqual(r.reasons.map((x) => x.code), [ADD_ERROR.VIEW_ATTACH_FAILED]);
  assert.deepEqual(view.ids, []);
  assert.deepEqual(editor.snapshot().placements, []);
  assert.equal(editor.gate().ok, true, "원자적으로 실패하면 어긋나지 않는다");
  assert.match(stub.lines.at(-1), /code=VIEW_ATTACH_FAILED .*error=TypeError/);

  const bad = logStub();
  const broken = editorFor({ view: fakeView({ after: true }), log: bad.log });
  broken.editor.beginAdd();
  broken.editor.requestAdd(at([0, 10]));
  assert.deepEqual(broken.editor.snapshot().placements, [], "메모리는 확정하지 않는다");
  assert.deepEqual(broken.editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED]);
  assert.ok(bad.events().includes(EVENT.VIEW_STATE_DIVERGED));
  assert.equal(broken.editor.beginAdd().ok, false);
});

test("예외 없이 붙지 않은 화면은 확정하지 않고, 이미 어긋난 화면에서는 추가를 시작하지 않는다", () => {
  const stub = logStub();
  const { editor, view } = editorFor({ view: fakeView({ silent: true }), log: stub.log });
  editor.beginAdd();
  const r = editor.requestAdd(at([0, 10]));
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, [{ code: ADD_ERROR.VIEW_ATTACH_FAILED, cause: "VIEW_DID_NOT_ATTACH" }]);
  assert.deepEqual(view.ids, []);
  assert.deepEqual(editor.snapshot().placements, []);
  assert.equal(editor.gate().ok, true, "화면·메모리 모두 그대로라 어긋나지 않았다");
  assert.deepEqual(stub.events(), [EVENT.PLACEMENT_REQUESTED, EVENT.PLACEMENT_REJECTED]);

  const ghost = logStub();
  const pre = editorFor({ view: fakeView({ initial: ["ghost"] }), log: ghost.log });
  assert.equal(pre.editor.beginAdd().ok, false);
  assert.deepEqual(pre.editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED]);
  assert.deepEqual(ghost.events(), [EVENT.VIEW_STATE_DIVERGED]);
  assert.deepEqual(pre.editor.snapshot().placements, []);
});

test("추가를 취소하면 모드만 끝나고 이전 확정 배치와 화면은 그대로다", () => {
  const stub = logStub();
  const { editor, view } = editorFor({ log: stub.log });
  editor.beginAdd();
  editor.requestAdd(at([0, 10]));
  const before = editor.snapshot();
  const linesBefore = stub.lines.length;
  editor.beginAdd();
  editor.cancelAdd();
  assert.equal(editor.isAdding(), false);
  assert.deepEqual(editor.requestAdd(at([0, -10])).ignored, true, "취소 뒤 누름은 요청이 아니다");
  assert.deepEqual(editor.snapshot(), before);
  assert.deepEqual(view.ids, ["veh-1"]);
  assert.equal(stub.lines.length, linesBefore, "취소는 사건을 남기지 않는다");
  assert.deepEqual(describeAddResult({ cancelled: true }), { tone: "wait", title: "추가를 취소했다", lines: [] });
});

test("편집 구역 겹침·건물 닿음 합성 장면에서 편집기가 구역 선택 거부와 건물 겹침 거부를 낸다", () => {
  const c = readContract(clone(CONTRACT)).contract;
  assert.equal(validateScenePackage(clone(EDGES), c).verdict, "VALID");
  const stub = logStub();
  const { editor, view } = editorFor({ scene: EDGES, log: stub.log });
  editor.beginAdd();
  const amb = editor.requestAdd(at([-2.5, 15]));
  assert.deepEqual(amb.reasons, [{ code: PLACEMENT_REASON.AMBIGUOUS_AREA, area_ids: ["edit-1", "edit-2"] }]);
  editor.beginAdd();
  const touch = editor.requestAdd(at([-5, 15]));  // 외곽 동 −6..−4, building-2 는 동 −16..−6
  assert.deepEqual(touch.reasons, [{ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: "building-2" }]);
  assert.deepEqual(touch.checks, { edit_area: CHECK.PASSED, building: CHECK.FAILED, vehicle: CHECK.PASSED, road: CHECK.NOT_CHECKED });
  editor.beginAdd();
  assert.equal(editor.requestAdd(at([-4.5, 15])).ok, true, "동 −5.5..−3.5 는 건물에서 0.5m 떨어져 있다");
  assert.deepEqual(view.ids, ["veh-1"]);
  assert.deepEqual(editor.snapshot().placements.map((p) => p.area_id), ["edit-2"]);
  assert.ok(stub.lines.some((l) => l.includes("code=OVERLAP_BUILDING") && l.includes("against_id=building-2")));
});

test("화면이 목록 밖 원인을 돌려주면 로그에 옮기지 않고 UNKNOWN 으로 바꾼다", () => {
  const stub = logStub();
  const { editor } = editorFor({ log: stub.log });
  editor.beginAdd();
  const r = editor.requestAdd({ ok: false, cause: "ray missed at (12.345, 67.89) https://cdn.example/x?sig=abc" });
  assert.deepEqual(r.reasons, [{ code: ADD_ERROR.NO_GROUND_POINT, cause: PICK_CAUSE.UNKNOWN }]);
  assert.ok(stub.lines.every((l) => !l.includes("12.345") && !l.includes("sig=")), stub.lines.join("\n"));
  for (const cause of [PICK_CAUSE.VEHICLE_HIT, PICK_CAUSE.CCTV_HIT]) {
    editor.beginAdd();
    assert.deepEqual(editor.requestAdd({ ok: false, cause }).reasons, [{ code: ADD_ERROR.NO_GROUND_POINT, cause }]);
  }
});

test("장면·화면·정책·모델 조건이 모자라면 추가 버튼을 끄고 같은 이유로 요청을 거부한다", () => {
  const notReady = createEditor({ result: { ...readyResult(), editable: false, state: STATE.VIEW_FAILED }, policyRead: policyOk(), view: fakeView() });
  assert.ok(notReady.gate().reasons.some((x) => x.code === EDIT_BLOCK.SCENE_NOT_EDITABLE));
  const noView = createEditor({ result: readyResult(), policyRead: policyOk(), view: null });
  assert.deepEqual(noView.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_UNAVAILABLE]);
  const real = editorFor({ mode: "real" }).editor;
  assert.deepEqual(real.gate().reasons.map((x) => x.code), [EDIT_BLOCK.POLICY_NOT_AGREED]);
  const gltf = clone(BASE);
  gltf.vehicle_asset.model = { kind: "gltf", uri: "models/v.glb" };
  assert.deepEqual(editorFor({ scene: gltf }).editor.gate().reasons, [{ code: EDIT_BLOCK.MODEL_NOT_DISPLAYABLE, cause: "MODEL_KIND_NOT_BOX" }]);
  const axis = clone(BASE);
  axis.vehicle_asset.forward_axis = "-z";
  assert.deepEqual(editorFor({ scene: axis }).editor.gate().reasons, [{ code: EDIT_BLOCK.MODEL_NOT_DISPLAYABLE, cause: "BOX_FORWARD_AXIS_NOT_X" }]);
});

test("실제 자료 모드에서 합의 정책이어도 시험값 입력이면 시험 조건 배치로 표시한다", () => {
  const agreed = clone(POLICY);
  agreed.status = "AGREED";
  agreed.agreement_ref = "DECISIONS §999(시험용 가상 참조)";
  agreed.agreed = clone(POLICY.test_condition);
  const policyRead = readPolicy(agreed, CONTRACT.contract_version);
  const scene = clone(BASE);
  scene.source_kind = "REAL_SITE";
  const testInputs = editorFor({ scene, mode: "real", policyRead }).editor;
  testInputs.beginAdd();
  assert.equal(testInputs.requestAdd(at([0, 10])).record.basis, PLACEMENT_BASIS.TEST_CONDITION);
  const actual = clone(scene);
  actual.vehicle_asset.value_status = "ACTUAL";
  actual.edit_areas[0].value_status = "ACTUAL";
  actual.edit_areas[0].vehicle_heading.value_status = "ACTUAL";
  // 편집기의 근거 표시만 보는 단위 검사다. 이 장면(REAL_SITE + 시험 상자)은 입력 검증에서
  // TEST_MODEL_IN_REAL 로 막히므로 앱에서는 실제 자료 모드 추가에 닿지 않는다.
  const actualEditor = editorFor({ scene: actual, mode: "real", policyRead }).editor;
  actualEditor.beginAdd();
  const res = actualEditor.requestAdd(at([0, 10]));
  assert.equal(res.record.basis, PLACEMENT_BASIS.AGREED_POLICY);
  const title = describeAddResult(res).title;
  assert.ok(title.includes("고정 객체의 값 상태는 확인 안 함") && title.includes("실제 배치 검증·통행 판정이 아니다"), title);
  assert.equal(describePlacements(actualEditor.snapshot())[0].endsWith("합의 정책"), true);
});

test("스냅샷은 독립 사본이고 확정 기록은 깊게 동결된다", () => {
  const { editor } = editorFor();
  editor.beginAdd();
  const { record } = editor.requestAdd(at([0, 10]));
  assert.ok(Object.isFrozen(record) && Object.isFrozen(record.center_m) && Object.isFrozen(record.footprint_m[0]));
  const snap = editor.snapshot();
  snap.placements[0].center_m[0] = 999;
  snap.placements.push({ placement_id: "fake" });
  assert.deepEqual(editor.snapshot().placements.map((p) => p.center_m), [[0, 10]]);
  assert.equal(snap.contract_version, CONTRACT.contract_version);
  assert.equal(snap.policy_version, POLICY.contract_version);
});

test("배치 사건 로그에는 좌표·URL 이 없고 허용 형식의 ID 만 남는다", () => {
  const stub = logStub();
  const scene = clone(BASE);
  scene.edit_areas[0].area_id = "https://evil.example/a?sig=1";
  const { editor } = editorFor({ scene, log: stub.log });
  editor.beginAdd();
  editor.requestAdd(at([0.123456, 10.654321]));
  editor.beginAdd();
  editor.requestAdd(at([0.123456, 10.654321]));
  for (const line of stub.lines) {
    assert.ok(isAscii(line), line);
    assert.doesNotMatch(line, /0\.123456|10\.654321|evil|sig=/, line);
  }
  assert.ok(stub.lines.some((l) => l.includes("placement_id=veh-1")));
  assert.ok(stub.lines.some((l) => l.includes("against_id=veh-1")));
  for (const key of ["placement_id", "area_id", "against_id", "policy_version"]) assert.ok(FIELDS.includes(key), key);
});

// ── 화면 좌표와 문구 ──────────────────────────────────────

test("화면 상자(boxPose)의 크기·회전·위치는 core 차량 외곽과 같은 자리·같은 방향이다", () => {
  for (const p of [[3.5, -7.25], [0, 0], [-12, 40]]) {
    const [x, , z] = groundToWorldXYZ(p, 1);
    assert.deepEqual(worldToGround(x, z), p);
  }
  for (const heading of [0, 45, 90, 180, 270, 333]) {
    const center = [1.5, -2];
    // interim-view.addVehicle 이 쓰는 값: BoxGeometry(...size), rotation.y = yaw, position.set(...position)
    const pose = boxPose({ center_m: center, heading_deg: heading, dimensions_m: DIMS });
    const [sx, sy, sz] = pose.size;
    const [cx, cy, cz] = pose.position;
    assert.equal(cy, sy / 2, "바닥이 지면에 닿는다");
    const phi = pose.yaw;
    // Three.js Ry(φ): x' = x cosφ + z sinφ, z' = −x sinφ + z cosφ. 상자 꼭짓점은 (±sx/2, ±sz/2).
    const box = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([a, b]) => [(a * sx) / 2, (b * sz) / 2]).map(([x, z]) =>
      worldToGround(cx + x * Math.cos(phi) + z * Math.sin(phi), cz - x * Math.sin(phi) + z * Math.cos(phi)));
    const core = vehicleFootprint(center, heading, DIMS);
    // 시험에서만 쓰는 비교 허용치다. 판정 숫자가 아니다. 꼭짓점마다 가까운 짝이 있어야 한다.
    const near = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1]) < 1e-9;
    assert.ok(box.every((u) => core.some((v) => near(u, v))) && core.every((v) => box.some((u) => near(u, v))),
      `${heading}°: ${box} vs ${core}`);
  }
});

test("지면보다 앞의 건물·차량·CCTV 표식을 누르면 지면 점을 내지 않는다", () => {
  const ground = [1, 2];
  assert.deepEqual(decideGroundPick(null, 30, ground), { ok: true, point: ground });
  assert.deepEqual(decideGroundPick(null, null, null), { ok: false, cause: PICK_CAUSE.NO_GROUND_HIT });
  for (const [role, cause] of Object.entries(BLOCKING_ROLES)) {
    assert.deepEqual(decideGroundPick({ role, distance: 20 }, 30, ground), { ok: false, cause }, role);
    assert.deepEqual(decideGroundPick({ role, distance: 30 }, 30, ground), { ok: false, cause }, `${role} 같은 거리`);
    assert.deepEqual(decideGroundPick({ role, distance: 40 }, 30, ground), { ok: true, point: ground }, `${role} 지면 뒤`);
  }
  assert.deepEqual(Object.keys(BLOCKING_ROLES).sort(), ["building", "cctv", "vehicle"], "편집 구역·도로 면은 가림 물체가 아니다");
});

// ── 누름과 끌기 ───────────────────────────────────────────
// app/press.js 의 createAddPointer 는 main.js 가 캔버스 포인터 사건을 그대로 넘기는 곳이다.
// 사건 순서를 그대로 흘려 실제 편집기(가짜 화면)의 확정 배치 수로 확인한다.

/** 포인터 사건. ground 는 가짜 지면 선택이 돌려줄 [동, 북]. */
const pev = (x, y, extra = {}) => ({ isPrimary: true, button: 0, pointerId: 1, clientX: x, clientY: y, ground: [0, 10], ...extra });

function pointerFor(editor) {
  const picks = [];
  const pointer = press.createAddPointer({ editor, pick: (e) => { picks.push(e); return at(e.ground); } });
  return { pointer, picks };
}

test("누른 채 다른 곳으로 움직였다 원위치에서 떼면 추가 요청이 아니고 기존 차량 수가 그대로다", () => {
  const stub = logStub();
  const { editor, view } = editorFor({ log: stub.log });
  editor.beginAdd();
  editor.requestAdd(at([0, -20]));  // 기존 확정 차량 veh-1
  const { pointer, picks } = pointerFor(editor);
  editor.beginAdd();
  const linesBefore = stub.lines.length;
  pointer.down(pev(100, 200));
  pointer.move(pev(140, 230));  // 중간 이동이 실제로 있었다
  pointer.move(pev(100, 200));
  assert.deepEqual(pointer.up(pev(100, 200)), { dragged: true });
  assert.equal(picks.length, 0, "지면 선택도 하지 않는다");
  assert.equal(editor.isAdding(), true, "추가 모드는 그대로다");
  assert.deepEqual(view.ids, ["veh-1"]);
  assert.equal(editor.snapshot().placements.length, 1);
  assert.equal(stub.lines.length, linesBefore, "요청 사건도 남기지 않는다");
  assert.match(describeAddResult({ dragged: true }).title, /누른 채 움직였거나 누르는 중에 추가 모드가 바뀌었다\) 추가 요청으로 받지 않았다/);
});

test("움직이지 않고 눌렀다 떼면 추가 요청이고, 드래그 뒤의 정상 누름도 정상 처리한다", () => {
  const { editor, view } = editorFor();
  const { pointer, picks } = pointerFor(editor);
  editor.beginAdd();
  pointer.down(pev(100, 200));
  pointer.move(pev(160, 250));
  assert.deepEqual(pointer.up(pev(160, 250)), { dragged: true }, "일반 드래그는 무시한다");
  pointer.down(pev(100, 200));
  assert.deepEqual(pointer.up(pev(150, 250)), { dragged: true }, "이동 사건 없이 다른 좌표에서 뗀 것도 끌기다");
  assert.deepEqual(view.ids, []);
  pointer.down(pev(120, 210));
  pointer.move(pev(120, 210));  // 좌표가 같은 이동 사건은 움직임이 아니다
  const res = pointer.up(pev(120, 210));
  assert.equal(res.ok, true);
  assert.equal(res.record.placement_id, "veh-1");
  assert.equal(picks.length, 1);
  assert.deepEqual(picks[0].clientX, 120);
  assert.deepEqual(view.ids, ["veh-1"]);
  assert.equal(editor.isAdding(), false, "요청 한 번으로 추가 모드가 끝난다");
});

test("다른 포인터의 이동·보조 버튼·취소·추가 모드 밖 누름은 추가 요청을 만들지 않는다", () => {
  const { editor, view } = editorFor();
  const { pointer, picks } = pointerFor(editor);
  assert.equal(pointer.up(pev(100, 200)), null, "추가 모드 밖의 뗌은 무시한다");
  pointer.down(pev(100, 200));  // 추가 모드 밖에서 누른 채
  editor.beginAdd();
  assert.deepEqual(pointer.up(pev(100, 200)), { dragged: true }, "추가 모드 밖에서 시작한 누름은 요청이 아니다");
  pointer.down(pev(100, 200));
  pointer.move(pev(300, 300, { pointerId: 2 }));  // 다른 포인터의 이동은 이 누름의 움직임이 아니다
  pointer.down(pev(100, 200, { button: 2 }));  // 보조 버튼은 기록을 바꾸지 않는다
  assert.equal(pointer.up(pev(100, 200, { button: 2 })), null);
  assert.equal(pointer.up(pev(100, 200)).ok, true);
  editor.beginAdd();
  assert.deepEqual(pointer.up(pev(100, 200)), { dragged: true }, "요청한 누름의 기록은 남지 않는다");
  pointer.down(pev(100, 200));
  pointer.cancel();  // pointercancel·포인터 잡기 해제
  assert.deepEqual(pointer.up(pev(100, 200)), { dragged: true });
  pointer.down(pev(10, 20));
  assert.deepEqual(pointer.up(pev(10, 20, { pointerId: 3 })), { dragged: true }, "누른 포인터와 뗀 포인터가 다르다");
  assert.deepEqual(pointer.up(pev(10, 20)), { dragged: true }, "끌기로 끝난 누름의 기록도 남지 않는다");
  pointer.down(pev(10, 20, { isPrimary: false }));
  assert.deepEqual(pointer.up(pev(10, 20)), { dragged: true }, "두 번째 손가락의 누름은 기록하지 않는다");
  pointer.down(pev(10, 20));
  pointer.down(pev(50, 60, { pointerId: 2, isPrimary: false }));  // 누르는 중 두 번째 손가락
  assert.deepEqual(pointer.up(pev(10, 20)), { dragged: true }, "두 손가락 몸짓은 누름 한 번이 아니다");
  assert.equal(picks.length, 1);
  assert.equal(view.ids.length, 1);
});

test("누르는 중에 추가를 취소하고 다시 켜면 그 누름은 새 추가 요청이 아니다", () => {
  const { editor, view } = editorFor();
  const { pointer, picks } = pointerFor(editor);
  editor.beginAdd();
  pointer.down(pev(100, 200));
  editor.cancelAdd();  // Esc 또는 추가 버튼 재클릭
  editor.beginAdd();
  assert.deepEqual(pointer.up(pev(100, 200)), { dragged: true });
  assert.equal(picks.length, 0);
  assert.deepEqual(view.ids, []);
  assert.equal(editor.isAdding(), true, "다시 켠 추가 모드는 그대로다");
  pointer.down(pev(100, 200));
  assert.equal(pointer.up(pev(100, 200)).ok, true, "다시 켠 뒤 새로 누르면 정상 요청이다");
});

test("모든 추가 차단·거부 코드에 화면 문구가 있고 미실행을 통과로 보이지 않는다", () => {
  for (const code of [...Object.values(EDIT_BLOCK), ...Object.values(ADD_ERROR), ...Object.values(PLACEMENT_REASON)]) {
    assert.notEqual(placementReasonText({ code }), code, code);
  }
  for (const cause of Object.values(PICK_CAUSE)) {
    const text = placementReasonText({ code: ADD_ERROR.NO_GROUND_POINT, cause });
    assert.ok(text.endsWith(")") && !text.includes(cause), `${cause}: ${text}`);
  }
  assert.match(checksLine({ edit_area: CHECK.FAILED, building: CHECK.NOT_RUN, vehicle: CHECK.NOT_RUN, road: CHECK.NOT_CHECKED }),
    /건물 겹침: 미실행 · 차량 겹침: 미실행 · 도로면: 검사 안 함/);
  assert.equal(describeTools(null, false).addEnabled, false);
  const blocked = describeTools({ ok: false, reasons: [{ code: EDIT_BLOCK.POLICY_NOT_AGREED }] }, false);
  assert.match(blocked.hint, /합의되지 않아/);
  const { editor } = editorFor();
  editor.beginAdd();
  const res = editor.requestAdd(at([0, 10]));
  assert.match(describeAddResult(res).title, /veh-1 확정 — 시험 조건 배치 — 실제 배치 검증·통행 판정이 아니다/);
  assert.match(describePlacements(editor.snapshot())[0], /veh-1 · 구역 edit-1 · 중심 \(0\.00, 10\.00\) m · 방향 0°\(구역 기본\) · 차체 기준 외곽 · 시험 조건/);
  assert.equal(describeAddResult({ ok: false, ignored: true }), null);
});

// ── 차량 선택 ─────────────────────────────────────────────
// 선택은 편집기가 차량 ID 하나로 기억하고, 화면은 강조만 한다. 확정 배치는 바꾸지 않는다.
// 화면 강조와 기억한 선택이 어긋나면 선택만 풀고 계속한다. 풀기도 실패하면 편집을 막는다.

/**
 * 선택 기능이 있는 가짜 화면. selBefore: 강조를 바꾸기 전에 던짐, selSilent: 예외 없이 안 바뀜,
 * selWrong: 다른 차량을 강조함, afterThrow: 다른 차량을 강조한 뒤 던짐(바꾸다 만 화면),
 * clearFails: 강조를 풀지 못함, noSelect: 선택 함수가 없는 화면. 실패 옵션은 v.flags 로 나중에도 켠다.
 */
function selView({ selBefore = false, selSilent = false, selWrong = false, afterThrow = false, clearFails = false, noSelect = false, initial = [] } = {}) {
  const v = fakeView({ initial });
  if (noSelect) return v;
  const f = { selBefore, selSilent, selWrong, afterThrow, clearFails };
  v.flags = f;
  let marked = [];
  v.setSelected = (id) => {
    if (f.selBefore) throw new TypeError("material lost");
    if (id !== null && !v.ids.includes(id)) throw new Error("no such vehicle");
    if (f.selSilent) return;
    if (id === null) {
      if (!f.clearFails) marked = [];
      return;
    }
    marked = f.selWrong || f.afterThrow ? [v.ids.find((x) => x !== id) ?? "ghost"] : [id];
    if (f.afterThrow) throw new TypeError("half applied");
  };
  v.selectedIds = () => [...marked];
  v.forceMarked = (list) => { marked = [...list]; };  // 화면 강조가 버그로 바뀐 상황을 만든다
  return v;
}

const veh = (placementId) => ({ ok: true, placementId });
const miss = (cause) => ({ ok: false, cause });

/** 차량 두 대(veh-1·veh-2)를 놓은 편집기. 로그는 비운 상태로 돌려준다. */
function withTwo(opts = {}) {
  const stub = logStub();
  const view = selView(opts);
  const editor = createEditor({ result: readyResult(), policyRead: policyOk(), view, log: stub.log });
  for (const p of [[0, 10], [0, -10]]) {
    editor.beginAdd();
    assert.equal(editor.requestAdd(at(p)).ok, true);
  }
  stub.lines.splice(0);
  return { editor, view, stub };
}

test("선택은 추가와 따로 판정한다 — 정책·실제 모드 문제로는 막히지 않고, 편집 불가·선택 기능 없는 화면에서는 막힌다", () => {
  const E = editorMod;
  const noPolicy = createEditor({ result: readyResult(), policyRead: { ok: false, code: POLICY_ERROR.UNREADABLE, message: "x" }, view: selView() });
  assert.equal(noPolicy.gate().ok, false);
  assert.equal(noPolicy.selectGate().ok, true, "배치 정책이 없어도 선택은 된다");
  const real = createEditor({ result: readyResult(BASE, "real"), policyRead: policyOk(), view: selView() });
  assert.deepEqual(real.gate().reasons.map((x) => x.code), [EDIT_BLOCK.POLICY_NOT_AGREED], "추가 판정은 그대로다");
  assert.equal(real.selectGate().ok, true);
  const plain = createEditor({ result: readyResult(), policyRead: policyOk(), view: fakeView() });
  assert.deepEqual(plain.selectGate().reasons.map((x) => x.code), [E.SELECT_ERROR.VIEW_CANNOT_SELECT]);
  assert.equal(plain.gate().ok, true, "선택 기능이 없는 화면에서도 추가는 된다");
  const notReady = createEditor({ result: { ...readyResult(), editable: false }, policyRead: policyOk(), view: selView() });
  assert.ok(notReady.selectGate().reasons.some((x) => x.code === EDIT_BLOCK.SCENE_NOT_EDITABLE));
  assert.equal(notReady.isSelecting(), false);
  const { editor } = withTwo();
  assert.equal(editor.isSelecting(), true, "평소에는 선택이 기본 도구다");
  assert.equal(editor.selectedId(), null);
});

test("차량을 한 번 누르면 그 차만 선택되고 확정 배치·스냅샷은 바뀌지 않는다", () => {
  const { editor, view, stub } = withTwo();
  const before = editor.snapshot();
  const r = editor.requestSelect(veh("veh-2"));
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(editor.selectedId(), "veh-2");
  assert.deepEqual(view.selectedIds(), ["veh-2"]);
  assert.deepEqual(editor.snapshot(), before, "선택은 확정 배치가 아니다");
  assert.equal(Object.hasOwn(editor.snapshot(), "selected"), false);
  assert.deepEqual(stub.events(), [EVENT.VEHICLE_SELECTED]);
  assert.ok(stub.lines[0].includes("placement_id=veh-2"), stub.lines[0]);
  editor.requestSelect(veh("veh-1"));
  assert.equal(editor.selectedId(), "veh-1", "다른 차를 누르면 선택이 옮겨 간다");
  assert.deepEqual(view.selectedIds(), ["veh-1"]);
  const n = stub.lines.length;
  const again = editor.requestSelect(veh("veh-1"));
  assert.equal(again.ok, true);
  assert.equal(again.changed, false, "같은 차를 다시 눌러도 풀리지 않는다");
  assert.equal(stub.lines.length, n, "바뀐 게 없으면 사건을 남기지 않는다");
});

test("차량이 아닌 곳(지면·건물·CCTV·하늘)을 누르면 선택을 풀고, 선택이 없으면 사건을 남기지 않는다", () => {
  const C = editorMod.VEHICLE_PICK_CAUSE;
  for (const cause of [C.GROUND_HIT, C.BUILDING_HIT, C.CCTV_HIT, C.NO_HIT]) {
    const { editor, view, stub } = withTwo();
    editor.requestSelect(veh("veh-1"));
    const r = editor.requestSelect(miss(cause));
    assert.equal(r.ok, true, cause);
    assert.equal(r.changed, true, cause);
    assert.equal(editor.selectedId(), null, cause);
    assert.deepEqual(view.selectedIds(), [], cause);
    const last = stub.lines.at(-1);
    assert.ok(last.startsWith(`event=${EVENT.SELECTION_CLEARED} `) && last.includes("placement_id=veh-1")
      && last.includes(`code=${editorMod.SELECT_CLEAR.PRESS_MISS}`) && last.includes(`cause=${cause}`), last);
  }
  const { editor, stub } = withTwo();
  const r = editor.requestSelect(miss(C.GROUND_HIT));
  assert.equal(r.changed, false);
  assert.deepEqual(stub.lines, []);
});

test("알 수 없는 결과·확정 배치에 없는 차량은 거부하고 선택을 그대로 둔다(로그에 좌표·URL·없는 ID를 남기지 않는다)", () => {
  const E = editorMod;
  const { editor, view, stub } = withTwo();
  editor.requestSelect(veh("veh-1"));
  const cases = [
    [miss(E.VEHICLE_PICK_CAUSE.VIEW_HAS_NO_SIZE), { code: E.SELECT_ERROR.PICK_FAILED, cause: E.VEHICLE_PICK_CAUSE.VIEW_HAS_NO_SIZE }],
    [miss("ray missed at (12.345, 67.89) https://cdn.example/x?sig=abc"), { code: E.SELECT_ERROR.PICK_FAILED, cause: E.VEHICLE_PICK_CAUSE.UNKNOWN }],
    [veh("veh-99"), { code: E.SELECT_ERROR.UNKNOWN_VEHICLE }],
    [veh("https://evil.example/a?sig=1"), { code: E.SELECT_ERROR.UNKNOWN_VEHICLE }],
    [undefined, { code: E.SELECT_ERROR.PICK_FAILED, cause: E.VEHICLE_PICK_CAUSE.UNKNOWN }],
    [null, { code: E.SELECT_ERROR.PICK_FAILED, cause: E.VEHICLE_PICK_CAUSE.UNKNOWN }],
    [{ ok: true }, { code: E.SELECT_ERROR.UNKNOWN_VEHICLE }],
  ];
  for (const [pick, reason] of cases) {
    const r = editor.requestSelect(pick);
    assert.equal(r.ok, false, JSON.stringify(pick));
    assert.deepEqual(r.reasons, [reason], JSON.stringify(pick));
    assert.equal(editor.selectedId(), "veh-1");
    assert.deepEqual(view.selectedIds(), ["veh-1"]);
  }
  for (const line of stub.lines) {
    assert.ok(isAscii(line), line);
    assert.doesNotMatch(line, /12\.345|sig=|veh-99|evil/, line);
  }
  assert.ok(stub.events().filter((x) => x === EVENT.SELECTION_REJECTED).length === cases.length);
});

test("화면 강조가 실패하면 — 그대로면 거부, 엉뚱하게 바뀌면 선택을 풀고 계속, 풀기도 실패하면 편집을 막는다", () => {
  const E = editorMod;
  const before = withTwo({ selBefore: true });
  const r1 = before.editor.requestSelect(veh("veh-1"));
  assert.deepEqual(r1.reasons, [{ code: E.SELECT_ERROR.VIEW_SELECT_FAILED, error: "TypeError" }]);
  assert.equal(before.editor.selectedId(), null);
  assert.equal(before.editor.gate().ok, true, "편집은 계속된다");
  assert.equal(before.editor.selectGate().ok, true);

  const silent = withTwo({ selSilent: true });
  assert.deepEqual(silent.editor.requestSelect(veh("veh-1")).reasons.map((x) => x.code), [E.SELECT_ERROR.VIEW_SELECT_FAILED]);
  assert.equal(silent.editor.selectedId(), null);

  const wrong = withTwo({ selWrong: true });
  const r3 = wrong.editor.requestSelect(veh("veh-1"));
  assert.equal(r3.ok, false);
  assert.equal(wrong.editor.selectedId(), null, "선택만 푼다");
  assert.deepEqual(wrong.view.selectedIds(), [], "화면 강조도 푼다");
  assert.equal(wrong.editor.gate().ok, true, "편집은 계속된다");
  assert.equal(wrong.editor.beginAdd().ok, true);
  assert.deepEqual(wrong.stub.events(), [EVENT.SELECTION_CLEARED, EVENT.SELECTION_REJECTED]);
  assert.ok(wrong.stub.lines[0].includes(`code=${E.SELECT_CLEAR.MISMATCH}`), wrong.stub.lines[0]);

  const stuck = withTwo({ selWrong: true, clearFails: true });
  stuck.editor.requestSelect(veh("veh-1"));
  assert.equal(stuck.editor.selectedId(), null);
  assert.deepEqual(stuck.editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED], "풀지 못하면 편집을 막는다");
  assert.equal(stuck.editor.beginAdd().ok, false);
  assert.equal(stuck.editor.isSelecting(), false);
  assert.ok(stuck.stub.events().includes(EVENT.VIEW_STATE_DIVERGED));
});

test("요청 첫머리에서 화면 강조와 기억한 선택이 다르면 선택만 풀고 그 요청을 이어서 처리한다", () => {
  const E = editorMod;
  const { editor, view, stub } = withTwo();
  editor.requestSelect(veh("veh-1"));
  stub.lines.splice(0);
  view.forceMarked(["veh-2"]);  // 화면 쪽 버그로 강조가 바뀌었다
  const r = editor.requestSelect(veh("veh-2"));
  assert.equal(r.ok, true);
  assert.equal(editor.selectedId(), "veh-2");
  assert.deepEqual(view.selectedIds(), ["veh-2"]);
  assert.deepEqual(stub.events(), [EVENT.SELECTION_CLEARED, EVENT.VEHICLE_SELECTED]);
  assert.ok(stub.lines[0].includes(`code=${E.SELECT_CLEAR.MISMATCH}`) && stub.lines[0].includes("placement_id=veh-1"), stub.lines[0]);
  assert.equal(r.mismatchCleared, true);
  assert.ok(text.describeSelectResult(r).lines.some((l) => l.includes("선택 표시를 모두 풀었다")));
  assert.equal(editor.gate().ok, true);
  view.forceMarked(["veh-1"]);
  const esc = editor.clearSelection();
  assert.equal(editor.selectedId(), null, "Esc 도 먼저 어긋남을 푼다");
  assert.deepEqual(view.selectedIds(), []);
  assert.equal(esc.ok, true);
  assert.equal(esc.mismatchCleared, true);
  assert.equal(esc.changed, true, "선택이 veh-2 에서 없음으로 바뀌었다");
  assert.ok(stub.lines.at(-1).includes(`code=${E.SELECT_CLEAR.MISMATCH}`) && stub.lines.at(-1).includes("placement_id=veh-2"), stub.lines.at(-1));
});

test("강조를 바꾸다 말고 던지는 화면 — 풀 수 있으면 선택만 풀고 계속, 못 풀면 편집을 막고 이유·해제를 남긴다", () => {
  const E = editorMod;
  const half = withTwo({ afterThrow: true });
  const r = half.editor.requestSelect(veh("veh-1"));
  assert.deepEqual(r.reasons, [{ code: E.SELECT_ERROR.VIEW_SELECT_FAILED, error: "TypeError" }]);
  assert.equal(half.editor.selectedId(), null);
  assert.deepEqual(half.view.selectedIds(), []);
  assert.equal(half.editor.gate().ok, true, "편집은 계속된다");
  assert.deepEqual(half.stub.events(), [EVENT.SELECTION_CLEARED, EVENT.SELECTION_REJECTED]);

  const stuck = withTwo({ afterThrow: true, clearFails: true });
  const r2 = stuck.editor.requestSelect(veh("veh-1"));
  assert.deepEqual(r2.reasons.map((x) => x.code), [E.SELECT_ERROR.VIEW_SELECT_FAILED, EDIT_BLOCK.VIEW_STATE_DIVERGED],
    "편집이 막혔다는 이유도 결과에 싣는다");
  assert.deepEqual(stuck.editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED]);

  // 기존 선택이 있을 때 첫머리 대조에서 못 풀면: 편집 차단, 해제 기록(VIEW_STATE_DIVERGED, 이전 ID)
  const prev = withTwo();
  prev.editor.requestSelect(veh("veh-1"));
  prev.stub.lines.splice(0);
  prev.view.flags.clearFails = true;
  prev.view.forceMarked(["veh-2"]);
  prev.editor.requestSelect(veh("veh-2"));
  assert.equal(prev.editor.selectedId(), null);
  assert.deepEqual(prev.stub.events(), [EVENT.VIEW_STATE_DIVERGED, EVENT.SELECTION_CLEARED, EVENT.SELECTION_REJECTED]);
  assert.ok(prev.stub.lines[1].includes(`code=${EDIT_BLOCK.VIEW_STATE_DIVERGED}`) && prev.stub.lines[1].includes("placement_id=veh-1"),
    prev.stub.lines[1]);
});

test("선택한 뒤 화면 강조가 조용히 실패하면 기존 선택을 그대로 두고 편집도 계속한다", () => {
  const E = editorMod;
  const { editor, view, stub } = withTwo();
  editor.requestSelect(veh("veh-1"));
  stub.lines.splice(0);
  view.flags.selSilent = true;
  const results = [
    editor.requestSelect(veh("veh-2")),
    editor.requestSelect(miss(E.VEHICLE_PICK_CAUSE.GROUND_HIT)),
    editor.clearSelection(),
  ];
  for (const r of results) {
    assert.equal(r.ok, false);
    assert.equal(r.changed, false);
    assert.equal(editor.selectedId(), "veh-1");
    assert.deepEqual(view.selectedIds(), ["veh-1"]);
    assert.equal(editor.gate().ok, true, "선택 실패만으로 편집을 막지 않는다");
  }
  assert.deepEqual(stub.events(), [EVENT.SELECTION_REJECTED, EVENT.SELECTION_REJECTED, EVENT.SELECTION_REJECTED]);
});

test("선택 함수가 없는 화면에서 선택 요청·Esc 는 거부만 하고 편집을 막지 않는다", () => {
  const E = editorMod;
  const stub = logStub();
  const plain = createEditor({ result: readyResult(), policyRead: policyOk(), view: fakeView(), log: stub.log });
  assert.deepEqual(plain.requestSelect(veh("veh-1")).reasons.map((x) => x.code), [E.SELECT_ERROR.VIEW_CANNOT_SELECT]);
  plain.clearSelection();
  assert.equal(plain.gate().ok, true);
  assert.ok(!stub.events().includes(EVENT.VIEW_STATE_DIVERGED), stub.events().join(","));
  plain.beginAdd();
  assert.equal(plain.requestAdd(at([0, 10])).ok, true, "추가는 계속된다");
});

test("차량 목록이 어긋나면 편집을 막고 선택을 풀며, 그 뒤로는 선택 누름을 받지 않는다", () => {
  const E = editorMod;
  const { editor, view, stub } = withTwo();
  editor.requestSelect(veh("veh-1"));
  view.ids.push("ghost");
  const r = editor.requestSelect(veh("veh-2"));
  assert.equal(r.ok, false);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(view.selectedIds(), []);
  assert.ok(editor.selectGate().reasons.some((x) => x.code === EDIT_BLOCK.VIEW_STATE_DIVERGED));
  assert.equal(editor.isSelecting(), false);
  assert.equal(editor.selectSession(), null);
  const ev = stub.events();
  assert.ok(ev.includes(EVENT.VIEW_STATE_DIVERGED) && ev.includes(EVENT.SELECTION_CLEARED) && ev.includes(EVENT.SELECTION_REJECTED), ev.join(","));
  assert.ok(stub.lines.some((l) => l.startsWith(`event=${EVENT.SELECTION_CLEARED} `) && l.includes(`code=${EDIT_BLOCK.VIEW_STATE_DIVERGED}`)));
  // 막힌 뒤에는 선택 포인터가 누름을 받지 않는다.
  const picks = [];
  const sel = press.createSelectPointer({ editor, pick: (e) => { picks.push(e); return veh("veh-1"); } });
  const n = stub.lines.length;
  assert.equal(sel.down(pev(1, 1)), false);
  assert.equal(sel.up(pev(1, 1)), null);
  assert.equal(picks.length, 0);
  assert.equal(stub.lines.length, n);
  // Esc 에서 어긋남을 처음 찾으면 성공으로 보고하지 않는다.
  const esc = withTwo();
  esc.editor.requestSelect(veh("veh-1"));
  esc.view.ids.push("ghost");
  const er = esc.editor.clearSelection();
  assert.equal(er.ok, false);
  assert.deepEqual(er.reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED]);
  assert.equal(er.changed, true);
  assert.ok(esc.stub.lines.some((l) => l.startsWith(`event=${EVENT.SELECTION_CLEARED} `) && l.includes(`code=${EDIT_BLOCK.VIEW_STATE_DIVERGED}`)));
  assert.equal(esc.editor.clearSelection().ok, true, "원래 막혀 있던 상태의 Esc 는 조용히 둔다");
  // 추가 경로에서 어긋남을 찾아도 선택을 푼다.
  const other = withTwo();
  other.editor.requestSelect(veh("veh-2"));
  other.view.ids.push("ghost");
  assert.equal(other.editor.beginAdd().ok, false);
  assert.equal(other.editor.selectedId(), null);
  assert.deepEqual(other.view.selectedIds(), []);
  assert.ok(E.SELECT_CLEAR);
});

test("추가 흐름은 선택과 섞이지 않는다 — 추가 중 선택 요청은 무시하고, 추가·거부 뒤에도 선택은 그대로, 새 차는 자동 선택하지 않는다", () => {
  const { editor, view, stub } = withTwo();
  editor.requestSelect(veh("veh-1"));
  stub.lines.splice(0);
  editor.beginAdd();
  assert.equal(editor.isSelecting(), false);
  assert.equal(editor.selectSession(), null);
  assert.equal(editor.requestSelect(veh("veh-2")).ignored, true);
  assert.deepEqual(stub.lines, [], "추가 중 선택 요청은 사건도 남기지 않는다");
  const add = editor.requestAdd(at([0, 30]));
  assert.equal(add.ok, true);
  assert.equal(add.record.placement_id, "veh-3");
  assert.equal(editor.selectedId(), "veh-1", "새 차를 자동 선택하지 않는다");
  assert.deepEqual(view.selectedIds(), ["veh-1"]);
  assert.deepEqual(stub.events(), [EVENT.PLACEMENT_REQUESTED, EVENT.PLACEMENT_COMMITTED]);
  assert.equal(editor.isSelecting(), true, "추가가 끝나면 선택 도구로 돌아온다");
  editor.beginAdd();
  assert.equal(editor.requestAdd({ ok: false, cause: PICK_CAUSE.VEHICLE_HIT }).ok, false);
  assert.equal(editor.selectedId(), "veh-1", "추가 모드에서 차를 눌러 거부돼도 선택은 그대로다");
  editor.beginAdd();
  editor.cancelAdd();
  assert.equal(editor.selectedId(), "veh-1", "추가 취소도 선택을 바꾸지 않는다");
});

test("Esc 로 선택을 풀고, 선택이 없으면 아무 일도 하지 않는다", () => {
  const E = editorMod;
  const { editor, view, stub } = withTwo();
  assert.equal(editor.clearSelection().changed, false);
  assert.deepEqual(stub.lines, []);
  editor.requestSelect(veh("veh-2"));
  const r = editor.clearSelection();
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(view.selectedIds(), []);
  assert.ok(stub.lines.at(-1).includes(`code=${E.SELECT_CLEAR.ESCAPE}`), stub.lines.at(-1));
});

test("누른 곳의 차량 판정은 지면 판정과 같은 가림 규칙을 쓴다", () => {
  const C = editorMod.VEHICLE_PICK_CAUSE;
  const pick = frame.decideVehiclePick;
  assert.deepEqual(pick({ role: "vehicle", distance: 10, placementId: "veh-1" }, 20), { ok: true, placementId: "veh-1" });
  assert.deepEqual(pick({ role: "vehicle", distance: 20, placementId: "veh-1" }, 20), { ok: true, placementId: "veh-1" }, "같은 거리");
  assert.deepEqual(pick({ role: "vehicle", distance: 30, placementId: "veh-1" }, 20), { ok: false, cause: C.GROUND_HIT }, "지면 뒤");
  assert.deepEqual(pick({ role: "building", distance: 10 }, 20), { ok: false, cause: C.BUILDING_HIT }, "건물 뒤의 차는 고르지 않는다");
  assert.deepEqual(pick({ role: "cctv", distance: 10 }, 20), { ok: false, cause: C.CCTV_HIT });
  assert.deepEqual(pick(null, 20), { ok: false, cause: C.GROUND_HIT });
  assert.deepEqual(pick(null, null), { ok: false, cause: C.NO_HIT });
  assert.deepEqual(pick({ role: "vehicle", distance: 10 }, 20), { ok: false, cause: C.UNKNOWN }, "ID 없는 차량 메시");
  for (const role of ["vehicle", "building", "cctv"]) {
    for (const [d, g] of [[10, 20], [20, 20], [30, 20], [10, null]]) {
      const b = { role, distance: d, placementId: "veh-1" };
      assert.equal(pick(b, g).ok, decideGroundPick(b, g, [0, 0]).cause === PICK_CAUSE.VEHICLE_HIT, `${role} ${d} ${g}`);
    }
  }
});

test("선택 누름도 누름 한 번 규칙을 쓴다 — 끌기는 시점 회전이라 요청이 아니고, 누르는 중 도구가 바뀌면 요청이 아니다", () => {
  const { editor } = withTwo();
  const picks = [];
  const sel = press.createSelectPointer({ editor, pick: (e) => { picks.push(e); return veh("veh-2"); } });
  const add = press.createAddPointer({ editor, pick: (e) => at(e.ground) });
  sel.down(pev(10, 20));
  const r = sel.up(pev(10, 20));
  assert.equal(r.ok, true);
  assert.equal(editor.selectedId(), "veh-2");
  assert.equal(picks.length, 1);
  sel.down(pev(10, 20));
  sel.move(pev(30, 40));
  assert.equal(sel.up(pev(30, 40)), null, "끌기는 결과가 없다");
  assert.equal(picks.length, 1, "끌기는 누른 곳도 판정하지 않는다");
  sel.down(pev(10, 20));
  add.down(pev(10, 20));
  editor.beginAdd();  // 선택 도구에서 누른 채 추가를 켰다
  assert.equal(sel.up(pev(10, 20)), null);
  assert.deepEqual(add.up(pev(10, 20)), { dragged: true });
  editor.cancelAdd();
  editor.beginAdd();
  sel.down(pev(10, 20));  // 추가 중에 누르고
  editor.cancelAdd();     // 추가를 취소한 뒤 떼면
  assert.equal(sel.up(pev(10, 20)), null, "선택 요청이 아니다");
  sel.down(pev(10, 20));
  sel.down(pev(50, 60, { pointerId: 2, isPrimary: false }));
  assert.equal(sel.up(pev(10, 20)), null, "두 손가락 몸짓은 선택이 아니다");
  assert.equal(sel.down(pev(10, 20)), true);
  editor.beginAdd();   // 선택 도구에서 누른 채 추가를 켰다가
  editor.cancelAdd();  // 끈 뒤 떼면(도구는 선택으로 돌아왔지만 세션이 다르다)
  assert.equal(sel.up(pev(10, 20)), null, "누르는 중 도구가 바뀐 누름은 선택 요청이 아니다");
  assert.equal(picks.length, 1);
  assert.equal(editor.selectedId(), "veh-2");
});

test("누른 채 Esc 로 선택을 풀고 떼면 선택이 되살아나지 않고, 그다음 새 누름은 정상이다", () => {
  // app/main.js 의 Esc 처리는 press.pressEscape 한 곳을 부른다. 같은 함수를 그대로 부른다.
  const { editor, view } = withTwo();
  const picks = [];
  const sel = press.createSelectPointer({ editor, pick: (e) => { picks.push(e); return veh("veh-1"); } });
  const add = press.createAddPointer({ editor, pick: (e) => at(e.ground) });
  const pointers = [add, sel];
  sel.down(pev(10, 20));
  sel.up(pev(10, 20));
  assert.equal(editor.selectedId(), "veh-1");
  assert.equal(sel.down(pev(10, 20)), true);  // 차 위를 누른 채
  const r = press.pressEscape({ editor, pointers });
  assert.equal(r.selection.changed, true);
  assert.equal(editor.selectedId(), null);
  assert.equal(sel.up(pev(10, 20)), null, "Esc 전에 시작한 누름은 선택 요청이 아니다");
  assert.equal(editor.selectedId(), null, "선택이 되살아나지 않는다");
  assert.deepEqual(view.selectedIds(), []);
  assert.equal(picks.length, 1, "뗀 곳을 판정하지도 않는다");
  sel.down(pev(10, 20));
  assert.equal(sel.up(pev(10, 20)).ok, true, "Esc 뒤 새 누름은 정상 선택이다");
  assert.equal(editor.selectedId(), "veh-1");
  // 추가 중 Esc: 진행 중인 누름을 버리고 추가만 취소한다. 선택은 그대로다.
  editor.beginAdd();
  add.down(pev(5, 5));
  const r2 = press.pressEscape({ editor, pointers });
  assert.equal(r2.addCancelled, true);
  assert.equal(editor.isAdding(), false);
  assert.equal(add.up(pev(5, 5)), null);
  assert.equal(editor.selectedId(), "veh-1");
  assert.deepEqual(view.ids, ["veh-1", "veh-2"], "확정 배치는 그대로다");
});

test("선택 관련 코드마다 화면 문구가 있고, 도구 안내·선택 칸·결과 줄이 쉬운 말로 나온다", () => {
  const E = editorMod;
  for (const code of Object.values(E.SELECT_ERROR)) assert.notEqual(text.selectReasonText({ code }), code, code);
  for (const cause of Object.values(E.VEHICLE_PICK_CAUSE)) {
    const t = text.selectReasonText({ code: E.SELECT_ERROR.PICK_FAILED, cause });
    assert.ok(!t.includes(cause), `${cause}: ${t}`);
  }
  for (const code of Object.values(E.SELECT_CLEAR)) {
    const d = text.describeSelectResult({ ok: true, changed: true, selected: null, cleared: { code, placement_id: "veh-1" } });
    assert.ok(d && !d.title.includes(code) && !d.lines.join(" ").includes(code), code);
  }
  const ok = { ok: true, reasons: [] };
  const t = text.describeTools(ok, false, ok);
  assert.equal(t.selectEnabled, true);
  assert.equal(t.selectPressed, true);
  // 이동과 삭제를 구현했으므로 둘 다 실제 조작 방법을 안내하고 미구현이라고 표시하지 않는다.
  assert.ok(t.hint.includes("[삭제]로 지운다") && !t.hint.includes("다음 단위"), t.hint);
  assert.ok(t.hint.includes("선택한 차량을 누른 채 끌면 옮기고"), t.hint);
  assert.ok(t.hint.includes("편집 구역"), "추가 조건은 도로가 아니라 편집 구역이다");
  const adding = text.describeTools(ok, true, ok);
  assert.equal(adding.selectPressed, false, "추가 중에는 선택 도구가 눌려 있지 않다");
  const blockedAdd = text.describeTools({ ok: false, reasons: [{ code: EDIT_BLOCK.POLICY_NOT_AGREED }] }, false, ok);
  assert.ok(blockedAdd.hint.includes("놓인 차량은 눌러서 선택할 수 있다"), blockedAdd.hint);
  assert.equal(text.describeTools(null, false).selectEnabled, false);
  const { editor } = withTwo();
  editor.requestSelect(veh("veh-1"));
  assert.match(text.describeSelection(editor.snapshot(), "veh-1"), /veh-1 · 구역 edit-1 .* — 시험 조건 배치 — 실제 배치 검증·통행 판정이 아니다/);
  assert.match(text.describeSelection(editor.snapshot(), null), /없음 — 놓인 차량을 한 번 눌렀다 뗀다/);
  assert.equal(text.describeSelection(editor.snapshot(), null, { selectGate: ok, adding: true }), "없음", "추가 중에는 선택 안내를 하지 않는다");
  assert.match(text.describeSelection(editor.snapshot(), null, { selectGate: { ok: false, reasons: [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }] } }),
    /선택할 수 없음 — 화면 표시/);
  assert.match(text.describeSelection(editor.snapshot(), "veh-1", { selectGate: ok, adding: true }), /veh-1 · /, "선택이 있으면 추가 중에도 보인다");
  assert.match(text.describeSelectResult({ ok: true, changed: true, selected: "veh-1" }).title, /veh-1 선택 — 확정 배치는 바뀌지 않는다/);
  assert.match(text.describeSelectResult({ ok: false, reasons: [{ code: E.SELECT_ERROR.UNKNOWN_VEHICLE }] }).title, /선택하지 않았다/);
  assert.equal(text.describeSelectResult({ ok: true, changed: false }), null, "바뀐 게 없으면 null(앱은 결과 줄을 숨긴다)");
  assert.equal(text.describeSelectResult(null), null);
});

// ── 차량 이동 ─────────────────────────────────────────────
// 이동은 선택한 차(보라)만 끌어서 한다. 끄는 동안의 미리보기는 확정 배치를 바꾸지 않고, 뗄 때
// 추가와 같은 판정(자기 자신은 비교에서 뺀다)을 통과하고 화면이 새 자리를 보고할 때만 확정한다.
// 합성 장면에서의 이동 확정은 실제 배치 검증·통행 판정·TC-09 통과가 아니다.

/**
 * 이동 기능까지 있는 가짜 화면. moveBefore: 옮기기 전에 던짐, moveSilent: 예외 없이 안 옮김,
 * moveWrong: 엉뚱한 자리로 옮김, moveAfter: 옮긴 뒤 던짐, poseThrows: 자세를 읽지 못함, poseBad: 형식이 틀린 자세.
 * 실패 옵션은 v.flags 로 나중에도 켠다. noMove: 이동 함수가 없는 화면.
 */
function moveView({ moveBefore = false, moveSilent = false, moveWrong = false, moveAfter = false, poseThrows = false, poseBad = false, noMove = false, ...rest } = {}) {
  const v = selView(rest);
  if (noMove) return v;
  Object.assign(v.flags, { moveBefore, moveSilent, moveWrong, moveAfter, poseThrows, poseBad });
  const f = v.flags;
  const poses = new Map();
  v.moveCalls = 0;
  const attach = v.addVehicle;
  v.addVehicle = (record) => {
    attach(record);
    poses.set(record.placement_id, { center_m: [...record.center_m], heading_deg: record.heading_deg });
  };
  v.moveVehicle = (record) => {
    v.moveCalls += 1;
    if (f.moveBefore) throw new TypeError("geometry lost");
    if (!poses.has(record.placement_id)) throw new Error("no such vehicle");
    if (f.moveSilent) return;
    const c = f.moveWrong ? [record.center_m[0] + 1, record.center_m[1]] : [...record.center_m];
    poses.set(record.placement_id, { center_m: c, heading_deg: record.heading_deg });
    if (f.moveAfter) throw new RangeError("render failed");
  };
  v.vehiclePose = (id) => {
    if (f.poseThrows) throw new Error("pose lost");
    if (f.poseBad) return { center_m: "somewhere", heading_deg: 0 };
    return poses.has(id) ? structuredClone(poses.get(id)) : null;
  };
  return v;
}

/** veh-1([0, 10])·veh-2([0, −10])를 놓은 이동 가능 편집기. 로그는 비운 상태로 돌려준다. */
function withTwoMovable({ scene = BASE, policyRead = policyOk(), ...opts } = {}) {
  const stub = logStub();
  const view = moveView(opts);
  const editor = createEditor({ result: readyResult(scene), policyRead, view, log: stub.log });
  for (const p of [[0, 10], [0, -10]]) {
    editor.beginAdd();
    assert.equal(editor.requestAdd(at(p)).ok, true);
  }
  stub.lines.splice(0);
  return { editor, view, stub };
}

/** veh-1 을 선택하고 끌기를 시작한 편집기. */
function dragging(opts) {
  const w = withTwoMovable(opts);
  assert.equal(w.editor.requestSelect(veh("veh-1")).ok, true);
  assert.equal(w.editor.beginMove("veh-1").ok, true);
  w.stub.lines.splice(0);
  return w;
}

test("이동은 선택한 차만 시작하고, 끄는 동안은 도구가 이동이라 선택·추가 요청을 받지 않는다", () => {
  const { editor, stub } = withTwoMovable();
  const none = editor.beginMove("veh-1");
  assert.equal(none.ok, false);
  assert.deepEqual(none.reasons, [{ code: editorMod.MOVE_ERROR.NOT_SELECTED }]);
  assert.equal(none.stage, "begin");
  editor.requestSelect(veh("veh-1"));
  assert.deepEqual(editor.beginMove("veh-2").reasons.map((x) => x.code), [editorMod.MOVE_ERROR.NOT_SELECTED], "보라색이 아닌 차는 옮기지 않는다");
  assert.equal(editor.isMoving(), false);
  stub.lines.splice(0);
  const began = editor.beginMove("veh-1");
  assert.equal(began.ok, true);
  assert.equal(text.describeMoveResult(began), null, "시작만 한 결과는 결과 줄을 바꾸지 않는다");
  assert.equal(editor.isMoving(), true);
  assert.equal(editor.movingId(), "veh-1");
  assert.equal(typeof editor.moveSession(), "number");
  assert.equal(editor.isSelecting(), false);
  assert.equal(editor.selectSession(), null);
  assert.equal(editor.requestSelect(veh("veh-2")).ignored, true);
  assert.equal(editor.requestAdd(at([0, 30])).ignored, true);
  assert.equal(editor.beginMove("veh-1").ignored, true, "끄는 중에 다시 시작하지 않는다");
  assert.deepEqual(stub.lines, [], "시작은 확정 배치를 바꾸지 않아 사건을 남기지 않는다");
  assert.equal(editor.selectedId(), "veh-1");
});

test("유효한 이동만 화면·메모리에 함께 확정하고 ID·목록 순서·선택은 그대로다(로그에 좌표 없음)", () => {
  const { editor, view, stub } = dragging();
  const target = [0.123456, 20.654321];
  const r = editor.commitMove(at(target));
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.deepEqual(r.record.center_m, target);
  assert.equal(r.previous.center_m[1], 10);
  assert.deepEqual(editor.snapshot().placements.map((p) => p.placement_id), ["veh-1", "veh-2"]);
  assert.deepEqual(editor.snapshot().placements[0].center_m, target);
  assert.deepEqual(editor.snapshot().placements[0].footprint_m, vehicleFootprint(target, 0, DIMS));
  assert.deepEqual(view.vehiclePose("veh-1").center_m, target);
  assert.deepEqual(view.ids, ["veh-1", "veh-2"]);
  assert.equal(editor.selectedId(), "veh-1", "옮긴 차는 계속 선택돼 있다");
  assert.deepEqual(view.selectedIds(), ["veh-1"]);
  assert.equal(editor.isMoving(), false);
  assert.equal(editor.movingId(), null, "이동이 끝나면 끌던 차도 잊는다");
  assert.equal(editor.moveSession(), null);
  assert.equal(editor.isSelecting(), true);
  assert.deepEqual(stub.events(), [EVENT.VEHICLE_MOVED]);
  assert.match(stub.lines[0], /placement_id=veh-1 area_id=edit-1/);
  for (const line of stub.lines) assert.doesNotMatch(line, /0\.123456|20\.654321/, line);
  // 옛 자리는 비고 새 자리는 찼다.
  editor.beginAdd();
  assert.equal(editor.requestAdd(at([0, 10])).ok, true, "옮기기 전 자리에 새 차를 놓을 수 있다");
  editor.beginAdd();
  assert.deepEqual(editor.requestAdd(at(target)).reasons, [{ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: "veh-1" }]);
  assert.match(text.describeMoveResult(r).title, /veh-1 이동 확정 — 시험 조건 배치 — 실제 배치 검증·통행 판정이 아니다/);
});

test("끄는 차는 자기 옛 자리와 비교하지 않고, 다른 차·구역 밖·지면 아님·화면 밖은 거부해 이전 확정 배치를 둔다", () => {
  const { editor, view, stub } = dragging();
  const near = editor.commitMove(at([0, 11]));  // 옛 외곽 n 8..12 와 새 외곽 n 9..13 이 겹친다
  assert.equal(near.ok, true, JSON.stringify(near.reasons));
  const kept = editor.snapshot();
  stub.lines.splice(0);
  const cases = [
    [at([0, -9]), [{ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: "veh-2" }]],
    [at([10, 0]), [{ code: PLACEMENT_REASON.OUT_OF_AREA }]],
    [at([2.5, 20]), [{ code: PLACEMENT_REASON.OUT_OF_AREA, area_id: "edit-1" }]],
    [miss(PICK_CAUSE.BUILDING_HIT), [{ code: ADD_ERROR.NO_GROUND_POINT, cause: PICK_CAUSE.BUILDING_HIT }]],
    [miss(editorMod.PICK_CAUSE.OUTSIDE_VIEW), [{ code: ADD_ERROR.NO_GROUND_POINT, cause: editorMod.PICK_CAUSE.OUTSIDE_VIEW }]],
    [miss("https://evil.example/?sig=1"), [{ code: ADD_ERROR.NO_GROUND_POINT, cause: PICK_CAUSE.UNKNOWN }]],
    [at([Number.NaN, 0]), [{ code: ADD_ERROR.NO_GROUND_POINT, cause: PICK_CAUSE.UNKNOWN }]],
  ];
  for (const [pick, reasons] of cases) {
    assert.equal(editor.beginMove("veh-1").ok, true);
    const r = editor.commitMove(pick);
    assert.equal(r.ok, false, JSON.stringify(pick));
    assert.equal(r.changed, false);
    assert.deepEqual(r.reasons, reasons, JSON.stringify(pick));
    assert.equal(editor.isMoving(), false, "거부돼도 이동은 끝난다");
    assert.equal(editor.movingId(), null);
    assert.deepEqual(editor.snapshot(), kept);
    assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 11]);
    assert.equal(editor.selectedId(), "veh-1");
    assert.match(text.describeMoveResult(r).title, /이동하지 않았다 — 원래 자리 그대로다/);
  }
  assert.equal(stub.events().filter((e) => e === EVENT.MOVE_REJECTED).length, cases.length);
  assert.ok(stub.lines.every((l) => l.includes("placement_id=veh-1")));
  assert.ok(stub.lines.some((l) => l.includes("against_id=veh-2")));
  for (const line of stub.lines) assert.doesNotMatch(line, /evil|sig=/, line);
  assert.equal(editor.gate().ok, true, "거부는 편집을 막지 않는다");
});

test("구역 겹침·건물 닿음 장면에서 이동도 추가와 같은 판정을 쓰고, 다른 구역으로 옮기면 기록의 구역이 바뀐다", () => {
  const { editor } = withTwoMovable({ scene: EDGES });
  editor.requestSelect(veh("veh-1"));
  const move = (p) => {
    editor.beginMove("veh-1");
    return editor.commitMove(at(p));
  };
  assert.deepEqual(move([-5, 15]).reasons, [{ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: "building-2" }]);
  assert.deepEqual(move([-2.5, 15]).reasons, [{ code: PLACEMENT_REASON.AMBIGUOUS_AREA, area_ids: ["edit-1", "edit-2"] }]);
  const ok = move([-4.5, 15]);
  assert.equal(ok.ok, true);
  assert.equal(ok.record.area_id, "edit-2");
  assert.equal(editor.snapshot().placements[0].area_id, "edit-2");
});

test("다른 기본 방향의 구역으로 옮기면 차량 방향이 그 구역을 따른다(회전 기능이 아니다)", () => {
  const scene = clone(BASE);
  scene.edit_areas.push({ ...clone(BASE.edit_areas[0]), area_id: "edit-9", polygon: [[20, -10], [40, -10], [40, 10], [20, 10]],
    vehicle_heading: { deg: 90, value_status: "TEST", source: "합성 시험 입력" } });
  const { editor, view } = withTwoMovable({ scene });
  editor.requestSelect(veh("veh-1"));
  editor.beginMove("veh-1");
  const pv = editor.previewMove(at([30, 0]));
  assert.deepEqual(pv.pose, { center_m: [30, 0], heading_deg: 90, dimensions_m: DIMS }, "미리보기도 그 구역 방향으로 그린다");
  const r = editor.commitMove(at([30, 0]));
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.record.heading_deg, 90);
  assert.equal(r.record.area_id, "edit-9");
  assert.deepEqual(sortPts(r.record.footprint_m), [[28, -1], [28, 1], [32, -1], [32, 1]]);
  assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [30, 0], heading_deg: 90 });
  editor.beginMove("veh-1");
  assert.equal(editor.commitMove(at([0, 10])).record.heading_deg, 0, "돌아오면 원래 구역 방향");
});

test("미리보기는 확정과 같은 판정이고 확정 배치·화면·선택·로그를 바꾸지 않는다", () => {
  const { editor, view, stub } = withTwoMovable();
  assert.equal(editor.previewAdd(at([0, 30])), null, "추가 모드가 아니면 미리보기가 없다");
  assert.equal(editor.previewMove(at([0, 30])), null, "이동 중이 아니면 미리보기가 없다");
  for (const pick of [at([0, 9]), at([10, 0]), at([2.5, 20]), miss(PICK_CAUSE.CCTV_HIT), at([0, 30])]) {
    editor.beginAdd();
    const before = { snap: editor.snapshot(), ids: [...view.ids], lines: stub.lines.length };
    const pv = editor.previewAdd(pick);
    assert.deepEqual(editor.previewAdd(pick), pv, "같은 입력이면 같은 미리보기");
    assert.deepEqual(editor.snapshot(), before.snap);
    assert.deepEqual(view.ids, before.ids);
    assert.equal(stub.lines.length, before.lines, "미리보기는 사건을 남기지 않는다");
    const r = editor.requestAdd(pick);
    assert.equal(pv.ok, r.ok, JSON.stringify(pick));
    assert.deepEqual(pv.reasons, r.reasons, JSON.stringify(pick));
    assert.deepEqual(pv.checks, r.checks, JSON.stringify(pick));
  }
  editor.beginAdd();
  assert.deepEqual(editor.previewAdd(at([0, 35])).pose, { center_m: [0, 35], heading_deg: 0, dimensions_m: DIMS });
  assert.equal(editor.previewAdd(at([10, 0])).pose, null, "구역 밖이면 방향을 몰라 그리지 않는다");
  assert.equal(editor.previewAdd(miss(PICK_CAUSE.CCTV_HIT)).pose, null);
  editor.cancelAdd();
  editor.requestSelect(veh("veh-1"));
  for (const pick of [at([0, 11]), at([0, -9]), at([10, 0]), miss(PICK_CAUSE.NO_GROUND_HIT)]) {
    editor.beginMove("veh-1");
    const snap = editor.snapshot();
    const n = stub.lines.length;
    const pv = editor.previewMove(pick);
    assert.deepEqual(editor.snapshot(), snap);
    assert.equal(stub.lines.length, n);
    assert.equal(view.moveCalls, 0, "미리보기는 화면의 차를 옮기지 않는다");
    editor.cancelMove();
    editor.beginMove("veh-1");
    const r = editor.commitMove(pick);
    assert.equal(pv.ok, r.ok, JSON.stringify(pick));
    assert.deepEqual(pv.reasons, r.reasons, JSON.stringify(pick));
    assert.deepEqual(pv.checks, r.checks, JSON.stringify(pick));
    if (r.ok) {
      editor.beginMove("veh-1");
      editor.commitMove(at([0, 10]));  // 다음 입력을 같은 출발점에서 본다
      view.moveCalls = 0;
    }
  }
});

test("끌기 취소(Esc·포인터 잃음)는 이동만 끝내고 확정 배치·화면·선택을 그대로 두며 사건을 남기지 않는다", () => {
  const { editor, view, stub } = dragging();
  const snap = editor.snapshot();
  const c = editor.cancelMove();
  assert.equal(c.cancelled, true);
  assert.equal(editor.isMoving(), false);
  assert.equal(editor.movingId(), null);
  assert.equal(editor.isSelecting(), true);
  assert.equal(editor.selectedId(), "veh-1");
  assert.deepEqual(editor.snapshot(), snap);
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 10]);
  assert.equal(editor.commitMove(at([0, 20])).ignored, true, "취소 뒤 뗌은 이동이 아니다");
  assert.equal(editor.cancelMove().ignored, true);
  assert.deepEqual(stub.lines, []);
  assert.match(text.describeMoveResult(c).title, /이동을 취소했다 — 원래 자리 그대로다/);
  // Esc: 이동 중이면 이동만 취소하고 선택은 그대로다. 다음 Esc 가 선택을 푼다.
  editor.beginMove("veh-1");
  assert.deepEqual(press.pressEscape({ editor, pointers: [] }), { moveCancelled: true });
  assert.equal(editor.isMoving(), false);
  assert.equal(editor.selectedId(), "veh-1");
  assert.equal(press.pressEscape({ editor, pointers: [] }).selection.changed, true);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(editor.snapshot(), snap);
});

test("같은 자리로 놓으면 화면을 건드리지 않고 사건도 남기지 않는다", () => {
  const { editor, view, stub } = dragging();
  const r = editor.commitMove(at([0, 10]));
  assert.equal(r.ok, true);
  assert.equal(r.changed, false);
  assert.equal(view.moveCalls, 0);
  assert.deepEqual(stub.lines, []);
  assert.match(text.describeMoveResult(r).title, /같은 자리라 옮기지 않았다/);
});

test("화면이 옮기지 못하면 — 그대로면 거부하고 계속, 옮기다 말거나 던졌는데 바뀌었거나 못 읽으면 편집을 막는다", () => {
  const C = editorMod.MOVE_VIEW_CAUSE;
  for (const [flag, reason] of [["moveBefore", { code: editorMod.MOVE_ERROR.VIEW_MOVE_FAILED, error: "TypeError" }],
    ["moveSilent", { code: editorMod.MOVE_ERROR.VIEW_MOVE_FAILED, cause: C.NOT_MOVED }]]) {
    const { editor, view, stub } = dragging();
    view.flags[flag] = true;
    const snap = editor.snapshot();
    const r = editor.commitMove(at([0, 20]));
    assert.deepEqual(r.reasons, [reason], flag);
    assert.equal(r.blocked, undefined, flag);
    assert.deepEqual(editor.snapshot(), snap, flag);
    assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 10]);
    assert.equal(editor.gate().ok, true, `${flag}: 화면·메모리가 그대로라 어긋나지 않았다`);
    assert.equal(editor.selectedId(), "veh-1");
    assert.deepEqual(stub.events(), [EVENT.MOVE_REJECTED]);
    assert.match(text.describeMoveResult(r).title, /^이동하지 않았다 — 원래 자리 그대로다/, "화면 위치를 옛 자리로 확인했다");
  }
  // 편집을 막는 경우는 실패한 단계(cause)와 오류 종류(error)를 구분해 남긴다. 좌표·오류 본문은 남기지 않는다.
  const blocked = [
    [["moveWrong"], [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.MOVED_ELSEWHERE }]],
    [["moveWrong", "moveAfter"], [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.MOVED_ELSEWHERE, error: "RangeError" }]],
    [["moveAfter"], [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.THREW_AFTER_MOVE, error: "RangeError" }]],
    [["poseThrows"], [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.POSE_UNREADABLE, error: "Error" }]],
    [["poseBad"], [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.POSE_UNREADABLE }]],
    [["moveBefore", "poseThrows"], [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.POSE_UNREADABLE, error: "Error" },
      { code: editorMod.MOVE_ERROR.VIEW_MOVE_FAILED, error: "TypeError" }]],
  ];
  for (const [flags, reasons] of blocked) {
    const { editor, view, stub } = dragging();
    for (const f of flags) view.flags[f] = true;
    const snap = editor.snapshot();
    const r = editor.commitMove(at([0.123456, 20.654321]));
    assert.equal(r.ok, false, flags.join("+"));
    assert.deepEqual(r.reasons, reasons, flags.join("+"));
    assert.equal(r.blocked, true, flags.join("+"));
    assert.deepEqual(editor.snapshot(), snap, `${flags}: 메모리는 확정하지 않는다`);
    assert.deepEqual(editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED], flags.join("+"));
    assert.equal(editor.selectedId(), null, `${flags}: 편집이 막혀 선택도 풀린다`);
    assert.equal(editor.isMoving(), false);
    const diverged = stub.lines.find((l) => l.startsWith(`event=${EVENT.VIEW_STATE_DIVERGED} `));
    assert.ok(diverged.includes(`cause=${reasons[0].cause}`), diverged);
    const rejected = stub.lines.filter((l) => l.startsWith(`event=${EVENT.MOVE_REJECTED} `));
    assert.equal(rejected.length, reasons.length);
    reasons.forEach((x, i) => {
      if (x.cause) assert.ok(rejected[i].includes(`cause=${x.cause}`), rejected[i]);
      if (x.error) assert.ok(rejected[i].includes(`error=${x.error}`), rejected[i]);
    });
    for (const line of stub.lines) assert.doesNotMatch(line, /0\.123456|20\.654321|pose lost|render failed|geometry lost/, line);
    // 기록은 보존했지만 화면이 원래대로인지 확인하지 못했다. "원래 자리 그대로"라고 말하지 않는다.
    const d = text.describeMoveResult(r);
    assert.match(d.title, /^이동 확정 실패 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다/, flags.join("+"));
    assert.doesNotMatch([d.title, ...d.lines].join(" "), /원래 자리 그대로/);
    assert.doesNotMatch(d.lines.join(" "), new RegExp(Object.values(C).join("|")), "화면 문구에 코드가 그대로 나오지 않는다");
    for (const f of flags) view.flags[f] = false;
    const again = editor.beginMove("veh-1");
    assert.equal(again.ok, false, `${flags}: 막힌 뒤에는 이동을 시작하지 않는다`);
    assert.match(text.describeMoveResult(again).title, /^이동을 시작하지 않았다 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다/);
  }
});

test("이동 기능이 없는 화면·배치 정책이 없는 장면에서는 이동만 막고 이유를 보인다", () => {
  const plain = withTwoMovable({ noMove: true });
  plain.editor.requestSelect(veh("veh-1"));
  assert.deepEqual(plain.editor.moveGate().reasons.map((x) => x.code), [editorMod.MOVE_ERROR.VIEW_CANNOT_MOVE]);
  const r = plain.editor.beginMove("veh-1");
  assert.deepEqual(r.reasons.map((x) => x.code), [editorMod.MOVE_ERROR.VIEW_CANNOT_MOVE]);
  assert.match(text.describeMoveResult(r).title, /이동을 시작하지 않았다/);
  assert.equal(plain.editor.isMoving(), false);
  assert.equal(plain.editor.gate().ok, true, "추가는 계속된다");
  const noPolicy = createEditor({ result: readyResult(), view: moveView(),
    policyRead: { ok: false, code: POLICY_ERROR.UNREADABLE, message: "x" } });
  assert.deepEqual(noPolicy.moveGate().reasons.map((x) => x.code), [EDIT_BLOCK.POLICY_UNAVAILABLE], "이동은 확정 배치를 바꿔 정책이 필요하다");
  assert.deepEqual(noPolicy.beginMove("veh-1").reasons.map((x) => x.code), [EDIT_BLOCK.POLICY_UNAVAILABLE]);
});

test("끄는 사이 화면 강조나 차량 목록이 어긋나면 옮기지 않는다 — 강조는 선택만 풀고, 목록은 편집을 막는다", () => {
  const mark = dragging();
  mark.view.forceMarked(["veh-2"]);
  const r = mark.editor.commitMove(at([0, 20]));
  assert.deepEqual(r.reasons.map((x) => x.code), [editorMod.MOVE_ERROR.NOT_SELECTED]);
  assert.equal(r.mismatchCleared, true);
  assert.equal(mark.editor.selectedId(), null);
  assert.deepEqual(mark.view.selectedIds(), []);
  assert.deepEqual(mark.view.vehiclePose("veh-1").center_m, [0, 10], "보라색으로 보이지 않는 차는 옮기지 않는다");
  assert.equal(mark.editor.gate().ok, true, "선택만 풀고 편집은 계속한다");
  assert.ok(text.describeMoveResult(r).lines.some((l) => l.includes("선택 표시를 모두 풀었다")));
  // 끌기 시작 때도 대조한다.
  const start = withTwoMovable();
  start.editor.requestSelect(veh("veh-1"));
  start.view.forceMarked([]);
  const b = start.editor.beginMove("veh-1");
  assert.equal(b.ok, false);
  assert.equal(b.mismatchCleared, true);
  assert.equal(start.editor.isMoving(), false);
  // 차량 목록 어긋남은 편집을 막는다.
  const list = dragging();
  list.view.ids.push("ghost");
  const lr = list.editor.commitMove(at([0, 20]));
  assert.ok(lr.reasons.some((x) => x.code === EDIT_BLOCK.VIEW_STATE_DIVERGED));
  assert.equal(list.view.moveCalls, 0);
  assert.equal(list.editor.selectedId(), null);
  assert.equal(list.editor.isMoving(), false);
});

test("이동 포인터 — 선택한 차를 눌러 끌 때만 이동하고 뗀 곳으로 확정하며, 누름 한 번·다른 차 끌기는 이동이 아니다", () => {
  const { editor, view } = withTwoMovable();
  const grounds = [];
  const pick = (e) => (e.vehicle ? veh(e.vehicle) : miss(editorMod.VEHICLE_PICK_CAUSE.GROUND_HIT));
  const mv = press.createMovePointer({ editor, pickVehicle: pick, pickGround: (e) => { grounds.push(e); return at(e.ground); } });
  const sel = press.createSelectPointer({ editor, pick });
  const on1 = (x, y, extra = {}) => pev(x, y, { vehicle: "veh-1", ...extra });
  assert.equal(mv.down(on1(10, 10)), false, "선택이 없으면 끌어도 시점 회전이다");
  sel.down(on1(10, 10));
  sel.up(on1(10, 10));
  assert.equal(editor.selectedId(), "veh-1");
  assert.equal(mv.down(pev(10, 10, { vehicle: "veh-2" })), false, "선택하지 않은 차를 끌면 시점 회전이다");
  assert.equal(mv.down(pev(10, 10)), false, "빈 곳을 끌면 시점 회전이다");
  // 누름 한 번: 이동이 아니다(선택 포인터가 같은 차 재선택으로 처리한다).
  assert.equal(mv.down(on1(10, 10)), true);
  assert.equal(mv.holding(), true);
  sel.down(on1(10, 10));
  assert.equal(mv.move(on1(10, 10)), null, "같은 좌표의 이동 사건은 움직임이 아니다");
  assert.equal(mv.up(on1(10, 10)), null);
  assert.equal(mv.holding(), false);
  assert.equal(sel.up(on1(10, 10)).changed, false);
  assert.equal(editor.isMoving(), false);
  // 끌기: 처음 움직일 때 시작, 뗀 곳으로 확정. 원위치로 돌아와 떼도 끌기이며 뗀 곳의 지면으로 요청한다.
  assert.equal(mv.down(on1(10, 10)), true);
  sel.down(on1(10, 10));
  assert.equal(mv.move(on1(30, 40)).began.ok, true);
  assert.equal(editor.isMoving(), true);
  assert.equal(mv.move(on1(50, 60)), null, "시작은 한 번이다(미리보기는 앱이 한다)");
  mv.move(on1(10, 10));
  assert.equal(sel.up(on1(10, 10, { ground: [0, 20] })), null, "끄는 중 뗌은 선택 요청이 아니다");
  const done = mv.up(on1(10, 10, { ground: [0, 20] }));
  assert.equal(done.ok, true);
  assert.equal(grounds.at(-1).clientX, 10, "뗀 좌표로 지면을 판정한다");
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 20]);
  assert.equal(editor.isMoving(), false);
  // 이동 중 두 번째 손가락은 무시하고, 다른 포인터로 떼면 취소한다.
  mv.down(on1(10, 10));
  mv.move(on1(20, 20));
  assert.equal(mv.down(on1(90, 90, { pointerId: 2, isPrimary: false })), false);
  assert.equal(mv.up(on1(90, 90, { pointerId: 2, isPrimary: false })), null);
  assert.equal(editor.isMoving(), true, "두 번째 손가락은 이동을 끝내지 않는다");
  assert.equal(mv.up(on1(20, 20, { pointerId: 3, ground: [0, 25] })).cancelled, true);
  assert.equal(editor.isMoving(), false);
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 20]);
  // 포인터를 잃으면(pointercancel·lostpointercapture) 취소한다.
  mv.down(on1(10, 10));
  mv.move(on1(20, 20));
  assert.equal(mv.cancel().cancelled, true);
  assert.equal(mv.up(on1(20, 20, { ground: [0, 25] })), null);
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 20]);
  // 누르는 중 도구가 바뀌면(추가를 켬) 그 누름은 이동이 아니다.
  mv.down(on1(10, 10));
  editor.beginAdd();
  assert.deepEqual(mv.move(on1(20, 20)), { dropped: true });
  assert.equal(editor.isMoving(), false);
  assert.equal(editor.isAdding(), true);
  assert.equal(mv.up(on1(20, 20)), null);
  assert.equal(mv.down(on1(10, 10)), false, "추가 중에는 선택한 차를 눌러도 이동이 아니다");
  editor.cancelAdd();
  // 시작 대조에서 거부되면(강조 어긋남) 뗌은 아무 요청도 아니다.
  mv.down(on1(10, 10));
  view.forceMarked([]);
  assert.equal(mv.move(on1(20, 20)).began.ok, false);
  assert.equal(mv.up(on1(20, 20)), null);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 20]);
});

test("끄는 중 Esc 는 이동만 취소하고, 뗌은 요청이 아니며, 그다음 끌기는 정상이다", () => {
  const { editor, view } = withTwoMovable();
  const pick = (e) => (e.vehicle ? veh(e.vehicle) : miss(editorMod.VEHICLE_PICK_CAUSE.GROUND_HIT));
  const mv = press.createMovePointer({ editor, pickVehicle: pick, pickGround: (e) => at(e.ground) });
  const sel = press.createSelectPointer({ editor, pick });
  const pointers = [sel, mv];
  const on1 = (x, y, extra = {}) => pev(x, y, { vehicle: "veh-1", ...extra });
  editor.requestSelect(veh("veh-1"));
  mv.down(on1(10, 10));
  sel.down(on1(10, 10));
  mv.move(on1(20, 20));
  assert.deepEqual(press.pressEscape({ editor, pointers }), { moveCancelled: true });
  assert.equal(mv.up(on1(20, 20, { ground: [0, 20] })), null, "Esc 뒤 뗌은 이동 확정이 아니다");
  assert.equal(sel.up(on1(20, 20)), null, "선택 요청도 아니다");
  assert.equal(editor.selectedId(), "veh-1", "선택은 그대로다");
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 10]);
  mv.down(on1(10, 10));
  mv.move(on1(20, 20));
  assert.equal(mv.up(on1(20, 20, { ground: [0, 20] })).ok, true, "Esc 뒤 새 끌기는 정상 이동이다");
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 20]);
});

test("캔버스 밖 좌표는 보이지 않는 곳이라 지면 점을 내지 않는다", () => {
  const rect = { left: 100, top: 50, right: 500, bottom: 350 };
  for (const [x, y] of [[100, 50], [500, 350], [300, 200]]) assert.equal(frame.insideView(x, y, rect), true, `${x},${y}`);
  for (const [x, y] of [[99, 200], [501, 200], [300, 49], [300, 351]]) assert.equal(frame.insideView(x, y, rect), false, `${x},${y}`);
});

test("이동 문구 — 모든 이동 코드에 화면 문구가 있고 도구 안내·미리보기·결과 줄이 쉬운 말로 나온다", () => {
  for (const code of Object.values(editorMod.MOVE_ERROR)) assert.notEqual(placementReasonText({ code }), code, code);
  assert.match(placementReasonText({ code: ADD_ERROR.NO_GROUND_POINT, cause: editorMod.PICK_CAUSE.OUTSIDE_VIEW }), /보이는 지면이 아니다 \(3D 화면 밖이다\)/);
  const ok = { ok: true, reasons: [] };
  const moving = text.describeTools(ok, false, ok, true);
  assert.equal(moving.movePressed, true);
  assert.equal(moving.selectPressed, false);
  assert.equal(moving.addEnabled, false, "끄는 중에는 추가를 켤 수 없다");
  assert.match(moving.hint, /이동 중: 반투명 차량이 옮길 자리다\(빨강이면 놓을 수 없다\)/);
  assert.equal(text.describeTools(ok, false, ok).movePressed, false);
  assert.match(text.describeTools(ok, true, ok).hint, /반투명 차량이 놓일 자리다/);
  assert.match(text.describeTools({ ok: false, reasons: [{ code: EDIT_BLOCK.POLICY_UNAVAILABLE }] }, false, ok).hint, /^추가·이동·회전할 수 없다/);
  assert.equal(text.describePreview(null), null);
  assert.deepEqual(text.describePreview({ ok: true, reasons: [] }, { moving: true }), { tone: "ok", text: "이동 중 — 여기에 놓을 수 있다" });
  const bad = text.describePreview({ ok: false, reasons: [{ code: PLACEMENT_REASON.OVERLAP_BUILDING, against_id: "building-2" }] });
  assert.equal(bad.tone, "blocked");
  assert.match(bad.text, /^추가 미리보기 — 여기에 놓을 수 없다: 건물과 겹치거나 닿는다 \(대상 building-2\)/);
  const { editor } = dragging();
  assert.match(text.describeSelection(editor.snapshot(), "veh-1", { selectGate: ok, moving: true }), /veh-1 · .* — 이동 중\(떼기 전까지 이 확정 배치 그대로\)/);
  assert.equal(text.describeMoveResult(null), null);
  assert.equal(text.describeMoveResult({ ok: false, ignored: true }), null);
});

test("미리보기·사건 처리 중 예상 밖 오류는 진행 중인 이동·추가를 취소하고 오류 종류만 기록하며, 이후 뗌은 확정이 아니다", () => {
  const F = editorMod.EDIT_FAULT;
  const { editor, view, stub } = withTwoMovable();
  const pick = (e) => (e.vehicle ? veh(e.vehicle) : miss(editorMod.VEHICLE_PICK_CAUSE.GROUND_HIT));
  const mv = press.createMovePointer({ editor, pickVehicle: pick, pickGround: (e) => at(e.ground) });
  editor.requestSelect(veh("veh-1"));
  const snap = editor.snapshot();
  mv.down(pev(10, 10, { vehicle: "veh-1" }));
  assert.equal(mv.move(pev(20, 20, { vehicle: "veh-1" })).began.ok, true);
  stub.lines.splice(0);
  // 미리보기 그리기가 실패했다(app 이 잡아 넘긴다). 오류 본문에 URL 이 있어도 종류만 남는다.
  const r = editor.abortOnError(F.PREVIEW_FAILED, new TypeError("https://evil.example/?sig=1 at 0.123,20.5"));
  assert.equal(r.ok, false);
  assert.equal(r.aborted, true);
  assert.equal(r.tool, editorMod.TOOL.MOVE);
  assert.deepEqual(r.reasons, [{ code: F.PREVIEW_FAILED, error: "TypeError" }]);
  assert.equal(r.blocked, undefined, "미리보기를 지웠고 화면이 맞으면 편집은 계속한다");
  assert.equal(editor.isMoving(), false, "이동을 취소한다");
  assert.equal(editor.selectedId(), "veh-1", "선택은 그대로다");
  assert.deepEqual(editor.snapshot(), snap);
  assert.deepEqual(stub.lines, [
    `event=${EVENT.UNEXPECTED_ERROR} mode=fixture code=${F.PREVIEW_FAILED} cause=MOVE scene_id=fixture-straight-road `
      + `contract_version=${CONTRACT.contract_version} policy_version=${POLICY.contract_version} placement_id=veh-1 error=TypeError`,
  ]);
  assert.equal(mv.up(pev(30, 30, { vehicle: "veh-1", ground: [0, 20] })), null, "오류 뒤 뗌은 이동 확정이 아니다");
  assert.deepEqual(view.vehiclePose("veh-1").center_m, [0, 10]);
  assert.match(text.describeMoveResult(r).title, /^미리보기를 그리지 못해 이동을 취소했다 — 확정 배치는 이 취소로 바뀌지 않는다/);
  assert.match(text.describeMoveResult(r).lines.join(" "), /미리보기\(반투명 차량·판정 줄\)를 그리지 못했다 \(오류 종류 TypeError\)/);
  // 추가 중 미리보기 실패도 추가를 취소한다.
  editor.beginAdd();
  const a = editor.abortOnError(F.PREVIEW_FAILED, new RangeError("x"));
  assert.equal(a.tool, editorMod.TOOL.ADD);
  assert.equal(editor.isAdding(), false);
  assert.equal(editor.requestAdd(at([0, 30])).ignored, true, "취소 뒤 누름은 추가 요청이 아니다");
  assert.match(text.describeAddResult(a).title, /^미리보기를 그리지 못해 추가를 취소했다/);
  // 목록 밖 코드는 사건 처리 오류로 바꾼다. 사건 처리 오류는 확정 뒤였을 수도 있어 배치가 그대로라고 말하지 않는다.
  const h = editor.abortOnError("whatever", new Error("boom"));
  assert.deepEqual(h.reasons, [{ code: F.HANDLER_FAILED, error: "Error" }]);
  assert.equal(h.tool, editorMod.TOOL.SELECT);
  assert.match(text.describeMoveResult(h).title, /화면 조작 처리 중 오류가 났다 — 확정 배치 목록을 확인한다/);
  for (const line of stub.lines) assert.doesNotMatch(line, /evil|sig=|0\.123|boom|whatever/, line);
});

test("오류 뒤 미리보기를 지우지 못했거나 화면이 어긋났으면 편집을 막고, 확정 기록만 보존했다고 안내한다", () => {
  const F = editorMod.EDIT_FAULT;
  const B = editorMod.FAULT_BLOCK;
  const notCleared = dragging();
  const r = notCleared.editor.abortOnError(F.PREVIEW_FAILED, new TypeError("x"), { previewCleared: false });
  assert.equal(r.blocked, true);
  assert.deepEqual(r.reasons, [{ code: F.PREVIEW_FAILED, error: "TypeError" },
    { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: B.PREVIEW_NOT_CLEARED }], "막은 원인을 결과 이유에도 남긴다");
  assert.deepEqual(notCleared.editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED]);
  assert.equal(notCleared.editor.selectedId(), null);
  const diverged = notCleared.stub.lines.find((l) => l.startsWith(`event=${EVENT.VIEW_STATE_DIVERGED} `));
  assert.ok(diverged.includes(`cause=${B.PREVIEW_NOT_CLEARED}`), diverged);
  const d = text.describeMoveResult(r);
  assert.match(d.title, /^편집을 막았다 — 확정 기록은 보존했지만 화면 상태가 다를 수 있다/);
  assert.doesNotMatch(d.title, /원래 자리 그대로/);
  assert.deepEqual(notCleared.editor.abortOnError(B.PREVIEW_NOT_CLEARED, new Error("x")).reasons[0].code, F.HANDLER_FAILED,
    "편집 차단 원인 코드는 오류 위치로 받지 않는다");
  // 오류 뒤 대조에서 차량 목록이 어긋났으면 편집을 막는다.
  const list = dragging();
  list.view.ids.push("ghost");
  const lr = list.editor.abortOnError(F.HANDLER_FAILED, new Error("x"));
  assert.equal(lr.blocked, true);
  assert.equal(list.editor.isMoving(), false);
  assert.deepEqual(list.editor.gate().reasons.map((x) => x.code), [EDIT_BLOCK.VIEW_STATE_DIVERGED]);
  // 오류 뒤 강조가 어긋났으면 선택만 푼다.
  const mark = dragging();
  mark.view.forceMarked(["veh-2"]);
  const mr = mark.editor.abortOnError(F.HANDLER_FAILED, new Error("x"));
  assert.equal(mr.mismatchCleared, true);
  assert.equal(mr.blocked, undefined);
  assert.equal(mark.editor.selectedId(), null);
  for (const code of [F.PREVIEW_FAILED, F.HANDLER_FAILED]) assert.notEqual(placementReasonText({ code }), code, code);
  for (const cause of Object.values(B)) {
    const t = placementReasonText({ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause });
    assert.ok(t.endsWith(")") && !t.includes(cause), `${cause}: ${t}`);
  }
  for (const cause of Object.values(editorMod.MOVE_VIEW_CAUSE)) {
    const t = placementReasonText({ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause });
    assert.ok(t.endsWith(")") && !t.includes(cause), `${cause}: ${t}`);
  }
});

// ── 오류 뒤 정리(app/recover.js) ──────────────────────────
// app/main.js 의 오류 경계가 부르는 정리 순서다. 화면 안내는 main.js 와 같은 문구 함수로 흉내 낸다.

/** main.js 가 그리는 안내를 흉내 내는 가짜 화면. fail 에 단계 이름을 넣으면 그 갱신 단계가 던진다. */
function fakeScreen(editor, fail = []) {
  const shown = { previewLine: undefined, result: undefined, tools: undefined, controls: undefined, placements: undefined };
  const guard = (name) => {
    if (fail.includes(name)) throw new TypeError(`${name} failed`);
  };
  const ui = {
    syncControls: () => { guard("syncControls"); shown.controls = !editor.isAdding(); },
    clearPreviewLine: () => { guard("clearPreviewLine"); shown.previewLine = text.describePreview(null); },
    renderTools: () => {
      guard("renderTools");
      shown.tools = text.describeTools(editor.gate(), editor.isAdding(), editor.selectGate(), editor.isMoving());
    },
    renderPlacementList: () => {
      guard("renderPlacementList");
      shown.placements = text.describePlacements(editor.snapshot());
    },
    renderResult: (res) => {
      guard("renderResult");
      shown.result = res.tool === editorMod.TOOL.ADD ? text.describeAddResult(res) : text.describeMoveResult(res);
    },
  };
  return { shown, ui };
}

/** 3D 대역. render 가 renders 만큼 던지고(Infinity 면 계속), hide 가 던질지 정한다. */
function fakeCanvas(selView, { renderFails = 0, hideFails = false } = {}) {
  const c = { hidden: false, rendered: [], left: renderFails };
  c.hidePreview = () => {
    if (hideFails) throw new TypeError("hide failed");
    c.hidden = true;
  };
  c.render = () => {
    if (c.left > 0) {
      c.left -= 1;
      throw new TypeError("context lost");
    }
    c.rendered.push(selView.selectedIds());
  };
  return c;
}

test("정상 미리보기 뒤 3D 다시 그리기가 계속 실패해도 이동을 취소하고 옛 안내를 지운 뒤 오류를 안내한다", () => {
  const { editor, view, stub } = dragging();
  const { shown, ui } = fakeScreen(editor);
  // 정상 미리보기: 안내 줄이 "놓을 수 있다" 상태다.
  shown.previewLine = text.describePreview(editor.previewMove(at([0, 20])), { moving: true });
  assert.equal(shown.previewLine.text, "이동 중 — 여기에 놓을 수 있다");
  const canvas = fakeCanvas(view, { renderFails: Infinity });
  const res = recover.recoverFromFault({ editor, view: canvas, ui, code: editorMod.EDIT_FAULT.PREVIEW_FAILED, error: new TypeError("context lost") });
  assert.equal(editor.isMoving(), false, "이동을 취소한다");
  assert.equal(canvas.hidden, true, "미리보기 상자를 지운다");
  assert.equal(shown.previewLine, null, "옛 '여기에 놓을 수 있다' 안내를 지운다");
  assert.equal(shown.tools.movePressed, false);
  assert.equal(shown.controls, true);
  assert.equal(res.blocked, true, "다시 그리지 못하면 화면이 옛 상태를 보일 수 있어 편집을 막는다");
  assert.match(shown.result.title, /^편집을 막았다 — 확정 기록은 보존했지만 화면 상태가 다를 수 있다/);
  assert.ok(shown.result.lines.some((l) => l.includes("3D 화면을 다시 그리지 못했다")), shown.result.lines.join(" / "));
  assert.ok(shown.result.lines.some((l) => l.includes("미리보기(반투명 차량·판정 줄)를 그리지 못했다")));
  const diverged = stub.lines.find((l) => l.startsWith(`event=${EVENT.VIEW_STATE_DIVERGED} `));
  assert.ok(diverged.includes(`cause=${editorMod.FAULT_BLOCK.VIEW_NOT_REDRAWN}`), diverged);
  assert.ok(stub.lines.some((l) => l.startsWith(`event=${EVENT.UNEXPECTED_ERROR} `) && l.includes("error=TypeError")));
});

test("오류 뒤 정리는 단계마다 따로 시도한다 — 안내 갱신 일부가 던져도 옛 안내 제거와 오류 안내는 한다", () => {
  const { editor, view } = dragging();
  const { shown, ui } = fakeScreen(editor, ["syncControls", "renderTools"]);
  shown.previewLine = { tone: "ok", text: "이동 중 — 여기에 놓을 수 있다" };
  const res = recover.recoverFromFault({ editor, view: fakeCanvas(view, { renderFails: Infinity }), ui,
    code: editorMod.EDIT_FAULT.PREVIEW_FAILED, error: new Error("x") });
  assert.equal(shown.previewLine, null);
  assert.equal(shown.result.title, text.describeMoveResult(res).title);
  assert.deepEqual(shown.placements, text.describePlacements(editor.snapshot()), "다른 안내 단계가 실패해도 확정 목록은 갱신한다");
  const listFailure = dragging();
  const failedListScreen = fakeScreen(listFailure.editor, ["renderPlacementList"]);
  const failedListResult = recover.recoverFromFault({ editor: listFailure.editor, view: fakeCanvas(listFailure.view),
    ui: failedListScreen.ui, code: editorMod.EDIT_FAULT.HANDLER_FAILED, error: new TypeError("x") });
  assert.equal(failedListScreen.shown.placements, undefined);
  assert.equal(failedListScreen.shown.result.title, text.describeMoveResult(failedListResult).title,
    "확정 목록 갱신 자체가 실패해도 뒤의 오류 안내는 시도한다");
  // 그리기 자체가 한 번 실패했다 회복하면(정리 때 다시 그리기 성공) 편집은 계속한다.
  const ok = dragging();
  ok.view.forceMarked(["veh-2"]);  // 오류 뒤 대조에서 강조 어긋남을 풀어야 하는 상황
  const s2 = fakeScreen(ok.editor);
  const canvas = fakeCanvas(ok.view);
  const r2 = recover.recoverFromFault({ editor: ok.editor, view: canvas, ui: s2.ui,
    code: editorMod.EDIT_FAULT.PREVIEW_FAILED, error: new TypeError("x") });
  assert.equal(r2.blocked, undefined);
  assert.equal(ok.editor.gate().ok, true);
  assert.deepEqual(canvas.rendered, [[]], "강조를 푼 뒤에 다시 그린다");
  assert.match(s2.shown.result.title, /^미리보기를 그리지 못해 이동을 취소했다/);
  // 미리보기를 지우지 못하면 편집을 막는다.
  const stuck = dragging();
  const s3 = fakeScreen(stuck.editor);
  const r3 = recover.recoverFromFault({ editor: stuck.editor, view: fakeCanvas(stuck.view, { hideFails: true }), ui: s3.ui,
    code: editorMod.EDIT_FAULT.HANDLER_FAILED, error: new Error("x") });
  assert.deepEqual(r3.reasons.map((x) => x.cause).filter(Boolean), [editorMod.FAULT_BLOCK.PREVIEW_NOT_CLEARED]);
  assert.equal(s3.shown.previewLine, null);
});

// ── 차량 삭제 ─────────────────────────────────────────────
// 선택한 확정 차량 하나만 지운다. 배치 정책과 무관하며, 화면 삭제가 확인된 뒤에만 기록을 바꾼다.

/** 삭제 결과·조회 실패를 주입하는 화면. 실패 플래그는 차량을 놓은 뒤에도 바꿀 수 있다. */
function deleteView(options = {}) {
  const v = moveView(options);
  Object.assign(v.flags, {
    removeBefore: false, removeSilent: false, removeWrong: false, removeAfter: false,
    removeExtra: false, reverseAfter: false, marksRemain: false, marksOnly: false,
    idsThrowAfter: false, idsBadAfter: false, marksThrowAfter: false, marksBadAfter: false,
  }, options);
  v.removeCalls = 0;
  let attempted = false;
  const readIds = v.vehicleIds, readMarks = v.selectedIds, readPose = v.vehiclePose;
  v.vehicleIds = () => {
    if (attempted && v.flags.idsThrowAfter) throw new TypeError("https://invalid.example/?sig=secret coordinates=123.456");
    if (attempted && v.flags.idsBadAfter) return "not an ID array";
    return readIds();
  };
  v.selectedIds = () => {
    if (attempted && v.flags.marksThrowAfter) throw new RangeError("https://invalid.example/?sig=secret");
    if (attempted && v.flags.marksBadAfter) return { invalid: true };
    return readMarks();
  };
  v.vehiclePose = (id) => v.ids.includes(id) ? readPose(id) : null;
  if (!options.noRemove) v.removeVehicle = (id) => {
    v.removeCalls += 1;
    attempted = true;
    if (v.flags.removeBefore) throw new TypeError("https://invalid.example/?sig=secret coordinates=123.456");
    if (v.flags.removeSilent) return;
    if (v.flags.marksOnly) { v.forceMarked([]); return; }
    const index = v.flags.removeWrong ? v.ids.findIndex((x) => x !== id) : v.ids.indexOf(id);
    if (index === -1) throw new Error("missing vehicle");
    v.ids.splice(index, 1);
    if (v.flags.removeExtra) v.ids.splice(0, 1);
    if (v.flags.reverseAfter) v.ids.reverse();
    if (!v.flags.marksRemain) v.forceMarked([]);
    if (v.flags.removeAfter) throw new RangeError("https://invalid.example/?sig=secret coordinates=123.456");
  };
  return v;
}

function withDeletable({ count = 2, scene = BASE, mode = "fixture", policyRead = policyOk(), log, ...options } = {}) {
  const stub = logStub();
  const view = deleteView(options);
  const result = readyResult(scene, mode);
  const editor = createEditor({ result, policyRead, view, log: log ?? stub.log });
  for (const point of [[0, 10], [0, -10], [0, 30]].slice(0, count)) {
    assert.equal(editor.beginAdd().ok, true);
    assert.equal(editor.requestAdd(at(point)).ok, true);
  }
  assert.equal(editor.requestSelect(veh("veh-1")).ok, true);
  stub.lines.splice(0);
  return { editor, view, stub, result, policyRead };
}

test("삭제는 선택한 차량만 화면·메모리에서 함께 지우며 다른 차량·선택 전 스냅샷을 보존하고 ID를 재사용하지 않는다", () => {
  const { editor, view, stub } = withDeletable({ count: 3 });
  const before = editor.snapshot();
  const res = editor.requestDelete();
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.placementId, "veh-1");
  assert.equal(res.selected, null);
  assert.equal(editor.selectedId(), null, "결과의 selected뿐 아니라 편집기가 기억한 선택도 지운다");
  assert.deepEqual(res.reasons, []);
  assert.deepEqual(view.ids, ["veh-2", "veh-3"]);
  assert.deepEqual(view.selectedIds(), []);
  assert.deepEqual(editor.snapshot().placements, before.placements.slice(1));
  assert.deepEqual(before.placements.map((p) => p.placement_id), ["veh-1", "veh-2", "veh-3"]);
  assert.deepEqual(stub.events(), [EVENT.DELETE_REQUESTED, EVENT.VEHICLE_DELETED, EVENT.SELECTION_CLEARED]);
  assert.ok(stub.lines.every((l) => l.includes("placement_id=veh-1")));
  assert.ok(stub.lines.at(-1).includes(`code=${editorMod.SELECT_CLEAR.DELETE}`));
  assert.equal(editor.beginAdd().ok, true);
  const added = editor.requestAdd(at([0, 10]));
  assert.equal(added.ok, true, "지운 자리에 다시 놓을 수 있다");
  assert.equal(added.record.placement_id, "veh-4", "삭제한 ID를 재사용하지 않는다");
});

test("삭제는 배치 정책이 없거나 실제 모드의 정책이 미합의여도 선택한 차량에 적용한다", () => {
  const noPolicy = withDeletable();
  noPolicy.policyRead.ok = false;
  noPolicy.policyRead.code = POLICY_ERROR.UNREADABLE;
  assert.equal(noPolicy.editor.gate().ok, false);
  assert.equal(noPolicy.editor.deleteGate().ok, true);
  assert.equal(noPolicy.editor.requestDelete().ok, true);

  // 합성 정책으로 배치를 먼저 만든 뒤 정책이 다시 미합의가 된 상황이다. 실제 자료 검증이 아니다.
  const raw = clone(POLICY);
  raw.status = "AGREED";
  raw.agreement_ref = "synthetic-delete-policy-test";
  raw.agreed = clone(raw.test_condition);
  const initial = readPolicy(raw, CONTRACT.contract_version);
  assert.equal(initial.ok, true);
  const real = withDeletable({ mode: "real", policyRead: initial });
  real.policyRead.policy = policyOk().policy;
  assert.ok(real.editor.gate().reasons.some((r) => r.code === EDIT_BLOCK.POLICY_NOT_AGREED));
  assert.equal(real.editor.deleteGate().ok, true);
  assert.equal(real.editor.requestDelete().ok, true);
  assert.deepEqual(real.view.ids, ["veh-2"]);
});

test("삭제는 선택 없음·고정 객체·삭제 기능 없는 화면·편집 미준비를 거부한다", () => {
  const D = editorMod.DELETE_ERROR;
  const empty = withDeletable();
  empty.editor.clearSelection();
  assert.ok(empty.editor.deleteGate().reasons.some((r) => r.code === D.NOT_SELECTED));
  assert.equal(empty.editor.requestDelete().ok, false);
  assert.equal(empty.view.removeCalls, 0);
  assert.equal(empty.editor.requestSelect(veh("building-1")).ok, false, "고정 객체는 선택 대상이 아니다");
  assert.equal(empty.editor.requestDelete().ok, false);
  assert.equal(empty.view.removeCalls, 0);
  assert.deepEqual(empty.editor.snapshot().placements.map((p) => p.placement_id), ["veh-1", "veh-2"]);

  const unsupported = withDeletable({ noRemove: true });
  assert.ok(unsupported.editor.deleteGate().reasons.some((r) => r.code === D.VIEW_CANNOT_DELETE));
  const snap = unsupported.editor.snapshot();
  assert.equal(unsupported.editor.requestDelete().ok, false);
  assert.deepEqual(unsupported.editor.snapshot(), snap);
  assert.equal(unsupported.editor.gate().ok, true, "삭제 기능이 없다고 추가를 막지 않는다");

  const notReady = withDeletable();
  notReady.result.editable = false;
  assert.ok(notReady.editor.deleteGate().reasons.some((r) => r.code === EDIT_BLOCK.SCENE_NOT_EDITABLE));
  assert.equal(notReady.editor.requestDelete().ok, false);
  assert.equal(notReady.view.removeCalls, 0);
});

test("삭제는 추가·이동 중 거부하며 진행 중 도구·세션·선택·확정 배치를 바꾸지 않는다", () => {
  // 앱 모듈 전체를 실행하거나 버튼 규칙을 재구현하지 않고 실제 renderTools 함수만 호출한다.
  // DOM은 값 저장 대역이며 gate → 문구 → 실제 disabled 설정의 연결을 확인한다.
  const source = readFileSync(new URL("../scene3d/app/main.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const start = source.indexOf("function renderTools() {"), end = source.indexOf("/** 선택한 차량 한 줄.");
  assert.ok(start >= 0 && end > start, "실제 renderTools 함수의 범위를 찾는다");
  const connectRender = new Function("editor", "$", "describeTools", "describeDeleteTools", "describeUndoTools", "describeRotateTools",
    `${source.slice(start, end)}; return renderTools;`);
  for (const tool of ["add", "move"]) {
    const { editor, view, stub } = withDeletable();
    const nodes = new Map();
    const $ = (id) => {
      if (!nodes.has(id)) nodes.set(id, { setAttribute() {} });
      return nodes.get(id);
    };
    const renderTools = connectRender(editor, $, text.describeTools, text.describeDeleteTools, text.describeUndoTools, text.describeRotateTools);
    assert.equal(editor.deleteGate().ok, true, "차량을 선택한 평상시에는 삭제 가능하다");
    renderTools();
    assert.equal($("tool-delete").disabled, false, "선택 도구에서는 실제 삭제 버튼을 켠다");
    assert.equal(tool === "add" ? editor.beginAdd().ok : editor.beginMove("veh-1").ok, true);
    const gate = editor.deleteGate();
    assert.equal(gate.ok, false, `${tool}: 실제 도구 상태가 삭제 gate를 막는다`);
    assert.ok(gate.reasons.some((r) => r.code === editorMod.DELETE_ERROR.TOOL_NOT_SELECT), tool);
    assert.equal(text.describeDeleteTools(gate).enabled, false, `${tool}: gate를 버튼 문구에 그대로 전달한다`);
    renderTools();
    assert.equal($("tool-delete").disabled, true, `${tool}: 실제 DOM 연결도 삭제 버튼을 끈다`);
    const session = tool === "add" ? editor.addSession() : editor.moveSession();
    const snap = editor.snapshot();
    const res = editor.requestDelete();
    assert.equal(res.ok, false, tool);
    assert.ok(res.reasons.some((r) => r.code === editorMod.DELETE_ERROR.TOOL_NOT_SELECT), tool);
    assert.equal(tool === "add" ? editor.addSession() : editor.moveSession(), session);
    assert.equal(editor.selectedId(), "veh-1");
    assert.deepEqual(editor.snapshot(), snap);
    assert.equal(view.removeCalls, 0);
    assert.ok(stub.events().includes(EVENT.DELETE_REJECTED));
    renderTools();
    assert.equal($("tool-delete").disabled, true, "거부 뒤에도 진행 중인 도구의 버튼 차단을 유지한다");
  }
});

test("삭제가 적용 전 실패하거나 조용히 아무것도 하지 않으면 기록·선택을 보존하고 편집을 계속한다", () => {
  for (const flag of ["removeBefore", "removeSilent"]) {
    const { editor, view, stub } = withDeletable({ [flag]: true });
    const snap = editor.snapshot();
    const res = editor.requestDelete();
    assert.equal(res.ok, false, flag);
    assert.equal(res.changed, false);
    assert.equal(res.blocked, undefined);
    assert.ok(res.reasons.some((r) => r.code === editorMod.DELETE_ERROR.VIEW_DELETE_FAILED), flag);
    if (flag === "removeBefore") assert.ok(res.reasons.some((r) => r.error === "TypeError"));
    else assert.ok(res.reasons.some((r) => r.cause === editorMod.DELETE_VIEW_CAUSE.NOT_DELETED));
    assert.deepEqual(editor.snapshot(), snap);
    assert.deepEqual(view.ids, ["veh-1", "veh-2"]);
    assert.deepEqual(view.selectedIds(), ["veh-1"]);
    assert.equal(editor.selectedId(), "veh-1");
    assert.equal(editor.deleteGate().ok, true);
    assert.deepEqual(stub.events(), [EVENT.DELETE_REQUESTED, EVENT.DELETE_REJECTED]);
    view.flags[flag] = false;
    assert.equal(editor.requestDelete().ok, true, "원인이 사라지면 다음 삭제는 성공한다");
  }
});

test("삭제 부분 실패·다른 차 삭제·순서 변경·삭제 후 예외는 확정 기록을 보존하고 편집을 막는다", () => {
  const C = editorMod.DELETE_VIEW_CAUSE;
  const cases = [
    ["removeWrong", C.IDS_MISMATCH], ["removeExtra", C.IDS_MISMATCH],
    ["reverseAfter", C.IDS_MISMATCH], ["removeAfter", C.THREW_AFTER_DELETE],
    ["marksRemain", C.SELECTION_NOT_CLEARED],
  ];
  for (const [flag, cause] of cases) {
    const { editor, view, stub } = withDeletable({ count: 3, [flag]: true });
    const snap = editor.snapshot();
    const res = editor.requestDelete();
    assert.equal(res.ok, false, flag);
    assert.equal(res.blocked, true, flag);
    assert.equal(res.changed, false);
    assert.deepEqual(editor.snapshot(), snap, flag);
    assert.equal(editor.selectedId(), null, "어긋난 화면에서는 선택을 푼다");
    assert.ok(res.reasons.some((r) => r.code === EDIT_BLOCK.VIEW_STATE_DIVERGED && r.cause === cause), flag);
    assert.equal(editor.gate().ok, false);
    assert.equal(editor.deleteGate().ok, false);
    const message = text.describeDeleteResult(res);
    assert.match(message.title, /화면.*(다르|달라|불일치)/, `${flag}: 실제 화면 불일치를 알린다`);
    assert.match(message.title, /편집.*(막|차단)/, `${flag}: 편집 차단을 알린다`);
    assert.doesNotMatch(message.title, /삭제하지 않았다|이전 확정 배치는 그대로다/,
      "부분 실패를 화면이 바뀌지 않은 일반 거부로 안내하지 않는다");
    const fault = stub.lines.find((l) => l.startsWith(`event=${EVENT.DELETE_REJECTED} `));
    assert.ok(fault.includes(`cause=${cause}`), `${flag}: ${fault}`);
    if (flag === "removeAfter") assert.ok(fault.includes("error=RangeError"), fault);
    assert.ok(!stub.events().includes(EVENT.VEHICLE_DELETED), flag);
    const calls = view.removeCalls;
    editor.requestDelete();
    assert.equal(view.removeCalls, calls, "차단 뒤에는 다시 삭제하지 않는다");
  }
});

test("삭제 후 ID·강조 조회 실패와 잘못된 형식은 확인된 삭제로 처리하지 않고 원인을 기록한다", () => {
  const C = editorMod.DELETE_VIEW_CAUSE;
  for (const [flag, cause, error] of [
    ["idsThrowAfter", C.IDS_UNREADABLE, "TypeError"], ["idsBadAfter", C.IDS_UNREADABLE, null],
    ["marksThrowAfter", C.SELECTION_UNREADABLE, "RangeError"], ["marksBadAfter", C.SELECTION_UNREADABLE, null],
  ]) {
    const { editor, stub } = withDeletable({ [flag]: true });
    const snap = editor.snapshot();
    const res = editor.requestDelete();
    assert.equal(res.ok, false, flag);
    assert.equal(res.blocked, true, flag);
    assert.deepEqual(editor.snapshot(), snap);
    assert.ok(res.reasons.some((r) => r.cause === cause), flag);
    if (error) assert.ok(res.reasons.some((r) => r.error === error), flag);
    assert.ok(stub.lines.some((l) => l.startsWith(`event=${EVENT.DELETE_REJECTED} `) && l.includes(`cause=${cause}`)), flag);
    assert.ok(!stub.events().includes(EVENT.VEHICLE_DELETED));
  }
});

test("삭제 전 선택 표시가 어긋나면 선택만 풀고 엉뚱한 차량은 지우지 않는다", () => {
  const { editor, view, stub } = withDeletable();
  const snap = editor.snapshot();
  view.forceMarked(["veh-2"]);
  const res = editor.requestDelete();
  assert.equal(res.ok, false);
  assert.equal(res.mismatchCleared, true);
  assert.ok(res.reasons.some((r) => r.code === editorMod.DELETE_ERROR.NOT_SELECTED));
  assert.equal(view.removeCalls, 0);
  assert.deepEqual(view.ids, ["veh-1", "veh-2"]);
  assert.deepEqual(view.selectedIds(), []);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(editor.snapshot(), snap);
  assert.equal(editor.gate().ok, true);
  assert.ok(stub.events().includes(EVENT.SELECTION_CLEARED));
  assert.ok(!stub.events().includes(EVENT.VEHICLE_DELETED));

  const badIds = withDeletable();
  badIds.view.ids.push("ghost");
  assert.equal(badIds.editor.requestDelete().blocked, true);
  assert.equal(badIds.view.removeCalls, 0, "목록이 이미 다르면 삭제 함수를 부르지 않는다");

  const uncleared = withDeletable({ clearFails: true });
  const kept = uncleared.editor.snapshot();
  uncleared.view.forceMarked(["veh-2"]);
  assert.equal(uncleared.editor.requestDelete().blocked, true, "선택 불일치를 복구하지 못하면 편집을 막는다");
  assert.equal(uncleared.view.removeCalls, 0);
  assert.equal(uncleared.editor.gate().ok, false);
  assert.deepEqual(uncleared.editor.snapshot(), kept);
});

test("삭제 전 ID·강조 조회 자체가 실패하면 삭제를 실행하지 않고 오류 종류와 단계를 남긴다", () => {
  const C = editorMod.DELETE_VIEW_CAUSE;
  for (const [method, cause] of [["vehicleIds", C.IDS_UNREADABLE], ["selectedIds", C.SELECTION_UNREADABLE]]) {
    const { editor, view, stub } = withDeletable();
    const snap = editor.snapshot();
    view[method] = () => { throw new TypeError("https://invalid.example/?sig=secret"); };
    const res = editor.requestDelete();
    assert.equal(res.ok, false, method);
    assert.equal(res.blocked, true, method);
    assert.equal(view.removeCalls, 0, "읽지 못한 대상을 삭제하지 않는다");
    assert.deepEqual(editor.snapshot(), snap);
    assert.ok(res.reasons.some((r) => r.cause === cause && r.error === "TypeError"), method);
    assert.ok(stub.lines.some((l) => l.includes(`cause=${cause}`) && l.includes("error=TypeError")), method);
    assert.ok(stub.lines.every((l) => !/https|sig=|secret/.test(l)));
  }
});

test("삭제 없이 강조만 바뀐 부분 실패도 성공이나 원자적 실패로 처리하지 않는다", () => {
  const { editor, view, stub } = withDeletable({ marksOnly: true });
  const snap = editor.snapshot();
  const res = editor.requestDelete();
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.deepEqual(editor.snapshot(), snap);
  assert.deepEqual(view.ids, ["veh-1", "veh-2"]);
  assert.ok(res.reasons.some((r) => r.code === EDIT_BLOCK.VIEW_STATE_DIVERGED));
  assert.ok(!stub.events().includes(EVENT.VEHICLE_DELETED));
});

test("삭제 성공·거부 모두 누르는 중이던 선택·이동 포인터를 무효화하며 다음 새 조작은 정상이다", () => {
  for (const rejected of [false, true]) {
    const { editor, view } = withDeletable({ removeSilent: rejected });
    let picks = 0;
    const sel = press.createSelectPointer({ editor, pick: () => { picks += 1; return veh("veh-1"); } });
    const mv = press.createMovePointer({ editor, pickVehicle: () => veh("veh-1"), pickGround: () => at([0, 20]) });
    sel.down(pev(10, 10));
    assert.equal(mv.down(pev(10, 10)), true);
    const oldSession = editor.selectSession();
    assert.equal(editor.requestDelete().ok, !rejected);
    assert.notEqual(editor.selectSession(), oldSession, "선택 도구의 삭제 요청은 성공 여부와 무관하게 이전 누름을 폐기한다");
    assert.equal(sel.up(pev(10, 10)), null);
    assert.equal(picks, 0, "삭제 전 누름을 뒤늦게 선택 요청으로 보내지 않는다");
    assert.deepEqual(mv.move(pev(20, 20)), { dropped: true });
    assert.equal(mv.up(pev(20, 20)), null);
    assert.equal(editor.isMoving(), false);
    const target = rejected ? "veh-1" : "veh-2";
    const fresh = press.createSelectPointer({ editor, pick: () => veh(target) });
    assert.equal(fresh.down(pev(30, 30)), true);
    assert.equal(fresh.up(pev(30, 30)).ok, true);
    assert.equal(editor.selectedId(), target);
    assert.equal(editor.beginMove(target).ok, true);
    assert.equal(editor.commitMove(at([0, 20])).ok, true, "삭제 후 새 이동은 정상이다");
    assert.equal(view.removeCalls, 1);
  }
});

test("삭제 로그는 좌표·URL·예외 본문을 넣지 않으며 출력 실패가 삭제·거부를 중단시키지 않는다", () => {
  for (const flag of [null, "removeBefore", "removeAfter", "idsThrowAfter", "marksThrowAfter"]) {
    const options = flag ? { [flag]: true } : {};
    const w = withDeletable(options);
    w.editor.requestDelete();
    for (const line of w.stub.lines) {
      assert.ok(isAscii(line), line);
      assert.doesNotMatch(line, /https|invalid\.example|sig=|secret|123\.456|center_m|footprint_m/, line);
    }
    const broken = withDeletable({ ...options, log: createEventLog(() => { throw new Error("sink down"); }) });
    assert.doesNotThrow(() => {
      const res = broken.editor.requestDelete();
      assert.equal(res.ok, flag === null);
    });
  }
});

test("삭제 문구는 모든 거부·부분 실패 원인을 설명하고 삭제 가능 여부를 같은 gate로 표시한다", () => {
  const D = editorMod.DELETE_ERROR, C = editorMod.DELETE_VIEW_CAUSE;
  assert.deepEqual(text.describeDeleteTools({ ok: true, reasons: [] }).enabled, true);
  assert.equal(text.describeDeleteTools(null).enabled, false);
  for (const code of Object.values(D)) {
    const gate = { ok: false, reasons: [{ code }] };
    const tools = text.describeDeleteTools(gate);
    assert.equal(tools.enabled, false, code);
    assert.ok(tools.hint && !tools.hint.includes(code), tools.hint);
    const res = text.describeDeleteResult({ ok: false, changed: false, reasons: [{ code }] });
    assert.ok(res && !res.lines.join(" ").includes(code), code);
  }
  for (const cause of Object.values(C)) {
    const res = text.describeDeleteResult({ ok: false, changed: false, blocked: true,
      reasons: [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause }] });
    assert.ok(res.lines.length && !res.lines.join(" ").includes(cause), cause);
    assert.match(res.title, /화면.*(다르|달라|불일치)/, "차단된 삭제 결과는 화면 불일치를 명시한다");
    assert.match(res.title, /편집.*(막|차단)/, "차단된 삭제 결과는 편집 차단을 명시한다");
    assert.doesNotMatch(res.title, /삭제하지 않았다|이전 확정 배치는 그대로다/, "일반 거부 문구로 대체하지 않는다");
    assert.doesNotMatch(res.title, /원래.*그대로|화면.*그대로/, "부분 실패를 화면 원상 보존이라고 표시하지 않는다");
  }
  const ok = text.describeDeleteResult({ ok: true, changed: true, placementId: "veh-1", selected: null, reasons: [] });
  assert.match(ok.title, /veh-1/);
  assert.equal(ok.tone, "ok");
  assert.equal(text.describeDeleteResult(null), null);
});

// ── 확정 편집 되돌리기 ─────────────────────────────────────
// 같은 실행 중 성공한 추가·이동·삭제만 역순으로 복원한다. 선택·임시 미리보기는 이력이 아니다.

test("되돌리기는 마지막 추가를 지우고 선택·기록을 함께 정리한다", () => {
  const { editor, view } = withUndo();
  editor.requestSelect(veh("veh-1"));
  const before = editor.snapshot();
  const result = editor.requestUndo();
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(view.ids, ["veh-1"]);
  assert.deepEqual(view.selectedIds(), []);
  assert.deepEqual(editor.snapshot().placements, before.placements.slice(0, 1));
  assert.deepEqual(editor.undoInfo(), { count: 1, limit: 100, next: { kind: "ADD", placementId: "veh-1" } });
});

/** 기존 화면 대역에 원래 순서 복원과 Undo 시점의 고장을 더한다. 정상 편집 뒤 arm()으로 켠다. */
function undoView() {
  const v = deleteView();
  const f = {};
  let armed = false, attempted = false;
  const readIds = v.vehicleIds, readMarks = v.selectedIds, readPose = v.vehiclePose;
  const remove = v.removeVehicle, move = v.moveVehicle;
  v.undoCalls = 0;
  v.undoFlags = f;
  v.arm = (flags = {}) => { Object.assign(f, flags); armed = true; attempted = false; };
  const apply = (fn) => {
    if (!armed) return fn();
    v.undoCalls += 1;
    attempted = true;
    if (f.before) throw new TypeError("https://invalid.example/?sig=secret center_m=123.456");
    if (f.silent) return;
    fn();
    if (f.reverse) v.ids.reverse();
    if (f.otherPose) move({ placement_id: "veh-1", center_m: [1, 10], heading_deg: 0 });
    if (f.after) throw new RangeError("https://invalid.example/?sig=secret center_m=123.456");
  };
  v.removeVehicle = (id) => apply(() => {
    const marks = readMarks();
    remove(id);
    // 실제 화면은 지운 차의 강조만 없어지며 남은 차의 강조는 최종 선택 해제 전까지 유지한다.
    v.forceMarked(marks.filter((marked) => v.ids.includes(marked)));
  });
  v.moveVehicle = (record) => apply(() => move(record));
  v.restoreVehicle = (record, index) => apply(() => {
    v.addVehicle(record);
    const id = v.ids.pop();
    v.ids.splice(f.wrongIndex ? v.ids.length : index, 0, id);
    if (f.wrongPose) move({ ...record, center_m: [record.center_m[0] + 1, record.center_m[1]] });
  });
  v.vehicleIds = () => {
    if (armed && (f.idsBefore || (attempted && f.idsAfter))) throw new TypeError("https://invalid.example/?sig=secret");
    if (armed && attempted && f.sparseIds) return new Array(v.ids.length);
    return readIds();
  };
  v.selectedIds = () => {
    if (armed && (f.marksBefore || (attempted && f.marksAfter))) throw new RangeError("https://invalid.example/?sig=secret");
    if (armed && attempted && f.badMarks) return { invalid: true };
    return readMarks();
  };
  v.vehiclePose = (id) => {
    if (armed && (f.poseBefore || (attempted && f.poseAfter))) throw new TypeError("https://invalid.example/?sig=secret");
    if (armed && attempted && f.badPose) return { center_m: [NaN, 0], heading_deg: 0 };
    return readPose(id);
  };
  return v;
}

function withUndo({ count = 2, log, mode = "fixture", policyRead = policyOk() } = {}) {
  const view = undoView(), stub = logStub(), result = readyResult(clone(BASE), mode);
  const editor = createEditor({ result, policyRead, view, log: log ?? stub.log });
  for (const point of [[0, 10], [0, -10], [0, 30]].slice(0, count)) {
    assert.equal(editor.beginAdd().ok, true);
    assert.equal(editor.requestAdd(at(point)).ok, true);
  }
  stub.lines.splice(0);
  return { editor, view, stub, result, policyRead };
}

function prepareUndo(kind, options = {}) {
  const w = withUndo(options);
  if (kind === "MOVE") {
    assert.equal(w.editor.requestSelect(veh("veh-2")).ok, true);
    assert.equal(w.editor.beginMove("veh-2").ok, true);
    assert.equal(w.editor.commitMove(at([0, -20])).ok, true);
  } else if (kind === "DELETE") {
    assert.equal(w.editor.requestSelect(veh("veh-2")).ok, true);
    assert.equal(w.editor.requestDelete().ok, true);
  }
  w.stub.lines.splice(0);
  return w;
}

test("되돌리기는 추가→이동→삭제를 역순 복원하고 이전 ID·자리·기록 순서를 보존한다", () => {
  const { editor, view, stub } = withUndo({ count: 3 });
  const added = editor.snapshot();
  assert.equal(editor.requestSelect(veh("veh-2")).ok, true);
  assert.equal(editor.beginMove("veh-2").ok, true);
  assert.equal(editor.commitMove(at([0, -20])).ok, true);
  const moved = editor.snapshot();
  assert.equal(editor.requestDelete().ok, true);
  const deleted = editor.snapshot();
  assert.deepEqual(editor.undoInfo().next, { kind: "DELETE", placementId: "veh-2" });
  stub.lines.splice(0);
  const undoDelete = editor.requestUndo();
  assert.equal(undoDelete.ok, true);
  assert.equal(undoDelete.operation, "DELETE");
  assert.equal(undoDelete.placementId, "veh-2");
  assert.deepEqual(editor.snapshot(), moved);
  assert.deepEqual(view.ids, ["veh-1", "veh-2", "veh-3"]);
  assert.deepEqual(view.vehiclePose("veh-2"), { center_m: [0, -20], heading_deg: 0 });
  assert.equal(editor.selectedId(), null, "삭제 이전의 선택까지 복원하지 않는다");
  assert.deepEqual(editor.undoInfo().next, { kind: "MOVE", placementId: "veh-2" });
  const undoMove = editor.requestUndo();
  assert.equal(undoMove.ok, true);
  assert.deepEqual(editor.snapshot(), added);
  assert.deepEqual(view.vehiclePose("veh-2"), { center_m: [0, -10], heading_deg: 0 });
  assert.equal(editor.requestUndo().ok, true);
  assert.deepEqual(view.ids, ["veh-1", "veh-2"]);
  assert.deepEqual(deleted.placements.map((p) => p.placement_id), ["veh-1", "veh-3"], "과거 사본은 바뀌지 않는다");
  assert.equal(stub.events().filter((event) => event === EVENT.EDIT_UNDONE).length, 3);
  assert.ok(stub.lines.some((line) => line.includes("operation=DELETE")));
  assert.ok(stub.lines.some((line) => line.includes("operation=MOVE")));
  assert.ok(stub.lines.some((line) => line.includes("operation=ADD")));
});

test("되돌리기 이력은 성공한 확정 편집만 담고 선택·취소·거부·같은 자리 이동은 제외한다", () => {
  const { editor, view } = withUndo();
  const original = editor.undoInfo();
  editor.requestSelect(veh("veh-1"));
  editor.requestSelect(veh("veh-1"));
  editor.clearSelection();
  editor.beginAdd();
  editor.previewAdd(at([0, 30]));
  editor.cancelAdd();
  editor.beginAdd();
  assert.equal(editor.requestAdd(at([0, 10])).ok, false);
  editor.requestSelect(veh("veh-1"));
  editor.beginMove("veh-1");
  editor.previewMove(at([0, 20]));
  editor.cancelMove();
  editor.beginMove("veh-1");
  assert.equal(editor.commitMove(at([0, 10])).changed, false);
  editor.beginMove("veh-1");
  assert.equal(editor.commitMove(at([0, -10])).ok, false);
  view.flags.removeBefore = true;
  assert.equal(editor.requestDelete().ok, false);
  assert.deepEqual(editor.undoInfo(), original);
  assert.equal(editor.requestUndo().ok, false, "같은 remove 실패로 Undo도 거부된다");
  assert.deepEqual(editor.undoInfo(), original, "실패한 Undo는 이력을 소비하지 않는다");
  view.flags.removeBefore = false;
  assert.equal(editor.requestUndo().ok, true);
  assert.equal(editor.undoInfo().count, 1);
});

test("되돌리기 정보·스냅샷은 내부 이력을 수정할 수 없는 사본이며 새 편집은 현재 상태에서 이어진다", () => {
  const { editor, view } = withUndo();
  const info = editor.undoInfo(), snap = editor.snapshot();
  info.count = 999;
  info.next.kind = "DELETE";
  info.next.placementId = "forged";
  snap.placements[0].center_m[0] = 123.456;
  snap.placements.splice(1);
  assert.deepEqual(editor.undoInfo(), { count: 2, limit: 100, next: { kind: "ADD", placementId: "veh-2" } });
  assert.equal(editor.requestUndo().ok, true);
  assert.equal(editor.beginAdd().ok, true);
  const newAdd = editor.requestAdd(at([0, -10]));
  assert.equal(newAdd.ok, true);
  assert.equal(newAdd.record.placement_id, "veh-3", "Undo가 발급 카운터를 뒤로 돌리지 않는다");
  assert.deepEqual(editor.undoInfo(), { count: 2, limit: 100, next: { kind: "ADD", placementId: "veh-3" } });
  assert.equal(editor.requestUndo().ok, true);
  assert.equal(editor.requestUndo().ok, true);
  assert.deepEqual(view.ids, []);
  assert.deepEqual(editor.undoInfo(), { count: 0, limit: 100, next: null });
  assert.equal(editor.requestUndo().ok, false, "되돌린 작업을 다시 되돌리기 이력에 넣지 않는다");
});

test("되돌리기는 최근 100개 확정 편집만 보관하고 한도 이전 상태에서 멈춘다", () => {
  const { editor } = withUndo({ count: 1 });
  const states = [editor.snapshot()];
  for (let i = 1; i <= 102; i += 1) {
    editor.requestSelect(veh("veh-1"));
    editor.beginMove("veh-1");
    assert.equal(editor.commitMove(at([0, i % 2 ? 11 : 10])).ok, true);
    states.push(editor.snapshot());
  }
  assert.equal(editor.undoInfo().count, 100);
  assert.equal(editor.undoInfo().limit, 100);
  for (let i = 0; i < 100; i += 1) assert.equal(editor.requestUndo().ok, true, `되돌리기 ${i + 1}`);
  assert.deepEqual(editor.snapshot(), states[2], "보관 범위를 벗어난 처음 두 이동은 남는다");
  assert.equal(editor.requestUndo().ok, false);
  assert.equal(editor.undoInfo().count, 0);
});

test("되돌리기는 현재 배치 정책을 재적용하지 않고 같은 세션에서 확정했던 기록을 복원한다", () => {
  for (const kind of ["ADD", "MOVE", "DELETE"]) {
    const w = prepareUndo(kind);
    const oldRecords = w.editor.snapshot().placements;
    w.policyRead.ok = false;
    w.policyRead.code = POLICY_ERROR.UNREADABLE;
    assert.equal(w.editor.gate().ok, false);
    assert.equal(w.editor.undoGate().ok, true, kind);
    assert.equal(w.editor.requestUndo().ok, true, kind);
    assert.notDeepEqual(w.editor.snapshot().placements, oldRecords, kind);
  }
  const raw = clone(POLICY);
  raw.status = "AGREED";
  raw.agreement_ref = "synthetic-undo-policy-test";
  raw.agreed = clone(raw.test_condition);
  const w = withUndo({ mode: "real", policyRead: readPolicy(raw, CONTRACT.contract_version) });
  w.policyRead.policy = policyOk().policy;
  assert.equal(w.editor.gate().ok, false);
  assert.equal(w.editor.requestUndo().ok, true, "실제 모드도 합성 테스트로 생성한 이전 확정 기록만 되돌린다");
});

test("되돌리기는 이력 없음·화면 기능 없음·미준비를 거부하고 추가·이동 중 상태를 보존한다", async () => {
  const { UNDO_ERROR: U } = await import("../scene3d/core/history.js");
  const empty = withUndo({ count: 0 });
  assert.ok(empty.editor.undoGate().reasons.some((r) => r.code === U.EMPTY));
  assert.equal(empty.editor.requestUndo().ok, false);
  for (const [kind, method] of [["ADD", "removeVehicle"], ["MOVE", "moveVehicle"], ["DELETE", "restoreVehicle"]]) {
    const w = prepareUndo(kind);
    delete w.view[method];
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    assert.ok(w.editor.undoGate().reasons.some((r) => r.code === U.VIEW_CANNOT_UNDO), kind);
    assert.equal(w.editor.requestUndo().ok, false);
    assert.deepEqual(w.editor.snapshot(), snap);
    assert.deepEqual(w.editor.undoInfo(), info);
  }
  const notReady = withUndo();
  notReady.result.editable = false;
  assert.equal(notReady.editor.undoGate().ok, false);
  assert.equal(notReady.editor.requestUndo().ok, false);
  for (const mode of ["ADD", "MOVE"]) {
    const w = withUndo();
    w.editor.requestSelect(veh("veh-1"));
    assert.equal(mode === "ADD" ? w.editor.beginAdd().ok : w.editor.beginMove("veh-1").ok, true);
    const session = mode === "ADD" ? w.editor.addSession() : w.editor.moveSession();
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    const result = w.editor.requestUndo();
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some((r) => r.code === U.TOOL_NOT_SELECT));
    assert.equal(mode === "ADD" ? w.editor.addSession() : w.editor.moveSession(), session);
    assert.equal(w.editor.selectedId(), "veh-1");
    assert.deepEqual(w.editor.snapshot(), snap);
    assert.deepEqual(w.editor.undoInfo(), info);
  }
});

test("되돌리기 적용 전 실패·무동작은 기록·이력·선택을 보존하고 재시도할 수 있다", async () => {
  const { UNDO_ERROR: U, UNDO_VIEW_CAUSE: C } = await import("../scene3d/core/history.js");
  for (const kind of ["ADD", "MOVE", "DELETE"]) {
    for (const flag of ["before", "silent"]) {
      const w = prepareUndo(kind);
      w.editor.requestSelect(veh("veh-1"));
      const snap = w.editor.snapshot(), info = w.editor.undoInfo();
      w.view.arm({ [flag]: true });
      const result = w.editor.requestUndo();
      assert.equal(result.ok, false, `${kind} ${flag}`);
      assert.notEqual(result.blocked, true);
      assert.ok(result.reasons.some((r) => r.code === U.VIEW_UNDO_FAILED));
      if (flag === "before") assert.ok(result.reasons.some((r) => r.error === "TypeError"));
      else assert.ok(result.reasons.some((r) => r.cause === C.NOT_RESTORED));
      assert.equal(w.editor.selectedId(), "veh-1");
      assert.deepEqual(w.view.selectedIds(), ["veh-1"]);
      assert.deepEqual(w.editor.snapshot(), snap);
      assert.deepEqual(w.editor.undoInfo(), info);
      assert.equal(w.editor.undoGate().ok, true);
      w.view.undoFlags[flag] = false;
      assert.equal(w.editor.requestUndo().ok, true);
      assert.equal(w.editor.selectedId(), null);
      assert.equal(w.editor.undoInfo().count, info.count - 1);
    }
  }
});

test("되돌리기 부분 적용·잘못된 순서나 자세·적용 후 예외는 기록과 이력을 보존하고 차단한다", () => {
  const cases = [
    ["ADD", { after: true }], ["MOVE", { after: true }], ["DELETE", { after: true }],
    ["ADD", { reverse: true }], ["DELETE", { wrongIndex: true }],
    ["DELETE", { wrongPose: true }], ["MOVE", { otherPose: true }],
  ];
  for (const [kind, flags] of cases) {
    const w = prepareUndo(kind, { count: 3 });
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    w.view.arm(flags);
    const result = w.editor.requestUndo();
    assert.equal(result.ok, false, `${kind} ${JSON.stringify(flags)}`);
    assert.equal(result.blocked, true);
    assert.equal(w.editor.undoGate().ok, false);
    assert.deepEqual(w.editor.snapshot(), snap);
    assert.deepEqual(w.editor.undoInfo(), info);
    assert.ok(w.stub.events().includes(EVENT.UNDO_REJECTED));
    assert.ok(!w.stub.events().includes(EVENT.EDIT_UNDONE));
    assert.ok(result.reasons.some((r) => r.code === EDIT_BLOCK.VIEW_STATE_DIVERGED));
  }
});

test("되돌리기 사전 목록·자세 불일치는 역작업을 실행하지 않고 차단한다", () => {
  for (const alter of [
    (v) => v.ids.reverse(),
    (v) => v.moveVehicle({ placement_id: "veh-1", center_m: [1, 10], heading_deg: 0 }),
  ]) {
    const w = withUndo();
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    alter(w.view);
    w.view.arm();
    const result = w.editor.requestUndo();
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.equal(w.view.undoCalls, 0);
    assert.deepEqual(w.editor.snapshot(), snap);
    assert.deepEqual(w.editor.undoInfo(), info);
    assert.ok(!w.stub.lines.join(" ").includes("forged-vehicle"), "검증하지 않은 화면 ID는 로그에도 넣지 않는다");
  }
});

test("되돌리기 사전 강조만 어긋났으면 선택을 풀고 같은 역작업을 계속한다", () => {
  for (const kind of ["ADD", "MOVE", "DELETE"]) {
    for (const selected of [false, true]) {
      const w = prepareUndo(kind);
      if (selected) assert.equal(w.editor.requestSelect(veh("veh-1")).ok, true);
      else assert.equal(w.editor.clearSelection().ok, true);
      const snap = w.editor.snapshot(), info = w.editor.undoInfo();
      w.view.forceMarked(["forged-vehicle"]);
      w.view.arm();
      w.stub.lines.splice(0);
      const result = w.editor.requestUndo();
      assert.equal(result.ok, true, `${kind} selected=${selected}`);
      assert.equal(result.mismatchCleared, true, "같은 요청에서 선택을 복구한 사실을 화면에도 전달한다");
      assert.equal(w.view.undoCalls, 1, "이력의 역작업은 정확히 한 번만 실행한다");
      assert.equal(w.editor.selectedId(), null);
      assert.deepEqual(w.view.selectedIds(), []);
      assert.equal(w.editor.gate().ok, true);
      assert.equal(w.editor.undoInfo().count, info.count - 1);
      assert.notDeepEqual(w.editor.snapshot(), snap);
      assert.deepEqual(w.view.ids, kind === "ADD" ? ["veh-1"] : ["veh-1", "veh-2"]);
      if (kind !== "ADD") assert.deepEqual(w.view.vehiclePose("veh-2"), { center_m: [0, -10], heading_deg: 0 });
      assert.deepEqual(w.stub.events(), [EVENT.UNDO_REQUESTED, EVENT.SELECTION_CLEARED, EVENT.EDIT_UNDONE]);
      assert.ok(w.stub.lines[1].includes(`code=${editorMod.SELECT_CLEAR.MISMATCH}`));
      assert.doesNotMatch(w.stub.lines.join(" "), /forged-vehicle|view_state_diverged/);
      const next = w.editor.requestUndo();
      assert.equal(next.ok, true);
      assert.notEqual(next.mismatchCleared, true, "복구 표시는 다음 요청으로 새지 않는다");
    }
  }
});

test("되돌리기 사전 선택 복구 뒤 성공·거부 표시는 다음 추가·이동 중 요청으로 새지 않는다", () => {
  for (const failed of [false, true]) {
    for (const tool of ["ADD", "MOVE"]) {
      const w = withUndo();
      const snap = w.editor.snapshot(), info = w.editor.undoInfo();
      w.view.forceMarked(["forged-vehicle"]);
      w.view.arm({ before: failed });
      const restored = w.editor.requestUndo();
      assert.equal(restored.ok, !failed);
      assert.equal(restored.mismatchCleared, true);
      if (failed) {
        assert.deepEqual(w.editor.snapshot(), snap);
        assert.deepEqual(w.editor.undoInfo(), info);
        assert.notEqual(restored.blocked, true);
        assert.ok(w.stub.lines.some((line) => line.includes("event=undo_rejected") && line.includes("phase=APPLY") && line.includes("error=TypeError")));
      }
      assert.ok(w.stub.lines.some((line) => line.includes(`code=${editorMod.SELECT_CLEAR.MISMATCH}`)));
      if (tool === "MOVE") assert.equal(w.editor.requestSelect(veh("veh-1")).ok, true);
      assert.equal(tool === "ADD" ? w.editor.beginAdd().ok : w.editor.beginMove("veh-1").ok, true);
      w.stub.lines.splice(0);
      const rejected = w.editor.requestUndo();
      assert.equal(rejected.ok, false);
      assert.notEqual(rejected.mismatchCleared, true);
      assert.deepEqual(w.stub.events(), [EVENT.UNDO_REQUESTED, EVENT.UNDO_REJECTED]);
    }
  }
});

test("되돌리기 사전 선택 복구 불능·복구 중 차량 변화·조회 실패는 역작업 없이 차단한다", () => {
  for (const fault of ["notCleared", "throwBefore", "ids", "order", "pose", "readIds"]) {
    const w = withUndo();
    assert.equal(w.editor.requestSelect(veh("veh-1")).ok, true);
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    const setSelected = w.view.setSelected, removeVehicle = w.view.removeVehicle;
    let inverseCalls = 0;
    w.view.removeVehicle = (id) => { inverseCalls += 1; return removeVehicle(id); };
    w.view.forceMarked(["forged-vehicle"]);
    let firstClear = true;
    w.view.setSelected = (id) => {
      if (id !== null || !firstClear) return setSelected(id);
      firstClear = false;
      if (fault === "notCleared") { w.view.flags.clearFails = true; return; }
      if (fault === "throwBefore") throw new TypeError("https://invalid.example/?sig=secret center_m=123.456");
      setSelected(id);
      if (fault === "ids") w.view.ids.pop();
      if (fault === "order") w.view.ids.reverse();
      if (fault === "pose") w.view.moveVehicle({ placement_id: "veh-1", center_m: [1, 10], heading_deg: 0 });
      if (fault === "readIds") w.view.vehicleIds = () => { throw new RangeError("https://invalid.example/?sig=secret"); };
    };
    w.stub.lines.splice(0);
    const result = w.editor.requestUndo();
    assert.equal(result.ok, false, fault);
    assert.equal(result.blocked, true, fault);
    assert.equal(inverseCalls, 0, fault);
    assert.equal(w.editor.undoGate().ok, false, fault);
    assert.deepEqual(w.editor.snapshot(), snap, fault);
    assert.deepEqual(w.editor.undoInfo(), info, fault);
    assert.ok(w.stub.events().includes(EVENT.UNDO_REJECTED), fault);
    assert.ok(!w.stub.events().includes(EVENT.EDIT_UNDONE), fault);
    if (["ids", "order", "pose", "readIds"].includes(fault)) {
      assert.equal(result.mismatchCleared, true, fault);
      assert.ok(w.stub.lines.some((line) => line.includes(`code=${editorMod.SELECT_CLEAR.MISMATCH}`)), fault);
    }
    if (fault === "readIds") assert.ok(result.reasons.some((r) => r.phase === "READ_IDS" && r.error === "RangeError"));
    assert.doesNotMatch(w.stub.lines.join(" "), /forged-vehicle|https|invalid\.example|sig=|secret|123\.456|center_m/);
  }
});

test("되돌리기 전후 조회 실패·빈칸 목록·잘못된 자세는 복원 확인으로 받지 않는다", () => {
  for (const flag of ["idsBefore", "marksBefore", "poseBefore", "idsAfter", "marksAfter", "poseAfter", "sparseIds", "badMarks", "badPose"]) {
    const w = prepareUndo("DELETE");
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    w.view.arm({ [flag]: true });
    const result = w.editor.requestUndo();
    assert.equal(result.ok, false, flag);
    assert.equal(result.blocked, true, flag);
    if (flag.endsWith("Before")) assert.equal(w.view.undoCalls, 0, flag);
    assert.deepEqual(w.editor.snapshot(), snap);
    assert.deepEqual(w.editor.undoInfo(), info);
    assert.ok(w.stub.events().includes(EVENT.UNDO_REJECTED));
    assert.ok(!w.stub.events().includes(EVENT.EDIT_UNDONE));
  }
});

test("되돌리기 뒤 선택 강조를 풀지 못하면 성공하지 않고 기록과 이력을 보존한다", () => {
  const w = prepareUndo("MOVE");
  const snap = w.editor.snapshot(), info = w.editor.undoInfo();
  w.view.flags.clearFails = true;
  const result = w.editor.requestUndo();
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.deepEqual(w.editor.snapshot(), snap);
  assert.deepEqual(w.editor.undoInfo(), info);
  assert.equal(w.editor.selectedId(), null, "차단되면 내부 선택도 해제한다");
  assert.ok(result.reasons.some((r) => r.phase === "CLEAR_SELECTION"));
  assert.ok(w.stub.events().includes(EVENT.UNDO_REJECTED));
  assert.ok(!w.stub.events().includes(EVENT.EDIT_UNDONE));
});

test("되돌리기 최종 선택 해제 예외·차량 변화는 복원 성공으로 소비하지 않는다", () => {
  for (const fault of ["throwBefore", "throwAfter", "order", "pose", "readSelection"]) {
    const w = prepareUndo("MOVE");
    const snap = w.editor.snapshot(), info = w.editor.undoInfo();
    const setSelected = w.view.setSelected;
    let firstClear = true;
    w.view.setSelected = (id) => {
      if (id !== null || !firstClear) return setSelected(id);
      firstClear = false;
      if (fault === "throwBefore") throw new TypeError("https://invalid.example/?sig=secret center_m=123.456");
      setSelected(id);
      if (fault === "throwAfter") throw new RangeError("https://invalid.example/?sig=secret center_m=123.456");
      if (fault === "order") w.view.ids.reverse();
      if (fault === "pose") w.view.moveVehicle({ placement_id: "veh-1", center_m: [1, 10], heading_deg: 0 });
      if (fault === "readSelection") w.view.selectedIds = () => { throw new RangeError("https://invalid.example/?sig=secret"); };
    };
    const result = w.editor.requestUndo();
    assert.equal(result.ok, false, fault);
    assert.equal(result.blocked, true, fault);
    assert.equal(w.editor.selectedId(), null, fault);
    assert.equal(w.editor.undoGate().ok, false, fault);
    assert.deepEqual(w.editor.snapshot(), snap, fault);
    assert.deepEqual(w.editor.undoInfo(), info, fault);
    const phase = fault === "readSelection" ? "READ_SELECTION" : "CLEAR_SELECTION";
    assert.ok(result.reasons.some((r) => r.phase === phase), fault);
    assert.ok(w.stub.lines.some((line) => line.includes("event=undo_rejected") && line.includes(`phase=${phase}`)), fault);
    if (fault.startsWith("throw")) {
      const error = fault === "throwBefore" ? "TypeError" : "RangeError";
      assert.ok(result.reasons.some((r) => r.error === error), fault);
      assert.ok(w.stub.lines.some((line) => line.includes(`error=${error}`)), fault);
    }
    assert.ok(!w.stub.events().includes(EVENT.EDIT_UNDONE), fault);
    assert.doesNotMatch(w.stub.lines.join(" "), /https|invalid\.example|sig=|secret|123\.456|center_m/);
  }
});

test("되돌리기 요청은 성공·거부 모두 이전 선택·이동 누름을 무효화하고 새 누름을 허용한다", () => {
  for (const failed of [false, true]) {
    const w = withUndo();
    w.editor.requestSelect(veh("veh-1"));
    const sp = press.createSelectPointer({ editor: w.editor, pick: () => veh("veh-1") });
    const mp = press.createMovePointer({ editor: w.editor, pickVehicle: () => veh("veh-1"), pickGround: () => at([0, 20]) });
    assert.equal(sp.down(pev(10, 10)), true);
    assert.equal(mp.down(pev(10, 10)), true);
    const session = w.editor.selectSession();
    w.view.arm({ silent: failed });
    assert.equal(w.editor.requestUndo().ok, !failed);
    assert.notEqual(w.editor.selectSession(), session);
    assert.equal(sp.up(pev(10, 10)), null);
    assert.deepEqual(mp.move(pev(20, 20)), { dropped: true });
    assert.equal(mp.up(pev(20, 20)), null);
    assert.equal(sp.down(pev(30, 30)), true);
    assert.equal(sp.up(pev(30, 30)).ok, true);
    assert.equal(w.editor.selectedId(), "veh-1");
  }
});

test("되돌리기 로그는 작업 종류·성공·거부를 구분하며 좌표·URL을 배제하고 출력 실패를 격리한다", () => {
  for (const kind of ["ADD", "MOVE", "DELETE"]) {
    for (const flags of [{}, { before: true }, { after: true }, { poseAfter: true }]) {
      const w = prepareUndo(kind);
      w.view.arm(flags);
      const result = w.editor.requestUndo();
      assert.equal(w.stub.events()[0], EVENT.UNDO_REQUESTED);
      assert.ok(w.stub.events().includes(result.ok ? EVENT.EDIT_UNDONE : EVENT.UNDO_REJECTED));
      for (const line of w.stub.lines) {
        assert.ok(isAscii(line), line);
        assert.doesNotMatch(line, /https|invalid\.example|sig=|secret|123\.456|center_m|footprint_m/, line);
      }
      assert.ok(w.stub.lines.filter((line) => /event=(undo_requested|edit_undone|undo_rejected) /.test(line))
        .every((line) => line.includes(`operation=${kind}`)), "되돌리는 원작업 종류를 남긴다");
      const broken = prepareUndo(kind, { log: createEventLog(() => { throw new Error("sink failed"); }) });
      broken.view.arm(flags);
      assert.doesNotThrow(() => assert.equal(broken.editor.requestUndo().ok, result.ok));
    }
  }
});

test("되돌리기 문구는 모든 거부·부분 실패와 다음 작업·보관 한도를 설명한다", async () => {
  const { UNDO_ERROR: U, UNDO_VIEW_CAUSE: C, EDIT_KIND, HISTORY_LIMIT } = await import("../scene3d/core/history.js");
  assert.deepEqual(EDIT_KIND, { ADD: "ADD", MOVE: "MOVE", ROTATE: "ROTATE", RESIZE: "RESIZE", DELETE: "DELETE" });
  assert.equal(HISTORY_LIMIT, 100);
  assert.ok(FIELDS.includes("operation"));
  const info = { count: 2, limit: HISTORY_LIMIT, next: { kind: "DELETE", placementId: "veh-1" } };
  const tools = text.describeUndoTools({ ok: true, reasons: [] }, info);
  assert.equal(tools.enabled, true);
  assert.ok(tools.hint.includes("100") && tools.hint.includes("veh-1"));
  assert.equal(text.describeUndoTools(null, { count: 0, limit: HISTORY_LIMIT, next: null }).enabled, false);
  for (const code of Object.values(U)) {
    const d = text.describeUndoTools({ ok: false, reasons: [{ code }] }, info);
    assert.equal(d.enabled, false);
    assert.ok(d.hint && !d.hint.includes(code), code);
    const result = text.describeUndoResult({ ok: false, changed: false, operation: "DELETE", reasons: [{ code }] });
    assert.ok(result && !result.lines.join(" ").includes(code), code);
  }
  for (const cause of Object.values(C)) {
    const result = text.describeUndoResult({ ok: false, changed: false, blocked: true, operation: "DELETE",
      reasons: [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause }] });
    assert.ok(result && !result.lines.join(" ").includes(cause), cause);
    assert.doesNotMatch(result.title, /원래.*그대로|화면.*그대로/);
  }
  for (const operation of Object.values(EDIT_KIND)) {
    const result = text.describeUndoResult({ ok: true, changed: true, operation, placementId: "veh-1", selected: null, reasons: [] });
    assert.equal(result.tone, "ok");
    assert.match(result.title, /veh-1 (추가|이동|회전|크기 변경|삭제) 되돌리기 완료/, "모든 작업 종류에 이름이 있다");
    assert.match(text.describeUndoTools({ ok: true, reasons: [] }, { ...info, next: { kind: operation, placementId: "veh-1" } }).hint,
      /다음: veh-1 (추가|이동|회전|크기 변경|삭제) 취소/);
  }
  assert.equal(text.describeUndoResult(null), null);
});

// ── 수치 오차 구간 ─────────────────────────────────────────
// 측정/배치 허용오차가 아니다. 주어진 Number와 계산된 수학적 값의 포괄 여부를 검사한다.

test("수치 구간은 정확한 사칙연산을 점으로 유지하고 무효·비유한 결과를 거부한다", async () => {
  const n = await import("../scene3d/core/numeric-interval.js"), p = n.point;
  assert.deepEqual(n.add(p(1), p(2)), p(3));
  assert.deepEqual(n.sub(p(1e308), p(1e308)), p(0));
  assert.deepEqual(n.mul(p(0), p(Number.MAX_VALUE)), p(0));
  assert.deepEqual(n.div(p(7), p(2)), p(3.5));
  assert.deepEqual(n.neg([-2, 3]), [-3, 2]);
  for (const bad of [NaN, Infinity, -Infinity, undefined, "1"]) assert.equal(p(bad), null);
  assert.equal(n.add(null, p(1)), null);
  assert.equal(n.sub([2, 1], p(1)), null);
  assert.equal(n.mul(p(Number.MAX_VALUE), p(2)), null);
  assert.equal(n.div(p(1), [-1, 1]), null);
  assert.equal(n.div(p(0), p(0)), null);
});

test("수치 구간은 반올림 방향과 underflow를 포괄하며 끝점 조합의 부호를 보존한다", async () => {
  const n = await import("../scene3d/core/numeric-interval.js"), p = n.point;
  assert.deepEqual(n.add(p(0.1), p(0.2)), [0.3, 0.30000000000000004]);
  assert.deepEqual(n.div(p(1), p(3)), [1 / 3, n.nextUp(1 / 3)]);
  assert.deepEqual(n.div(p(-1), p(3)), [n.nextDown(-1 / 3), -1 / 3]);
  assert.deepEqual(n.mul(p(Number.MIN_VALUE), p(0.5)), [0, Number.MIN_VALUE]);
  assert.deepEqual(n.mul(p(-Number.MIN_VALUE), p(0.5)), [-Number.MIN_VALUE, 0]);
  assert.deepEqual(n.mul(p(Number.MIN_VALUE), p(Number.MIN_VALUE)), [0, Number.MIN_VALUE]);
  assert.deepEqual(n.mul([-2, 3], [-4, 5]), [-12, 15]);
  assert.deepEqual(n.div([-2, 3], [-4, -2]), [-1.5, 1]);
  assert.equal(n.nextUp(-Number.MIN_VALUE), 0);
  assert.equal(n.nextDown(Number.MIN_VALUE), 0);
  assert.equal(n.nextUp(0), Number.MIN_VALUE);
  assert.equal(n.nextDown(0), -Number.MIN_VALUE);
  assert.equal(n.nextDown(n.nextUp(1)), 1);
});

test("정확 외적·공통 정수 좌표는 큰 값과 subnormal에서도 부호·공선을 잃지 않는다", async () => {
  const n = await import("../scene3d/core/numeric-interval.js");
  assert.equal(n.exactCrossSign([0, 0], [Number.MIN_VALUE, 0], [0, Number.MIN_VALUE]), 1);
  assert.equal(n.exactCrossSign([0, 0], [0, Number.MIN_VALUE], [Number.MIN_VALUE, 0]), -1);
  assert.equal(n.exactCrossSign([1e308, 1e308], [-1e308, -1e308], [0, 0]), 0);
  assert.deepEqual(n.integerPoints([[Number.MIN_VALUE, 0], [0, Number.MIN_VALUE]]), [[1n, 0n], [0n, 1n]]);
  const points = n.integerPoints([[0.5, 1], [1, 2]]);
  assert.equal(points[0][0] * 2n, points[0][1]);
  assert.deepEqual(points[0].map((value) => value * 2n), points[1]);
  assert.deepEqual(n.integerPoints([]), []);
  for (const bad of [[[1, NaN]], [[Infinity, 1]], [new Array(2)], new Array(2)]) assert.equal(n.integerPoints(bad), null);
  assert.equal(n.exactCrossSign([0, 0], new Array(2), [1, 1]), null);
});

test("방위각 수치 구간은 90도 배수를 정확히 유지하고 작은 음수·아주 큰 각도를 정확히 축약한다", async () => {
  const n = await import("../scene3d/core/numeric-interval.js"), p = n.point;
  for (const [angle, sin, cos] of [[0, 0, 1], [90, 1, 0], [180, 0, -1], [270, -1, 0],
    [360, 0, 1], [-90, -1, 0], [-180, 0, -1], [-270, 1, 0], [450, 1, 0]]) {
    assert.deepEqual(n.sinCosDegInterval(angle), { sin: p(sin), cos: p(cos) });
  }
  const tiny = n.sinCosDegInterval(-1e-15);
  assert.ok(tiny.sin[1] < 0, "360을 더하는 축약으로 작은 음수 방향을 0도로 잃지 않는다");
  const subnormal = n.sinCosDegInterval(-Number.MIN_VALUE).sin;
  assert.ok(subnormal[0] <= -Number.MIN_VALUE && subnormal[1] === 0,
    "표현할 수 없는 작은 음수도 음수 쪽 포괄 구간을 남긴다(최소 폭을 요구하지 않는다)");
  for (const huge of [1e308, -1e308, Number.MAX_VALUE, -Number.MAX_VALUE]) {
    const remainder = Number(BigInt(huge) % 360n);
    assert.deepEqual(n.sinCosDegInterval(huge), n.sinCosDegInterval(remainder));
  }
  assert.equal(n.sinCosDegInterval(Infinity), null);
  assert.equal(n.sinCosDegInterval(NaN), null);
});

/** 독립 참조: BigInt 정수 제곱근으로 sqrt(k)를 80자리 유리수 구간에 감싼다. */
function algebraicTrigOracle() {
  const scale = 10n ** 80n;
  const sqrtFloor = (value) => {
    let x = value, next = (x + 1n) / 2n;
    while (next < x) { x = next; next = (x + value / x) / 2n; }
    return x;
  };
  const root = (k) => { const lo = sqrtFloor(BigInt(k) * scale * scale); return [lo, lo + 1n]; };
  const r2 = root(2), r3 = root(3), r6 = root(6);
  return [
    { degree: 15, sin: [r6[0] - r2[1], r6[1] - r2[0], 4n * scale], cos: [r6[0] + r2[0], r6[1] + r2[1], 4n * scale] },
    { degree: 30, sin: [1n, 1n, 2n], cos: [r3[0], r3[1], 2n * scale] },
    { degree: 45, sin: [r2[0], r2[1], 2n * scale], cos: [r2[0], r2[1], 2n * scale] },
  ];
}

/** Number의 정확한 2진 문자열을 유리수로 읽는다. 제품의 DataView 분해와 별도 경로다. */
function binaryRatio(value) {
  const [whole, fraction = ""] = Math.abs(value).toString(2).split(".");
  const numerator = BigInt(`0b${whole}${fraction}`) * (value < 0 ? -1n : 1n);
  return [numerator, 1n << BigInt(fraction.length)];
}

test("삼각함수 구간은 Math.sin/cos가 아닌 독립 제곱근 참조의 15·30·45도 값을 모두 포함한다", async () => {
  const n = await import("../scene3d/core/numeric-interval.js");
  assert.deepEqual(binaryRatio(0.1), [3602879701896397n, 36028797018963968n]);
  for (const ref of algebraicTrigOracle()) {
    for (const sign of [-1, 1]) {
      const actual = n.sinCosDegInterval(sign * ref.degree);
      for (const field of ["sin", "cos"]) {
        let [lo, hi, divisor] = ref[field];
        if (field === "sin" && sign < 0) [lo, hi] = [-hi, -lo];
        const [lower, lowerDivisor] = binaryRatio(actual[field][0]);
        const [upper, upperDivisor] = binaryRatio(actual[field][1]);
        assert.ok(lower * divisor <= lo * lowerDivisor, `${sign * ref.degree} ${field} 하한`);
        assert.ok(upper * divisor >= hi * upperDivisor, `${sign * ref.degree} ${field} 상한`);
      }
    }
  }
});

test("삼각함수 구간은 내장 sin/cos의 정확도 가정 없이 만들어진다", async () => {
  const n = await import("../scene3d/core/numeric-interval.js");
  const sine = Math.sin, cosine = Math.cos;
  try {
    Math.sin = Math.cos = () => { throw new Error("내장 삼각함수 사용 금지 대조"); };
    for (const degree of [15, -30, 45, 135, 225, 315, Number.MAX_VALUE, Number.MIN_VALUE]) {
      const result = n.sinCosDegInterval(degree);
      assert.ok(result && result.sin[0] <= result.sin[1] && result.cos[0] <= result.cos[1]);
    }
  } finally {
    Math.sin = sine;
    Math.cos = cosine;
  }
});

test("되돌리기 실패 로그는 조회·역연산·선택 해제 단계를 구분하고 복합 오류를 보존한다", () => {
  for (const [flags, phase] of [
    [{ idsBefore: true }, "READ_IDS"], [{ marksBefore: true }, "READ_SELECTION"],
    [{ poseBefore: true }, "READ_POSES"], [{ before: true }, "APPLY"],
  ]) {
    const w = prepareUndo("DELETE");
    w.view.arm(flags);
    assert.equal(w.editor.requestUndo().ok, false);
    assert.ok(w.stub.lines.some((line) => line.includes("event=undo_rejected") && line.includes(`phase=${phase}`)));
  }
  const selection = prepareUndo("MOVE");
  selection.view.flags.clearFails = true;
  assert.equal(selection.editor.requestUndo().ok, false);
  assert.ok(selection.stub.lines.some((line) => line.includes("event=undo_rejected") && line.includes("phase=CLEAR_SELECTION")));

  const combined = prepareUndo("DELETE");
  combined.view.arm({ after: true, poseAfter: true });
  const info = combined.editor.undoInfo(), snapshot = combined.editor.snapshot();
  const res = combined.editor.requestUndo();
  assert.equal(res.blocked, true);
  assert.deepEqual(combined.editor.undoInfo(), info);
  assert.deepEqual(combined.editor.snapshot(), snapshot);
  assert.ok(res.reasons.some((r) => r.phase === "READ_POSES" && r.error === "TypeError"));
  assert.ok(res.reasons.some((r) => r.phase === "APPLY" && r.error === "RangeError"));
  assert.ok(!combined.stub.events().includes(EVENT.EDIT_UNDONE));
});

// 실제 앱 처리기의 확정 후 오류 복구. DOM과 렌더러만 대역이고 처리 순서는 main.js에서 그대로 읽는다.
async function connectedEditingScreen({ ringView = true } = {}) {
  const { runInNewContext } = await import("node:vm");
  const source = readFileSync(new URL("../scene3d/app/main.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const section = (from, until) => {
    const start = source.indexOf(from), end = source.indexOf(until, start);
    assert.ok(start >= 0 && end > start, `${from}의 실제 함수 범위를 찾는다`);
    return source.slice(start, end);
  };
  const makeNode = () => ({
    children: [], dataset: {}, hidden: false, textContent: "", listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    setAttribute() {},
    replaceChildren(...children) { this.children = children; },
    setPointerCapture() {},
    fire(type, event = {}) { this.listeners.get(type)?.(event); },
  });
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode());
    return nodes.get(id);
  };
  const view = moveView(), canvas = makeNode(), stub = logStub();
  let remainingFailures = 0, renderCalls = 0, groundPoint = [0, 10], rendersAtPress = 0, rendersToSkip = 0;
  let handleShown = null;  // 회전 고리가 보이는 자세(숨겼으면 null)
  let controlsOn = null, previewPose = null;  // 마지막 시점 조작 켜짐·미리보기 자세(숨겼으면 null)
  const frames = [];  // requestAnimationFrame 콜백. flush() 로 부른다
  // 광선이 맞는 곳. vehicle: 누른 차량 ID(null 이면 빈 지면), ring: 회전 고리를 누르는가, plane: 지면 평면 점,
  // ground: 지면 누름 점(null 이면 마지막 add 의 점).
  const aimed = { vehicle: null, ring: false, plane: null, ground: null };
  Object.assign(view, {
    domElement: canvas,
    setControlsEnabled(on) { controlsOn = on; },
    hidePreview() { previewPose = null; },
    showPreview(pose, ok) { previewPose = { ...structuredClone(pose), ok }; },
    showRotateHandle(pose) { handleShown = structuredClone(pose); },
    hideRotateHandle() { handleShown = null; },
    pickRotateHandle: () => aimed.ring,
    pickGroundPlane: () => (aimed.plane ? { ok: true, point: [...aimed.plane] } : { ok: false }),
    pickGround: () => at([...(aimed.ground ?? groundPoint)]),
    pickVehicle: () => (aimed.vehicle ? veh(aimed.vehicle) : { ok: false, cause: editorMod.VEHICLE_PICK_CAUSE.GROUND_HIT }),
    render() {
      renderCalls += 1;
      if (rendersToSkip > 0) { rendersToSkip -= 1; return; }
      if (remainingFailures > 0) { remainingFailures -= 1; throw new TypeError("render failed"); }
    },
  });
  // 회전 고리 함수가 없는 화면(편집기 문서의 화면 함수만 구현한 VE-B 등)
  if (!ringView) for (const name of ["showRotateHandle", "hideRotateHandle", "pickRotateHandle", "pickGroundPlane"]) delete view[name];
  const editor = createEditor({ result: readyResult(), policyRead: policyOk(), view, log: stub.log });
  const win = makeNode();
  const context = { ...text, ...press, ...editorMod, recoverFromFault: recover.recoverFromFault,
    editor, view, $, document: { createElement: makeNode }, window: win,
    requestAnimationFrame: (fn) => frames.push(fn), cancelAnimationFrame(id) { if (id) frames[id - 1] = null; } };
  runInNewContext(section("function fillList(", "function fillValues(")
    + section("function renderTools() {", "let view = null;")
    + section("function connectEditing() {", '\nwindow.addEventListener("pagehide"')
    + "\nglobalThis.notifyRenderFailure = connectEditing(); renderPlacements(null);", context);
  return { editor, view, $, stub, canvas, window: win, renderCalls: () => renderCalls,
    /** 회전 고리가 보이는 자세. 숨겼으면 null. */
    handle: () => handleShown,
    /** 시점 조작이 켜져 있는가(마지막 setControlsEnabled 값). */
    controls: () => controlsOn,
    /** 미리보기 자세와 판정({ ...pose, ok }). 숨겼으면 null. */
    preview: () => previewPose,
    /** 모아 둔 화면 그리기 한 번(requestAnimationFrame 콜백)을 실행한다. */
    flush() { for (const fn of frames.splice(0)) fn?.(); },
    /** 앞의 그리기 after 번은 성공시키고 그다음 n 번을 실패시킨다. */
    failRenders(n, { after = 0 } = {}) { remainingFailures = n; rendersToSkip = after; },
    /** 다음 누름·끌기의 광선이 맞는 곳을 바꾼다. */
    aim(next) { Object.assign(aimed, next); },
    /** 같은 좌표에서 눌렀다 뗀다. */
    click(x = 100, y = 100) {
      canvas.fire("pointerdown", pev(x, y));
      canvas.fire("pointerup", pev(x, y));
    },
    notifyRenderFailure(error, failures = 0) {
      remainingFailures = failures;
      context.notifyRenderFailure(error);
    },
    /** 마지막 add 의 지면 누름부터 센 그리기 횟수([추가] 버튼의 고리 정리 그리기는 빼고 센다). */
    rendersSincePress: () => renderCalls - rendersAtPress,
    add(point, failures = 0) {
      groundPoint = point;
      $("tool-add").fire("click");
      rendersAtPress = renderCalls;
      const event = pev(100, 100);
      canvas.fire("pointerdown", event);
      remainingFailures = failures;
      canvas.fire("pointerup", event);
    } };
}

test("확정 뒤 첫 그리기 실패를 복구할 때 SELECT 상태여도 실제 차량 목록과 빈 상태를 갱신한다", async () => {
  for (const failures of [1, Infinity]) {
    const screen = await connectedEditingScreen();
    screen.add([0, 10], failures);
    assert.deepEqual(screen.editor.snapshot().placements.map((p) => p.placement_id), ["veh-1"]);
    assert.deepEqual(screen.view.vehicleIds(), ["veh-1"]);
    assert.equal(screen.editor.isAdding(), false, "오류가 날 때 추가 확정은 끝나 도구가 SELECT다");
    assert.deepEqual(Array.from(screen.$("placement-list").children, (node) => node.textContent),
      text.describePlacements(screen.editor.snapshot()), "복구가 마지막 도구가 아니라 현재 확정 기록을 보여 준다");
    assert.equal(screen.$("placement-empty").hidden, true, "실제로 차량이 있으므로 빈 목록 안내를 숨긴다");
    assert.equal(screen.rendersSincePress(), 2, "지면 누름 뒤 첫 그리기와 복구 그리기를 각각 한 번 시도한다");
    assert.equal(screen.editor.gate().ok, failures === 1);
    const title = screen.$("select-result-title").textContent;
    if (failures === 1) assert.match(title, /확정 배치 목록을 확인한다/);
    else assert.match(title, /편집을 막았다/, "재그리기까지 실패해 차단돼도 확정 목록은 최신화한다");
    assert.ok(screen.stub.events().includes(EVENT.PLACEMENT_COMMITTED));
    assert.ok(screen.stub.events().includes(EVENT.UNEXPECTED_ERROR));
  }
});

test("확정 뒤 복구는 옛 추가 성공 결과를 숨기고 새 확정 목록과 오류 안내를 함께 보여 준다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  assert.equal(screen.$("add-result").hidden, false);
  assert.match(screen.$("add-result-title").textContent, /veh-1/);
  screen.add([0, -10], 1);
  assert.deepEqual(screen.editor.snapshot().placements.map((p) => p.placement_id), ["veh-1", "veh-2"]);
  assert.deepEqual(Array.from(screen.$("placement-list").children, (node) => node.textContent),
    text.describePlacements(screen.editor.snapshot()));
  assert.equal(screen.$("add-result").hidden, true, "과거 추가의 성공 결과를 이번 오류 결과처럼 남기지 않는다");
  assert.match(screen.$("select-result-title").textContent, /확정 배치 목록을 확인한다/);
});

test("화면 자체의 그리기 오류도 실제 앱 복구 연결에서 기록하고 목록·도구·오류 안내를 갱신한다", async () => {
  for (const failures of [0, Infinity]) {
    const screen = await connectedEditingScreen();
    screen.add([0, 10]);
    const snapshot = screen.editor.snapshot(), history = screen.editor.undoInfo();
    const beforeRender = screen.renderCalls();
    screen.notifyRenderFailure(new TypeError("https://invalid.example/?secret=x center_m=12.345"), failures);
    assert.deepEqual(screen.editor.snapshot(), snapshot);
    assert.deepEqual(screen.editor.undoInfo(), history);
    assert.equal(screen.renderCalls(), beforeRender + 1, "복구 그리기를 한 번만 시도한다");
    assert.deepEqual(Array.from(screen.$("placement-list").children, (node) => node.textContent),
      text.describePlacements(snapshot));
    assert.equal(screen.$("add-result").hidden, true);
    assert.equal(screen.editor.gate().ok, failures === 0);
    assert.equal(screen.$("tool-add").disabled, failures !== 0);
    assert.equal(screen.$("tool-select").disabled, failures !== 0);
    assert.equal(screen.$("select-result").hidden, false);
    if (failures) assert.match(screen.$("select-result-title").textContent, /편집을 막았다/);
    assert.ok(screen.stub.lines.some((line) => line.startsWith(`event=${EVENT.UNEXPECTED_ERROR} `)
      && line.includes("code=VIEW_RENDER_FAILED") && line.includes("error=TypeError")));
    assert.ok(screen.stub.lines.every((line) => !/https|secret|center_m|12\.345/.test(line)));
  }
});

// 잔여 안내 회귀: 실제 편집 결과와 main의 버튼 연결을 함께 확인한다.
test("추가가 화면에 붙은 뒤 실패하면 확정 기록 보존과 화면 불일치 차단을 구분해 안내한다", () => {
  const { editor, view } = editorFor();
  assert.equal(editor.beginAdd().ok, true);
  assert.equal(editor.requestAdd(at([0, -10])).ok, true);
  const attach = view.addVehicle;
  view.addVehicle = (record) => { attach(record); throw new RangeError("render failed"); };
  const before = editor.snapshot(), history = editor.undoInfo();
  assert.equal(editor.beginAdd().ok, true);
  const res = editor.requestAdd(at([0, 10]));
  assert.equal(res.ok, false);
  assert.equal(editor.gate().ok, false, "부분 추가는 이미 편집기를 차단했다");
  assert.deepEqual(editor.snapshot(), before, "확정 기록만 보존됐다");
  assert.deepEqual(editor.undoInfo(), history, "실패한 추가는 이력을 만들지 않는다");
  assert.deepEqual(view.ids, ["veh-1", "veh-2"], "화면은 추가 전 상태가 아니므로 그대로라고 말할 수 없다");
  const shown = text.describeAddResult(res);
  assert.match(shown.title, /확정 기록은 보존/);
  assert.match(shown.title, /화면 상태.*편집을 막았다/);
  assert.doesNotMatch(shown.title, /그대로|원래 자리/);
  assert.equal(res.blocked, true, "화면 문구가 내부 gate를 다시 추측하지 않도록 결과가 차단을 알린다");
  assert.ok(shown.lines.some((line) => line.includes("차량을 화면에 붙이지 못해") && line.includes("RangeError")));

  const unchanged = editorFor({ view: fakeView({ before: true }) });
  assert.equal(unchanged.editor.beginAdd().ok, true);
  const refused = unchanged.editor.requestAdd(at([0, 10]));
  assert.equal(refused.ok, false);
  assert.equal(unchanged.editor.gate().ok, true, "변경 전 실패는 계속 편집할 수 있다");
  assert.notEqual(refused.blocked, true);
  assert.match(text.describeAddResult(refused).title, /이전 확정 배치 그대로/);
  assert.doesNotMatch(text.describeAddResult(refused).title, /편집을 막았다/);
});

function connectActualToolRenderer(editor) {
  const source = readFileSync(new URL("../scene3d/app/main.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const start = source.indexOf("function renderTools() {"), end = source.indexOf("/** 선택한 차량 한 줄.");
  assert.ok(start >= 0 && end > start, "실제 renderTools 함수 범위를 찾는다");
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, { setAttribute() {} });
    return nodes.get(id);
  };
  const render = new Function("editor", "$", "describeTools", "describeDeleteTools", "describeUndoTools", "describeRotateTools",
    `${source.slice(start, end)}; return renderTools;`)(
    editor, $, text.describeTools, text.describeDeleteTools, text.describeUndoTools, text.describeRotateTools,
  );
  return { render, $ };
}

test("되돌리기 버튼은 실제 추가·이동 중 gate와 renderTools 연결에서 꺼지고 취소 뒤 다시 켜진다", async () => {
  const { UNDO_ERROR } = await import("../scene3d/core/history.js");
  for (const tool of ["add", "move"]) {
    const { editor, view } = withUndo();
    assert.equal(editor.requestSelect(veh("veh-1")).ok, true);
    const screen = connectActualToolRenderer(editor);
    screen.render();
    assert.equal(screen.$("tool-undo").disabled, false, "선택 상태의 확정 이력은 되돌릴 수 있다");
    assert.equal(tool === "add" ? editor.beginAdd().ok : editor.beginMove("veh-1").ok, true);
    const gate = editor.undoGate(), history = editor.undoInfo();
    assert.equal(gate.ok, false);
    assert.ok(gate.reasons.some((r) => r.code === UNDO_ERROR.TOOL_NOT_SELECT));
    assert.equal(text.describeUndoTools(gate, history).enabled, false);
    screen.render();
    assert.equal(screen.$("tool-undo").disabled, true, `${tool}: 실제 버튼이 비활성화된다`);
    assert.match(screen.$("undo-hint").textContent, /추가·이동·회전 중에는 되돌리지 않는다.*Esc/);
    const session = tool === "add" ? editor.addSession() : editor.moveSession();
    const snap = editor.snapshot();
    assert.equal(editor.requestUndo().ok, false);
    assert.equal(tool === "add" ? editor.addSession() : editor.moveSession(), session);
    assert.deepEqual(editor.snapshot(), snap);
    assert.deepEqual(editor.undoInfo(), history);
    assert.equal(view.undoCalls, 0, "버튼 밖 요청도 역연산을 실행하지 않는다");
    screen.render();
    assert.equal(screen.$("tool-undo").disabled, true);
    if (tool === "add") editor.cancelAdd(); else editor.cancelMove();
    screen.render();
    assert.equal(screen.$("tool-undo").disabled, false, "진행 중 작업 취소 뒤 같은 확정 이력으로 다시 켠다");
  }
});

test("되돌리기 부분 실패 안내와 실제 버튼은 화면 불일치 차단을 숨기지 않는다", () => {
  const { editor, view } = prepareUndo("ADD");
  const before = editor.snapshot(), history = editor.undoInfo();
  view.arm({ after: true });
  const res = editor.requestUndo();
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.deepEqual(editor.snapshot(), before);
  assert.deepEqual(editor.undoInfo(), history);
  assert.notDeepEqual(view.ids, before.placements.map((p) => p.placement_id), "화면만 일부 바뀌었다");
  const shown = text.describeUndoResult(res);
  assert.match(shown.title, /확정 기록과 이력은 보존/);
  assert.match(shown.title, /화면 상태.*편집을 막았다/);
  assert.doesNotMatch(shown.title, /그대로|원래 자리/);
  assert.ok(shown.lines.some((line) => line.includes("화면이 바뀐 뒤 오류를 냈다") && line.includes("RangeError")));
  const screen = connectActualToolRenderer(editor);
  screen.render();
  assert.equal(screen.$("tool-undo").disabled, true);
  assert.match(screen.$("undo-hint").textContent, /되돌릴 수 없다.*어긋나 편집을 막았다/);
});

test("삭제 예외와 삭제 뒤 조회 실패가 겹치면 두 번째 이유와 로그도 삭제 오류를 보존한다", () => {
  for (const [flag, cause, error] of [
    ["idsThrowAfter", editorMod.DELETE_VIEW_CAUSE.IDS_UNREADABLE, "TypeError"],
    ["marksThrowAfter", editorMod.DELETE_VIEW_CAUSE.SELECTION_UNREADABLE, "RangeError"],
  ]) {
    const { editor, view, stub } = withDeletable({ removeAfter: true, [flag]: true });
    const before = editor.snapshot(), history = editor.undoInfo();
    const res = editor.requestDelete();
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(view.removeCalls, 1);
    assert.deepEqual(editor.snapshot(), before);
    assert.deepEqual(editor.undoInfo(), history);
    assert.deepEqual(res.reasons, [
      { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause, error },
      { code: editorMod.DELETE_ERROR.VIEW_DELETE_FAILED, error: "RangeError" },
    ], "결과 조회 오류가 먼저 나와도 삭제 함수의 오류가 사라지지 않는다");
    const shown = text.describeDeleteResult(res);
    assert.equal(shown.lines.length, 2);
    assert.match(shown.lines[0], /읽지 못했다/);
    assert.match(shown.lines[1], /화면에서 차량을 지우지 못해 삭제를 확정하지 않았다.*RangeError/);
    const rejected = stub.lines.filter((line) => line.startsWith(`event=${EVENT.DELETE_REJECTED} `));
    assert.equal(rejected.length, 2);
    assert.ok(rejected[0].includes(`cause=${cause}`));
    assert.ok(rejected[1].includes(`code=${editorMod.DELETE_ERROR.VIEW_DELETE_FAILED}`));
    assert.ok(rejected[1].includes("error=RangeError"));
    assert.ok(stub.lines.every((line) => !/https|secret|coordinates|123\.456/.test(line)));
    assert.ok(!stub.events().includes(EVENT.VEHICLE_DELETED));
  }
});

test("삭제 전후 차량·선택 ID 목록의 문자열 아닌 원소는 강제 변환 없이 조회 실패로 막는다", () => {
  const badValues = [undefined, null, 1, false, Symbol("secret"),
    { toString() { throw new Error("ID_COERCION_SECRET"); } }];
  for (const stage of ["before", "after"]) {
    for (const [method, cause] of [["vehicleIds", editorMod.DELETE_VIEW_CAUSE.IDS_UNREADABLE],
      ["selectedIds", editorMod.DELETE_VIEW_CAUSE.SELECTION_UNREADABLE]]) {
      for (const value of badValues) {
        const { editor, view, stub } = withDeletable();
        const before = editor.snapshot(), history = editor.undoInfo(), readIds = view[method];
        view[method] = () => stage === "before" || view.removeCalls > 0 ? ["veh-1", value] : readIds();
        const res = editor.requestDelete();
        assert.equal(res.ok, false, `${stage}: ${method}`);
        assert.equal(res.blocked, true);
        assert.equal(view.removeCalls, stage === "before" ? 0 : 1);
        assert.deepEqual(res.reasons, [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause }],
          "목록 불일치나 문자열 변환 오류가 아니라 ID 형식 조회 실패로 설명한다");
        assert.deepEqual(editor.snapshot(), before);
        assert.deepEqual(editor.undoInfo(), history);
        assert.equal(editor.selectedId(), null);
        assert.ok(stub.lines.some((line) => line.startsWith(`event=${EVENT.DELETE_REJECTED} `)
          && line.includes(`cause=${cause}`)));
        assert.ok(!stub.events().includes(EVENT.VEHICLE_DELETED));
        assert.ok(stub.lines.every((line) => !/secret|ID_COERCION/i.test(line)));
      }
    }
  }
});

test("되돌리기 안내는 사전 선택 표시를 복구했다면 성공·거부·차단 결과에도 그 사실을 남긴다", async () => {
  const { UNDO_ERROR } = await import("../scene3d/core/history.js");
  for (const outcome of [
    { ok: true, changed: true, reasons: [] },
    { ok: false, changed: false, reasons: [{ code: UNDO_ERROR.VIEW_UNDO_FAILED }] },
    { ok: false, changed: false, blocked: true, reasons: [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }] },
  ]) {
    const base = { operation: "ADD", placementId: "veh-1", ...outcome };
    const ordinary = text.describeUndoResult(base), recovered = text.describeUndoResult({ ...base, mismatchCleared: true });
    assert.match(recovered.lines[0], /^화면의 선택 표시가 편집 상태와 달라 선택 표시를 모두 풀었다$/);
    assert.deepEqual(recovered.lines.slice(1), ordinary.lines, "기존 성공 안내와 실패 원인은 그대로 보존한다");
    assert.equal(recovered.title, ordinary.title, "복구 여부가 실제 되돌리기 결과를 바꾸지 않는다");
  }
});

test("되돌리기 사전 강조 정리 예외는 복구 여부와 무관하게 안전한 실패 로그를 남긴다", () => {
  for (const stage of ["before", "after"]) for (const brokenSink of [false, true]) {
    const w = withUndo({ log: brokenSink ? createEventLog(() => { throw new Error("sink unavailable"); }) : undefined });
    assert.equal(w.editor.requestSelect(veh("veh-1")).ok, true);
    const snap = w.editor.snapshot(), history = w.editor.undoInfo();
    w.view.forceMarked(["untrusted-secret-mark"]);
    const setSelected = w.view.setSelected;
    let failed = false;
    w.view.setSelected = (id) => {
      if (id === null && !failed) {
        failed = true;
        if (stage === "after") setSelected(null);
        throw new TypeError("https://invalid.example/?secret=1 center_m=123.456");
      }
      setSelected(id);
    };
    w.view.arm();
    w.stub.lines.splice(0);
    const result = w.editor.requestUndo();
    assert.equal(result.ok, stage === "after", "해제 완료가 확인되면 계속하고 해제 불능이면 차단한다");
    assert.equal(w.editor.gate().ok, stage === "after");
    assert.equal(w.view.undoCalls, stage === "after" ? 1 : 0);
    assert.equal(w.editor.undoInfo().count, history.count - (stage === "after" ? 1 : 0));
    if (stage === "before") assert.deepEqual(w.editor.snapshot(), snap);
    if (!brokenSink) {
      const failures = w.stub.lines.filter((line) => line.startsWith(`event=${EVENT.SELECTION_REJECTED} `));
      assert.equal(failures.length, 1, "성공한 복구도 실패했던 호출의 흔적은 지우지 않는다");
      assert.ok(failures[0].includes(`code=${editorMod.SELECT_ERROR.VIEW_SELECT_FAILED}`));
      assert.ok(failures[0].includes("phase=CLEAR_MISMATCH"));
      assert.ok(failures[0].includes("error=TypeError"));
      assert.ok(w.stub.lines.every((line) => isAscii(line) && !/https|secret|center_m|123\.456/.test(line)));
    }
  }
});

// ── 회전 ──────────────────────────────────────────────

const R = editorMod.ROTATE_ERROR;
const { USER_SET, AREA_DEFAULT } = editorMod.HEADING_BASIS;

/** points 에 차량을 놓고 veh-1 을 선택한 이동·회전 가능 편집기. 로그는 비운 상태로 돌려준다. */
function movableWith(points, scene = BASE, makeView = moveView) {
  const stub = logStub();
  const view = makeView();
  const editor = createEditor({ result: readyResult(scene), policyRead: policyOk(), view, log: stub.log });
  for (const p of points) {
    editor.beginAdd();
    assert.equal(editor.requestAdd(at(p)).ok, true, JSON.stringify(p));
  }
  assert.equal(editor.requestSelect(veh("veh-1")).ok, true);
  stub.lines.splice(0);
  return { editor, view, stub };
}

/** 편집 구역을 동 −20~20 으로 넓힌 합성 장면(차량을 옆으로 나란히 놓을 수 있다). */
function wideScene() {
  const scene = clone(BASE);
  scene.edit_areas[0].polygon = [[-20, -40], [20, -40], [20, 40], [-20, 40]];
  return scene;
}

/** 기본 방향 90° 인 구역 edit-9(동 20~40, 북 −10~10)를 더한 합성 장면. */
function sceneWithEastArea() {
  const scene = clone(BASE);
  scene.edit_areas.push({ ...clone(BASE.edit_areas[0]), area_id: "edit-9", polygon: [[20, -10], [40, -10], [40, 10], [20, 10]],
    vehicle_heading: { deg: 90, value_status: "TEST", source: "합성 시험 입력" } });
  return scene;
}

test("고리 회전은 선택한 차만 시작하고, 떼면 같은 중심에서 방향만 바꿔 화면·메모리에 함께 확정한다", () => {
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
  assert.deepEqual(editor.beginRotate("veh-2").reasons, [{ code: R.NOT_SELECTED }], "보라색이 아닌 차는 돌리지 않는다");
  assert.equal(editor.isRotating(), false);
  const began = editor.beginRotate("veh-1");
  assert.equal(began.ok, true);
  assert.equal(began.stage, "begin");
  assert.deepEqual(began.center_m, [0, 10]);
  assert.equal(began.heading_deg, 0);
  assert.equal(text.describeRotateResult(began), null, "시작만 한 결과는 결과 줄을 바꾸지 않는다");
  assert.equal(editor.isRotating(), true);
  assert.equal(editor.rotatingId(), "veh-1");
  assert.equal(typeof editor.rotateSession(), "number");
  assert.equal(editor.isSelecting(), false);
  assert.equal(editor.selectSession(), null);
  assert.equal(editor.requestSelect(veh("veh-2")).ignored, true);
  assert.equal(editor.requestAdd(at([0, 30])).ignored, true);
  assert.equal(editor.beginMove("veh-1").ignored, true);
  assert.equal(editor.beginRotate("veh-1").ignored, true, "돌리는 중에 다시 시작하지 않는다");
  assert.ok(editor.rotateGate().reasons.some((x) => x.code === R.TOOL_NOT_SELECT), "고리 회전 중에는 버튼·키 회전을 막는다");
  assert.deepEqual(stub.lines, [], "시작은 확정 배치를 바꾸지 않아 사건을 남기지 않는다");

  const before = editor.snapshot();
  const pv = editor.previewRotate(90);
  assert.equal(pv.ok, true);
  assert.deepEqual(pv.pose, { center_m: [0, 10], heading_deg: 90, dimensions_m: DIMS });
  assert.deepEqual(editor.previewRotate(null).reasons, [{ code: R.NO_ANGLE }]);
  assert.deepEqual(editor.previewRotate(360).reasons, [{ code: R.INVALID_ANGLE }]);
  assert.deepEqual(editor.snapshot(), before, "미리보기는 확정 배치를 바꾸지 않는다");
  assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [0, 10], heading_deg: 0 });
  assert.equal(view.moveCalls, 0);
  assert.deepEqual(stub.lines, []);

  const r = editor.commitRotate(90);
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.changed, true);
  assert.equal(r.record.heading_deg, 90);
  assert.equal(r.record.heading_basis, USER_SET);
  assert.deepEqual(r.record.center_m, [0, 10]);
  assert.equal(r.record.area_id, "edit-1");
  assert.deepEqual(sortPts(r.record.footprint_m), [[-2, 9], [-2, 11], [2, 9], [2, 11]]);
  assert.equal(r.previous.heading_deg, 0);
  assert.equal(r.previous.heading_basis, AREA_DEFAULT);
  assert.ok(Object.isFrozen(r.record) && Object.isFrozen(r.record.center_m), "확정 기록은 깊게 동결된다");
  assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [0, 10], heading_deg: 90 });
  assert.deepEqual(editor.snapshot().placements.map((p) => p.placement_id), ["veh-1", "veh-2"], "ID·목록 순서는 그대로다");
  assert.equal(editor.snapshot().placements[0].heading_deg, 90);
  assert.equal(editor.selectedId(), "veh-1", "돌린 차는 계속 선택돼 있다");
  assert.equal(editor.isRotating(), false);
  assert.equal(editor.rotatingId(), null, "회전이 끝나면 돌리던 차도 잊는다");
  assert.equal(editor.rotateSession(), null);
  assert.equal(editor.isSelecting(), true);
  assert.deepEqual(editor.undoInfo().next, { kind: "ROTATE", placementId: "veh-1" });
  assert.deepEqual(stub.events(), [EVENT.VEHICLE_ROTATED]);
  assert.match(stub.lines[0], /placement_id=veh-1 area_id=edit-1/);
  assert.doesNotMatch(stub.lines[0], /heading|=90(\s|$)/, "방향 값을 로그에 남기지 않는다");
  assert.match(text.describeRotateResult(r).title, /^veh-1 회전 확정\(방향 90°\) — 시험 조건 배치 — 실제 배치 검증·통행 판정이 아니다/);
  assert.match(text.describePlacements(editor.snapshot())[0], /방향 90°\(직접 돌림\)/);
  assert.equal(editor.commitRotate(0).ignored, true, "끝난 회전의 뗌은 다시 확정하지 않는다");
});

test("버튼·키·각도 입력 회전은 90° 단계·절대 각도로 바로 확정하고 0 이상 360 미만으로 기록한다", () => {
  assert.equal(press.ROTATE_STEP_DEG, 90, "2026-09-29 사용자 결정");
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
  const steps = [[{ by: 90 }, 90], [{ by: 90 }, 180], [{ by: 90 }, 270], [{ by: 90 }, 0], [{ by: -90 }, 270],
    [{ to: 45 }, 45], [{ to: 359.5 }, 359.5], [{ to: 0 }, 0]];
  for (const [input, want] of steps) {
    const r = editor.requestRotate(input);
    assert.equal(r.ok, true, JSON.stringify([input, r.reasons]));
    assert.equal(r.changed, true);
    assert.equal(r.record.heading_deg, want, JSON.stringify(input));
    assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [0, 10], heading_deg: want });
  }
  assert.equal(stub.events().filter((e) => e === EVENT.VEHICLE_ROTATED).length, steps.length);
  assert.equal(editor.undoInfo().count, 2 + steps.length, "회전마다 되돌리기 이력이 하나씩 생긴다");
  assert.equal(editor.snapshot().placements[0].heading_basis, USER_SET, "구역 기본과 같은 방향으로 돌려도 사용자가 정한 방향이다");

  // 같은 방향(0°·360° 표기 차이 포함)이면 화면·이력·로그를 건드리지 않는다.
  stub.lines.splice(0);
  const history = editor.undoInfo(), calls = view.moveCalls, snap = editor.snapshot();
  for (const input of [{ to: 0 }, { by: 360 }, { by: -720 }, { to: -0 }]) {
    const same = editor.requestRotate(input);
    assert.equal(same.ok, true, JSON.stringify(input));
    assert.equal(same.changed, false);
    assert.equal(text.describeRotateResult(same).title, "같은 방향이라 돌리지 않았다");
  }
  assert.deepEqual(stub.lines, []);
  assert.deepEqual(editor.undoInfo(), history);
  assert.equal(view.moveCalls, calls);
  assert.deepEqual(editor.snapshot(), snap);
});

test("구역 기본 방향이 0 이상 360 미만이 아니어도 같은 방향으로 비교하고 돌린 결과는 0 이상 360 미만이다", () => {
  const scene = clone(BASE);
  scene.edit_areas[0].vehicle_heading.deg = 450;
  const { editor } = movableWith([[0, 10]], scene);
  assert.equal(editor.snapshot().placements[0].heading_deg, 450, "구역 기본 방향은 받은 값 그대로 기록한다");
  assert.equal(editor.requestRotate({ to: 90 }).changed, false, "450° 와 90° 는 같은 방향이다");
  assert.equal(editor.snapshot().placements[0].heading_basis, AREA_DEFAULT);
  assert.equal(editor.beginRotate("veh-1").heading_deg, 90, "고리 계산의 시작 방향은 0 이상 360 미만");
  editor.cancelRotate();
  assert.equal(editor.requestRotate({ by: 90 }).record.heading_deg, 180);
});

test("각도 입력 오류는 고치지 않고 거부하며 확정 배치·화면·이력을 그대로 둔다", () => {
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
  const before = editor.snapshot(), history = editor.undoInfo();
  const inputs = [{ to: 360 }, { to: -1 }, { to: -0.0001 }, { to: 1e300 }, { to: NaN }, { to: Infinity }, { to: "90" }, { to: null },
    { by: NaN }, { by: "90" }, { by: Infinity }, {}, { to: 90, by: 90 }, null, undefined,
    press.readAngleInput(""), press.readAngleInput("   "), press.readAngleInput("abc"), press.readAngleInput("400"), press.readAngleInput("12,5")];
  for (const input of inputs) {
    const session = editor.selectSession();
    const r = editor.requestRotate(input);
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.deepEqual(r.reasons, [{ code: R.INVALID_ANGLE }], JSON.stringify(input));
    assert.equal(r.blocked, undefined, "입력 오류는 편집을 막지 않는다");
    assert.notEqual(editor.selectSession(), session, "거부해도 누르던 선택·이동·회전 누름을 무효화한다");
  }
  assert.deepEqual(editor.snapshot(), before);
  assert.deepEqual(editor.undoInfo(), history);
  assert.equal(view.moveCalls, 0);
  assert.equal(editor.selectedId(), "veh-1");
  assert.equal(stub.lines.length, inputs.length);
  for (const line of stub.lines) {
    assert.match(line, /^event=rotate_rejected .*code=ROTATE_ANGLE_INVALID .*placement_id=veh-1/);
  }
  assert.deepEqual(press.readAngleInput(" 45.5 "), { to: 45.5 });
  assert.deepEqual(press.readAngleInput(0), { to: 0 });
  const lines = text.describeRotateResult(editor.requestRotate({ to: 360 }));
  assert.match(lines.title, /^돌리지 않았다 — 원래 방향 그대로다/);
  assert.match(lines.lines.join(" "), /0 이상 360 미만의 숫자/);
});

test("회전도 같은 중심에서 새 방향으로 공통 배치 검사를 하고 다른 차·구역 이탈이면 거부해 이전 방향을 둔다", () => {
  // 넓은 구역에 나란히 놓은 두 차(동 −1~1, 2~4). 90° 돌리면 veh-1 이 동 −2~2 가 되어 veh-2 에 닿는다(닿으면 겹침).
  const { editor, view, stub } = movableWith([[0, 10], [3, 10]], wideScene());
  const before = editor.snapshot();
  const touch = editor.requestRotate({ by: 90 });
  assert.equal(touch.ok, false);
  assert.deepEqual(touch.reasons, [{ code: PLACEMENT_REASON.OVERLAP_VEHICLE, against_id: "veh-2" }]);
  assert.equal(touch.checks.vehicle, CHECK.FAILED);
  assert.deepEqual(editor.snapshot(), before);
  assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [0, 10], heading_deg: 0 });
  assert.equal(view.moveCalls, 0, "검사에서 거부하면 화면을 건드리지 않는다");
  assert.deepEqual(stub.events(), [EVENT.ROTATE_REJECTED]);
  assert.match(stub.lines[0], /code=OVERLAP_VEHICLE .*placement_id=veh-1 against_id=veh-2$/);
  assert.match(text.describeRotateResult(touch).title, /^돌리지 않았다 — 원래 방향 그대로다\(이전 확정 배치 보존\)/);
  assert.match(text.describeRotateResult(touch).lines.join(" "), /이미 놓인 차량과 겹치거나 닿는다/);
  // 고리 미리보기도 같은 판정이라 빨강(ok false)으로 그린다.
  editor.beginRotate("veh-1");
  const pv = editor.previewRotate(90);
  assert.equal(pv.ok, false);
  assert.equal(pv.pose.heading_deg, 90);
  assert.equal(editor.commitRotate(90).ok, false);
  assert.deepEqual(editor.snapshot(), before);

  // 구역 이탈: 좁은 구역(동 −3~3)에서 동 1.5 의 차를 90° 돌리면 동 3.5 까지 나간다.
  const edge = movableWith([[1.5, 10]]);
  const out = edge.editor.requestRotate({ by: 90 });
  assert.deepEqual(out.reasons, [{ code: PLACEMENT_REASON.OUT_OF_AREA, area_id: "edit-1" }]);
  assert.equal(edge.editor.snapshot().placements[0].heading_deg, 0);
  assert.equal(edge.editor.requestRotate({ by: 180 }).ok, true, "180° 는 같은 외곽이라 놓을 수 있다");
});

test("돌린 차는 다른 방향 구역으로 옮겨도 절대 방향을 유지하고, 돌리지 않은 차는 구역 방향을 따른다", () => {
  const { editor, view } = movableWith([[0, 10], [0, -10]], sceneWithEastArea());
  assert.equal(editor.requestRotate({ to: 45 }).ok, true);
  editor.beginMove("veh-1");
  assert.equal(editor.previewMove(at([30, 0])).pose.heading_deg, 45, "미리보기도 돌린 방향으로 그린다");
  const moved = editor.commitMove(at([30, 0]));
  assert.equal(moved.ok, true, JSON.stringify(moved.reasons));
  assert.equal(moved.record.area_id, "edit-9");
  assert.equal(moved.record.heading_deg, 45);
  assert.equal(moved.record.heading_basis, USER_SET);
  assert.deepEqual(moved.record.footprint_m, vehicleFootprint([30, 0], 45, DIMS));
  assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [30, 0], heading_deg: 45 });
  editor.beginMove("veh-1");
  const back = editor.commitMove(at([0, 10]));
  assert.equal(back.record.area_id, "edit-1");
  assert.equal(back.record.heading_deg, 45, "원래 구역으로 돌아와도 돌린 방향 그대로다");
  assert.equal(back.record.heading_basis, USER_SET);
  // 돌리지 않은 차는 이동 기능의 기존 규칙(놓을 구역의 기본 방향)을 따른다.
  assert.equal(editor.requestSelect(veh("veh-2")).ok, true);
  editor.beginMove("veh-2");
  assert.equal(editor.previewMove(at([30, 0])).pose.heading_deg, 90);
  const other = editor.commitMove(at([30, 0]));
  assert.equal(other.record.heading_deg, 90);
  assert.equal(other.record.heading_basis, AREA_DEFAULT);
  const lines = text.describePlacements(editor.snapshot());
  assert.match(lines[0], /방향 45°\(직접 돌림\)/);
  assert.match(lines[1], /방향 90°\(구역 기본\)/);
  // 유지한 방향이 새 구역에 맞지 않으면 구역 방향으로 바꾸지 않고 거부한다(좁은 구역 동 −3~3 의 가장자리).
  assert.equal(editor.requestSelect(veh("veh-1")).ok, true);
  editor.beginMove("veh-1");
  const tight = editor.commitMove(at([1.5, 20]));
  assert.deepEqual(tight.reasons, [{ code: PLACEMENT_REASON.OUT_OF_AREA, area_id: "edit-1" }]);
  assert.deepEqual(editor.snapshot().placements[0].center_m, [0, 10]);
});

test("되돌리기는 회전을 이전 방향·방향 근거로 되돌리고, 회전 뒤 이동도 역순으로 되돌린다", () => {
  const { editor, view, stub } = withUndo();
  assert.equal(editor.requestSelect(veh("veh-1")).ok, true);
  const added = editor.snapshot();
  assert.equal(editor.requestRotate({ by: 90 }).ok, true);
  const rotated = editor.snapshot();
  assert.equal(editor.beginMove("veh-1").ok, true);
  assert.equal(editor.commitMove(at([0, 20])).ok, true);
  assert.equal(editor.snapshot().placements[0].heading_deg, 90, "돌린 방향을 유지해 옮긴다");
  assert.deepEqual(editor.undoInfo().next, { kind: "MOVE", placementId: "veh-1" });
  stub.lines.splice(0);
  assert.equal(editor.requestUndo().ok, true);
  assert.deepEqual(editor.snapshot(), rotated);
  assert.deepEqual(editor.undoInfo().next, { kind: "ROTATE", placementId: "veh-1" });
  assert.match(text.describeUndoTools(editor.undoGate(), editor.undoInfo()).hint, /다음: veh-1 회전 취소/);
  const undone = editor.requestUndo();
  assert.equal(undone.ok, true, JSON.stringify(undone.reasons));
  assert.equal(undone.operation, "ROTATE");
  assert.deepEqual(editor.snapshot(), added);
  assert.equal(editor.snapshot().placements[0].heading_basis, AREA_DEFAULT);
  assert.deepEqual(view.vehiclePose("veh-1"), { center_m: [0, 10], heading_deg: 0 });
  assert.equal(editor.selectedId(), null);
  assert.ok(stub.lines.some((line) => line.startsWith("event=edit_undone") && line.includes("operation=ROTATE")));
  assert.match(text.describeUndoResult(undone).title, /^veh-1 회전 되돌리기 완료/);
});

test("회전은 선택 없음·정책 없음·자세 변경 기능 없는 화면에서 막고, 추가·이동·고리 회전 중 요청은 진행 중 상태를 바꾸지 않는다", () => {
  const noSel = withTwoMovable();
  assert.deepEqual(noSel.editor.rotateGate().reasons, [{ code: R.NOT_SELECTED }]);
  assert.deepEqual(noSel.editor.requestRotate({ by: 90 }).reasons, [{ code: R.NOT_SELECTED }]);
  assert.deepEqual(noSel.editor.beginRotate("veh-1").reasons, [{ code: R.NOT_SELECTED }]);
  assert.equal(text.describeRotateTools(noSel.editor.rotateGate()).enabled, false);
  assert.match(text.describeRotateTools(noSel.editor.rotateGate()).hint, /^회전할 수 없다 — 돌릴 차량이 선택되어 있지 않다/);

  const noPolicy = createEditor({ result: readyResult(), policyRead: { ok: false, code: "POLICY_FETCH_FAILED" }, view: moveView() });
  assert.ok(noPolicy.rotateGate().reasons.some((x) => x.code === EDIT_BLOCK.POLICY_UNAVAILABLE), "배치를 바꾸므로 정책이 필요하다");

  const noMove = createEditor({ result: readyResult(), policyRead: policyOk(), view: moveView({ noMove: true }) });
  noMove.beginAdd();
  assert.equal(noMove.requestAdd(at([0, 10])).ok, true);
  assert.equal(noMove.requestSelect(veh("veh-1")).ok, true);
  assert.deepEqual(noMove.rotateGate().reasons, [{ code: R.VIEW_CANNOT_ROTATE }]);
  assert.deepEqual(noMove.requestRotate({ by: 90 }).reasons, [{ code: R.VIEW_CANNOT_ROTATE }]);
  assert.deepEqual(noMove.beginRotate("veh-1").reasons, [{ code: R.VIEW_CANNOT_ROTATE }]);

  for (const tool of ["add", "move", "rotate"]) {
    const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
    const begin = { add: () => editor.beginAdd(), move: () => editor.beginMove("veh-1"), rotate: () => editor.beginRotate("veh-1") };
    const sessionOf = { add: () => editor.addSession(), move: () => editor.moveSession(), rotate: () => editor.rotateSession() };
    assert.equal(begin[tool]().ok, true, tool);
    const session = sessionOf[tool]();
    const gate = editor.rotateGate();
    assert.deepEqual(gate.reasons, [{ code: R.TOOL_NOT_SELECT }], tool);
    assert.match(text.describeRotateTools(gate).hint, /추가·이동·회전 중에는 버튼·키·각도 입력으로 돌리지 않는다/);
    const snap = editor.snapshot();
    const res = editor.requestRotate({ by: 90 });
    assert.deepEqual(res.reasons, [{ code: R.TOOL_NOT_SELECT }], tool);
    assert.equal(sessionOf[tool](), session, `${tool}: 진행 중인 도구의 세션을 바꾸지 않는다`);
    assert.deepEqual(editor.snapshot(), snap);
    assert.equal(view.moveCalls, 0);
    assert.equal(editor.selectedId(), "veh-1");
    assert.deepEqual(stub.events(), [EVENT.ROTATE_REJECTED]);
  }
});

test("화면이 방향을 바꾸지 못하면 — 그대로면 거부하고 계속, 엉뚱하게 바꾸거나 바꾼 뒤 던지거나 못 읽으면 편집을 막는다", () => {
  const C = editorMod.MOVE_VIEW_CAUSE;
  const cases = [
    ["moveSilent", false, { code: R.VIEW_ROTATE_FAILED, cause: C.NOT_MOVED }],
    ["moveBefore", false, { code: R.VIEW_ROTATE_FAILED, error: "TypeError" }],
    ["moveWrong", true, { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.MOVED_ELSEWHERE }],
    ["moveAfter", true, { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.THREW_AFTER_MOVE, error: "RangeError" }],
    ["poseThrows", true, { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: C.POSE_UNREADABLE, error: "Error" }],
  ];
  for (const [flag, blocked, reason] of cases) {
    const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
    const before = editor.snapshot(), history = editor.undoInfo();
    view.flags[flag] = true;
    const r = editor.requestRotate({ by: 90 });
    assert.equal(r.ok, false, flag);
    assert.deepEqual(r.reasons, [reason], flag);
    assert.equal(r.blocked === true, blocked, flag);
    assert.deepEqual(editor.snapshot(), before, `${flag}: 확정 기록은 그대로다`);
    assert.deepEqual(editor.undoInfo(), history, `${flag}: 이력을 만들지 않는다`);
    assert.equal(editor.gate().ok, !blocked, flag);
    const d = text.describeRotateResult(r);
    if (blocked) {
      assert.equal(d.title, "회전 확정 실패 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다", flag);
      assert.ok(stub.events().includes(EVENT.VIEW_STATE_DIVERGED), flag);
      assert.equal(editor.selectedId(), null, `${flag}: 편집을 막으면 선택도 푼다`);
    } else {
      assert.match(d.title, /^돌리지 않았다 — 원래 방향 그대로다/, flag);
      assert.equal(editor.selectedId(), "veh-1", flag);
    }
    assert.match(d.lines.join(" "), /방향/, flag);
    const rejected = stub.lines.find((line) => line.startsWith("event=rotate_rejected"));
    assert.ok(rejected, flag);
    for (const line of stub.lines) assert.doesNotMatch(line, /geometry lost|render failed|pose lost/, line);
  }
});

test("회전 요청 첫머리에서 강조가 어긋나면 선택만 풀고 돌리지 않으며, 차량 목록이 어긋나면 편집을 막는다", () => {
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
  view.forceMarked(["veh-2"]);
  const r = editor.requestRotate({ by: 90 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, [{ code: R.NOT_SELECTED }]);
  assert.equal(r.mismatchCleared, true);
  assert.equal(editor.selectedId(), null);
  assert.deepEqual(view.selectedIds(), []);
  assert.equal(view.moveCalls, 0, "보라색이 아닐 수 있는 차를 돌리지 않는다");
  assert.equal(editor.gate().ok, true, "강조만 어긋났으면 편집은 계속한다");
  assert.ok(stub.events().includes(EVENT.SELECTION_CLEARED));
  assert.ok(text.describeRotateResult(r).lines.some((line) => /선택 표시가 편집 상태와 달라/.test(line)));
  assert.equal(editor.requestRotate({ by: 90 }).mismatchCleared, undefined, "선택 복구 표시는 다음 요청으로 새지 않는다");

  const w = movableWith([[0, 10], [0, -10]]);
  w.view.ids.push("ghost");
  const b = w.editor.requestRotate({ by: 90 });
  assert.equal(b.ok, false);
  assert.equal(b.blocked, true);
  assert.deepEqual(b.reasons, [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }], "막힌 이유만 보인다(선택 없음 이유를 덧붙이지 않는다)");
  assert.deepEqual(w.editor.beginRotate("veh-1").reasons, [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }]);
  assert.doesNotMatch(text.describeRotateResult(b).lines.join(" "), /돌릴 차량이 선택되어 있지 않다/);
  assert.equal(w.editor.gate().ok, false);
  assert.equal(w.view.moveCalls, 0);
  assert.match(text.describeRotateResult(b).title, /^회전 확정 실패 — 확정 기록은 보존했지만/);
});

test("고리 회전 취소·Esc·예상 밖 오류는 회전만 끝내고 확정 배치·화면·선택을 그대로 둔다", () => {
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
  editor.beginRotate("veh-1");
  editor.previewRotate(90);
  const c = editor.cancelRotate();
  assert.deepEqual(c, { ok: true, cancelled: true, placementId: "veh-1", selected: "veh-1" });
  assert.equal(editor.isRotating(), false);
  assert.equal(editor.commitRotate(90).ignored, true, "취소 뒤의 뗌은 확정이 아니다");
  assert.equal(editor.cancelRotate().ignored, true);
  assert.equal(editor.previewRotate(90), null);
  assert.deepEqual(stub.lines, []);
  assert.equal(text.describeRotateResult(c).title, "회전을 취소했다 — 원래 방향 그대로다");

  editor.beginRotate("veh-1");
  const pointers = [press.createRotatePointer({ editor, pickHandle: () => true, pickPlane: () => ({ ok: false }) })];
  assert.deepEqual(press.pressEscape({ editor, pointers }), { rotateCancelled: true });
  assert.equal(editor.isRotating(), false);
  assert.equal(editor.selectedId(), "veh-1", "Esc 는 회전만 취소하고 선택은 그대로다");

  editor.beginRotate("veh-1");
  const a = editor.abortOnError(editorMod.EDIT_FAULT.PREVIEW_FAILED, new TypeError("https://invalid.example/?sig=secret"));
  assert.equal(a.tool, "ROTATE");
  assert.equal(a.placementId, "veh-1");
  assert.equal(editor.isRotating(), false);
  const line = stub.lines.find((l) => l.startsWith("event=unexpected_error"));
  assert.match(line, /code=PREVIEW_FAILED cause=ROTATE .*placement_id=veh-1 .*error=TypeError/);
  assert.doesNotMatch(line, /https?:|secret/);
  assert.match(text.describeRotateResult(a).title, /^미리보기를 그리지 못해 회전을 취소했다/);
  assert.equal(editor.snapshot().placements[0].heading_deg, 0);
  assert.equal(view.moveCalls, 0);
});

test("회전 고리 포인터 — 누른 곳 방위 기준으로 끈 만큼 돌리고 뗀 방향으로 확정하며, 누름 한 번·고리 밖·도구 변경은 회전이 아니다", () => {
  const { editor } = movableWith([[0, 10], [0, -10]]);
  let ring = true;
  const rp = press.createRotatePointer({ editor, pickHandle: () => ring,
    pickPlane: (e) => (e.plane ? { ok: true, point: e.plane } : { ok: false }) });
  // 움직이지 않고 떼면 회전이 아니다.
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10] })), true);
  assert.equal(rp.holding(), true);
  assert.equal(rp.up(pev(10, 10, { plane: [3, 10] })), null);
  assert.equal(editor.isRotating(), false);
  // 동(방위 90°)을 눌러 북(0°)으로 끌면 −90° → 270°, 남(180°)에서 떼면 +90° → 90°.
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10] })), true);
  assert.equal(rp.move(pev(10, 10, { plane: [3, 10] })), null, "같은 좌표의 이동은 시작이 아니다");
  const m = rp.move(pev(11, 10, { plane: [0, 13] }));
  assert.equal(m.began.ok, true);
  assert.equal(editor.isRotating(), true);
  assert.equal(rp.heading(), 270);
  assert.equal(editor.previewRotate(rp.heading()).pose.heading_deg, 270);
  assert.equal(rp.move(pev(12, 10, { plane: [0, 7] })), null);
  assert.equal(rp.heading(), 90);
  assert.equal(rp.move(pev(13, 10, { pointerId: 2, plane: [-3, 10] })), null, "다른 포인터의 이동은 무시한다");
  assert.equal(rp.heading(), 90);
  const done = rp.up(pev(12, 10, { plane: [0, 7] }));
  assert.equal(done.ok, true, JSON.stringify(done.reasons));
  assert.equal(done.record.heading_deg, 90);
  assert.equal(rp.holding(), false);
  assert.equal(rp.heading(), null);

  // 뗀 곳이 지면 평면이 아니면 방향을 정하지 못해 거부한다(다른 방향으로 바꾸지 않는다).
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [0, 13] }));
  const lost = rp.up(pev(11, 10));
  assert.deepEqual(lost.reasons, [{ code: R.NO_ANGLE }]);
  assert.equal(editor.snapshot().placements[0].heading_deg, 90);
  assert.equal(editor.isRotating(), false);
  // 차 중심을 누르면 누른 방위가 없어 방향을 정하지 못한다.
  rp.down(pev(10, 10, { plane: [0, 10] }));
  rp.move(pev(11, 10, { plane: [0, 13] }));
  assert.equal(rp.heading(), null);
  assert.deepEqual(editor.previewRotate(rp.heading()).reasons, [{ code: R.NO_ANGLE }]);
  assert.deepEqual(rp.up(pev(11, 10, { plane: [0, 13] })).reasons, [{ code: R.NO_ANGLE }]);

  // 다른 포인터로 떼거나 포인터를 잃으면 취소한다.
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [0, 13] }));
  assert.equal(rp.up(pev(11, 10, { pointerId: 2, plane: [0, 7] })).cancelled, true);
  assert.equal(editor.isRotating(), false);
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [0, 13] }));
  assert.equal(rp.cancel().cancelled, true);
  assert.equal(rp.cancel(), null);
  assert.equal(editor.snapshot().placements[0].heading_deg, 90);

  // 누르는 중에 도구·세션이 바뀌면(버튼 회전 요청 등) 그 누름은 회전이 아니다.
  rp.down(pev(10, 10, { plane: [3, 10] }));
  editor.requestRotate({ to: 400 });
  assert.deepEqual(rp.move(pev(11, 10, { plane: [0, 13] })), { dropped: true });
  assert.equal(editor.isRotating(), false);
  // 새 누름은 뗌을 놓친 회전을 취소한다.
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [0, 13] }));
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10] })), true);
  assert.equal(editor.isRotating(), false);
  rp.cancel();

  // 고리 밖·보조 버튼·선택 없음·선택 도구가 아닐 때는 기록하지 않는다.
  ring = false;
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10] })), false);
  ring = true;
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10], button: 2 })), false);
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10], isPrimary: false })), false);
  editor.beginAdd();
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10] })), false);
  editor.cancelAdd();
  editor.clearSelection();
  assert.equal(rp.down(pev(10, 10, { plane: [3, 10] })), false);
  assert.equal(rp.holding(), false);
});

test("Q·E 키는 키 자리로 90°씩 돌리고, 반복·조합 키·입력 칸 안의 키는 받지 않는다", () => {
  const key = (code, extra = {}) => ({ code, key: "x", repeat: false, ctrlKey: false, altKey: false, metaKey: false,
    target: { tagName: "BODY" }, ...extra });
  assert.deepEqual(press.rotateKey(key("KeyQ")), { by: -90 });
  assert.deepEqual(press.rotateKey(key("KeyE")), { by: 90 });
  assert.deepEqual(press.rotateKey(key("KeyQ", { key: "ㅂ" })), { by: -90 }, "한글 입력 상태에서도 같은 자리의 키");
  assert.deepEqual(press.rotateKey(key("KeyE", { shiftKey: true, key: "E" })), { by: 90 });
  for (const e of [key("KeyQ", { repeat: true }), key("KeyE", { ctrlKey: true }), key("KeyE", { altKey: true }),
    key("KeyE", { metaKey: true }), key("KeyE", { target: { tagName: "INPUT" } }), key("KeyE", { target: { tagName: "TEXTAREA" } }),
    key("KeyE", { target: { tagName: "SELECT" } }), key("KeyE", { target: { tagName: "DIV", isContentEditable: true } }),
    key("KeyW"), key("KeyR"), key("Escape")]) {
    assert.equal(press.rotateKey(e), null, JSON.stringify(e));
  }
});

test("회전 문구 — 모든 회전 코드에 화면 문구가 있고 도구 안내·미리보기·결과 줄이 쉬운 말로 나온다", () => {
  for (const code of Object.values(R)) {
    const line = text.placementReasonText({ code });
    assert.ok(line && line !== code, code);
    const tools = text.describeRotateTools({ ok: false, reasons: [{ code }] });
    assert.equal(tools.enabled, false);
    assert.ok(!tools.hint.includes(code), code);
  }
  for (const cause of Object.values(editorMod.MOVE_VIEW_CAUSE)) {
    assert.match(text.placementReasonText({ code: R.VIEW_ROTATE_FAILED, cause }), /방향을 바꾸지 못해 .*\(.*자리·방향/, cause);
  }
  const ok = { ok: true, reasons: [] };
  assert.equal(text.describeRotateTools(ok).enabled, true);
  assert.match(text.describeRotateTools(ok).hint, /고리.*Q·E.*0 이상 360 미만.*방향을 유지한다/);
  assert.equal(text.describeRotateTools(null).enabled, false);
  const rotating = text.describeTools(ok, false, ok, false, true);
  assert.match(rotating.hint, /^회전 중: /);
  assert.equal(rotating.addEnabled, false);
  assert.equal(rotating.selectPressed, false);
  assert.equal(rotating.movePressed, false);
  assert.match(text.describeTools(ok, false, ok).hint, /고리를 누른 채 끌면 돌린다/);
  assert.deepEqual(text.describePreview({ ok: true, pose: { heading_deg: 12.345 }, reasons: [] }, { rotating: true }),
    { tone: "ok", text: "회전 중(방향 12.3°) — 이 방향으로 놓을 수 있다" });
  assert.match(text.describePreview({ ok: false, pose: null, reasons: [{ code: R.NO_ANGLE }] }, { rotating: true }).text,
    /^회전 중 — 고리로 가리킨 곳에서 방향을 정하지 못했다\(지면을 가리키지 않았거나 차 중심을 가리켰다\)$/);
  assert.equal(text.headingText(90), "90°");
  assert.equal(text.headingText(12.345), "12.3°");
  const { editor } = movableWith([[0, 10]]);
  editor.beginRotate("veh-1");
  assert.match(text.describeSelection(editor.snapshot(), "veh-1", { rotating: true }), /— 회전 중\(떼기 전까지 이 확정 배치 그대로\)/);
  assert.equal(text.describeRotateResult({ ok: false, stage: "begin", reasons: [{ code: R.NOT_SELECTED }] }).title,
    "회전을 시작하지 않았다 — 원래 방향 그대로다");
  assert.match(text.describeRotateResult({ ok: false, stage: "begin", blocked: true, reasons: [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }] }).title,
    /^회전을 시작하지 않았다 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다/);
  assert.equal(text.describeRotateResult(null), null);
  assert.equal(text.describeRotateResult({ ok: false, ignored: true }), null);
});

test("회전 고리 자세는 차량 상자와 같은 중심·방향이고 차체 밖에 놓이며, 고리가 가림 물체보다 가까울 때만 누른 것이다", () => {
  const pose = { center_m: [3, -4], heading_deg: 30, dimensions_m: DIMS };
  const h = frame.handlePose(pose, 0.07);
  const box = frame.boxPose(pose);
  assert.equal(h.yaw, box.yaw, "화살표가 상자의 앞 방향을 가리킨다");
  assert.deepEqual(h.position, frame.groundToWorldXYZ([3, -4], 0.07));
  assert.equal(h.radius, Math.hypot(4, 2) / 2);
  assert.ok(frame.ROTATE_HANDLE.inner > 1, "고리 안쪽이 차체 꼭짓점 밖이라 차체 누름(이동)과 겹치지 않는다");
  assert.ok(frame.ROTATE_HANDLE.outer > frame.ROTATE_HANDLE.inner);
  for (const bad of [{ ...pose, heading_deg: NaN }, { ...pose, center_m: [Infinity, 0] }, { ...pose, dimensions_m: { length: 0, width: 0, height: 1 } }]) {
    assert.throws(() => frame.handlePose(bad, 0.07), RangeError);
  }
  assert.equal(frame.decideHandlePick(5, null), true);
  assert.equal(frame.decideHandlePick(5, { role: "vehicle", distance: 6 }), true);
  assert.equal(frame.decideHandlePick(5, { role: "building", distance: 5 }), false, "같은 거리면 가림 물체");
  assert.equal(frame.decideHandlePick(5, { role: "vehicle", distance: 4 }), false, "차체가 앞이면 이동 누름");
  assert.equal(frame.decideHandlePick(null, null), false);
});

test("실제 앱 연결 — 회전 버튼·Q·E·각도 입력·고리 끌기가 같은 확정 경로로 돌리고 회전 고리를 확정 자세에 맞춘다", async () => {
  const screen = await connectedEditingScreen();
  const heading = () => screen.editor.snapshot().placements[0].heading_deg;
  const key = (code, extra = {}) => ({ key: code === "Escape" ? "Escape" : "x", code, repeat: false, preventDefault() {}, ...extra });
  screen.add([0, 10]);
  assert.equal(screen.$("rotate-left").disabled, true, "선택 전에는 회전 버튼을 끈다");
  assert.equal(screen.handle(), null, "선택 전에는 고리가 없다");
  const rejectedBefore = screen.stub.events().filter((e) => e === EVENT.ROTATE_REJECTED).length;
  screen.window.fire("keydown", key("KeyE"));
  assert.equal(screen.stub.events().filter((e) => e === EVENT.ROTATE_REJECTED).length, rejectedBefore,
    "회전할 수 없으면 키를 요청으로 보내지 않는다");

  screen.aim({ vehicle: "veh-1" });
  screen.click();
  assert.equal(screen.editor.selectedId(), "veh-1");
  assert.equal(screen.handle().heading_deg, 0, "선택하면 확정 자세에 고리를 보인다");
  for (const id of ["rotate-left", "rotate-right", "rotate-angle", "rotate-apply"]) assert.equal(screen.$(id).disabled, false, id);
  assert.match(screen.$("rotate-hint").textContent, /^회전: /);

  screen.$("rotate-right").fire("click");
  assert.equal(heading(), 90);
  assert.equal(screen.handle().heading_deg, 90, "고리가 새 확정 방향을 가리킨다");
  assert.match(screen.$("select-result-title").textContent, /^veh-1 회전 확정\(방향 90°\)/);
  screen.$("rotate-left").fire("click");
  assert.equal(heading(), 0);
  screen.window.fire("keydown", key("KeyE"));
  assert.equal(heading(), 90);
  screen.window.fire("keydown", key("KeyQ", { repeat: true }));
  assert.equal(heading(), 90, "누르고 있어 반복되는 키는 받지 않는다");
  screen.window.fire("keydown", key("KeyQ"));
  assert.equal(heading(), 0);

  let prevented = false;
  screen.$("rotate-angle").value = " 45 ";
  screen.$("rotate-form").fire("submit", { preventDefault() { prevented = true; } });
  assert.equal(prevented, true, "적용은 페이지를 새로 열지 않는다");
  assert.equal(heading(), 45);
  assert.match(screen.$("selection-line").textContent, /방향 45°\(직접 돌림\)/);
  screen.$("rotate-angle").value = "360";
  screen.$("rotate-form").fire("submit", { preventDefault() {} });
  assert.equal(heading(), 45);
  assert.match(screen.$("select-result-title").textContent, /^돌리지 않았다 — 원래 방향 그대로다/);
  assert.match(screen.$("select-result-lines").children.map((node) => node.textContent).join(" "), /0 이상 360 미만/);

  // 고리 끌기: 동(90°)을 눌러 남(180°)에서 떼면 +90° → 135°. 고리 누름은 빈 곳 누름이 아니라 선택을 풀지 않는다.
  screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.aim({ plane: [0, 13] });
  screen.canvas.fire("pointermove", pev(101, 100));
  assert.equal(screen.editor.isRotating(), true);
  assert.equal(screen.$("rotate-left").disabled, true, "고리 회전 중에는 버튼을 끈다");
  assert.match(screen.$("tools-hint").textContent, /^회전 중: /);
  screen.aim({ plane: [0, 7] });
  screen.canvas.fire("pointerup", pev(101, 100));
  assert.equal(screen.editor.isRotating(), false);
  assert.equal(heading(), 135);
  assert.equal(screen.editor.selectedId(), "veh-1");
  assert.equal(screen.handle().heading_deg, 135);
  assert.equal(screen.$("rotate-left").disabled, false);
  screen.click();
  assert.equal(screen.editor.selectedId(), "veh-1", "고리를 눌렀다 떼도 선택을 풀지 않는다");

  // 고리를 끄는 중 Esc 는 회전만 취소한다. 선택이 없으면 고리를 숨긴다.
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.canvas.fire("pointermove", pev(101, 100));
  assert.equal(screen.editor.isRotating(), true);
  screen.window.fire("keydown", key("Escape"));
  assert.equal(screen.editor.isRotating(), false);
  assert.equal(screen.editor.selectedId(), "veh-1");
  assert.equal(heading(), 135);
  screen.canvas.fire("pointerup", pev(101, 100));
  screen.window.fire("keydown", key("Escape"));
  assert.equal(screen.editor.selectedId(), null);
  assert.equal(screen.handle(), null, "선택을 풀면 고리를 숨긴다");
  assert.equal(screen.$("rotate-left").disabled, true);
});

test("고리 회전 시작도 강조를 먼저 대조해 어긋나면 선택만 풀고 시작하지 않으며, 고리 확정의 각도 오류를 구분한다", () => {
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]]);
  view.forceMarked(["veh-2"]);
  const b = editor.beginRotate("veh-1");
  assert.equal(b.ok, false);
  assert.deepEqual(b.reasons, [{ code: R.NOT_SELECTED }]);
  assert.equal(b.mismatchCleared, true);
  assert.equal(editor.isRotating(), false, "보라색이 아닐 수 있는 차의 회전을 시작하지 않는다");
  assert.equal(editor.selectedId(), null);
  assert.ok(stub.events().includes(EVENT.SELECTION_CLEARED));

  const w = movableWith([[0, 10], [0, -10]]);
  for (const [heading, code] of [[null, R.NO_ANGLE], [400, R.INVALID_ANGLE], [NaN, R.INVALID_ANGLE], [-1, R.INVALID_ANGLE], [undefined, R.INVALID_ANGLE]]) {
    assert.equal(w.editor.beginRotate("veh-1").ok, true);
    const r = w.editor.commitRotate(heading);
    assert.deepEqual(r.reasons, [{ code }], String(heading));
    assert.equal(w.editor.isRotating(), false, "결과와 관계없이 고리 회전은 끝난다");
  }
  assert.equal(w.editor.snapshot().placements[0].heading_deg, 0);
  assert.equal(w.view.moveCalls, 0);
});

test("90° 단계는 구역 기본 방향이 아주 커도 지금 보이는 방향에서 정확히 90° 돌린다", () => {
  const scene = clone(BASE);
  scene.edit_areas[0].vehicle_heading.deg = 1e17;  // 0 이상 360 미만으로 옮기면 280°
  const { editor } = movableWith([[0, 10]], scene);
  assert.equal(editor.beginRotate("veh-1").heading_deg, 280);
  editor.cancelRotate();
  assert.equal(editor.requestRotate({ by: 90 }).record.heading_deg, 10);
  assert.equal(editor.requestRotate({ by: -90 }).record.heading_deg, 280);
});

test("방향 표시는 360.0° 대신 같은 방향인 0.0° 로 적고, 사용자가 돌린 방향은 합의 정책 배치라도 실제값이라 하지 않는다", () => {
  assert.equal(text.headingText(359.97), "0.0°");
  assert.equal(text.headingText(359.94), "359.9°");
  assert.equal(text.headingText(0.04), "0.0°");
  const record = { placement_id: "veh-1", area_id: "edit-1", center_m: [0, 10], heading_deg: 90, size_basis: "BODY",
    basis: PLACEMENT_BASIS.AGREED_POLICY, heading_basis: USER_SET };
  const title = text.describeRotateResult({ ok: true, changed: true, record, checks: null, reasons: [] }).title;
  assert.match(title, /방향은 사용자가 돌린 값/);
  assert.doesNotMatch(title, /방향은 실제값/);
  assert.match(text.describeSelection({ placements: [record] }, "veh-1"), /방향은 사용자가 돌린 값/);
  const areaRecord = { ...record, heading_basis: AREA_DEFAULT };
  assert.match(text.describeSelection({ placements: [areaRecord] }, "veh-1"), /차량 치수·편집 구역·방향은 실제값/);
});

test("고리 회전 중에는 삭제·되돌리기를 거부하고 회전 도구·세션·선택·확정 배치를 그대로 둔다", () => {
  const { editor, view, stub } = movableWith([[0, 10], [0, -10]], BASE, deleteView);
  assert.equal(editor.beginRotate("veh-1").ok, true);
  const session = editor.rotateSession(), snap = editor.snapshot(), history = editor.undoInfo();
  assert.deepEqual(editor.requestDelete().reasons, [{ code: editorMod.DELETE_ERROR.TOOL_NOT_SELECT }]);
  assert.ok(editor.requestUndo().reasons.some((x) => x.code === "UNDO_TOOL_NOT_SELECT"));
  assert.equal(editor.requestSelect(veh("veh-2")).ignored, true);
  assert.equal(editor.clearSelection().ignored, true);
  assert.equal(editor.isRotating(), true);
  assert.equal(editor.rotateSession(), session);
  assert.equal(editor.selectedId(), "veh-1");
  assert.deepEqual(editor.snapshot(), snap);
  assert.deepEqual(editor.undoInfo(), history);
  assert.equal(view.removeCalls, 0, "화면 삭제 함수를 부르지 않는다");
  assert.equal(text.describeDeleteTools(editor.deleteGate()).enabled, false);
  assert.match(text.describeDeleteTools(editor.deleteGate()).hint, /추가·이동·회전 중에는 삭제하지 않는다/);
  assert.ok(stub.events().includes(EVENT.DELETE_REJECTED));
  assert.equal(editor.commitRotate(90).ok, true, "거부 뒤에도 진행 중인 고리 회전은 그대로 확정할 수 있다");
});

test("오류 뒤 정리는 앱의 redraw(회전 고리 맞춤 포함)로 다시 그리고, 편집기 정리 뒤 고리를 한 번 더 맞춘다", () => {
  for (const withRing of [true, false]) {
    const { editor } = movableWith([[0, 10]]);
    const calls = [];
    const ui = { syncControls() {}, clearPreviewLine() {}, renderTools() {}, renderPlacementList() {}, renderResult() {} };
    if (withRing) {
      ui.redraw = () => calls.push(`redraw:${editor.isRotating()}`);
      ui.syncHandle = () => calls.push(`sync:${editor.isRotating()}`);
    }
    editor.beginRotate("veh-1");
    const res = recover.recoverFromFault({ editor, view: { hidePreview() {}, render: () => calls.push("render") }, ui,
      code: editorMod.EDIT_FAULT.PREVIEW_FAILED, error: new TypeError("x") });
    assert.deepEqual(calls, withRing ? ["redraw:false", "sync:false"] : ["render"], "회전을 끝낸 뒤 다시 그리고 고리를 맞춘다");
    assert.equal(res.tool, "ROTATE");
    assert.equal(editor.isRotating(), false);
    assert.equal(editor.gate().ok, true);
  }
  // 고리 맞춤이 던져도 나머지 안내 갱신은 계속한다.
  const { editor } = movableWith([[0, 10]]);
  const steps = [];
  recover.recoverFromFault({ editor, view: { hidePreview() {}, render() {} }, code: editorMod.EDIT_FAULT.HANDLER_FAILED, error: new Error("x"),
    ui: { syncHandle() { throw new TypeError("ring lost"); }, syncControls: () => steps.push("controls"), clearPreviewLine() {},
      renderTools: () => steps.push("tools"), renderPlacementList() {}, renderResult: () => steps.push("result") } });
  assert.deepEqual(steps, ["controls", "tools", "result"]);
});

test("실제 앱 연결 — 회전 고리는 회전할 수 있을 때만 보이고, 추가 시작·편집 차단·복구 실패 뒤에는 남지 않는다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  assert.equal(screen.handle().heading_deg, 0);
  screen.$("tool-add").fire("click");
  assert.equal(screen.editor.isAdding(), true);
  assert.equal(screen.editor.selectedId(), "veh-1", "추가 중에도 선택은 그대로다");
  assert.equal(screen.handle(), null, "추가 중에는 회전할 수 없어 고리를 숨긴다");
  screen.$("tool-select").fire("click");
  assert.equal(screen.handle().heading_deg, 0, "추가를 취소하면 고리가 돌아온다");

  // 추가 시작 때 차량 목록 어긋남을 찾아 편집을 막으면 선택과 고리를 함께 푼다.
  screen.view.ids.push("ghost");
  screen.$("tool-add").fire("click");
  assert.equal(screen.editor.gate().ok, false);
  assert.equal(screen.editor.selectedId(), null);
  assert.equal(screen.handle(), null);

  // 복구 그리기까지 계속 실패해 편집이 막혀도 고리를 남기지 않는다. 한 번만 실패하면 고리는 확정 자세 그대로다.
  for (const failures of [0, Infinity]) {
    const s = await connectedEditingScreen();
    s.add([0, 10]);
    s.aim({ vehicle: "veh-1" });
    s.click();
    s.notifyRenderFailure(new TypeError("context lost"), failures);
    assert.equal(s.editor.gate().ok, failures === 0);
    if (failures === 0) assert.equal(s.handle().heading_deg, 0);
    else assert.equal(s.handle(), null, "편집이 막히면 고리를 숨긴다");
  }
});

test("실제 앱 연결 — 고리를 끄는 중 포인터를 잃거나 뗌을 놓친 뒤 새로 누르면 회전을 취소하고 확정 방향을 둔다", async () => {
  const screen = await connectedEditingScreen();
  const heading = () => screen.editor.snapshot().placements[0].heading_deg;
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  for (const lose of ["pointercancel", "lostpointercapture", "pointerdown"]) {
    screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
    screen.canvas.fire("pointerdown", pev(100, 100));
    screen.aim({ plane: [0, 13] });
    screen.canvas.fire("pointermove", pev(101, 100));
    assert.equal(screen.editor.isRotating(), true, lose);
    screen.canvas.fire(lose, pev(100, 100));
    assert.equal(screen.editor.isRotating(), false, lose);
    assert.equal(heading(), 0, lose);
    assert.equal(screen.$("select-result-title").textContent, "회전을 취소했다 — 원래 방향 그대로다", lose);
    assert.equal(screen.handle().heading_deg, 0, `${lose}: 고리는 확정 방향으로 돌아간다`);
    screen.canvas.fire("pointerup", pev(100, 100));
    assert.equal(heading(), 0, `${lose}: 그 뒤의 뗌은 확정이 아니다`);
  }
});

test("실제 앱 연결 — 회전 고리 함수가 없는 화면은 고리만 끄고 버튼·키·각도 입력 회전과 다른 편집은 계속한다", async () => {
  const screen = await connectedEditingScreen({ ringView: false });
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1", ring: true, plane: [3, 10] });
  screen.click();
  assert.equal(screen.editor.selectedId(), "veh-1");
  assert.equal(screen.$("rotate-right").disabled, false);
  screen.$("rotate-right").fire("click");
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 90);
  screen.window.fire("keydown", { key: "x", code: "KeyE", repeat: false, preventDefault() {} });
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 180);
  screen.click();  // 선택한 차가 있을 때의 캔버스 누름도 고리 판정 함수를 부르지 않는다
  assert.equal(screen.editor.selectedId(), "veh-1");
  assert.ok(!screen.stub.events().includes(EVENT.UNEXPECTED_ERROR), "고리 함수가 없어도 오류로 편집을 막지 않는다");
  assert.equal(screen.editor.gate().ok, true);
  screen.add([0, -10]);
  assert.deepEqual(screen.editor.snapshot().placements.map((x) => x.placement_id), ["veh-1", "veh-2"], "다른 편집도 계속한다");
});

/**
 * 실제 view/interim-view.js 를 WebGL 없이 실행하는 최소 대역(회전 고리 함수 검사용). 진욱 님 화면 검사
 * (scene3d/cctv/view-extension.test.mjs)와 같이 import 줄을 걷어 내고 vm 으로 실행한다. show() 는 부르지 않는다.
 */
function interimHarness({ fail = {} } = {}) {
  // fail.shapeGeometry: ShapeGeometry 생성이 던진다. fail.basicMaterialAt: n 번째 MeshBasicMaterial 생성이 던진다.
  // fail.attachHandle: 고리 묶음을 붙인 뒤 add 가 던진다. fail.disposeRing: 고리 도형(RingGeometry) 해제가 던진다.
  const made = { groups: [], meshes: [], geometries: [], materials: [], shapes: [], disposed: [] };
  let basicMaterials = 0;
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.set(x, y, z); }
    set(x, y, z) { Object.assign(this, { x, y, z }); return this; }
    copy(o) { return this.set(o.x, o.y, o.z); }
    distanceTo(o) { return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z); }
  }
  class Object3D {
    constructor() {
      this.children = []; this.visible = true; this.userData = {}; this.rotation = {}; this.position = new Vector3();
      this.scale = new Vector3(1, 1, 1);
    }
    add(...objects) {
      for (const o of objects) o.parent = this;
      this.children.push(...objects);
      if (fail.attachHandle && objects.some((o) => o.children?.some((c) => c.userData.role === "rotate_handle"))) {
        throw new TypeError("attach failed");
      }
    }
    remove(...objects) { this.children = this.children.filter((c) => !objects.includes(c)); }
    traverse(fn) { fn(this); for (const c of this.children) c.traverse(fn); }
    clear() { this.children = []; }
  }
  class Group extends Object3D { constructor() { super(); made.groups.push(this); } }
  class Mesh extends Object3D {
    constructor(geometry, material) { super(); Object.assign(this, { geometry, material, isMesh: true }); made.meshes.push(this); }
  }
  class Geometry {
    constructor(...args) { this.args = args; made.geometries.push(this); }
    rotateX() { return this; }
    translate() { return this; }
    dispose() { made.disposed.push(this); }
  }
  class Material {
    constructor(opts = {}) { Object.assign(this, opts); this.color = { hex: opts.color, setHex(h) { this.hex = h; } }; made.materials.push(this); }
    dispose() { made.disposed.push(this); }
  }
  class Shape {
    constructor() { this.points = []; made.shapes.push(this); }
    moveTo(x, y) { this.points.push([x, y]); }
    lineTo(x, y) { this.points.push([x, y]); }
    closePath() {}
  }
  const rc = { hits: [], plane: null };
  class Raycaster {
    constructor() {
      this.ray = { origin: new Vector3(0, 20, 0), intersectPlane: (plane, target) => (rc.plane ? target.set(...rc.plane) : null) };
    }
    setFromCamera() {}
    intersectObjects(objects) { return rc.hits.filter((h) => objects.includes(h.object)); }
  }
  const THREE = {
    WebGLRenderer: class {
      constructor() {
        this.domElement = { remove() {}, getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 }) };
      }
      setPixelRatio() {}
      setSize() {}
      render() {}
      dispose() {}
    },
    Scene: class extends Object3D {},
    Color: class { constructor(h) { this.hex = h; } set(h) { this.hex = h; } },
    HemisphereLight: class extends Object3D {},
    DirectionalLight: class extends Object3D {},
    PerspectiveCamera: class extends Object3D { updateProjectionMatrix() {} },
    Group, Mesh, Raycaster, Vector3, Shape,
    Vector2: class { constructor(x, y) { Object.assign(this, { x, y }); } },
    Plane: class {},
    BoxGeometry: Geometry,
    RingGeometry: class extends Geometry {
      dispose() {
        made.disposed.push(this);
        if (fail.disposeRing) throw new RangeError("dispose failed");
      }
    },
    ShapeGeometry: class extends Geometry {
      constructor(...args) {
        if (fail.shapeGeometry) throw new TypeError("shape failed");
        super(...args);
      }
    },
    MeshStandardMaterial: Material,
    MeshBasicMaterial: class extends Material {
      constructor(opts) {
        basicMaterials += 1;
        if (basicMaterials === fail.basicMaterialAt) throw new TypeError("material failed");
        super(opts);
      }
    },
    DoubleSide: "DOUBLE_SIDE",
  };
  const source = readFileSync(new URL("../scene3d/view/interim-view.js", import.meta.url), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/^export function /gm, "function ");
  const createInterimView = runInNewContext(`${source}\ncreateInterimView;`, {
    THREE, window: { devicePixelRatio: 1 },
    OrbitControls: class { constructor() { this.target = new Vector3(); } addEventListener() {} removeEventListener() {} update() {} dispose() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    ...editorMod, ...frame, showHandle, createGisObjects() { throw new Error("쓰지 않는다"); },
  });
  const view = createInterimView({ clientWidth: 640, clientHeight: 480, appendChild() {} });
  // 화면(handles 묶음)에 붙은 고리만 찾는다. 만들다 실패한 묶음은 붙지 않는다.
  const handleGroup = () => made.groups.find((g) => g.parent && g.children.some((c) => c.userData.role === "rotate_handle")) ?? null;
  return { view, rc, made, handleGroup };
}

test("실제 화면 함수 — 회전 고리는 차 자세 둘레에 앞 방향 화살표로 보이고, 숨기거나 가려지면 누를 수 없으며 차량 목록·판정에 들어가지 않는다", () => {
  const { view, rc, made, handleGroup } = interimHarness();
  const pose = { center_m: [3, -4], heading_deg: 30, dimensions_m: DIMS };
  assert.equal(view.pickRotateHandle(100, 100), false, "고리를 보이기 전에는 누를 수 없다");
  view.addVehicle({ placement_id: "veh-1", center_m: [3, -4], heading_deg: 30, dimensions_m: DIMS });
  view.showRotateHandle(pose);
  const g = handleGroup();
  assert.ok(g, "고리 묶음을 만든다");
  const { inner, outer, arrow } = frame.ROTATE_HANDLE;
  assert.equal(g.visible, true);
  assert.equal(g.rotation.y, frame.boxPose(pose).yaw, "화살표(앞 +x)가 상자와 같은 방향을 가리킨다");
  assert.deepEqual([g.scale.x, g.scale.y, g.scale.z], [Math.hypot(4, 2) / 2, 1, Math.hypot(4, 2) / 2]);
  assert.deepEqual([g.position.x, g.position.y, g.position.z], frame.groundToWorldXYZ([3, -4], 0.07));
  const ring = g.children.find((m) => m.geometry.args.length === 3);
  const tip = g.children.find((m) => m !== ring);
  assert.deepEqual(ring.geometry.args, [inner, outer, 64]);
  assert.deepEqual(made.shapes.at(-1).points[0], [outer + arrow, 0], "화살표 끝은 고리 밖 +x 쪽이다");
  for (const m of [ring, tip]) {
    assert.equal(m.material.side, "DOUBLE_SIDE");
    assert.equal(m.material.color.hex, 0x7c3aed, "선택 강조와 같은 보라색");
  }
  assert.deepEqual(view.vehicleIds(), ["veh-1"], "고리는 차량 목록 대조에 들어가지 않는다");

  // 광선이 고리에 맞으면 누른 것이다. 앞을 가린 차체가 더 가까우면 차체 누름(이동)이다.
  const car = made.meshes.find((m) => m.userData.placementId === "veh-1");
  rc.plane = [5, 0, -7];
  rc.hits = [{ object: ring, distance: 5 }];
  assert.equal(view.pickRotateHandle(100, 100), true);
  assert.deepEqual(view.pickVehicle(100, 100), { ok: false, cause: editorMod.VEHICLE_PICK_CAUSE.GROUND_HIT }, "고리는 가림 물체가 아니다");
  rc.hits = [{ object: car, distance: 4 }, { object: ring, distance: 5 }];
  assert.equal(view.pickRotateHandle(100, 100), false, "차체가 앞이면 고리를 누른 것이 아니다");
  rc.hits = [{ object: ring, distance: 5 }];
  assert.equal(view.pickRotateHandle(700, 100), false, "캔버스 밖 좌표는 누름이 아니다");
  view.hideRotateHandle();
  assert.equal(g.visible, false);
  assert.equal(view.pickRotateHandle(100, 100), false, "숨긴 고리는 광선에 맞아도 누를 수 없다");

  // 계산할 수 없는 자세는 고리를 바꾸기 전에 던진다.
  view.showRotateHandle(pose);
  assert.throws(() => view.showRotateHandle({ ...pose, heading_deg: NaN }), RangeError);
  assert.equal(g.rotation.y, frame.boxPose(pose).yaw);
  assert.equal(g.visible, true);
  assert.equal(made.groups.filter((x) => x.children.some((c) => c.userData.role === "rotate_handle")).length, 1, "고리는 한 벌만 만든다");

  // 지면 평면 점은 가림·캔버스 밖을 따지지 않는다(방향 계산용). 평면과 만나지 않으면 없다.
  rc.hits = [{ object: car, distance: 1 }];
  // vm 안에서 만든 객체라 복사해 비교한다.
  assert.deepEqual(structuredClone(view.pickGroundPlane(700, 100)), { ok: true, point: [5, 7] });
  rc.plane = null;
  assert.deepEqual(structuredClone(view.pickGroundPlane(100, 100)), { ok: false });

  view.dispose();
  for (const m of [ring, tip]) {
    assert.ok(made.disposed.includes(m.geometry) && made.disposed.includes(m.material), "정리 때 고리 자원도 해제한다");
  }
});

test("범위 안의 각도는 그대로 기록하고(45.3 은 45.3), 음수 0·360 넘김만 0 이상 360 미만으로 옮긴다", async () => {
  const { normalizeDeg } = await import("../scene3d/core/geometry.js");
  for (const d of [0, 45.3, 0.1, 89.99999999999999, 359.9999999999999]) assert.equal(normalizeDeg(d), d, String(d));
  assert.ok(Object.is(normalizeDeg(-0), 0));
  assert.equal(normalizeDeg(360), 0);
  assert.equal(normalizeDeg(-90), 270);
  assert.equal(normalizeDeg(-1e-20), 0, "360 으로 반올림되는 음수는 같은 방향인 0");
  assert.equal(normalizeDeg(725.5), 5.5);
  assert.ok(Number.isNaN(normalizeDeg(NaN)) && Number.isNaN(normalizeDeg(Infinity)));
  const { editor } = movableWith([[0, 10]]);
  assert.equal(editor.requestRotate(press.readAngleInput("45.3")).record.heading_deg, 45.3);
  assert.equal(editor.requestRotate({ by: 0.1 }).record.heading_deg, 45.4);
  assert.equal(text.headingText(-0.01), "0.0°", "음수 0 흔적도 0.0°");
  assert.equal(text.headingText(-0.05), "-0.1°");
});

test("0° 로 돌린 차도 기본 방향이 다른 구역으로 옮기면 0° 를 유지한다", () => {
  const { editor } = movableWith([[0, 10], [0, -10]], sceneWithEastArea());
  assert.equal(editor.requestRotate({ by: 90 }).ok, true);
  assert.equal(editor.requestRotate({ to: 0 }).record.heading_deg, 0);
  assert.equal(editor.snapshot().placements[0].heading_basis, USER_SET);
  editor.beginMove("veh-1");
  assert.equal(editor.previewMove(at([30, 0])).pose.heading_deg, 0);
  const kept = editor.commitMove(at([30, 0]));
  assert.equal(kept.record.area_id, "edit-9");
  assert.equal(kept.record.heading_deg, 0, "0 이 '방향 없음'으로 읽혀 구역 방향(90°)으로 바뀌지 않는다");
  assert.equal(kept.record.heading_basis, USER_SET);
});

test("실제 앱 연결 — 고리를 끄는 동안 미리보기·고리 화살표·판정 줄이 미리보기 방향을 따르고 시점 회전은 꺼진다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  assert.equal(screen.controls(), true);
  screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  assert.equal(screen.controls(), false, "고리를 누르면 시점 회전을 끈다");
  screen.aim({ plane: [0, 13] });
  screen.canvas.fire("pointermove", pev(101, 100));
  screen.flush();
  assert.equal(screen.handle().heading_deg, 270, "끄는 중 고리 화살표는 미리보기 방향을 가리킨다");
  assert.deepEqual(screen.preview(), { center_m: [0, 10], heading_deg: 270, dimensions_m: DIMS, ok: true });
  assert.equal(screen.$("preview-line").hidden, false);
  assert.equal(screen.$("preview-line").textContent, "회전 중(방향 270°) — 이 방향으로 놓을 수 있다");
  assert.equal(screen.controls(), false);
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 0, "끄는 동안 확정 배치는 그대로다");
  // 방향을 정할 수 없는 곳(지면 평면 밖)을 가리키면 확정 자세로 고리를 두고 이유만 보인다.
  screen.aim({ plane: null });
  screen.canvas.fire("pointermove", pev(102, 100));
  screen.flush();
  assert.equal(screen.preview(), null);
  assert.equal(screen.handle().heading_deg, 0);
  assert.match(screen.$("preview-line").textContent, /^회전 중 — 고리로 가리킨 곳에서 방향을 정하지 못했다/);
  screen.aim({ plane: [0, 7] });
  screen.canvas.fire("pointerup", pev(102, 100));
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 90);
  assert.equal(screen.controls(), true, "떼면 시점 회전을 다시 켠다");
  assert.equal(screen.preview(), null);
  assert.equal(screen.$("preview-line").hidden, true);
  assert.equal(screen.handle().heading_deg, 90);
});

test("실제 앱 연결 — 고리와 선택한 차가 한 광선에 함께 맞으면 이동이 아니라 회전 누름이다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  screen.aim({ vehicle: "veh-1", ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.aim({ plane: [0, 7] });
  screen.canvas.fire("pointermove", pev(101, 100));
  assert.equal(screen.editor.isRotating(), true);
  assert.equal(screen.editor.isMoving(), false);
  screen.canvas.fire("pointerup", pev(101, 100));
  const r = screen.editor.snapshot().placements[0];
  assert.deepEqual([r.center_m, r.heading_deg], [[0, 10], 90], "자리는 그대로이고 방향만 바뀐다");
});

test("실제 앱 연결 — 버튼 회전 확정 직후 그리기가 실패하면 미리보기 오류가 아니라 확정 목록을 확인하라고 안내한다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  screen.stub.lines.splice(0);
  screen.failRenders(1);
  screen.$("rotate-right").fire("click");
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 90, "확정은 이미 끝났다");
  const fault = screen.stub.lines.find((l) => l.startsWith("event=unexpected_error"));
  assert.match(fault, /code=EDIT_HANDLER_FAILED/);
  assert.doesNotMatch(fault, /PREVIEW_FAILED/);
  assert.match(screen.$("select-result-title").textContent, /확정 배치 목록을 확인한다/);
  assert.equal(screen.editor.gate().ok, true, "한 번의 실패는 복구 그리기로 회복한다");
});

test("실제 앱 연결 — 고리 회전이 화면 오류로 끝나면 그 뒤 포인터 이동마다 같은 오류를 되풀이하지 않는다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.aim({ plane: [0, 13] });
  screen.canvas.fire("pointermove", pev(101, 100));
  assert.equal(screen.editor.isRotating(), true);
  let calls = 0;
  screen.view.pickGroundPlane = () => { calls += 1; throw new TypeError("ray lost"); };
  screen.stub.lines.splice(0);
  for (let i = 0; i < 5; i++) screen.canvas.fire("pointermove", pev(102 + i, 100));
  assert.equal(calls, 1, "오류 정리 뒤에는 지면 평면을 다시 읽지 않는다");
  assert.equal(screen.stub.events().filter((e) => e === EVENT.UNEXPECTED_ERROR).length, 1);
  assert.equal(screen.editor.isRotating(), false);
  screen.canvas.fire("pointerup", pev(106, 100));
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 0);
  assert.equal(screen.editor.undoInfo().next.kind, "ADD", "이력을 만들지 않는다");
});

test("실제 앱 연결 — 두 번째 손가락의 취소·해제는 진행 중인 고리 회전을 버리지 않는다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.aim({ plane: [0, 13] });
  screen.canvas.fire("pointermove", pev(101, 100));
  for (const type of ["pointercancel", "lostpointercapture"]) {
    screen.canvas.fire(type, pev(200, 200, { pointerId: 2, isPrimary: false }));
    assert.equal(screen.editor.isRotating(), true, type);
  }
  assert.equal(screen.controls(), false, "시점 회전도 계속 꺼 둔다");
  screen.aim({ plane: [0, 7] });
  screen.canvas.fire("pointerup", pev(101, 100));
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 90);
});

test("실제 앱 연결 — 각도 입력 칸 안의 Esc 는 입력만 그만두고 선택을 풀지 않는다", async () => {
  const screen = await connectedEditingScreen();
  screen.add([0, 10]);
  screen.aim({ vehicle: "veh-1" });
  screen.click();
  let blurred = false;
  screen.window.fire("keydown", { key: "Escape", code: "Escape", preventDefault() {}, target: { tagName: "INPUT", blur() { blurred = true; } } });
  assert.equal(blurred, true);
  assert.equal(screen.editor.selectedId(), "veh-1");
  assert.equal(screen.$("rotate-angle").disabled, false);
  // 누르고 아직 움직이지 않은 고리 누름은 입력 칸 안의 Esc 로도 버린다(그 뒤 끌어도 돌리지 않는다).
  screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.window.fire("keydown", { key: "Escape", code: "Escape", preventDefault() {}, target: { tagName: "INPUT", blur() {} } });
  screen.aim({ plane: [0, 7] });
  screen.canvas.fire("pointermove", pev(101, 100));
  screen.canvas.fire("pointerup", pev(101, 100));
  assert.equal(screen.editor.isRotating(), false);
  assert.equal(screen.editor.snapshot().placements[0].heading_deg, 0, "버린 누름은 회전으로 이어지지 않는다");
  assert.equal(screen.editor.selectedId(), "veh-1");
  // 입력 칸 밖의 Esc 는 전처럼 선택을 푼다.
  screen.aim({ vehicle: "veh-1", ring: false, plane: null });
  screen.window.fire("keydown", { key: "Escape", code: "Escape", preventDefault() {} });
  assert.equal(screen.editor.selectedId(), null);
  // 고리 회전 중이면 입력 칸 안의 Esc 도 회전을 취소한다.
  screen.click();
  screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
  screen.canvas.fire("pointerdown", pev(100, 100));
  screen.aim({ plane: [0, 13] });
  screen.canvas.fire("pointermove", pev(101, 100));
  screen.window.fire("keydown", { key: "Escape", code: "Escape", preventDefault() {}, target: { tagName: "INPUT", blur() {} } });
  assert.equal(screen.editor.isRotating(), false);
  assert.equal(screen.editor.selectedId(), "veh-1");
});

test("실제 앱 연결 — 고리 회전·끌어 이동 확정 직후 그리기가 실패하면 미리보기 오류가 아니라 확정 목록을 확인하라고 안내한다", async () => {
  for (const kind of ["rotate", "move"]) {
    const screen = await connectedEditingScreen();
    screen.add([0, 10]);
    screen.aim({ vehicle: "veh-1" });
    screen.click();
    if (kind === "rotate") screen.aim({ vehicle: null, ring: true, plane: [3, 10] });
    else screen.aim({ vehicle: "veh-1", ring: false, ground: [0, 20] });
    screen.canvas.fire("pointerdown", pev(100, 100));
    if (kind === "rotate") screen.aim({ plane: [0, 7] });
    screen.canvas.fire("pointermove", pev(101, 100));
    screen.flush();  // 끄는 중 미리보기를 한 번 그린다(미리보기가 실제로 있던 상태)
    screen.stub.lines.splice(0);
    screen.failRenders(1);
    screen.canvas.fire("pointerup", pev(101, 100));
    const r = screen.editor.snapshot().placements[0];
    if (kind === "rotate") assert.equal(r.heading_deg, 90, "회전은 이미 확정됐다");
    else assert.deepEqual(r.center_m, [0, 20], "이동은 이미 확정됐다");
    const fault = screen.stub.lines.find((l) => l.startsWith("event=unexpected_error"));
    assert.match(fault, /code=EDIT_HANDLER_FAILED/, kind);
    assert.doesNotMatch(fault, /PREVIEW_FAILED/, kind);
    const title = screen.$("select-result-title").textContent;
    assert.match(title, /확정 배치 목록을 확인한다/, kind);
    assert.doesNotMatch(title, /미리보기/, kind);
    assert.equal(screen.editor.gate().ok, true, `${kind}: 한 번의 실패는 복구 그리기로 회복한다`);
    assert.equal(screen.preview(), null, `${kind}: 미리보기는 지웠다`);
  }
});

test("아주 큰 상대 회전값도 지금 방향에서 정확히 더한다", () => {
  const { editor } = movableWith([[0, 10]]);
  assert.equal(editor.requestRotate({ to: 45 }).record.heading_deg, 45);
  assert.equal(2 ** 60 % 360, 136);
  assert.equal(editor.requestRotate({ by: 2 ** 60 }).record.heading_deg, 181, "45 + (2^60 을 360 으로 나눈 나머지 136)");
  assert.equal(editor.requestRotate({ by: -(2 ** 60) }).record.heading_deg, 45);
  assert.equal(editor.requestRotate({ by: 1e300 }).record.heading_deg, (45 + (1e300 % 360)) % 360);
});

test("실제 화면 함수 — 회전 고리를 만들다 실패하면 먼저 만든 도형·재질을 해제하고 다음 표시에서 다시 만든다", () => {
  for (const fail of [{ shapeGeometry: true }, { basicMaterialAt: 2 }]) {
    const h = interimHarness({ fail });
    const pose = { center_m: [0, 10], heading_deg: 0, dimensions_m: DIMS };
    assert.throws(() => h.view.showRotateHandle(pose), TypeError, JSON.stringify(fail));
    // 이 대역에서는 차량·미리보기를 만들지 않아 만든 도형·재질은 모두 고리 것이다.
    const leaked = [...h.made.geometries, ...h.made.materials].filter((r) => !h.made.disposed.includes(r));
    assert.deepEqual(leaked, [], `${JSON.stringify(fail)}: 만든 고리 자원을 모두 해제한다`);
    assert.equal(h.handleGroup(), null, "반쯤 만든 고리를 화면에 붙이지 않는다");
    assert.equal(h.view.pickRotateHandle(100, 100), false);
    fail.shapeGeometry = false;
    fail.basicMaterialAt = 0;
    h.view.showRotateHandle(pose);
    assert.equal(h.handleGroup().visible, true, "다음 표시에서 새로 만든다");
  }
});

test("실제 앱 연결 — 추가 확정 뒤 미리보기 정리와 복구 그리기가 실패하면 오류를 한 번만 기록하고 편집 차단 안내를 덮지 않는다", async () => {
  for (const failures of [Infinity, 2]) {
    const screen = await connectedEditingScreen();
    screen.add([0, 10]);
    screen.aim({ vehicle: "veh-1" });
    screen.click();
    screen.$("tool-add").fire("click");
    screen.aim({ ground: [0, -10] });
    screen.canvas.fire("pointerdown", pev(100, 100));
    screen.stub.lines.splice(0);
    screen.failRenders(failures, { after: 1 });  // 누름 뒤 첫 그리기(확정 직후)는 성공, 미리보기 정리부터 실패
    screen.canvas.fire("pointerup", pev(100, 100));
    assert.deepEqual(screen.editor.snapshot().placements.map((p) => p.placement_id), ["veh-1", "veh-2"], "추가는 확정됐다");
    const faults = screen.stub.lines.filter((l) => l.startsWith("event=unexpected_error"));
    assert.equal(faults.length, 1, `${failures}: 같은 오류를 두 번 기록하지 않는다`);
    assert.match(faults[0], /code=PREVIEW_FAILED/);
    assert.equal(screen.editor.gate().ok, false, "복구 그리기도 실패해 편집을 막았다");
    assert.match(screen.$("select-result-title").textContent, /편집을 막았다/, "차단 안내를 선택 해제 안내로 덮지 않는다");
    const lines = screen.$("select-result-lines").children.map((node) => node.textContent).join(" ");
    assert.match(lines, /미리보기/);
    assert.match(lines, /3D 화면을 다시 그리지 못했다/);
  }
});

test("보통 단계(±90°)는 나머지로 줄이기 전과 같은 값을 더하고, 아주 큰 단계만 줄인다", () => {
  const { editor } = movableWith([[0, 10]]);
  assert.equal(editor.requestRotate({ to: 90.1 }).record.heading_deg, 90.1);
  assert.equal(editor.requestRotate({ by: -90 }).record.heading_deg, 90.1 - 90, "−90 을 270 으로 바꿔 더하지 않는다");
  assert.equal(editor.requestRotate({ to: 45 }).record.heading_deg, 45);
  assert.equal(editor.requestRotate({ by: -(2 ** 60) }).record.heading_deg, 269);
});

test("실제 화면 함수 — 고리를 붙인 뒤 예외면 쓰일 수 있는 자원을 해제하지 않고, 해제 실패가 겹쳐도 원래 오류와 나머지 해제를 지킨다", () => {
  const attached = interimHarness({ fail: { attachHandle: true } });
  const pose = { center_m: [0, 10], heading_deg: 0, dimensions_m: DIMS };
  assert.throws(() => attached.view.showRotateHandle(pose), /attach failed/);
  assert.deepEqual(attached.made.disposed, [], "붙은 묶음의 자원은 전체 정리(dispose)가 해제한다");
  const g = attached.handleGroup();
  assert.ok(g, "붙은 묶음이다");
  assert.equal(g.visible, false, "반쯤 만든 고리는 보이지 않는다");
  assert.equal(attached.view.pickRotateHandle(100, 100), false);
  attached.view.dispose();
  assert.ok(g.children.every((m) => attached.made.disposed.includes(m.geometry) && attached.made.disposed.includes(m.material)));

  const cleanup = interimHarness({ fail: { basicMaterialAt: 2, disposeRing: true } });
  let error;
  try { cleanup.view.showRotateHandle(pose); } catch (e) { error = e; }
  // vm 안에서 만든 오류라 instanceof 대신 이름으로 본다.
  assert.equal(error?.name, "AggregateError", "생성 오류와 해제 오류를 함께 던진다");
  assert.match(String(error.errors[0]), /material failed/, "첫 원소는 원래 오류다");
  assert.ok(error.errors.some((e) => /dispose failed/.test(String(e))));
  const leaked = [...cleanup.made.geometries, ...cleanup.made.materials].filter((r) => !cleanup.made.disposed.includes(r));
  assert.deepEqual(leaked, [], "한 자원의 해제가 실패해도 나머지 해제를 시도한다");
});

test("고리 끌기는 1° 단위, Shift 를 누르면 15° 단위로 맞추고 360 으로 반올림되면 0 이다", () => {
  assert.equal(press.ROTATE_DRAG_STEP_DEG, 1, "2026-09-29 사용자 결정");
  assert.equal(press.ROTATE_DRAG_SHIFT_STEP_DEG, 15, "2026-09-29 사용자 결정");
  const { editor } = movableWith([[0, 10], [0, -10]]);
  const rp = press.createRotatePointer({ editor, pickHandle: () => true,
    pickPlane: (e) => (e.plane ? { ok: true, point: e.plane } : { ok: false }) });
  // 동(방위 90°)을 눌러 (동 1, 북 2) 쪽(방위 26.565…°)으로 끌면 0 + (26.565 − 90) = 296.565…°
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [1, 12] }));
  assert.equal(rp.heading(), 297, "1° 단위로 반올림한다");
  assert.equal(editor.previewRotate(rp.heading()).pose.heading_deg, 297);
  rp.move(pev(12, 10, { plane: [1, 12], shiftKey: true }));
  assert.equal(rp.heading(), 300, "Shift 면 15° 의 배수");
  const done = rp.up(pev(12, 10, { plane: [1, 12], shiftKey: true }));
  assert.equal(done.record.heading_deg, 300, "뗄 때도 같은 단위로 확정한다");
  assert.match(text.describePlacements(editor.snapshot())[0], /방향 300°\(직접 돌림\)/);
  // 300° 에서 동을 눌러 방위 89.6° 쪽으로 끌면 300 − 0.4 = 299.6 → 300(변화 없음)
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [1, 10 + Math.tan((0.4 * Math.PI) / 180)] }));
  assert.equal(rp.heading(), 300);
  assert.equal(rp.up(pev(11, 10, { plane: [1, 10 + Math.tan((0.4 * Math.PI) / 180)] })).changed, false, "같은 방향이면 바꾸지 않는다");
  // 0° 차에서 −0.4° 로 끌면 359.6 → 360 이 아니라 0
  assert.equal(editor.requestRotate({ to: 0 }).record.heading_deg, 0);
  rp.down(pev(10, 10, { plane: [3, 10] }));
  rp.move(pev(11, 10, { plane: [1, 10 + Math.tan((0.4 * Math.PI) / 180)] }));
  assert.ok(Object.is(rp.heading(), 0), "360 이 아니라 0");
  rp.cancel();
  assert.match(text.describeRotateTools({ ok: true, reasons: [] }).hint, /1° 단위, Shift 를 누르면 15° 단위/);
  assert.match(text.describeTools({ ok: true, reasons: [] }, false, { ok: true, reasons: [] }, false, true).hint, /Shift 를 누르면 15° 단위/);
});

test("고리를 끄다 Shift 를 누르거나 뗀 뒤 움직이지 않고 떼면 마지막 미리보기와 같은 방향으로 확정한다", () => {
  for (const [moveShift, upShift, want] of [[true, false, 300], [false, true, 297]]) {
    const { editor } = movableWith([[0, 10], [0, -10]]);
    const rp = press.createRotatePointer({ editor, pickHandle: () => true,
      pickPlane: (e) => (e.plane ? { ok: true, point: e.plane } : { ok: false }) });
    rp.down(pev(10, 10, { plane: [3, 10] }));
    rp.move(pev(11, 10, { plane: [1, 12], shiftKey: moveShift }));
    assert.equal(rp.heading(), want, "미리보기 방향");
    assert.equal(editor.previewRotate(rp.heading()).pose.heading_deg, want);
    const done = rp.up(pev(11, 10, { plane: [1, 12], shiftKey: upShift }));
    assert.equal(done.record.heading_deg, want, `move Shift ${moveShift}, up Shift ${upShift}: 보이던 방향으로 확정한다`);
  }
});
