import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createEditor, EDIT_FAULT } from "../scene3d/core/editor.js";
import { createEventLog } from "../scene3d/core/events.js";
import { readPolicy } from "../scene3d/core/policy.js";
import { STATE, settleView } from "../scene3d/core/readiness.js";
import { recoverFromFault } from "../scene3d/app/recover.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const scene = JSON.parse(read("../scene3d/fixtures/synthetic-straight-road.scene.json"));
const contract = JSON.parse(read("../src/contracts/scene_package_draft.json"));
const policy = readPolicy(JSON.parse(read("../src/contracts/placement_policy_draft.json")), contract.contract_version);
const ready = () => ({ state: STATE.READY, editable: true, mode: "fixture", scene,
  reasons: [], sceneInfo: { scene_id: scene.scene_id }, contract: { version: contract.contract_version } });

// 실제 화면 함수의 코드만 실행한다. CDN/WebGL은 대역이며 실제 GPU 장애 검증이 아니다.
function viewHarness(onError) {
  const source = read("../scene3d/view/interim-view.js")
    .replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, "");
  const callbacks = new Map();
  let failures = 0, renders = 0;
  class Group { constructor() { this.children = []; } add(...items) { this.children.push(...items); } }
  class Renderer {
    constructor() { this.domElement = {}; }
    setPixelRatio() {}
    setSize() {}
    render() {
      renders += 1;
      if (failures > 0) { failures -= 1; throw new TypeError("TEST_ONLY https://invalid.example/?token=TEST_ONLY"); }
    }
  }
  class Controls { addEventListener(name, callback) { callbacks.set(name, callback); } }
  class Observer { constructor(callback) { callbacks.set("resize", callback); } observe() {} }
  const THREE = {
    WebGLRenderer: Renderer, Scene: Group, Group, Color: class {}, HemisphereLight: class {},
    DirectionalLight: class { constructor() { this.position = { set() {} }; } },
    PerspectiveCamera: class { updateProjectionMatrix() {} }, Raycaster: class {}, Plane: class {}, Vector3: class {},
  };
  const create = new Function("THREE", "OrbitControls", "ResizeObserver", "window",
    `${source}\nreturn createInterimView;`)(THREE, Controls, Observer, { devicePixelRatio: 1 });
  const view = create({ appendChild() {}, clientWidth: 640, clientHeight: 480 }, { onError });
  return { view, callbacks, fail: (count) => { failures = count; }, renders: () => renders };
}

for (const callback of ["change", "resize"]) {
  test(`${callback}의 일시적 화면 오류는 기록하고 복구하며 진행 중 추가를 취소한다`, () => {
    const lines = [], uiSteps = [];
    let editor;
    const h = viewHarness((error) => recoverFromFault({ editor, view: h.view, code: EDIT_FAULT.VIEW_RENDER_FAILED, error,
      ui: Object.fromEntries(["syncControls", "clearPreviewLine", "renderTools", "renderPlacementList", "renderResult"]
        .map((name) => [name, () => uiSteps.push(name)])) }));
    editor = createEditor({ result: ready(), view: h.view, policyRead: policy, log: createEventLog((line) => lines.push(line)) });
    editor.beginAdd();
    const snapshot = editor.snapshot();
    h.callbacks.get(callback)();
    assert.deepEqual(lines, [], "정상 시점·크기 변경은 오류 사건을 남기지 않는다");
    h.fail(1);
    assert.doesNotThrow(() => h.callbacks.get(callback)());
    assert.equal(editor.isAdding(), false);
    assert.equal(editor.gate().ok, true, "재그리기를 확인한 뒤 계속할 수 있다");
    assert.deepEqual(editor.snapshot(), snapshot);
    assert.equal(lines.filter((line) => line.startsWith("event=unexpected_error ")).length, 1);
    assert.ok(lines.some((line) => line.includes("code=VIEW_RENDER_FAILED") && line.includes("error=TypeError")));
    assert.ok(lines.every((line) => !/TEST_ONLY|https:|token=/.test(line)));
    assert.ok(uiSteps.includes("renderPlacementList"));
  });

  test(`${callback}의 재그리기도 실패하면 재귀 없이 편집을 막고 확정 기록을 보존한다`, () => {
    const lines = [];
    let editor;
    const h = viewHarness((error) => recoverFromFault({ editor, view: h.view, code: EDIT_FAULT.VIEW_RENDER_FAILED, error,
      ui: { syncControls() {}, clearPreviewLine() {}, renderTools() {}, renderPlacementList() {}, renderResult() {} } }));
    editor = createEditor({ result: ready(), view: h.view, policyRead: policy, log: createEventLog((line) => lines.push(line)) });
    const snapshot = editor.snapshot();
    // 뷰는 만들 때 한 번 그린다(확장 화면 초기 표시). 그 뒤의 그리기 횟수만 센다.
    const rendersBefore = h.renders();
    h.fail(Infinity);
    assert.doesNotThrow(() => h.callbacks.get(callback)());
    assert.equal(editor.gate().ok, false);
    assert.deepEqual(editor.snapshot(), snapshot);
    assert.equal(h.renders() - rendersBefore, 2, "최초 실패와 복구 재그리기만 호출한다");
    assert.ok(lines.some((line) => line.includes("cause=VIEW_NOT_REDRAWN")));
  });
}

