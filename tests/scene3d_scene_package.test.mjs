import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ISSUE, MODEL_KIND, SOURCE_KIND, isSafeRelativePath, polygonProblem, readContract, validateScenePackage,
} from "../scene3d/core/scene-package.js";
import {
  LOAD_ERROR, STATE, loadScene, settleView, unexpectedFailure, withViewFailure,
} from "../scene3d/core/readiness.js";
import { EVENT, FIELDS, createEventLog, formatEvent } from "../scene3d/core/events.js";
import { createEditor } from "../scene3d/core/editor.js";
import { readPolicy } from "../scene3d/core/policy.js";
import { DEFAULT_FIXTURE, REQUEST_ERROR, logRejectedRequest, readRequest } from "../scene3d/app/request.js";
import { describeReadiness, requestModeLabel } from "../scene3d/app/status-text.js";
import { MODEL_FAILURE, loadVehicleModel } from "../scene3d/view/model-loader.js";

// 3D 편집 골격의 입력 검증·준비 판정 회귀. 모든 장면은 합성 시험 입력이다.
// 합성 장면의 통과는 실제 장면 연결·TC-09·MVP 완료가 아니다.

const CONTRACT_URL = new URL("../src/contracts/scene_package_draft.json", import.meta.url);
const FIXTURES = new URL("../scene3d/fixtures/", import.meta.url);
const rawContract = () => JSON.parse(readFileSync(CONTRACT_URL, "utf8"));
const contract = () => {
  const r = readContract(rawContract());
  assert.equal(r.ok, true, r.message);
  return r.contract;
};
const fixtureText = (name) => readFileSync(new URL(name, FIXTURES), "utf8");
const fixture = (name) => JSON.parse(fixtureText(name));
const BASE = "synthetic-straight-road.scene.json";
const SCENE3D = new URL("../scene3d/", import.meta.url);
/** scene3d 안의 원문 파일(js·html·css·json) URL 목록. */
function scene3dSources(dir = SCENE3D) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? scene3dSources(new URL(`${e.name}/`, dir))
      : /\.(js|html|css|json)$/.test(e.name) ? [new URL(e.name, dir)] : []);
}
const codes = (items) => items.map((x) => x.code);
const paths = (items) => items.map((x) => x.path);

function realScene() {
  const pkg = fixture(BASE);
  pkg.source_kind = SOURCE_KIND.REAL;
  pkg.frame.crs = "EPSG:5186";
  pkg.frame.origin = [200000, 500000];
  pkg.vehicle_asset.model = { kind: MODEL_KIND.GLTF, uri: "models/vehicle.glb" };
  return pkg;
}

