// Synthetic address fixtures only: no local snapshot, DOM or selection state.
import test from "node:test";
import assert from "node:assert/strict";
import { createCameraSearchIndex, filterCameraSites } from "./camera-search.js";

function fixture() {
  const cameras = [
    { id: "camera-a", label: "동구 백서로224번길 2" },
    { id: "camera-b", label: "동구 장동로43번길 104" },
    { id: "camera-c", label: "동구 동계천로 162" },
    { id: "camera-d", label: "동구 남문로 7" },
  ];
  const roadSites = new Map([
    ["camera-a", { directions: [
      { id: "a-n", label: "북쪽 · 연결162길", source_road_ids: ["DM-193315-283468-1GLE", "DM00242"] },
      { id: "a-s", label: "남쪽 · 중앙로", source_road_ids: ["DM-193315-283468-1GLE"] },
    ], evidence: { nearest_road_id: "near-road", connector_road_id: "connector-road",
      exclusion_reason: "제외북향로 DM99999", name: "교차연결로" } }],
    ["camera-b", { directions: [
      { id: "b-e", label: "동쪽 · 작은 Road", source_road_ids: ["split-source"] },
      { id: "b-w", label: "서쪽 · 연결224번길", source_road_ids: ["DM00404"] },
    ], evidence: {} }],
    ["camera-c", { directions: [
      { id: "c-n", label: "북쪽 · 후면로", source_road_ids: ["DM00666"] },
      { id: "c-s", label: "남쪽 · 후면로", source_road_ids: ["DM00666"] },
    ], evidence: {} }],
    ["camera-d", { directions: [
      { id: "d-n", label: "북쪽 · 남문로", source_road_ids: ["d-road"] },
      { id: "d-e", label: "동쪽 · 남문로", source_road_ids: ["d-road"] },
      { id: "d-s", label: "남쪽 · 남문로", source_road_ids: ["d-road"] },
    ], evidence: {} }],
  ]);
  return { cameras, roadSites };
}

const create = (input = fixture()) => createCameraSearchIndex(input.cameras, input.roadSites);
const ids = (entries) => entries.map((entry) => entry.cameraId);
const find = (index, query) => filterCameraSites(index, query);
function freezeTree(value) {
  if (value instanceof Map) { for (const item of value.values()) freezeTree(item); }
  else if (value && typeof value === "object") { Object.values(value).forEach(freezeTree); Object.freeze(value); }
  return value;
}

test("road-name address fragments and address numbers match only camera.label", () => {
  const index = create();
  assert.deepEqual(ids(find(index, "224번길")), ["camera-a"]);
  assert.deepEqual(find(index, "224번길")[0].matches, [
    { kind: "address", label: "주소", value: "동구 백서로224번길 2" },
  ]);
  assert.deepEqual(ids(find(index, "162")), ["camera-c"]);
  assert.deepEqual(ids(find(index, "백서로")), ["camera-a"]);
  assert.deepEqual(ids(find(index, "장동로43번길")), ["camera-b"]);
  assert.deepEqual(ids(find(index, "43번길104")), ["camera-b"]);
});

test("bare digit 2 does not match GCTV 02 or every second direction", () => {
  const result = find(create(), "2");
  assert.deepEqual(ids(result), ["camera-a", "camera-c"]);
  assert.deepEqual(result.map((entry) => entry.number), [1, 3]);
  assert.ok(result.every((entry) => entry.matches.every((match) => match.kind === "address")));
});

test("a real source address takes priority over the displayed label", () => {
  const input = fixture();
  input.cameras[0].label = "다른 표제 219";
  input.cameras[0].source_properties = { "소재지도로명주소": "  동구 실제주소로 888  " };
  const index = create(input);
  assert.deepEqual(find(index, "219"), []);
  assert.deepEqual(ids(find(index, "888")), ["camera-a"]);
  assert.deepEqual(find(index, "888")[0].matches, [
    { kind: "address", label: "주소", value: "동구 실제주소로 888" },
  ]);
  assert.deepEqual(ids(find(index, "gtv01")), ["camera-a"]);
});

test("present empty or invalid source addresses never fall back to a numeric display label", () => {
  for (const address of [null, undefined, "", "   ", 219, false, [], {}]) {
    const input = fixture();
    input.cameras[0].label = "주소 미상 CCTV 지점 219";
    input.cameras[0].source_properties = { "소재지도로명주소": address };
    const index = create(input);
    assert.deepEqual(find(index, "219"), []);
    assert.deepEqual(ids(find(index, "gtv 01")), ["camera-a"]);
    assert.equal(index[0].searchFields.some((field) => field.kind === "address"), false);
  }
});

