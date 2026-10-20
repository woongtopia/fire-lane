import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { cameraGeometry } from "../cctv/camera-math.js";
import { trialSettings } from "../cctv/review-data.js";
import { DIRECTION_SHORTCUT_LIMIT } from "../cctv/direction-shortcuts.js";
import { bindIntegratedPreview, buildPreviewDetails } from "./preview-card.js";

// 합성 metadata/DOM 시험이다. 실제 GIS 위치·영상·렌더 품질을 검증하지 않는다.
function selection() {
  const camera = { id: "synthetic-camera", label: "시험시 합성로 3", position: [1, 2],
    lonlat: [127.1234567, 37.7654321], source_feature_index: 17, source_properties: { "촬영방면": "기존 원문" } };
  const direction = { id: "synthetic-direction", label: "북쪽 · 시험도로", position: [4, 6], heading_deg: 24.5,
    source_road_ids: ["synthetic-road-1", "synthetic-road-2"], position_reason: "가까운 도로에 임시 배치한 합성 방향입니다.",
    evidence: { heading_basis: "합성 방향 근거" } };
  const config = trialSettings(direction);
  return { camera, direction, title: `GCTV 3-2 · ${direction.label}`, number: 3, config, pose: cameraGeometry(config),
    roadSite: { trial_position: [100, 200], position_reason: "지점 공통 임시 배치 사유",
      directions: [{ ...direction, id: "synthetic-other-direction" }, direction], evidence: {
      mode: "SYNTHETIC_ROAD_DIRECTIONS", source_building_ids: [],
    } },
    data: { frame: { metric_crs: "EPSG:5186", origin: [200000, 500000] },
      source: { path: "synthetic/cameras.json", sha256: "a".repeat(64) }, site_sha256: "b".repeat(64),
      selection: { meaning: "합성 확장 범위 · 실제 촬영 범위 아님" },
      camera_expansion: { gis_expansion_sha256: "c".repeat(64) } } };
}

