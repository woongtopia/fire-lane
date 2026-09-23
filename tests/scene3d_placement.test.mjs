import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  convexInsidePolygon, orientedRect, pointInClosedPolygon, polygonsMeet, simplePolygonProblem, sinCosDeg,
} from "../scene3d/core/geometry.js";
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

const at = (point) => ({ ok: true, point });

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
  // 90° 배수가 아닌 방향에서 수학적으로 정확히 닿는 경우는 넣지 않는다. 그 판정은 원점에서도
  // 부동소수 반올림에 따라 갈리며 허용오차 정책(PLAN #101)과 함께 정한다.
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
  assert.match(describePlacements(editor.snapshot())[0], /veh-1 · 구역 edit-1 · 중심 \(0\.00, 10\.00\) m · 방향 0° · 차체 기준 외곽 · 시험 조건/);
  assert.equal(describeAddResult({ ok: false, ignored: true }), null);
});