test("legacy labels can be addresses, but generated unknown-address labels cannot supply numbers", () => {
  for (const label of ["주소 미상 CCTV 지점 219", "주소미상cctv지점219", " 주소  미상  CCTV  지점  ２１９ "]) {
    const input = fixture();
    input.cameras[0].label = label;
    input.cameras[0].source_properties = {};
    const index = create(input);
    assert.deepEqual(find(index, "219"), []);
    assert.deepEqual(ids(find(index, "gtv 01-1")), ["camera-a"]);
  }
  const input = fixture();
  input.cameras[0].source_properties = {};
  assert.deepEqual(ids(find(create(input), "224번길")), ["camera-a"]);
});

test("linked road names, GIS IDs, UIDs, direction words and unqualified display numbers are excluded", () => {
  const index = create();
  for (const query of ["중앙로", "작은 Road", "후면로", "교차연결로", "DM00242",
    "DM-193315-283468-1GLE", "DM00404", "near-road", "connector-road", "북쪽", "남쪽", "1-2", "2-2", "gtv", "GCTV"]) {
    assert.deepEqual(find(index, query), [], query);
  }
  assert.ok(index.every((entry) => entry.searchFields.every((field) => ["address", "displayName"].includes(field.kind))));
  assert.ok(index.every((entry) => !Object.hasOwn(entry, "linkedRoadIds")));
});

test("GCTV and legacy gtv aliases use exact original numbers and return uppercase display names", () => {
  const index = create();
  for (const query of ["GCTV03", "GCTV 03", "gctv3", "GcTv 3", "gtv 03", "gtv3", "GTV 3"]) {
    const result = find(index, query);
    assert.deepEqual(ids(result), ["camera-c"]);
    assert.deepEqual(result[0].matches, [{ kind: "displayName", label: "표시명", value: "GCTV 03" }]);
  }
  assert.deepEqual(ids(find(index, "104")), ["camera-b"]);
  for (const query of ["GCTV 04", "gctv4", "gtv 04", "gtv4", "gtv 0004"]) assert.deepEqual(ids(find(index, query)), ["camera-d"]);
  for (const query of ["GCTV0", "GCTV5", "gtv 0", "gtv 5", "gtv 9999999999999999999999"]) assert.deepEqual(find(index, query), []);
});

test("explicit direction aliases require an existing direction and show display-name evidence", () => {
  const index = create();
  for (const query of ["GCTV3-2", "gctv 03-02", "GcTv 3 - 2", "gtv3-2", "gtv 03-02", "gtv 3 - 2"]) {
    const result = find(index, query);
    assert.deepEqual(ids(result), ["camera-c"]);
    assert.deepEqual(result[0].matches, [
      { kind: "displayName", label: "표시명", value: "GCTV 3-2 · 남쪽 · 후면로" },
    ]);
  }
  for (const query of ["GCTV1-0", "gctv1-3", "GCTV4-4", "gtv1-0", "gtv 1-3", "gtv 4-4"]) assert.deepEqual(find(index, query), []);
  const input = fixture();
  input.roadSites.get("camera-c").directions = [];
  assert.deepEqual(find(create(input), "gtv3-1"), []);
  assert.deepEqual(ids(find(create(input), "gtv03")), ["camera-c"]);
});

test("NFKC, case and extra whitespace are normalized while source address values stay intact", () => {
  const index = create();
  assert.deepEqual(ids(find(index, "  ＧＴＶ　０３－０２  ")), ["camera-c"]);
  assert.deepEqual(ids(find(index, "  ＧＣＴＶ　０３－０２  ")), ["camera-c"]);
  assert.deepEqual(ids(find(index, "　동구 \t 백서로　224번길 2  ")), ["camera-a"]);
  assert.deepEqual(ids(find(index, "동구백서로224번길2")), ["camera-a"]);
  assert.deepEqual(ids(find(index, "１６２")), ["camera-c"]);
  const input = fixture();
  input.cameras[0].label = "동구 Maple로 7";
  assert.deepEqual(ids(find(create(input), "MAPLE로")), ["camera-a"]);
});