// 실제 main()의 초기화 순서: 정책 fetch를 기다리는 동안 생긴 화면 오류가 READY로 덮이지 않는다.
async function bootHarness(failAt) {
  const source = read("../scene3d/app/main.js");
  const start = source.indexOf("async function main() {");
  const end = source.indexOf("/** 추가·선택 버튼", start);
  assert.ok(start >= 0 && end > start);
  const lines = [], statuses = [], nodes = new Map();
  let report, editors = 0, editingFaults = 0;
  const error = new TypeError("TEST_ONLY startup render failure");
  const deps = {
    APP_ROOT: new URL("http://127.0.0.1/scene3d/"), CONTRACT_URL: "contract", POLICY_URL: "policy",
    location: { search: "?mode=fixture" }, STATE, log: createEventLog((line) => lines.push(line)),
    $: (id) => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); },
    readRequest: () => ({ ok: true, mode: "fixture", scenePath: "fixtures/test.json" }),
    renderStatus: (r, view) => statuses.push([r.state, r.editable, view]), loadingResult: () => ({ state: STATE.LOADING }),
    loadScene: async () => ready(), fetchJson() {}, fetchText() {}, loadVehicleModel() {},
    showScene: async (_pkg, onError) => { report = onError; if (failAt === "view") onError(error); return null; },
    settleView,
    loadPolicy: async () => { if (failAt === "policy") report(error); return policy; },
    createEditor: () => { editors += 1; return {}; },
    connectEditing: () => () => { editingFaults += 1; },
    renderPlacements() {}, renderSelection() {}, view: {}, editor: null,
  };
  const result = await new Function(...Object.keys(deps), `${source.slice(start, end)}\nreturn main();`)(...Object.values(deps));
  return { result, editors, statuses, lines, fault: () => report(error), editingFaults: () => editingFaults };
}

for (const stage of ["view", "policy"]) {
  test(`편집 준비 전 ${stage} 단계의 화면 콜백 실패는 편집기를 만들지 않고 VIEW_FAILED를 유지한다`, async () => {
    const h = await bootHarness(stage);
    assert.equal(h.editors, 0);
    assert.equal(h.result.state, STATE.VIEW_FAILED);
    assert.deepEqual(h.statuses.at(-1), [STATE.VIEW_FAILED, false, "failed"]);
    assert.ok(h.lines.some((line) => line.startsWith("event=view_failed ")));
  });
}

test("편집기 준비 뒤의 화면 콜백은 편집의 공통 복구 처리기로 전달한다", async () => {
  const h = await bootHarness(null);
  assert.equal(h.editors, 1);
  h.fault();
  assert.equal(h.editingFaults(), 1);
});