function dom() {
  const elements = new Map();
  const documentListeners = new Map();
  const doc = {
    createElement: (tag) => new Element(tag),
    defaultView: { getComputedStyle: () => ({ right: "16px" }) },
    addEventListener: (name, fn) => documentListeners.set(name, fn),
    removeEventListener: (name, fn) => { if (documentListeners.get(name) === fn) documentListeners.delete(name); },
  };
  class Element {
    constructor(tag) {
      Object.assign(this, { tag, ownerDocument: doc, children: [], attributes: {}, listeners: new Map(),
        hidden: false, disabled: false, scrollTop: 0, textContent: "" });
      const values = new Map(), classes = new Set();
      this.style = { getPropertyValue: (name) => values.get(name),
        setProperty: (name, value) => values.set(name, value), removeProperty: (name) => values.delete(name) };
      this.classList = { add: (name) => classes.add(name), remove: (name) => classes.delete(name) };
      this.parentElement = { clientWidth: 900 };
    }
    set innerHTML(value) { assert.fail("HTML 문자열 삽입 금지: " + value); }
    querySelector(selector) { return elements.get(selector.slice(1)) ?? null; }
    setAttribute(name, value) { this.attributes[name] = value; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    removeEventListener(type, fn) { if (this.listeners.get(type) === fn) this.listeners.delete(type); }
    click() { this.listeners.get("click")?.(); }
    getBoundingClientRect() { return { width: Math.min(Number.parseFloat(this.style.getPropertyValue("--preview-width")) || 480, this.parentElement.clientWidth - 32) }; }
    setPointerCapture(id) { this.capture = id; }
    hasPointerCapture(id) { return this.capture === id; }
    releasePointerCapture() { this.capture = null; }
    focus() {}
    emit(name, data) {
      const event = { ...data, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
      this.listeners.get(name)?.(event);
      return event;
    }
  }
  const root = new Element("article");
  root.hidden = true;
  for (const id of ["preview-title", "preview-site", "preview-kicker", "preview-body", "collapse-preview", "camera-settings",
    "trial-position-note", "source-info", "preview-screen", "direction-heading-label", "direction-shortcuts-hint", "preview-resize-handles",
    "preview-resize-left", "preview-resize-top", "preview-resize-corner"]) elements.set(id, new Element("div"));
  elements.get("collapse-preview").disabled = true;
  return { root, elements, documentListeners, get: (id) => elements.get(id) };
}

function installedSelection() {
  const input = selection();
  input.camera = { id: "virtual-cctv-session-105", gctv_number: 105, display_number: 1, session_id: "session",
    label: "가상 CCTV 1", position: [15, 20], position_status: "USER_PLACED_VIRTUAL",
    lonlat: null, source_feature_index: null };
  input.direction = { id: "virtual-cctv-session-105-direction-1", position: [15, 20], heading_deg: 180,
    label: "사용자 지정", source_road_ids: [], evidence: { heading_basis: "USER_ROTATED" } };
  input.roadSite = { trial_position: [15, 20], directions: [input.direction],
    evidence: { position_status: "USER_PLACED_VIRTUAL" } };
  input.title = "가상 CCTV 1 · 사용자 지정";
  input.number = 105;
  input.config = trialSettings(input.direction);
  input.pose = cameraGeometry(input.config);
  return input;
}

test("사용자 설치 CCTV는 같은 광학값과 실제 선택 방향을 표시하고 GIS 등록 출처를 만들지 않는다", () => {
  const input = installedSelection(), before = structuredClone(input);
  const details = buildPreviewDetails(input), sources = new Map(details.sourceRows);
  const original = selection();
  original.config = input.config;
  original.pose = input.pose;
  original.title = input.title;
  assert.deepEqual(details.settingsRows.slice(1), buildPreviewDetails(original).settingsRows.slice(1));
  assert.deepEqual(details.settingsRows[0], ["선택한 가상 CCTV 방향", "가상 CCTV 1 · 사용자 지정"]);
  assert.equal(details.title, "가상 CCTV 1 · 사용자 지정");
  assert.equal(details.site, "가상 CCTV 1");
  assert.equal(sources.get("표시명 / 출처"), "가상 CCTV 1 · 사용자 설치");
  assert.equal(details.settingsRows[1][1], "5.0 m");
  assert.equal(details.settingsRows[2][1], "180.0°");
  assert.equal(details.settingsRows[3][1], "20.0° · 기존보다 위로 10°");
  assert.match(details.settingsRows[4][1], /^60\.0°/);
  assert.match(details.screenLabel, /사용자가 설치/);
  assert.equal(details.directionHeading, "사용자 설치 · 1방향");
  assert.match(details.shortcutHint, /우클릭 드래그/);
  assert.equal(sources.get("로컬 동, 북 (m)"), "15.000, 20.000");
  assert.equal(sources.get("촬영 위치 (동, 북 m)"), "15.000, 20.000");
  assert.match(sources.get("경도, 위도 / 원본 행"), /없음/);
  assert.equal(sources.get("설치 세션 ID"), "session");
  assert.equal(sources.has("위치 자료"), false);
  assert.equal(sources.has("위치 자료 SHA-256"), false);
  assert.equal(sources.has("지점 ID / 원본 행"), false);
  assert.doesNotMatch(details.positionNote, /원본 GIS 지점과/);
  assert.deepEqual(input, before);
});

test("사용자 설치와 등록 GCTV를 번갈아 선택해도 카드 출처와 회전 안내가 섞이지 않는다", () => {
  const d = dom(), card = bindIntegratedPreview({ root: d.root });
  const installed = installedSelection(), registered = selection();
  for (const input of [installed, registered, installed]) {
    assert.equal(card.show(input), true);
    const expected = buildPreviewDetails(input);
    assert.equal(d.get("preview-title").textContent, input.title);
    assert.equal(d.get("preview-kicker").textContent, input === installed
      ? "가상 시점 · 사용자 설치" : "가상 시점 · 설치 위치 미확인");
    assert.equal(d.get("direction-heading-label").textContent, expected.directionHeading);
    assert.equal(d.get("direction-shortcuts-hint").textContent, expected.shortcutHint);
    assert.deepEqual(d.get("source-info").children.map((element) => element.textContent), expected.sourceRows.flat());
  }
  card.dispose();
});

test("가상 CCTV 표시 번호가 없거나 잘못되면 촬영 저장 번호로 대신 표시하지 않는다", () => {
  for (const displayNumber of [undefined, 0, -1, 1.5, "1", NaN]) {
    const input = installedSelection();
    input.camera.display_number = displayNumber;
    assert.throws(() => buildPreviewDetails(input), /가상 CCTV 표시 번호/);
  }
});

for (const directionCount of [2, 6, 12]) test(`확장 GCTV ${directionCount}방향 showSelection의 설정 7개와 출처 24개를 그대로 표시한다`, () => {
  const input = selection(), nodes = new Map();
  input.roadSite.directions = Array.from({ length: directionCount }, (_, i) => ({ ...input.direction, id: `branch-${i}` }));
  if (directionCount === 12) {
    input.roadSite.evidence.source_building_ids = ["gis-building-9503"];
    input.direction.position_reason = "";
  }
  const before = structuredClone(input);
  const source = readFileSync(new URL("../cctv/main.js", import.meta.url), "utf8");
  const start = source.indexOf("function showSelection(chosen) {");
  const end = source.indexOf("\nfunction populate()", start);
  assert.ok(start >= 0 && end > start, "기존 GCTV metadata 경계 확인");
  const context = {
    cameras: [{}, {}, input.camera], roadSites: new Map([[input.camera.id, input.roadSite]]), data: input.data,
    display: { select: () => ({ config: input.config, pose: input.pose }) },
    buttons: [], directionButtons: [], directionLists: new Map(), view: null, DIRECTION_SHORTCUT_LIMIT,
    $: (id) => {
      if (!nodes.has(id)) nodes.set(id, { setAttribute() {} });
      return nodes.get(id);
    },
    setPreviewCollapsed() {}, updateSearch() {}, describeRows: (node, rows) => { node.rows = structuredClone(rows); },
    chosen: { siteId: input.camera.id, direction: input.direction, directionIndex: 1 },
  };
  runInNewContext(`${source.slice(start, end)}\nshowSelection(chosen);`, context);
  const details = buildPreviewDetails(input);
  assert.equal(details.settingsRows.length, 7);
  assert.equal(details.sourceRows.length, 24);
  assert.deepEqual(details.settingsRows, nodes.get("camera-settings").rows);
  assert.deepEqual(details.sourceRows, nodes.get("source-info").rows);
  assert.equal(details.positionNote, nodes.get("trial-position-note").textContent);
  assert.equal(details.title, nodes.get("preview-title").textContent);
  assert.equal(details.site, nodes.get("preview-site").textContent);
  assert.equal(details.directionHeading, nodes.get("direction-heading-label").textContent);
  assert.equal(details.shortcutHint, nodes.get("direction-shortcuts-hint").textContent);
  assert.deepEqual(input, before, "입력 설정·근거를 변경하지 않는다");
});

test("확장 범위와 지문은 전달된 근거를 쓰고 기존 자료에 확장 근거를 만들지 않는다", () => {
  const input = selection();
  let rows = new Map(buildPreviewDetails(input).sourceRows);
  assert.equal(rows.get("목록 선택 기준"), input.data.selection.meaning);
  assert.equal(rows.get("확장 장면 SHA-256"), input.data.camera_expansion.gis_expansion_sha256);
  delete input.data.camera_expansion;
  input.data.selection.meaning = "기존 지점 선별 근거";
  rows = new Map(buildPreviewDetails(input).sourceRows);
  assert.equal(rows.get("목록 선택 기준"), "기존 지점 선별 근거");
  assert.equal(rows.has("확장 장면 SHA-256"), false);
  delete input.data.selection;
  rows = new Map(buildPreviewDetails(input).sourceRows);
  assert.equal(rows.get("목록 선택 기준"), "선택 기준 자료 없음");
});

test("방향 수에 맞춰 단축키 안내를 갱신하고 10번째 이후 방향도 숨기지 않는다", () => {
  const d = dom(), card = bindIntegratedPreview({ root: d.root });
  for (const [count, expected] of [[1, "Shift+1"], [6, "Shift+1~6"],
    [9, "Shift+1~9"], [12, "Shift+1~9 · 전체 방향은 버튼 선택"]]) {
    const input = selection();
    input.roadSite.directions = Array.from({ length: count }, (_, i) => ({ ...input.direction, id: `branch-${i}` }));
    card.show(input);
    assert.equal(d.get("direction-heading-label").textContent, `도로 가지별 ${count}방향 · 임시`);
    assert.equal(d.get("direction-shortcuts-hint").textContent, expected);
    assert.match(new Map(buildPreviewDetails(input).sourceRows).get("방향 구성"), new RegExp(`총 ${count}방향`));
  }
  card.dispose();
});

test("높이·기울기·화각·비율·거리 모두 전달된 config/pose를 사용한다", () => {
  const input = selection();
  Object.assign(input.config, { height_m: 7.2, tilt_deg: 18.4, heading_deg: 123.4,
    horizontal_fov_deg: 72.6, aspect_ratio: 4 / 3, preview_depth_m: 210.75, position: [7, 10] });
  input.pose = cameraGeometry(input.config);
  const { settingsRows, sourceRows, positionNote } = buildPreviewDetails(input);
  assert.equal(settingsRows[1][1], "7.2 m");
  assert.equal(settingsRows[2][1], "123.4°");
  assert.equal(settingsRows[3][1], "18.4° · 기존보다 위로 10°");
  assert.equal(settingsRows[4][1], `72.6° / ${input.pose.vertical_fov_deg.toFixed(1)}°`);
  assert.equal(settingsRows[5][1], "4:3");
  assert.equal(settingsRows[6][1], "210.75 m · 광축 기준");
  assert.equal(new Map(sourceRows).get("임시 촬영 위치 (동, 북 m)"), "7.000, 10.000");
  assert.equal(new Map(sourceRows).get("로컬 동, 북 (m)"), "1.000, 2.000");
  assert.equal(new Map(sourceRows).get("위치 차이 / 조정 사유"), `10.000 m · ${input.direction.position_reason}`);
  assert.match(positionNote, /원본 GIS 지점과 10.0 m 차이/);
  input.config.aspect_ratio = 1;
  assert.equal(buildPreviewDetails(input).settingsRows[5][1], "1:1");
  input.config.aspect_ratio = Math.SQRT2;
  assert.equal(buildPreviewDetails(input).settingsRows[5][1], `${Math.SQRT2}:1`);
});

test("공용 하향 20도 설정을 사용자 조정으로 표시하고 전달된 임시 위치·수평 방향을 유지한다", () => {
  const input = selection(), before = structuredClone(input);
  const details = buildPreviewDetails(input);
  const settings = new Map(details.settingsRows), source = new Map(details.sourceRows);
  assert.equal(input.config.tilt_deg, 20);
  assert.equal(settings.get("아래로 기울기 · 사용자 조정"), "20.0° · 기존보다 위로 10°");
  assert.equal(settings.get("높이 · 지면 위 · 문서 기준"), "5.0 m");
  assert.equal(settings.get("방향 · 북 0°, 시계방향"), "24.5°");
  assert.match(source.get("촬영 설정 근거"), /사용자 요청으로 하향 30°에서 20°로 조정/);
  assert.equal(source.get("촬영값 상태"), "높이는 문서 기준 · 기울기는 사용자 조정 · 화각은 임시값 · 현장 촬영값 미확인");
  assert.equal(source.get("위치 차이 / 조정 사유"), `5.000 m · ${input.direction.position_reason}`);
  assert.deepEqual(input, before);
  for (const path of ["./index.html", "../cctv/index.html"]) {
    const html = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(html, /촬영설정 · 문서 기준 및 사용자 조정/);
    assert.match(html, /기존 하향 30°에서 위로 10° 올려 하향 20°/);
    assert.doesNotMatch(html, /높이·평지 기울기는 촬영설정표/);
  }
});

test("임시 배치와 원본 근거를 구분하고 원본 건물 포함 정보를 현재 시점 가림으로 단정하지 않는다", () => {
  const input = selection();
  let details = buildPreviewDetails(input), info = new Map(details.sourceRows);
  assert.match(details.positionNote, /원본 GIS 지점과 5.0 m 차이/);
  assert.equal(info.has("도로 포함 기준"), false);
  assert.equal(details.directionHeading, "도로 가지별 2방향 · 임시");
  assert.doesNotMatch(details.positionNote, /건물 모형/);
  assert.equal(info.get("위치 자료 SHA-256"), input.data.source.sha256);
  assert.equal(info.get("장면 SHA-256"), input.data.site_sha256);
  assert.match(info.get("방향·배치 상태"), /도로 중앙선 기준 공통 위치 · 교차부·가림 회피 추가 이동 없음 · 실제 설치 위치·방향 미확인/);
  assert.match(info.get("촬영값 상태"), /화각은 임시값 · 현장 촬영값 미확인/);
  assert.match(info.get("원본 촬영방면"), /기존 원문 · 실제 방위각·화각으로 사용하지 않음/);
  input.direction.position_reason = "";
  input.roadSite.evidence.source_building_ids = ["gis-building-9503"];
  delete input.camera.source_properties;
  details = buildPreviewDetails(input); info = new Map(details.sourceRows);
  assert.match(details.positionNote, /지점 공통 임시 배치 사유/);
  assert.doesNotMatch(details.positionNote, /건물 모형|가릴 수/);
  assert.equal(info.get("위치 차이 / 조정 사유"), "5.000 m · 지점 공통 임시 배치 사유");
  assert.equal(info.get("방향 구성"), "연결 도로 가지마다 1방향 · 총 2방향 · 방위가 같아도 별도로 표시");
  assert.equal(info.get("방향 근거 도로"), input.direction.source_road_ids.join(", "));
  assert.equal(details.directionHeading, "도로 가지별 2방향 · 임시");
  assert.match(info.get("원본 촬영방면"), /^자료 없음/);
});

test("비유한 숫자·잘못된 비율·표시 번호는 가짜 값으로 채우지 않는다", () => {
  for (const change of [
    (x) => { x.config.height_m = NaN; }, (x) => { x.config.aspect_ratio = 0; },
    (x) => { x.config.position = [Infinity, 2]; }, (x) => { x.pose.vertical_fov_deg = "32"; },
    (x) => { x.camera.lonlat = [1]; }, (x) => { x.number = 0; },
  ]) {
    const input = selection(); change(input);
    assert.throws(() => buildPreviewDetails(input), TypeError);
  }
});

test("show는 카드를 표시·활성화하고 textContent로 설정·근거를 안전하게 구성한다", () => {
  const d = dom(), input = selection(); let renders = 0;
  input.camera.label = "<img src=x onerror=alert(1)>";
  input.title = "<script>예시</script>";
  const card = bindIntegratedPreview({ root: d.root, onRender: () => renders++ });
  d.get("preview-body").hidden = true; d.get("preview-body").scrollTop = 70;
  assert.equal(card.show(input), true);
  assert.equal(d.root.hidden, false);
  assert.equal(d.get("preview-body").hidden, false);
  assert.equal(d.get("preview-body").scrollTop, 0);
  assert.equal(d.get("collapse-preview").disabled, false);
  assert.equal(d.get("collapse-preview").attributes["aria-expanded"], "true");
  assert.equal(d.get("preview-title").textContent, input.title);
  assert.equal(d.get("preview-site").textContent, input.camera.label);
  assert.match(d.get("preview-screen").attributes["aria-label"], /가까운 도로에 임시 배치한 GCTV 가상 화면/);
  assert.equal(d.get("direction-heading-label").textContent, "도로 가지별 2방향 · 임시");
  assert.equal(d.get("direction-shortcuts-hint").textContent, "Shift+1~2");
  assert.equal(d.get("camera-settings").children.length, 7);
  assert.deepEqual(d.get("camera-settings").children[0].children.map((x) => x.tag), ["dt", "dd"]);
  assert.equal(d.get("camera-settings").children[0].children[1].textContent, input.title);
  assert.equal(d.get("source-info").children.length, 48);
  assert.equal(renders, 1);
  card.dispose();
});

test("접기는 본문과 크기 핸들을 숨기며 방향 재선택은 펼침과 스크롤을 초기화한다", () => {
  const d = dom(); let renders = 0;
  const card = bindIntegratedPreview({ root: d.root, onRender: () => renders++ });
  const button = d.get("collapse-preview"), body = d.get("preview-body");
  button.click(); assert.equal(renders, 0, "초기 disabled 접기는 동작하지 않는다");
  card.show(selection());
  button.click();
  assert.equal(body.hidden, true); assert.equal(d.root.hidden, false);
  assert.equal(d.get("preview-resize-handles").hidden, true);
  assert.equal(button.textContent, "펼치기"); assert.equal(button.attributes["aria-expanded"], "false");
  button.click(); assert.equal(body.hidden, false); assert.equal(button.textContent, "접기");
  button.click(); body.scrollTop = 500; d.root.hidden = true;
  const next = selection(); next.title = "다른 방향";
  card.show(next);
  assert.equal(body.hidden, false); assert.equal(body.scrollTop, 0); assert.equal(d.root.hidden, false);
  assert.equal(d.get("preview-resize-handles").hidden, false);
  assert.equal(button.attributes["aria-expanded"], "true");
  assert.equal(d.get("preview-title").textContent, "다른 방향");
  assert.equal(renders, 5);
  card.dispose(); card.dispose();
  assert.equal(button.listeners.size, 0); assert.equal(button.disabled, true); assert.equal(d.root.hidden, true);
  button.click(); assert.equal(card.show(selection()), false); assert.equal(renders, 5);
  assert.equal(d.documentListeners.size, 0);
  assert.equal(d.get("preview-resize-corner").listeners.size, 0);
});

test("통합 카드도 공용 드래그를 사용하며 방향 전환·접기 후 선택 너비를 유지한다", () => {
  const d = dom(); let renders = 0;
  const card = bindIntegratedPreview({ root: d.root, onRender: () => renders++ });
  card.show(selection());
  const left = d.get("preview-resize-left"), corner = d.get("preview-resize-corner");
  left.emit("pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
  left.emit("pointermove", { pointerId: 1, clientX: 50, clientY: 100 });
  left.emit("pointerup", { pointerId: 1 });
  assert.equal(d.root.style.getPropertyValue("--preview-width"), "530px");
  const event = corner.emit("keydown", { key: "ArrowLeft" });
  assert.equal(event.defaultPrevented, true, "차량 방향키 이동에 전달하지 않는다");
  assert.equal(event.stopped, true);
  assert.equal(d.root.style.getPropertyValue("--preview-width"), "546px");
  d.get("collapse-preview").click();
  card.show(selection());
  assert.equal(d.root.style.getPropertyValue("--preview-width"), "546px");
  assert.equal(renders, 5);
  card.dispose();
});

test("지도 부모의 좁은 폭에 맞추고 Enter 기본 크기 복원도 공용 범위를 지킨다", () => {
  const d = dom(), card = bindIntegratedPreview({ root: d.root });
  card.show(selection());
  const corner = d.get("preview-resize-corner");
  d.root.parentElement.clientWidth = 280;
  corner.emit("keydown", { key: "ArrowLeft", shiftKey: true });
  assert.equal(d.root.style.getPropertyValue("--preview-width"), "248px");
  corner.emit("keydown", { key: "Enter" });
  assert.equal(d.root.style.getPropertyValue("--preview-width"), "248px");
  d.root.parentElement.clientWidth = 900;
  corner.emit("keydown", { key: "Enter" });
  assert.equal(d.root.style.getPropertyValue("--preview-width"), "480px");
  card.dispose();
});

test("불완전한 DOM은 구독 전에 거부하며 설정 오류는 이전 카드 전체를 보존한다", () => {
  const missing = dom(); missing.elements.delete("preview-screen");
  assert.throws(() => bindIntegratedPreview({ root: missing.root }), /preview-screen/);
  assert.equal(missing.get("collapse-preview").listeners.size, 0);
  const d = dom(), card = bindIntegratedPreview({ root: d.root });
  card.show(selection());
  const oldRows = d.get("camera-settings").children;
  const invalid = selection(); invalid.title = "미반영"; invalid.pose.vertical_fov_deg = NaN;
  assert.throws(() => card.show(invalid), TypeError);
  assert.notEqual(d.get("preview-title").textContent, invalid.title);
  assert.equal(d.get("camera-settings").children, oldRows);
  card.dispose();
});

test("화면·도구·상태 높이가 바뀌면 카드 여백을 갱신하고 observer를 정리한다", () => {
  const d = dom(), values = new Map(); let callback, disconnects = 0, renders = 0;
  d.root.style = {
    getPropertyValue: (name) => values.get(name),
    setProperty: (name, value) => values.set(name, value),
    removeProperty: (name) => values.delete(name),
  };
  const scene = { top: 62, bottom: 668 }, toolbar = { bottom: 198 }, status = { top: 556.2 };
  const layout = Object.fromEntries(Object.entries({ scene, toolbar, status })
    .map(([name, rect]) => [name, { getBoundingClientRect: () => rect }]));
  const observed = [];
  class Observer {
    constructor(fn) { callback = fn; }
    observe(element) { observed.push(element); }
    disconnect() { disconnects++; }
  }
  const card = bindIntegratedPreview({ root: d.root, layout, ResizeObserverCtor: Observer, onRender: () => renders++ });
  assert.deepEqual(observed, [layout.scene, layout.toolbar, layout.status]);
  card.show(selection());
  assert.equal(values.get("--preview-top-space"), "148px");
  assert.equal(values.get("--preview-bottom-space"), "124px");
  toolbar.bottom = 220; status.top = 530;
  callback();
  assert.equal(values.get("--preview-top-space"), "170px");
  assert.equal(values.get("--preview-bottom-space"), "150px");
  assert.equal(renders, 2);
  card.dispose(); card.dispose(); callback();
  assert.equal(disconnects, 1); assert.equal(values.size, 0); assert.equal(renders, 2);
});