test("alias plus address words are ANDed, with deduplicated address and display-name matches", () => {
  const index = create();
  const result = find(index, "GCTV 03-02 동구 162 162");
  assert.deepEqual(ids(result), ["camera-c"]);
  assert.deepEqual(result[0].matches, [
    { kind: "displayName", label: "표시명", value: "GCTV 3-2 · 남쪽 · 후면로" },
    { kind: "address", label: "주소", value: "동구 동계천로 162" },
  ]);
  assert.deepEqual(find(index, "gtv 03-02 동구 162 162"), result);
  for (const query of ["gtv 01 162", "gtv 03-02 후면로", "gtv 03 남쪽", "백서로 104", "gtv 01 gtv 04"]) {
    assert.deepEqual(find(index, query), [], query);
  }
});

test("road metadata is never read for indexing or general matching", () => {
  const input = fixture();
  const roadSite = input.roadSites.get("camera-a");
  Object.defineProperty(roadSite, "evidence", { get() { throw new Error("road evidence must not be read"); } });
  Object.defineProperty(roadSite.directions[0], "source_road_ids", { get() { throw new Error("road IDs must not be read"); } });
  assert.deepEqual(ids(find(create(input), "224번길")), ["camera-a"]);
});

test("zero matches and clearing restore the original order without renumbering", () => {
  const index = create();
  assert.deepEqual(find(index, "없는주소"), []);
  assert.deepEqual(find(index, "남문로").map((entry) => entry.number), [4]);
  assert.deepEqual(find(index, "동구").map((entry) => entry.number), [1, 2, 3, 4]);
  const restored = find(index, " \t　 ");
  assert.deepEqual(ids(restored), ["camera-a", "camera-b", "camera-c", "camera-d"]);
  assert.deepEqual(restored.map((entry) => entry.number), [1, 2, 3, 4]);
  assert.ok(restored.every((entry) => entry.matches.length === 0));
  assert.deepEqual(find([], "162"), []);
});

test("index creation and filtering do not modify inputs or selection-related records", () => {
  const input = fixture();
  const before = structuredClone(input);
  freezeTree(input);
  const index = create(input);
  const indexBefore = structuredClone(index);
  freezeTree(index);
  const result = find(index, "gtv 04");
  assert.notEqual(result[0], index[3]);
  result[0].number = 99;
  result[0].matches.push({ kind: "address", label: "주소", value: "changed" });
  assert.deepEqual(index, indexBefore);
  assert.deepEqual(input, before);
  assert.equal(find(index, "gtv 04")[0].number, 4);
});


test("name-only search separates registered and installed numbers while retaining displayed addresses", () => {
  const input = fixture();
  const virtual = { id: "virtual-session-a-105", position_status: "USER_PLACED_VIRTUAL",
    display_number: 1, gctv_number: 105, label: "가상 CCTV 1" };
  input.cameras.push(virtual, { ...virtual, id: "virtual-session-a-106", display_number: 10, gctv_number: 106 });
  for (const camera of input.cameras.slice(4)) input.roadSites.set(camera.id, {
    directions: [{ id: `${camera.id}-1`, label: "사용자 지정" }],
  });
  const original = structuredClone(input);
  const index = createCameraSearchIndex(input.cameras, input.roadSites, {namesOnly: true});
  assert.equal(index[0].address, "동구 백서로224번길 2");
  assert.equal(index[4].displayName, "가상 CCTV 1");
  assert.equal(index[4].address, "");
  assert.ok(index.every(entry => entry.searchFields.every(field => field.kind !== "address")));
  for (const query of ["1", "０１"]) assert.deepEqual(ids(find(index, query)), ["camera-a", virtual.id]);
  for (const query of ["GCTV1", "GCTV 01", " gtv 1-2 "]) assert.deepEqual(ids(find(index, query)), ["camera-a"]);
  for (const query of ["cctv1", "CCTV 1", "가상 CCTV 1", " 가상  ＣＣＴＶ　０１ ", "CCTV 1-1"]) {
    assert.deepEqual(ids(find(index, query)), [virtual.id], query);
  }
  assert.deepEqual(ids(find(index, "CCTV")), input.cameras.slice(4).map(camera => camera.id));
  assert.deepEqual(ids(find(index, "가상")), input.cameras.slice(4).map(camera => camera.id));
  assert.deepEqual(ids(find(index, "GCTV")), input.cameras.slice(0, 4).map(camera => camera.id));
  for (const query of ["백서로", "224번길", "162", "105", "CCTV 105", "GCTV 1 백서로", "북쪽", "CCTV 1-2", "GCTV 0", "가상 CCTV 0", "1foo"]) {
    assert.deepEqual(find(index, query), [], query);
  }
  assert.deepEqual(input, original);
});