function deepFreeze(o) {
  if (o && typeof o === "object") {
    Object.values(o).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

/** 모델 로더 호출을 기록하는 대역. 인자가 없으면 성공, undefined 를 주면 undefined 를 돌려준다. */
function modelStub(...given) {
  const answer = given.length ? given[0] : { ok: true };
  const calls = [];
  const fn = async (model, url) => {
    calls.push({ model, url });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  fn.calls = calls;
  return fn;
}

/** 사건 로그 대역. 줄을 모으고 사건 이름·키=값을 풀어 준다. */
function logStub() {
  const lines = [];
  const log = createEventLog((line) => lines.push(line));
  const parsed = () => lines.map((line) => Object.fromEntries(line.split(" ").map((kv) => {
    const i = kv.indexOf("=");
    return [kv.slice(0, i), kv.slice(i + 1)];
  })));
  return { log, lines, parsed, events: () => parsed().map((x) => x.event) };
}

async function load({ mode = "fixture", text, pkg, contractRaw = rawContract(), loader = modelStub(), fetchError, contractError, log } = {}) {
  const body = text ?? (pkg ? JSON.stringify(pkg) : fixtureText(BASE));
  const r = await loadScene({
    mode,
    sceneUrl: "http://127.0.0.1:8000/scene3d/fixtures/test.scene.json",
    scenePath: "fixtures/test.scene.json",
    fetchContract: async () => { if (contractError) throw contractError; return contractRaw; },
    fetchText: async () => { if (fetchError) throw fetchError; return body; },
    loadModel: loader,
    log,
  });
  return { r, loader };
}

test("합성 기본 장면은 편집 준비됨이고 CCTV 광학값 미준비는 따로 표시한다", async () => {
  const { r, loader } = await load();
  assert.equal(r.state, STATE.READY);
  assert.equal(r.editable, true);
  assert.equal(r.sceneInfo.source_kind, SOURCE_KIND.SYNTHETIC);
  assert.deepEqual(r.contract, { version: "scene-package/0.1-draft", status: "DRAFT_UNAGREED" });
  assert.equal(r.camera.status, "NOT_READY");
  assert.match(r.camera.reason, /화각/);
  assert.equal(loader.calls.length, 1);
  assert.equal(loader.calls[0].model.kind, MODEL_KIND.BOX);
  assert.ok(r.scene, "검증을 통과한 장면만 화면으로 넘긴다");
  const statuses = Object.fromEntries(r.values.map((v) => [v.path, v.status]));
  assert.equal(statuses.vehicle_asset, "TEST");
  assert.equal(statuses["edit_areas[0]"], "TEST");
  assert.equal(statuses["cameras[0]"], "PENDING");
  const d = describeReadiness(r);
  assert.match(d.modeLabel, /합성 시험/);
  assert.match(d.editLine, /실제 장면 검증이 아니다/);
  assert.match(d.cameraLine, /미준비/);
});

test("장면 파일을 읽지 못하거나 JSON이 깨지면 장면 로드 실패로 막는다", async () => {
  const missing = (await load({ fetchError: new Error("HTTP 404") })).r;
  assert.equal(missing.state, STATE.SCENE_LOAD_FAILED);
  assert.deepEqual(codes(missing.reasons), [LOAD_ERROR.SCENE_FETCH_FAILED]);
  assert.equal(missing.editable, false);
  const broken = (await load({ text: "{ \"package_version\": " })).r;
  assert.equal(broken.state, STATE.SCENE_LOAD_FAILED);
  assert.deepEqual(codes(broken.reasons), [ISSUE.PARSE_FAILED]);
  assert.equal(broken.scene, null);
});

test("계약 파일을 읽지 못하거나 코드가 처리하는 값과 다르면 편집을 막는다", async () => {
  const unreadable = (await load({ contractError: new Error("HTTP 404") })).r;
  assert.equal(unreadable.state, STATE.SCENE_LOAD_FAILED);
  assert.deepEqual(codes(unreadable.reasons), [LOAD_ERROR.CONTRACT_LOAD_FAILED]);
  const drifted = rawContract();
  drifted.base_object_roles = ["road", "building"];
  const r = (await load({ contractRaw: drifted })).r;
  assert.equal(r.state, STATE.SCENE_LOAD_FAILED);
  assert.match(r.reasons[0].message, /base_object_roles/);
});

test("지원 버전은 계약 파일에서 읽는다 — 계약을 바꾸면 같은 장면이 미지원이 된다", async () => {
  const other = rawContract();
  other.supported_package_versions = ["scene-package/0.2-draft"];
  const { r, loader } = await load({ contractRaw: other });
  assert.equal(r.state, STATE.UNSUPPORTED_VERSION);
  assert.equal(loader.calls.length, 0);
});

test("지원하지 않는 버전은 다른 항목을 읽기 전에 막는다", async () => {
  const { r, loader } = await load({ text: fixtureText("synthetic-unsupported-version.scene.json") });
  assert.equal(r.state, STATE.UNSUPPORTED_VERSION);
  assert.deepEqual(codes(r.reasons), [ISSUE.UNSUPPORTED_VERSION]);
  assert.equal(r.editable, false);
  assert.equal(r.scene, null);
  assert.equal(loader.calls.length, 0);
});

test("편집 구역이 없고 차량 치수가 미정이면 필수 입력 누락으로 막고 이유를 남긴다", async () => {
  const { r, loader } = await load({ text: fixtureText("synthetic-missing-inputs.scene.json") });
  assert.equal(r.state, STATE.REQUIRED_INPUT_MISSING);
  assert.equal(r.editable, false);
  assert.deepEqual(paths(r.reasons).sort(), ["edit_areas", "vehicle_asset.dimensions_m"]);
  assert.ok(codes(r.reasons).includes(ISSUE.PENDING));
  assert.equal(r.scene, null, "입력 오류가 있는 장면은 그리지 않는다");
  assert.equal(loader.calls.length, 0);
  assert.match(describeReadiness(r).editLine, /편집 차단/);
});

test("모델 파일 로드 실패는 상자로 대체하지 않고 모델 로드 실패로 막는다", async () => {
  for (const answer of [{ ok: false, message: "404" }, new Error("network"), undefined, { ok: "yes" }]) {
    const loader = modelStub(answer);
    const { r } = await load({ text: fixtureText("synthetic-model-missing.scene.json"), loader });
    assert.equal(r.state, STATE.MODEL_LOAD_FAILED, JSON.stringify(answer));
    assert.equal(r.editable, false);
    assert.deepEqual(codes(r.reasons), [LOAD_ERROR.MODEL_LOAD_FAILED]);
    assert.equal(loader.calls.length, 1);
    assert.deepEqual(loader.calls[0].model, { kind: MODEL_KIND.GLTF, uri: "models/does-not-exist.glb" });
  }
});

test("고른 모드와 장면 종류가 다르면 막는다", async () => {
  const asReal = (await load({ mode: "real" })).r;
  assert.equal(asReal.state, STATE.MODE_MISMATCH);
  assert.equal(asReal.scene, null);
  const realAsFixture = (await load({ mode: "fixture", pkg: realScene() })).r;
  assert.equal(realAsFixture.state, STATE.MODE_MISMATCH);
  assert.equal(realAsFixture.editable, false);
});

test("실제 자료 모드는 상자 모형·좌표 기준·모델 출처가 없으면 막는다", async () => {
  const box = realScene();
  box.vehicle_asset.model = { kind: MODEL_KIND.BOX };
  delete box.frame.crs;
  delete box.vehicle_asset.source;
  const { r, loader } = await load({ mode: "real", pkg: box });
  assert.equal(r.state, STATE.REQUIRED_INPUT_MISSING);
  assert.deepEqual(codes(r.reasons).sort(),
    [ISSUE.MISSING, ISSUE.MISSING, ISSUE.TEST_MODEL_IN_REAL].sort());
  assert.deepEqual(paths(r.reasons).sort(), ["frame.crs", "vehicle_asset.model", "vehicle_asset.source"]);
  assert.equal(loader.calls.length, 0);
});

test("실제 자료 모드의 시험값은 막지 않되 시험 조건 알림으로 남긴다", async () => {
  const loader = modelStub({ ok: true });
  const { r } = await load({ mode: "real", pkg: realScene(), loader });
  assert.equal(r.state, STATE.READY);
  // 차량 기본 방향(vehicle_heading)도 시험값이라 알림이 하나 더 있다.
  assert.deepEqual(paths(r.notices).sort(), ["edit_areas[0]", "edit_areas[0].vehicle_heading", "vehicle_asset"]);
  assert.ok(r.notices.every((n) => n.code === ISSUE.TEST_VALUE_IN_REAL));
  assert.equal(describeReadiness(r).modeLabel, "실제 자료 모드");
  assert.equal(loader.calls[0].model.uri, "models/vehicle.glb");
});

test("CCTV 광학값의 준비 여부는 편집 준비를 바꾸지 않는다", async () => {
  const ready = fixture(BASE);
  ready.cameras[0] = { camera_id: "cam-1", cctv_object_id: "cctv-1", value_status: "TEST",
    optics: { height_m: 6, heading_deg: 180, tilt_deg: 20, hfov_deg: 60 } };
  const a = (await load({ pkg: ready })).r;
  assert.equal(a.state, STATE.READY);
  assert.equal(a.camera.status, "READY");
  assert.match(describeReadiness(a).cameraLine, /시험값/);

  const broken = fixture(BASE);
  broken.cameras[0] = { camera_id: "cam-1", cctv_object_id: "cctv-9", value_status: "TEST",
    optics: { height_m: 6, heading_deg: 180, tilt_deg: null, hfov_deg: 60 } };
  const b = (await load({ pkg: broken })).r;
  assert.equal(b.state, STATE.READY);
  assert.equal(b.camera.status, "NOT_READY");
  assert.match(b.camera.reason, /cctv-9/);

  const none = fixture(BASE);
  delete none.cameras;
  const c = (await load({ pkg: none })).r;
  assert.equal(c.state, STATE.READY);
  assert.equal(c.camera.status, "NOT_READY");
});

test("잘못된 숫자·다각형·ID·고정 표시는 편집 필수 입력 오류다", () => {
  const pkg = fixture(BASE);
  pkg.vehicle_asset.dimensions_m.width = Number.NaN;
  pkg.vehicle_asset.dimensions_m.length = -1;
  pkg.edit_areas[0].polygon = [[0, 0], [1, 1], [2, 2]];
  pkg.base_objects[1].height_m = 0;
  pkg.base_objects[2].object_id = "building-1";
  pkg.base_objects[3].fixed = false;
  pkg.frame.units = "cm";
  pkg.vehicle_asset.forward_axis = "front";
  const v = validateScenePackage(pkg, contract());
  assert.equal(v.verdict, "INVALID");
  const got = new Set(paths(v.issues));
  for (const p of ["vehicle_asset.dimensions_m.width", "vehicle_asset.dimensions_m.length",
    "edit_areas[0].polygon", "base_objects[1].height_m", "base_objects[2].object_id",
    "base_objects[3].fixed", "frame.units", "vehicle_asset.forward_axis"]) {
    assert.ok(got.has(p), `${p} 가 이유에 없다: ${[...got].join(", ")}`);
  }
  assert.equal(polygonProblem([[0, 0], [1, 0]]), "꼭짓점이 2개다(3개 이상 필요)");
  assert.equal(polygonProblem([[0, 0], [4, 0], [0, 3]]), null);
});

test("소수 좌표의 일직선·한 점·넘침 다각형도 넓이 0으로 막고, 가늘지만 넓이가 있는 구역은 받는다", () => {
  for (const poly of [
    [[1.1, 2.3], [2.2, 4.6], [3.3, 6.9]],
    [[123.45, 678.9], [124.45, 679.9], [125.45, 680.9]],
    [[200000.1, 500000.1], [200000.2, 500000.2], [200000.3, 500000.3]],
    [[1e200, 1e200], [1e200, 1e200], [1e200, 1e200]],
    [[0, 0], [1e200, 0], [0, 1e200]],
  ]) {
    assert.notEqual(polygonProblem(poly), null, JSON.stringify(poly));
  }
  assert.equal(polygonProblem([[200000, 500000], [200000.01, 500000], [200000.01, 500100], [200000, 500100]]), null);
});

test("모델 경로는 장면 기준 상대 경로만 받는다", () => {
  for (const uri of ["https://example.com/a.glb", "/abs/a.glb", "../a.glb", "C:\\a.glb", "",
    "%2e%2e/a.glb", ".%2E/a.glb", " /a.glb", "ht\ttps:evil.example/a.glb", "ht\ntps:evil.example/a.glb",
    "models/a.glb?x", "models/a.glb#x", "models/차량.glb"]) {
    const pkg = fixture("synthetic-model-missing.scene.json");
    pkg.vehicle_asset.model.uri = uri;
    const v = validateScenePackage(pkg, contract());
    assert.deepEqual(paths(v.issues), ["vehicle_asset.model.uri"], uri);
  }
});

test("검증은 입력을 고치거나 빠진 값을 채우지 않는다", () => {
  const pkg = deepFreeze(fixture("synthetic-missing-inputs.scene.json"));
  const before = JSON.stringify(pkg);
  validateScenePackage(pkg, contract());
  assert.equal(JSON.stringify(pkg), before);
  assert.equal(pkg.vehicle_asset.dimensions_m, null);
});

test("주소의 모드와 장면 경로를 명시적으로 읽는다", () => {
  assert.equal(readRequest("").code, REQUEST_ERROR.MODE_NOT_SELECTED);
  assert.equal(readRequest("?mode=demo").code, REQUEST_ERROR.UNKNOWN_MODE);
  assert.equal(readRequest("?mode=real").code, REQUEST_ERROR.SCENE_NOT_GIVEN);
  assert.deepEqual(readRequest("?mode=fixture"), { ok: true, mode: "fixture", scenePath: DEFAULT_FIXTURE });
  for (const scene of ["../src/contracts/x.json", "/etc/x.json", "http://a/x.json", "fixtures/x.txt", "fixtures//x.json",
    "%2e%2e/src/contracts/scene_package_draft.json", ".%2E/x.json", " /abs.json", "ht\ttps:evil.example/x.json",
    "h\nttps:evil.example/x.json", "fixtures/x.txt?.json", "fixtures/x.txt#.json", "fixtures/.hidden.json"]) {
    assert.equal(readRequest(`?mode=fixture&scene=${encodeURIComponent(scene)}`).code, REQUEST_ERROR.SCENE_PATH_REJECTED, scene);
  }
  // 주소창에 인코딩된 채로 들어온 탭·개행·이중 인코딩도 막는다.
  for (const raw of ["?mode=fixture&scene=ht%09tps:evil.example/x.json", "?mode=real&scene=h%0Attps:evil.example/real.json",
    "?mode=fixture&scene=%252e%252e/src/contracts/scene_package_draft.json"]) {
    assert.equal(readRequest(raw).code, REQUEST_ERROR.SCENE_PATH_REJECTED, raw);
  }
  assert.equal(isSafeRelativePath("fixtures/synthetic-straight-road.scene.json"), true);
});

test("계약의 좌표 기준이 코드가 해석하는 값과 다르면 계약 읽기에서 막는다", async () => {
  for (const change of [
    (c) => { c.frame.ground_axes = ["north", "east"]; },
    (c) => { c.frame.units = "cm"; },
    (c) => { delete c.frame.height_axis; },
  ]) {
    const drifted = rawContract();
    change(drifted);
    assert.equal(readContract(drifted).ok, false);
    const r = (await load({ contractRaw: drifted })).r;
    assert.equal(r.state, STATE.SCENE_LOAD_FAILED);
    assert.deepEqual(codes(r.reasons), [LOAD_ERROR.CONTRACT_LOAD_FAILED]);
  }
});

test("CCTV 값 상태가 미정이면 광학값이 있어도 '미정'을 이유로 쓴다", async () => {
  const pkg = fixture(BASE);
  pkg.cameras[0] = { camera_id: "cam-1", cctv_object_id: "cctv-1", value_status: "PENDING",
    optics: { height_m: 6, heading_deg: 1, tilt_deg: 2, hfov_deg: 60 } };
  const { r } = await load({ pkg });
  assert.equal(r.camera.status, "NOT_READY");
  assert.match(r.camera.reason, /미정\(PENDING\)/);
  assert.doesNotMatch(r.camera.reason, /없다/);
  const base = (await load()).r;
  assert.match(base.camera.reason, /미정\(PENDING\).*화각 자료가 없다/);
});

test("3D 화면을 만들지 못하면 준비됨을 화면 생성 실패로 바꾸고, 이미 막힌 상태는 이유만 더한다", async () => {
  const ready = (await load()).r;
  const failed = withViewFailure(ready, "WebGL 없음");
  assert.equal(failed.state, STATE.VIEW_FAILED);
  assert.equal(failed.editable, false);
  assert.deepEqual(codes(failed.reasons), [LOAD_ERROR.VIEW_FAILED]);
  assert.equal(ready.state, STATE.READY, "입력 결과를 고치지 않는다");
  assert.match(describeReadiness(failed).editLine, /편집 차단 — 3D 화면 생성 실패/);
  const model = (await load({ text: fixtureText("synthetic-model-missing.scene.json"), loader: modelStub({ ok: false, message: "404" }) })).r;
  const both = withViewFailure(model, "WebGL 없음");
  assert.equal(both.state, STATE.MODEL_LOAD_FAILED);
  assert.deepEqual(codes(both.reasons), [LOAD_ERROR.MODEL_LOAD_FAILED, LOAD_ERROR.VIEW_FAILED]);
  const odd = unexpectedFailure("fixture", new Error("boom"));
  assert.equal(odd.state, STATE.SCENE_LOAD_FAILED);
  assert.equal(odd.editable, false);
  assert.match(odd.reasons[0].message, /boom/);
});

test("실제 모델 로더도 실패를 상자로 대체하지 않는다", async () => {
  const gltf = { kind: MODEL_KIND.GLTF, uri: "models/does-not-exist.glb" };
  const base = "http://127.0.0.1:8000/scene3d/fixtures/test.scene.json";
  const noLoader = await loadVehicleModel(gltf, base, { importLoader: async () => { throw new Error("CDN 없음"); } });
  assert.equal(noLoader.ok, false);
  assert.notEqual(noLoader.kind, MODEL_KIND.BOX);
  assert.match(noLoader.message, /CDN/);
  class Failing { async loadAsync() { throw new Error("404"); } }
  const missing = await loadVehicleModel(gltf, base, { importLoader: async () => ({ GLTFLoader: Failing }) });
  assert.equal(missing.ok, false);
  assert.notEqual(missing.kind, MODEL_KIND.BOX);
  assert.match(missing.message, /does-not-exist\.glb/);
  assert.equal((await loadVehicleModel({ kind: "obj", uri: "a.obj" }, base)).ok, false);
  assert.deepEqual(await loadVehicleModel({ kind: MODEL_KIND.BOX }, base), { ok: true, kind: MODEL_KIND.BOX });
  const failingLoader = (model, url) => loadVehicleModel(model, url, { importLoader: async () => ({ GLTFLoader: Failing }) });
  const { r } = await load({ text: fixtureText("synthetic-model-missing.scene.json"), loader: failingLoader });
  assert.equal(r.state, STATE.MODEL_LOAD_FAILED);
});

test("상태마다 다른 제목을 쓰고 준비됨에서만 편집을 연다", async () => {
  const titles = new Set(Object.values(STATE).map((state) =>
    describeReadiness({ state, editable: state === STATE.READY, mode: "fixture", reasons: [], notices: [],
      values: [], camera: { status: "NOT_READY", reason: "x" } }).title));
  assert.equal(titles.size, Object.values(STATE).length);
  const all = await Promise.all([
    load(), load({ fetchError: new Error("x") }), load({ text: fixtureText("synthetic-missing-inputs.scene.json") }),
    load({ mode: "real" }), load({ text: fixtureText("synthetic-model-missing.scene.json"), loader: modelStub({ ok: false }) }),
  ]);
  assert.deepEqual(all.map(({ r }) => r.editable), [true, false, false, false, false]);
});

test("합성 장면 폴더에는 합성 시험 장면만 둔다", () => {
  const names = readdirSync(FIXTURES).filter((n) => n.endsWith(".json"));
  assert.ok(names.includes(BASE) && names.includes(DEFAULT_FIXTURE.split("/").pop()));
  for (const name of names) assert.equal(fixture(name).source_kind, SOURCE_KIND.SYNTHETIC, name);
});

test("편집 판정 모듈은 Three.js 를 가져오지 않는다", () => {
  const dir = new URL("../scene3d/core/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    const text = readFileSync(new URL(name, dir), "utf8");
    assert.doesNotMatch(text, /from\s+["']three|import\(\s*["']three/, name);
  }
});

test("앱이 동적으로 불러오는 모듈 파일이 실제로 있다", () => {
  const dir = new URL("../scene3d/app/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    const text = readFileSync(new URL(name, dir), "utf8");
    for (const [, target] of text.matchAll(/import\(\s*["'](\.[^"']+)["']\s*\)/g)) {
      assert.doesNotThrow(() => readFileSync(new URL(target, new URL(name, dir))), `${name} → ${target}`);
    }
  }
});

test("모듈 검사기는 지정한 폴더를 검사하고 없는 폴더를 통과시키지 않는다", () => {
  const root = mkdtempSync(join(tmpdir(), "fire-lane scene3d 검사 "));
  mkdirSync(join(root, "tools"));
  mkdirSync(join(root, "scene3d", "core"), { recursive: true });
  const checker = join(root, "tools", "js_graph_check.mjs");
  copyFileSync(new URL("../tools/js_graph_check.mjs", import.meta.url), checker);
  const source = join(root, "scene3d", "core", "entry.js");
  writeFileSync(source, "import * as THREE from \"three\";\nexport const value = THREE;\n");
  const good = spawnSync(process.execPath, [checker, "scene3d"], { cwd: root, encoding: "utf8" });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /OK {2}scene3d {2}1개 모듈/);
  writeFileSync(source, "export const value = {{{;\n");
  const bad = spawnSync(process.execPath, [checker, "scene3d"], { cwd: root, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /scene3d 검사 실패/);
  const absent = spawnSync(process.execPath, [checker, "nowhere"], { cwd: root, encoding: "utf8" });
  assert.equal(absent.status, 1);
  mkdirSync(join(root, "empty"));
  const empty = spawnSync(process.execPath, [checker, "empty"], { cwd: root, encoding: "utf8" });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /검사할 \.js 모듈이 없다/);
  const outside = spawnSync(process.execPath, [checker, ".."], { cwd: root, encoding: "utf8" });
  assert.equal(outside.status, 1);
});

test("편집 구역 출처(source)가 없거나 비면 필수 입력 누락으로 막고 필드 경로와 이유를 남긴다", async () => {
  const { r } = await load({ text: fixtureText("synthetic-missing-source.scene.json") });
  assert.equal(r.state, STATE.REQUIRED_INPUT_MISSING);
  assert.equal(r.editable, false);
  assert.deepEqual(r.reasons.map((x) => [x.code, x.path]), [[ISSUE.MISSING, "edit_areas[0].source"]]);
  assert.equal(r.scene, null);
  const shown = describeReadiness(r).reasons;
  assert.equal(shown.length, 1);
  assert.match(shown[0], /출처\(source\)가 없거나 빈 문자열이다.*\(edit_areas\[0\]\.source\)$/);
  for (const blank of ["", "   "]) {
    const pkg = fixture(BASE);
    pkg.edit_areas[0].source = blank;
    const v = validateScenePackage(pkg, contract());
    assert.equal(v.verdict, "INVALID");
    assert.deepEqual(v.issues.map((x) => [x.code, x.path]), [[ISSUE.INVALID, "edit_areas[0].source"]]);
  }
  const pkg = deepFreeze(fixture("synthetic-missing-source.scene.json"));
  validateScenePackage(pkg, contract());
  assert.equal("source" in pkg.edit_areas[0], false, "빠진 값을 채우지 않는다");
});

test("사건 로그는 로드 경로마다 정해진 사건을 순서대로 남긴다", async () => {
  const cases = [
    [{}, [EVENT.SCENE_LOAD_STARTED], "ready"],
    [{ contractError: Object.assign(new Error("HTTP 404"), { status: 404 }) }, [EVENT.SCENE_LOAD_STARTED, EVENT.CONTRACT_LOAD_FAILED]],
    [{ fetchError: Object.assign(new Error("HTTP 404"), { status: 404 }) }, [EVENT.SCENE_LOAD_STARTED, EVENT.SCENE_LOAD_FAILED]],
    [{ text: "{" }, [EVENT.SCENE_LOAD_STARTED, EVENT.SCENE_LOAD_FAILED]],
    [{ text: fixtureText("synthetic-unsupported-version.scene.json") }, [EVENT.SCENE_LOAD_STARTED, EVENT.INPUT_INVALID]],
    [{ text: fixtureText("synthetic-missing-inputs.scene.json") }, [EVENT.SCENE_LOAD_STARTED, EVENT.INPUT_INVALID, EVENT.INPUT_INVALID]],
    [{ mode: "real" }, [EVENT.SCENE_LOAD_STARTED, EVENT.MODE_MISMATCH]],
    [{ text: fixtureText("synthetic-model-missing.scene.json"), loader: modelStub({ ok: false, code: MODEL_FAILURE.FETCH_FAILED, message: "404" }) },
      [EVENT.SCENE_LOAD_STARTED, EVENT.MODEL_LOAD_FAILED]],
  ];
  for (const [opts, expected] of cases) {
    const stub = logStub();
    await load({ ...opts, log: stub.log });
    assert.deepEqual(stub.events(), expected, JSON.stringify(Object.keys(opts)));
  }
  const fetchFail = logStub();
  await load({ fetchError: Object.assign(new Error("HTTP 404"), { status: 404 }), log: fetchFail.log });
  assert.deepEqual(fetchFail.parsed()[1], { event: EVENT.SCENE_LOAD_FAILED, mode: "fixture", state: STATE.SCENE_LOAD_FAILED,
    code: LOAD_ERROR.SCENE_FETCH_FAILED, contract_version: "scene-package/0.1-draft", http_status: "404", error: "Error" });
  const source = logStub();
  await load({ text: fixtureText("synthetic-missing-source.scene.json"), log: source.log });
  assert.deepEqual(source.parsed()[1], { event: EVENT.INPUT_INVALID, mode: "fixture", state: STATE.REQUIRED_INPUT_MISSING,
    code: ISSUE.MISSING, path: "edit_areas[0].source", scene_id: "fixture-missing-source",
    source_kind: SOURCE_KIND.SYNTHETIC, contract_version: "scene-package/0.1-draft" });
  const model = logStub();
  await load({ text: fixtureText("synthetic-model-missing.scene.json"), log: model.log,
    loader: modelStub({ ok: false, code: MODEL_FAILURE.FETCH_FAILED, message: "404" }) });
  assert.equal(model.parsed()[1].cause, MODEL_FAILURE.FETCH_FAILED);
  assert.equal(model.parsed()[1].model_kind, MODEL_KIND.GLTF);
});

test("3D 화면 결과로 편집 준비 완료 또는 화면 생성 실패를 남긴다", async () => {
  const ok = logStub();
  const ready = (await load({ log: ok.log })).r;
  const settled = settleView(ready, null, ok.log);
  assert.equal(settled.state, STATE.READY);
  assert.deepEqual(ok.events(), [EVENT.SCENE_LOAD_STARTED, EVENT.EDIT_READY]);
  const bad = logStub();
  const failed = settleView((await load({ log: bad.log })).r, new TypeError("WebGL 없음 https://example.invalid/x"), bad.log);
  assert.equal(failed.state, STATE.VIEW_FAILED);
  assert.deepEqual(bad.events(), [EVENT.SCENE_LOAD_STARTED, EVENT.VIEW_FAILED]);
  assert.equal(bad.parsed()[1].error, "TypeError");
  assert.doesNotMatch(bad.lines.join("\n"), /WebGL|example\.invalid/, "오류 메시지 본문·URL은 남기지 않는다");
  const blocked = logStub();
  const model = (await load({ text: fixtureText("synthetic-model-missing.scene.json"), loader: modelStub({ ok: false }), log: blocked.log })).r;
  settleView(model, null, blocked.log);
  assert.deepEqual(blocked.events(), [EVENT.SCENE_LOAD_STARTED, EVENT.MODEL_LOAD_FAILED], "막힌 상태에서는 edit_ready 가 없다");
  const odd = logStub();
  unexpectedFailure("fixture", new RangeError("boom"), odd.log);
  assert.deepEqual(odd.parsed(), [{ event: EVENT.UNEXPECTED_ERROR, mode: "fixture", state: STATE.SCENE_LOAD_FAILED,
    code: LOAD_ERROR.UNEXPECTED, error: "RangeError" }]);
});

test("로그 출력이 실패해도 장면 로드와 준비 판정은 그대로다", async () => {
  const broken = createEventLog(() => { throw new Error("console unavailable"); });
  const { r } = await load({ log: broken });
  assert.equal(r.state, STATE.READY);
  assert.equal(settleView(r, null, broken).editable, true);
  const encodeFails = createEventLog((line) => { if (/[^\x20-\x7e]/.test(line)) throw new Error("cp949"); });
  assert.equal((await load({ log: encodeFails })).r.state, STATE.READY);
});

test("버전 로그는 해당 계약 이름과 숫자 버전·draft만 남기고 URL·쿼리·자유 문장은 버린다", () => {
  for (const [key, name] of [["contract_version", "scene-package"], ["policy_version", "placement-policy"]]) {
    for (const version of ["0.1", "0.1-draft", "2.3.4"]) {
      assert.equal(formatEvent(EVENT.EDIT_READY, { [key]: `${name}/${version}` }),
        `event=edit_ready ${key}=${name}/${version}`);
    }
    const invalid = [
      "https://invalid.example/TEST_ONLY?X-Amz-Signature=TEST_ONLY",
      `${name}/0.1?token=TEST_ONLY`, `${name}/0.1#TEST_ONLY`, `${name}/0.1%3Ftoken%3DTEST_ONLY`,
      `${name}/0.1/TEST_ONLY`, `${name}/0.1+TEST_ONLY`, `${name}/0.1-TEST_ONLY`,
      `${name}/0.1\nTEST_ONLY`, `${name}/0.1\tTEST_ONLY`, `${name}/０.１`,
      `${name}/0.1\n`, `${name}/0.1\r\n`, `${name}/0.1${String.fromCharCode(0x2028)}`, `${name}/`,
      "TEST_ONLY free sentence", "한글 시험 문장", "", null, undefined, 1, true, [], {},
      key === "contract_version" ? "placement-policy/0.1" : "scene-package/0.1",
    ];
    for (const value of invalid) {
      assert.equal(formatEvent(EVENT.EDIT_READY, { mode: "fixture", [key]: value }),
        "event=edit_ready mode=fixture", `로그 버전 형식 거부: ${String(value)}`);
    }
  }
});

test("버전 로그 필터는 계약 허용·편집 결과를 바꾸지 않고 cp949·출력 실패에도 안전하다", async () => {
  // 실제 파일은 바꾸지 않는다. 메모리 복제 입력의 버전 필드만 합성 표식으로 바꾼다.
  const altered = rawContract();
  altered.contract_version = "https://invalid.example/TEST_ONLY?X-Amz-Signature=TEST_ONLY";
  assert.equal(readContract(altered).ok, true, "로그 형식 제한은 계약 읽기 정책이 아니다");
  const rawPolicy = JSON.parse(readFileSync(new URL("../src/contracts/placement_policy_draft.json", import.meta.url), "utf8"));
  rawPolicy.contract_version = "한글 TEST_ONLY policy token=TEST_ONLY";
  rawPolicy.applies_to_scene_contract = altered.contract_version;
  const policyRead = readPolicy(rawPolicy, altered.contract_version);
  assert.equal(policyRead.ok, true, "로그 형식 제한은 정책 읽기 정책이 아니다");
  const lines = [];
  const sinks = [
    (line) => lines.push(line),
    (line) => { assert.match(line, /^[\x20-\x7e]+$/); lines.push(line); }, // ASCII는 cp949에도 표현 가능
    () => { throw new Error("TEST_ONLY sink unavailable"); },
  ];
  let expected;
  for (const sink of sinks) {
    const log = createEventLog(sink);
    const result = settleView((await load({ contractRaw: altered, log })).r, null, log);
    assert.equal(result.state, STATE.READY);
    assert.equal(result.editable, true);
    assert.equal(result.contract.version, altered.contract_version, "로그 밖 계약 값은 변경하지 않는다");
    const editor = createEditor({ result, policyRead,
      view: { vehicleIds: () => [], selectedIds: () => [], setSelected() {}, removeVehicle() {} }, log });
    const outcome = { gate: editor.gate(), deleted: editor.requestDelete(), snapshot: editor.snapshot() };
    if (!expected) expected = outcome;
    else assert.deepEqual(outcome, expected, "로그 출력 방식·실패는 편집 판정과 기록에 영향을 주지 않는다");
  }
  assert.ok(expected.gate.ok);
  assert.equal(expected.deleted.ok, false);
  assert.ok(lines.some((line) => line.includes("event=edit_ready")));
  assert.ok(lines.some((line) => line.includes("event=delete_rejected")));
  for (const line of lines) {
    assert.match(line, /^[\x20-\x7e]+$/);
    assert.doesNotMatch(line, /contract_version=|policy_version=|TEST_ONLY|invalid\.example|Signature|token=/);
  }
});

test("로그 줄은 ASCII 이고 검증된 형식의 값만 남기며 장면 값·좌표·URL·문구를 넣지 않는다", async () => {
  const pkg = fixture("synthetic-missing-source.scene.json");
  pkg.scene_id = "동명동 시험\n장면 \"x\"=1";
  pkg.edit_areas[0].polygon = [[123456.789, 654321.987], [1, 1]];
  const stub = logStub();
  await load({ pkg, log: stub.log });
  for (const line of stub.lines) {
    assert.match(line, /^[\x20-\x7e]+$/, line);
    // 필드 경로(edit_areas[0].polygon 등)는 남기되 좌표값·화면 문구·허용 형식 밖 장면 ID 는 남기지 않는다.
    assert.doesNotMatch(line, /123456|654321|출처|없거나|scene_id=/, line);
  }
  // 계약에 없는 장면 종류, 미지원 버전 원값, URL 형태의 장면 ID 는 남기지 않는다.
  const secret = "https://bucket.example/scene.json?X-Amz-Signature=abc&X-Amz-Credential=AKIAXXXX";
  const bad = fixture(BASE);
  bad.source_kind = secret;
  bad.scene_id = secret;
  const badLog = logStub();
  await load({ pkg: bad, log: badLog.log });
  const unsupported = fixture("synthetic-unsupported-version.scene.json");
  unsupported.package_version = secret;
  const unsupportedLog = logStub();
  await load({ pkg: unsupported, log: unsupportedLog.log });
  for (const line of [...badLog.lines, ...unsupportedLog.lines]) {
    assert.doesNotMatch(line, /Signature|Credential|bucket|https/, line);
  }
  assert.ok(badLog.lines.some((l) => l.includes("path=source_kind")), badLog.lines.join("\n"));
  assert.ok(unsupportedLog.lines.some((l) => l.includes("code=UNSUPPORTED_VERSION path=package_version")), unsupportedLog.lines.join("\n"));
  // 문자열이 아닌 식별 값, 배열·객체, 무한수는 키째 버린다.
  const arrayId = fixture(BASE);
  arrayId.scene_id = [[123456.789, 654321.987]];
  arrayId.edit_areas[0].source = undefined;
  const arr = logStub();
  await load({ pkg: arrayId, log: arr.log });
  assert.doesNotMatch(arr.lines.join("\n"), /123456/, "문자열이 아닌 식별 값은 남기지 않는다");
  assert.equal(formatEvent(EVENT.EDIT_READY, { mode: "fixture", message: "화면 문구", url: "https://x/y?sig=1",
    scene_id: [1, 2], error: { name: "x" }, http_status: Infinity }), "event=edit_ready mode=fixture");
  // 별도 형식 제한이 없는 허용 키의 비ASCII 값은 JSON 이스케이프로 되읽는다(DEL·C1·줄 구분자·서로게이트 포함).
  const odd = ["한", String.fromCharCode(0x7f), String.fromCharCode(0x85), String.fromCharCode(0x2028),
    String.fromCodePoint(0x1f600), " =\""].join("");
  const line = formatEvent(EVENT.EDIT_READY, { path: odd });
  assert.match(line, /^[\x20-\x7e]+$/, line);
  assert.equal(JSON.parse(line.slice(line.indexOf("path=") + "path=".length)), odd);
  assert.ok(FIELDS.every((k) => /^[a-z_]+$/.test(k)));
  // 차량 추가 단위에서 placement_* 를 등록했다. 아직 없는 이동 사건 이름으로 미등록 거부를 본다.
  assert.throws(() => formatEvent("not_registered_event", {}), /등록하지 않은 사건/);
});

test("이유가 여러 개여도 장면 식별 값은 첫 줄에만 남긴다", async () => {
  const pkg = fixture(BASE);
  pkg.edit_areas = [1, 2, 3].map((n) => ({ area_id: `a${n}`, polygon: [[0, 0], [1, 0]], value_status: "TEST", source: "s",
    vehicle_heading: { deg: 0, value_status: "TEST", source: "s" } }));
  const stub = logStub();
  await load({ pkg, log: stub.log });
  const blocked = stub.parsed().slice(1);
  assert.equal(blocked.length, 3);
  assert.equal(blocked[0].scene_id, "fixture-straight-road");
  assert.equal(blocked[0].contract_version, "scene-package/0.1-draft");
  assert.ok(blocked.slice(1).every((x) => x.scene_id === undefined && x.contract_version === undefined
    && x.mode === "fixture" && x.code === ISSUE.POLYGON), JSON.stringify(blocked));
});

test("깊게 중첩된 값도 예상 못 한 오류가 아니라 입력 오류로 판정하고 경로와 함께 기록한다", async () => {
  const deep = `${"[".repeat(5000)}"x"${"]".repeat(5000)}`;
  const text = fixtureText(BASE).replace("\"scene-package/0.1-draft\"", deep);
  const stub = logStub();
  const { r } = await load({ text, log: stub.log });
  assert.equal(r.state, STATE.UNSUPPORTED_VERSION);
  assert.deepEqual(paths(r.reasons), ["package_version"]);
  assert.match(r.reasons[0].message, /표시할 수 없는 값/);
  assert.deepEqual(stub.events(), [EVENT.SCENE_LOAD_STARTED, EVENT.INPUT_INVALID]);
  const dims = JSON.parse(fixtureText(BASE));
  dims.vehicle_asset.dimensions_m = "DEEP";
  const dimsText = JSON.stringify(dims).replace("\"DEEP\"", deep);
  const r2 = (await load({ text: dimsText })).r;
  assert.equal(r2.state, STATE.REQUIRED_INPUT_MISSING);
  assert.deepEqual(paths(r2.reasons), ["vehicle_asset.dimensions_m"]);
});

test("요청 거부는 코드와 알려진 모드만 남기고 거부한 경로 원문은 남기지 않는다", () => {
  const cases = [
    ["", "event=request_rejected code=MODE_NOT_SELECTED"],
    ["?mode=demo", "event=request_rejected code=UNKNOWN_MODE"],
    ["?mode=real", "event=request_rejected mode=real code=SCENE_NOT_GIVEN"],
    ["?mode=fixture&scene=https://evil.example/x.json", "event=request_rejected mode=fixture code=SCENE_PATH_REJECTED"],
    ["?mode=fixture&scene=../x.json", "event=request_rejected mode=fixture code=SCENE_PATH_REJECTED"],
  ];
  for (const [search, expected] of cases) {
    const stub = logStub();
    const request = readRequest(search);
    assert.equal(request.ok, false, search);
    logRejectedRequest(request, stub.log);
    assert.deepEqual(stub.lines, [expected], search);
  }
  // 거부 화면의 모드 표시는 리팩터링 전과 같은 짧은 문구다.
  assert.equal(requestModeLabel("fixture"), "합성 시험 모드");
  assert.equal(requestModeLabel("real"), "실제 자료 모드");
  assert.equal(requestModeLabel("demo"), "");
});

test("scene3d 코드가 쓰는 사건 이름은 모두 등록돼 있다", () => {
  const known = new Set(Object.keys(EVENT));
  for (const file of scene3dSources().filter((f) => f.pathname.endsWith(".js"))) {
    for (const [, name] of readFileSync(file, "utf8").matchAll(/\bEVENT\.([A-Z_]+)/g)) {
      assert.ok(known.has(name), `${file.pathname}: EVENT.${name}`);
    }
  }
});

test("scene3d·계약 초안·이 테스트의 원문에 보이지 않는 제어 문자나 비문자가 없다", () => {
  const files = [...scene3dSources(), CONTRACT_URL, new URL(import.meta.url)];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const hit = [...text].findIndex((c) => {
      const code = c.codePointAt(0);
      return (code < 0x20 && code !== 0x0a && code !== 0x09) || code === 0x7f || code === 0xfffe || code === 0xffff;
    });
    assert.equal(hit, -1, `${file.pathname} 의 ${hit}번째 글자`);
  }
});

test("scene3d 안에서 콘솔을 직접 부르는 곳은 사건 로그 모듈뿐이다", () => {
  const root = new URL("../scene3d/", import.meta.url);
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(new URL(`${e.name}/`, dir)) : e.name.endsWith(".js") ? [new URL(e.name, dir)] : []);
  const callers = walk(root).filter((f) => /\bconsole\./.test(readFileSync(f, "utf8")))
    .map((f) => f.pathname.split("/scene3d/")[1]);
  assert.deepEqual(callers, ["core/events.js"]);
});
