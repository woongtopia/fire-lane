// 실제 진입 함수와 로컬 원본 자료를 검사한다. DOM 배치·WebGL 영상 품질 검사는 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
import { inspectCctvReview, trialSettings } from "./review-data.js";
import { deriveRoadDirections } from "./road-directions.js";
import { createDirectionSelection } from "./direction-selection.js";
import { createCameraSearchIndex } from "./camera-search.js";
import { DIRECTION_SHORTCUT_LIMIT } from "./direction-shortcuts.js";
import { cameraGeometry } from "./camera-math.js";
import { inspectGisCandidates } from "../gis/objects.js";

const source = readFileSync(new URL("./main.js", import.meta.url), "utf8");
const inputPaths = new Map([
  ["../gis/generated/site.json", new URL("../gis/generated/site.json", import.meta.url)],
  ["./generated/cameras.json", new URL("./generated/cameras.json", import.meta.url)],
]);
const snapshotOptions = { skip: ![...inputPaths.values()].every(existsSync)
  && "로컬 원본 GIS/GCTV 생성 자료가 없어 실제 진입 검사를 건너뜁니다." };
const plain = (value) => JSON.parse(JSON.stringify(value));

function entryFunction(name) {
  // main.js의 들여쓰기 없는 함수 닫힘까지만 추출한다. 실제 함수 내용은 대체하지 않는다.
  const match = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\r?\\n\\}`));
  assert.ok(match, `진입 함수 추출 지점 확인 필요: ${name}`);
  return match[0];
}

function harness({ siteBytes, cameraBytes } = {}) {
  const bytes = new Map([...inputPaths].map(([url, path]) => [url, readFileSync(path)]));
  if (siteBytes) bytes.set("../gis/generated/site.json", siteBytes);
  if (cameraBytes) bytes.set("./generated/cameras.json", cameraBytes);
  const events = [], requests = [], modules = [], nodes = new Map(), rows = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, { id, dataset: {}, hidden: true, disabled: true,
      attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } });
    return nodes.get(id);
  };
  const context = {
    $, crypto: webcrypto, TextDecoder, Uint8Array,
    site: null, data: null, cameras: [], roadSites: new Map(), selection: null,
    view: null, display: null, buttons: [], directionButtons: [], directionLists: new Map(), searchIndex: [],
    unbindDirectionShortcuts: () => {}, window: {}, DIRECTION_SHORTCUT_LIMIT,
    fetch: async (url, options) => {
      requests.push({ url, options });
      assert.ok(bytes.has(url), `진입 화면이 범위 밖 자료를 요청했습니다: ${url}`);
      return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(bytes.get(url)).buffer };
    },
    inspectCctvReview(...args) { events.push("inspect-cameras"); return inspectCctvReview(...args); },
    deriveRoadDirections(...args) { events.push("derive-directions"); return deriveRoadDirections(...args); },
    createDirectionSelection, createCameraSearchIndex,
    getPhotoReference: () => null,
    populate: () => events.push("populate"),
    placeLabels: () => {}, updateSearch: () => {}, setPreviewCollapsed: () => {},
    bindDirectionShortcuts: () => () => {},
    describeRows(container, values) { rows.set(container.id, plain(values)); },
    createCctvDisplay(_context, { cameras, roadSites }) {
      events.push("create-display");
      assert.equal(cameras, context.cameras);
      assert.equal(roadSites, context.roadSites);
      return { select(siteId, directionId) {
        const direction = roadSites.get(siteId).directions.find((item) => item.id === directionId);
        assert.ok(direction, `표시할 방향이 없습니다: ${directionId}`);
        const config = trialSettings(direction);
        return { config, pose: cameraGeometry(config) };
      } };
    },
    importModule: async (url) => {
      modules.push(url);
      if (url === "../gis/objects.js") return { inspectGisCandidates };
      assert.equal(url, "../view/interim-view.js", "기본 보기 외 동적 모듈을 추가하지 않는다");
      return { createInterimView(_element, options) {
        events.push("create-view");
        options.viewExtension({});
        return {
          showGisCandidates(site) { events.push("show-gis"); context.drawnSite = site; },
          render() { events.push("render"); },
        };
      } };
    },
  };
  const functions = ["readBytes", "sha256", "selectCamera", "selectDirection", "showSelection", "selectedDirectionCount", "main"]
    .map(entryFunction).join("\n").replace(/\bimport\(/g, "importModule(");
  const api = vm.runInNewContext(`${functions}\n({ main, showSelection });`, context, { filename: "cctv-main-entry.js" });
  return { ...api, context, nodes, rows, requests, modules, events, bytes };
}

test("CCTV entry imports and fetches no area expansion loader or generated expansion", () => {
  assert.doesNotMatch(source, /loadExpandedCctvReview|mergeGisExpansion|expansion-review\.js/);
  assert.doesNotMatch(source, /generated\/(?:camera-)?expansion\.json/);
});

test("actual entry loads only GCTV 1–4 scope and renders provenance without camera_expansion", snapshotOptions, async () => {
  const h = harness();
  const originalSite = JSON.parse(h.bytes.get("../gis/generated/site.json"));
  const originalData = JSON.parse(h.bytes.get("./generated/cameras.json"));
  await h.main();
  assert.deepEqual(h.requests.map((request) => request.url).sort(), [...inputPaths.keys()].sort());
  assert.ok(h.requests.every((request) => request.options.cache === "no-store"));
  assert.deepEqual(h.modules.sort(), ["../gis/objects.js", "../view/interim-view.js"]);
  assert.equal(h.context.drawnSite, h.context.site);
  assert.deepEqual(plain(h.context.site), plain(originalSite), "진입 화면이 기존 GIS 도로·건물 범위를 바꾸면 안 된다");
  assert.equal(h.context.site.roads.length, 24);
  assert.equal(h.context.site.buildings.length, 78);
  assert.deepEqual(plain(h.context.data), plain(originalData));
  assert.equal(h.context.data.camera_expansion, undefined);
  assert.deepEqual(plain(h.context.cameras.map((camera) => camera.source_feature_index)), [51, 52, 54, 56]);
  const directionCounts = [...h.context.roadSites.values()].map((site) => site.directions.length);
  assert.deepEqual(directionCounts, [2, 4, 3, 4]);
  assert.equal(directionCounts.reduce((sum, count) => sum + count, 0), 13);
  assert.ok(h.events.indexOf("inspect-cameras") < h.events.indexOf("create-view"));
  assert.equal(h.nodes.get("status").dataset.state, "ready");
  assert.match(h.nodes.get("status").textContent, /GCTV 4곳.*미리보기 13개/);
  for (const [index, camera] of h.context.cameras.entries()) {
    const roadSite = h.context.roadSites.get(camera.id);
    h.context.selection.selectSite(camera.id);
    for (const [directionIndex, direction] of roadSite.directions.entries()) {
      assert.equal(h.showSelection(h.context.selection.selectDirection(directionIndex)), true);
      const info = new Map(h.rows.get("source-info"));
      assert.equal(info.get("표시명 / 출처"), `GCTV ${String(index + 1).padStart(2, "0")} · GIS 자료 출처 CCTV`);
      assert.equal(info.get("장면 SHA-256"), originalData.site_sha256);
      assert.equal(info.get("위치 자료 SHA-256"), originalData.source.sha256);
      assert.equal(info.has("확장 장면 SHA-256"), false);
      assert.equal(info.get("가상 방향 ID"), direction.id);
      const settings = new Map(h.rows.get("camera-settings"));
      assert.match(settings.get("아래로 기울기 · 사용자 조정"), /^20\.0°/);
      assert.equal(trialSettings(direction).tilt_deg, 20);
      for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) assert.equal(camera[field], null);
    }
  }
  assert.deepEqual(plain(h.context.data), plain(originalData), "미리보기 선택이 원본 좌표·광학값을 수정하면 안 된다");
  assert.deepEqual(plain(h.context.site), plain(originalSite));
});

test("raw-byte SHA mismatch rejects the entry before a view or camera display is created", snapshotOptions, async () => {
  const originalSite = readFileSync(inputPaths.get("../gis/generated/site.json"));
  const originalData = readFileSync(inputPaths.get("./generated/cameras.json"));
  const changedData = JSON.parse(originalData);
  changedData.site_sha256 = "f".repeat(64);
  for (const overrides of [
    { siteBytes: Buffer.concat([originalSite, Buffer.from("\n")]) },
    { cameraBytes: Buffer.from(JSON.stringify(changedData)) },
  ]) {
    const h = harness(overrides);
    await assert.rejects(h.main(), /GIS 장면이 바뀌었습니다/);
    assert.deepEqual(h.events, ["inspect-cameras"]);
    assert.deepEqual(h.modules, []);
    assert.equal(h.context.drawnSite, undefined);
    assert.equal(h.context.view, null);
    assert.equal(h.context.display, null);
    assert.equal(h.rows.size, 0);
  }
});
