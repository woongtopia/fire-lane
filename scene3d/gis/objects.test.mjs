import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createGisObjects, inspectGisCandidates } from "./objects.js";
import { createRoadPlacement } from "../vehicles/playground/road-placement.js";

// 좌표 검증용 합성 입력이다. 실제 GIS 정확도·현장 검증을 대신하지 않는다.
function candidate() {
  return {
    kind: "REAL_GIS_REVIEW",
    frame: { source_crs: "EPSG:4326", metric_crs: "EPSG:5186", origin: [200000, 500000],
      units: "m", ground_axes: ["east", "north"], height_axis: "up" },
    roads: [{ id: "r1", source_id: "test-road", points: [[0, 0], [30, 0]], selected: true }],
    buildings: [{ id: "b1", source_id: "test-building", height_m: null, polygons: [
      [[[2, 2], [12, 2], [12, 12], [2, 12], [2, 2]],
        [[4, 4], [8, 4], [8, 8], [4, 8], [4, 4]]],
      [[[15, 3], [19, 3], [19, 7], [15, 7], [15, 3]]],
    ] }],
    landmarks: [{ id: "origin", label: "원점", point: [0, 0], source_id: "test-origin" }],
    bounds: [0, 0, 30, 12],
  };
}

test("구멍과 분리된 건물 면 좌표를 검사하며 원본·미확인 높이를 바꾸지 않는다", () => {
  const data = candidate();
  const before = structuredClone(data);
  const result = inspectGisCandidates(data);
  assert.deepEqual(result.bounds, [0, 0, 30, 12]);
  assert.equal(result.points.length, 18);
  assert.deepEqual(data, before);
  assert.equal(data.buildings[0].height_m, null);
});

test("그릴 좌표가 없으면 Three 객체를 만들기 전에 거부한다", () => {
  const data = { ...candidate(), roads: [], buildings: [], landmarks: [] };
  const noThree = new Proxy({}, { get() { assert.fail("잘못된 입력으로 Three를 호출했다"); } });
  assert.throws(() => createGisObjects(noThree, data), /그릴 좌표가 없다/);
});

test("도로·내부 구멍·다중면·표식 어디에 있든 비유한 좌표를 거부한다", () => {
  const corruptions = [
    (d) => { d.roads[0].points[1][0] = NaN; },
    (d) => { d.buildings[0].polygons[0][1][2][1] = Infinity; },
    (d) => { d.buildings[0].polygons[1][0][2][0] = "19"; },
    (d) => { d.landmarks[0].point = [0]; },
  ];
  for (const corrupt of corruptions) {
    const data = candidate();
    corrupt(data);
    assert.throws(() => inspectGisCandidates(data), /유한한 \[동, 북\]/);
  }
});

test("빈 도로·건물 면과 면적 없는 링을 카메라 맞춤 전에 거부한다", () => {
  const corruptions = [
    (d) => { d.roads[0].points = []; },
    (d) => { d.buildings[0].polygons = []; },
    (d) => { d.buildings[0].polygons[0] = []; },
    (d) => { d.buildings[0].polygons[0][1] = [[1, 1], [2, 2], [3, 3]]; },
  ];
  for (const corrupt of corruptions) {
    const data = candidate();
    corrupt(data);
    assert.throws(() => inspectGisCandidates(data), /GIS 검토 자료 오류/);
  }
});

test("좌표 기준·bounds 오류와 잘못된 높이를 받아들이지 않는다", () => {
  const corruptions = [
    (d) => { d.frame.units = "deg"; },
    (d) => { d.frame.origin[0] = Infinity; },
    (d) => { d.frame.ground_axes = ["north", "east"]; },
    (d) => { d.bounds[1] = NaN; },
    (d) => { d.bounds = [30, 12, 0, 0]; },
    (d) => { d.buildings[0].height_m = 0; },
  ];
  for (const corrupt of corruptions) {
    const data = candidate();
    corrupt(data);
    assert.throws(() => inspectGisCandidates(data), /GIS 검토 자료 오류/);
  }
});

function withBuildingHeight(status = "GIS_FLOORS_ESTIMATE", height = 6.6) {
  const data = candidate();
  const registered = status === "REGISTERED_HEIGHT";
  const ledger = registered || status === "LEDGER_FLOORS_ESTIMATE";
  Object.assign(data.buildings[0], {
    height_m: height, height_status: status,
    height_source: {
      kind: ledger ? "building_ledger" : "gis_floors",
      source_field: registered ? "높이(m)" : ledger ? "지상층수" : "flo",
      source_value: registered ? String(height) : ledger ? "2" : 2,
      floors: registered ? null : 2, height_per_floor_m: registered ? null : 3.3,
      ledger_file_name: ledger ? "synthetic-ledger.csv" : null,
      ledger_sha256: ledger ? "a".repeat(64) : null,
      row_number: ledger ? 2 : null, record_pk: ledger ? "test-record-1" : null,
      match: { status: ledger ? "MATCHED" : "UNMATCHED", reason: "합성 시험 근거" },
    },
  });
  return data;
}

test("대장 높이·대장 층수·GIS 층수는 근거를 유지하며 최대 미터 높이를 돌려준다", () => {
  for (const status of ["REGISTERED_HEIGHT", "LEDGER_FLOORS_ESTIMATE", "GIS_FLOORS_ESTIMATE"]) {
    const data = withBuildingHeight(status);
    const before = structuredClone(data);
    const result = inspectGisCandidates(data);
    assert.equal(result.maxHeight, 6.6);
    assert.deepEqual(result.bounds, [0, 0, 30, 12]);
    assert.deepEqual(data, before);
  }
  const data = withBuildingHeight("REGISTERED_HEIGHT", 17.3);
  assert.equal(inspectGisCandidates(data).maxHeight, 17.3);
});

test("기존 null과 명시한 UNKNOWN_HEIGHT만 평면으로 허용한다", () => {
  const data = candidate();
  assert.equal(inspectGisCandidates(data).maxHeight, 0);
  data.buildings[0].height_status = "unknown_actual_height";
  assert.equal(inspectGisCandidates(data).maxHeight, 0);
  Object.assign(data.buildings[0], { height_status: "UNKNOWN_HEIGHT", height_source: {
    kind: "unknown", source_field: null, source_value: null, floors: null, height_per_floor_m: null,
  } });
  assert.equal(inspectGisCandidates(data).maxHeight, 0);
  data.buildings[0].height_source.floors = 1;
  assert.throws(() => inspectGisCandidates(data), /미확인 높이·출처가 맞지 않는다/);
});

test("잘못된 양수 높이·상태·출처와 계산 불일치는 Three 자원 생성 전에 거부한다", () => {
  const corruptions = [
    (b) => { b.height_m = NaN; }, (b) => { b.height_m = Infinity; },
    (b) => { b.height_m = "6.6"; }, (b) => { b.height_m = 0; }, (b) => { b.height_m = -1; },
    (b) => { b.height_status = "TEMPORARY_ONE_FLOOR"; },
    (b) => { b.height_status = "REGISTERED_HEIGHT"; },
    (b) => { b.height_source = null; },
    (b) => { b.height_source.kind = "unknown"; },
    (b) => { b.height_source.source_field = "h"; },
    (b) => { b.height_source.source_value = "2"; },
    (b) => { b.height_source.source_value = 3; },
    (b) => { b.height_source.floors = 0; },
    (b) => { b.height_source.height_per_floor_m = Infinity; },
    (b) => { b.height_m = 66; },
    (b) => { b.height_m = null; },
  ];
  const noThree = new Proxy({}, { get() { assert.fail("잘못된 높이로 Three를 호출했다"); } });
  for (const corrupt of corruptions) {
    const data = withBuildingHeight();
    corrupt(data.buildings[0]);
    assert.throws(() => createGisObjects(noThree, data), /GIS 검토 자료 오류/);
  }
  for (const sourceValue of ["", "NaN", "0", "-4", "100"]) {
    const data = withBuildingHeight("REGISTERED_HEIGHT");
    data.buildings[0].height_source.source_value = sourceValue;
    assert.throws(() => createGisObjects(noThree, data), /GIS 검토 자료 오류/);
  }
});

// Three 명령 경계와 자원 소유권을 기록하는 대역이다. 실제 삼각분할·조명은 브라우저에서 확인한다.
function recordingThree({ failMaterialAt = 0 } = {}) {
  const resources = [], groups = [];
  let materialCount = 0;
  class Resource {
    constructor() { this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; }
  }
  class Group {
    constructor() { this.children = []; this.userData = {}; groups.push(this); }
    add(object) { this.children.push(object); }
    traverse(fn) { fn(this); this.children.forEach(fn); }
    clear() { this.children.length = 0; }
  }
  class Path {
    constructor() { this.points = []; }
    moveTo(x, y) { this.points.push([x, y]); }
    lineTo(x, y) { this.points.push([x, y]); }
    closePath() { this.closed = true; }
  }
  class Shape extends Path { constructor() { super(); this.holes = []; } }
  class Geometry extends Resource {
    constructor(shape, options) { super(); this.shape = shape; this.options = options; this.transforms = []; }
    rotateX(angle) { this.transforms.push(["rotateX", angle]); return this; }
    translate(x, y, z) { this.transforms.push(["translate", x, y, z]); return this; }
    setFromPoints(points) { this.points = points; return this; }
  }
  class ExtrudeGeometry extends Geometry {}
  class ShapeGeometry extends Geometry {}
  class Material extends Resource { constructor(options) { super(); Object.assign(this, options); } }
  class MeshStandardMaterial extends Material {
    constructor(options) {
      if (++materialCount === failMaterialAt) throw new Error("합성 재질 생성 실패");
      super(options);
    }
  }
  class Mesh {
    constructor(geometry, material) { this.geometry = geometry; this.material = material; this.userData = {}; }
  }
  class Vector3 { constructor(x, y, z) { Object.assign(this, { x, y, z }); } }
  return {
    resources, groups,
    api: { Group, Shape, Path, Vector3, ExtrudeGeometry, ShapeGeometry, MeshStandardMaterial,
      BufferGeometry: Geometry, EdgesGeometry: Geometry, Mesh, Line: Mesh, LineSegments: Mesh, LineLoop: Mesh,
      MeshBasicMaterial: Material, LineBasicMaterial: Material, DoubleSide: 2 },
  };
}

test("교차로 표시 전용 면은 회색 메시만 만들고 폭 면·도색·배치 자료를 늘리지 않는다", () => {
  const data = candidate();
  data.roads[0].selected = false;
  data.roads[0].width_display = { status: "MISSING_WIDTH", width_m: null, polygons: [] };
  data.roads[0].source_properties = { width_min_m: null, verdict: "unknown", unknown_reason: "width" };
  data.buildings = []; data.landmarks = [];
  const before = structuredClone(data);
  const review = { kind: "JUNCTION_DISPLAY_ONLY", version: 1, sources: [{ path: "fixture", sha256: "a".repeat(64) }],
    patches: [{ id: "patch", seg_uid: "test-road", label: "합성 교차로", display_only: true, width_status: "UNKNOWN",
      expected_centerline_5186: [[200000, 500000], [200030, 500000]], metric_geometry: { type: "Polygon",
        coordinates: [[[200000, 499998], [200030, 499998], [200030, 500002], [200000, 500002], [200000, 499998]]] } }] };
  const spy = recordingThree();
  const result = createGisObjects(spy.api, data, { junctionDisplayReview: review });
  const mesh = result.group.children.find((object) => object.userData.role === "gis_junction_display_only");
  assert.ok(mesh);
  assert.equal(mesh.visible, true);
  assert.equal(mesh.material.color, 0x8b949e);
  assert.equal(mesh.userData.widthM, null);
  assert.equal(mesh.userData.widthStatus, "UNKNOWN");
  assert.equal(mesh.userData.displayOnly, true);
  assert.equal(result.group.children.some((object) => ["gis_min_width_band", "gis_road_junction_band", "gis_min_width_edge"].includes(object.userData.role)), false);
  assert.deepEqual(result.group.userData.roadBoundarySegments, []);
  for (const roads of Object.values(result.roadDisplay)) {
    assert.equal(roads.length, 1);
    assert.equal(createRoadPlacement(roads).check([[1, -1], [2, -1], [2, 1], [1, 1]]).ok, false);
  }
  assert.deepEqual(data, before);
});

test("돌출은 원본 다중면·구멍을 보존하고 depth m을 양의 y축으로 옮긴다", () => {
  const data = withBuildingHeight("REGISTERED_HEIGHT", 17.3);
  data.roads = []; data.landmarks = [];
  const before = structuredClone(data);
  const spy = recordingThree();
  const result = createGisObjects(spy.api, data);
  const meshes = result.group.children.filter((o) => o.userData.role === "gis_building");
  assert.equal(result.maxHeight, 17.3);
  assert.equal(meshes.length, 2);
  for (const [index, mesh] of meshes.entries()) {
    const rings = data.buildings[0].polygons[index];
    assert.deepEqual(mesh.geometry.shape.points, rings[0]);
    assert.deepEqual(mesh.geometry.shape.holes.map((h) => h.points), rings.slice(1));
    assert.deepEqual(mesh.geometry.options, { depth: 17.3, bevelEnabled: false, steps: 1 });
    assert.deepEqual(mesh.geometry.transforms, [["rotateX", -Math.PI / 2], ["translate", 0, 0.02, 0]]);
    assert.equal(mesh.material.color, 0x7faea4);
    assert.ok(mesh.material instanceof spy.api.MeshStandardMaterial);
    assert.equal(mesh.userData.id, "b1");
    assert.equal(mesh.userData.sourceId, "test-building");
    assert.equal(mesh.userData.height_m, 17.3);
    assert.equal(mesh.userData.height_status, "REGISTERED_HEIGHT");
    assert.deepEqual(mesh.userData.height_source, data.buildings[0].height_source);
    assert.equal(mesh.userData.fixed, true);
    assert.equal(mesh.userData.editable, false);
  }
  assert.deepEqual(data, before);
  // 성공한 자원은 모두 content에 붙일 반환 트리 안에 있다. 기존 disposeTree가 정리할 수 있다.
  const attachedResources = new Set();
  result.group.traverse((o) => {
    if (o.geometry) attachedResources.add(o.geometry);
    if (o.material) attachedResources.add(o.material);
  });
  assert.equal(attachedResources.size, spy.resources.length);
  assert.ok(spy.resources.every((r) => r.disposals === 0));
});

test("사진 보완은 원본 교회를 보존한 별도 도형이며 확대 범위에 주변 건물도 포함한다", () => {
  const data = JSON.parse(readFileSync(new URL("./generated/site.json", import.meta.url), "utf8"));
  data.roads = []; data.landmarks = [];
  data.buildings = data.buildings.filter((building) => building.source_id === 34488);
  const before = structuredClone(data);
  const sourceOnly = createGisObjects(recordingThree().api, data);
  assert.equal(sourceOnly.group.children.filter((object) => object.userData.role === "gis_building").length, 1);
  assert.equal(sourceOnly.maxHeight, 3.3);
  const spy = recordingThree();
  const result = createGisObjects(spy.api, data, { photoReference: true });
  const meshes = result.group.children.filter((object) => object.userData.role === "gis_building");
  const original = meshes.find((object) => object.userData.photoReplaced);
  const parts = meshes.filter((object) => object.userData.photoReference?.kind === "photo_partition");
  const added = meshes.filter((object) => object.userData.photoReference?.kind === "gis_context");
  assert.equal(original.geometry.options.depth, 3.3);
  assert.deepEqual(parts.map((object) => object.geometry.options.depth), [14.93, 6.6]);
  assert.equal(added.length, 10);
  [...parts, ...added].forEach((object) => {
    assert.equal(object.visible, false);
    assert.equal(object.userData.fixed, true);
    assert.equal(object.userData.editable, false);
    assert.ok(object.geometry.shape.points.every(([e, n]) => e >= result.bounds[0] && e <= result.bounds[2]
      && n >= result.bounds[1] && n <= result.bounds[3]));
  });
  assert.ok(result.bounds[2] >= 134.27);
  assert.ok(result.maxHeight >= 14.93);
  assert.deepEqual(data, before);
});

test("층수 추정은 베이지색 돌출이고 null 높이는 평면 도형을 유지한다", () => {
  for (const raised of [true, false]) {
    const data = raised ? withBuildingHeight() : candidate();
    data.roads = []; data.landmarks = [];
    const spy = recordingThree();
    const { group } = createGisObjects(spy.api, data);
    const role = raised ? "gis_building" : "gis_building_footprint";
    const mesh = group.children.find((o) => o.userData.role === role);
    assert.equal(mesh.material.color, raised ? 0xd8cbb5 : 0xe5d8c2);
    assert.ok(mesh.geometry instanceof (raised ? spy.api.ExtrudeGeometry : spy.api.ShapeGeometry));
    assert.equal(mesh.userData.height_m, raised ? 6.6 : null);
  }
});

test("돌출 생성 중 실패하면 붙인 자원과 아직 붙이기 전 자원을 한 번씩 정리한다", () => {
  const data = withBuildingHeight();
  data.roads = []; data.landmarks = [];
  const before = structuredClone(data);
  const spy = recordingThree({ failMaterialAt: 2 });
  assert.throws(() => createGisObjects(spy.api, data), /합성 재질 생성 실패/);
  assert.ok(spy.resources.length > 4);
  assert.ok(spy.resources.every((r) => r.disposals === 1));
  assert.equal(spy.groups[0].children.length, 0);
  assert.deepEqual(data, before);
});

function withWidthBand() {
  const data = candidate();
  data.roads[0].width_display = {
    status: "GIS_DERIVED_MIN_WIDTH", width_m: 4, source_field: "width_min_m",
    source: "ngii1k", field_verified: false,
    polygons: [[[[0, -2], [30, -2], [30, 2], [0, 2], [0, -2]]]],
  };
  return data;
}

test("GIS 등폭 모형의 양옆 좌표를 카메라 범위에 포함하고 원본 중심선을 유지한다", () => {
  const data = withWidthBand();
  const before = structuredClone(data);
  const result = inspectGisCandidates(data);
  assert.deepEqual(result.bounds, [0, -2, 30, 12]);
  assert.deepEqual(data, before);
  assert.equal(data.roads[0].width_display.field_verified, false);
});

test("현장 실측 출처의 4.47m 도로를 생성하고 원본 제원·확인 상태를 보존한다", () => {
  const data = withWidthBand();
  data.buildings = []; data.landmarks = [];
  const road = data.roads[0];
  road.selected = false;
  road.source_properties = { width_min_m: 4.47, width_src: "field", width_verified: true, width_cov: null };
  Object.assign(road.width_display, { width_m: 4.47, source: "field", field_verified: true,
    polygons: [[[[0, -2.235], [30, -2.235], [30, 2.235], [0, 2.235], [0, -2.235]]]] });
  const before = structuredClone(data);
  assert.deepEqual(inspectGisCandidates(data).bounds, [0, -2.235, 30, 2.235]);
  const { group } = createGisObjects(recordingThree().api, data);
  const band = group.children.find((object) => object.userData.role === "gis_min_width_band");
  assert.equal(band.userData.widthM, 4.47);
  assert.deepEqual(band.geometry.shape.points, before.roads[0].width_display.polygons[0][0]);
  assert.deepEqual(data, before);
});

test("도로 중심선의 표시 폭과 실제 양쪽 면 경계를 표시선에 전달하고 원본을 보존한다", () => {
  const data = withWidthBand();
  data.buildings = []; data.landmarks = [];
  data.roads[0].selected = false;
  data.roads.push({ id: "unknown", source_id: "unknown-source", points: [[40, 0], [50, 0]], selected: false });
  const before = structuredClone(data);
  const { group } = createGisObjects(recordingThree().api, data);
  const centers = group.children.filter((object) => object.userData.role === "gis_road_centerline");
  assert.equal(centers.length, 2);
  assert.deepEqual(centers.map(({ userData }) => [userData.sourceId, userData.widthM, userData.widthStatus]), [
    ["test-road", 4, "GIS_DERIVED_MIN_WIDTH"], ["unknown-source", null, "MISSING_WIDTH"],
  ]);
  const boundaries = group.userData.roadBoundarySegments;
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].id, "r1");
  assert.equal(boundaries[0].sourceId, "test-road");
  assert.equal(boundaries[0].widthM, 4);
  assert.equal(boundaries[0].widthStatus, "GIS_DERIVED_MIN_WIDTH");
  assert.equal(boundaries[0].segments.length, 2);
  for (const [a, b] of boundaries[0].segments) {
    assert.equal(a[1], b[1]);
    assert.equal(Math.abs(a[1]), 2);
    assert.equal(Math.abs(a[0] - b[0]), 30);
  }
  assert.deepEqual(data, before);
});

test("짧고 넓은 접속부도 GIS 원본 폭·도형 그대로 렌더링하고 배치에 사용한다", () => {
  const data = candidate();
  data.buildings = []; data.landmarks = [];
  const road = (id, start, end, width) => ({
    id, source_id: `source-${id}`, points: [[start, 0], [end, 0]], selected: false,
    width_display: {
      status: "GIS_DERIVED_MIN_WIDTH", width_m: width, source_field: "width_min_m",
      source: "ngii1k", field_verified: false,
      polygons: [[[[start, -width / 2], [end, -width / 2], [end, width / 2],
        [start, width / 2], [start, -width / 2]]]],
    },
  });
  // 현장 정확도 대신 GIS 입력과 렌더링·배치 면의 동일성을 검사하는 합성 입력이다.
  data.roads = [road("west", -30, 0, 13), road("junction", 0, 8, 50), road("east", 8, 38, 13)];
  const before = structuredClone(data);
  const { group } = createGisObjects(recordingThree().api, data);
  const originals = group.children.filter((object) => object.userData.role === "gis_min_width_band");
  assert.equal(originals.length, 3);
  assert.equal(group.children.some((object) => object.userData.role === "gis_road_junction_band"), false);
  assert.equal(group.userData.roadJunctionAdjustments, undefined);
  const original = originals.find((object) => object.userData.id === "junction");
  assert.deepEqual(original.geometry.shape.points, before.roads[1].width_display.polygons[0][0]);
  assert.equal(original.userData.widthM, 50);
  for (const band of originals) {
    const source = before.roads.find((road) => road.id === band.userData.id);
    assert.notEqual(band.visible, false, "GIS 원본 면을 숨기지 않는다");
    assert.equal(band.userData.junctionReplaced, undefined);
    assert.equal(band.userData.widthM, source.width_display.width_m);
    assert.equal(band.userData.widthStatus, "GIS_DERIVED_MIN_WIDTH");
    assert.deepEqual(band.geometry.shape.points, source.width_display.polygons[0][0]);
  }
  const boundaries = group.userData.roadBoundarySegments;
  const junctionBoundary = boundaries.find((boundary) => boundary.id === "junction");
  assert.equal(junctionBoundary.widthM, 50);
  assert.ok(junctionBoundary.segments.flat().some(([, north]) => Math.abs(north) === 25));
  const placement = createRoadPlacement(data.roads);
  assert.equal(placement.check([[2, 15], [6, 15], [6, 20], [2, 20]]).ok, true,
    "이전에 잘려 나갔던 원본 접속부 면에도 배치할 수 있다");
  assert.equal(placement.check([[2, 24], [6, 24], [6, 26], [2, 26]]).ok, false);
  const center = group.children.find((object) => object.userData.role === "gis_road_centerline"
    && object.userData.id === "junction");
  assert.equal(center.userData.widthM, 50);
  assert.deepEqual(center.geometry.points.map(({ x, z }) => [x, z === 0 ? 0 : -z]), before.roads[1].points);
  assert.deepEqual(data, before);
  // 표시 객체·경계선을 변경해도 GIS 입력에 역으로 쓰이지 않는다.
  original.geometry.shape.points[0][1] = 1000;
  boundaries.find((boundary) => boundary.segments.length).segments[0][0][1] = 1000;
  assert.deepEqual(data, before);
});

test("수동 width_review가 남은 장면은 GIS 원본과 혼합해 표시하지 않고 로딩 전에 거부한다", () => {
  for (const review of [null, {}, { status: "USER_MAP_WIDTH_ESTIMATE", width_m: 9.75 }]) {
    const data = withWidthBand();
    data.roads[0].width_review = review;
    const before = structuredClone(data);
    const noThree = new Proxy({}, { get() { assert.fail("제거된 수동 보정 입력으로 Three를 호출했다"); } });
    assert.throws(() => createGisObjects(noThree, data), /제거된 수동/);
    assert.deepEqual(data, before);
  }
});

test("주변 도로에도 같은 미터 폭 검증과 카메라 범위를 적용한다", () => {
  const data = withWidthBand();
  data.roads[0].selected = false;
  data.roads[0].width_display.width_m = 49.87;
  data.roads[0].width_display.polygons = [[[[0, -24.935], [30, -24.935], [30, 24.935], [0, 24.935], [0, -24.935]]]];
  const before = structuredClone(data);
  assert.deepEqual(inspectGisCandidates(data).bounds, [0, -24.935, 30, 24.935]);
  assert.deepEqual(data, before);
  data.roads[0].width_display.width_m = -1;
  assert.throws(() => inspectGisCandidates(data), /폭·출처가 유효하지 않다/);
});

test("폭 미확인 상태는 중심선만 허용하고 잘못된 폭·출처·밴드 형상을 거부한다", () => {
  for (const status of ["MISSING_WIDTH", "INVALID_WIDTH", "MISSING_SOURCE"]) {
    const data = candidate();
    data.roads[0].width_display = { status, width_m: null, polygons: [] };
    assert.deepEqual(inspectGisCandidates(data).bounds, [0, 0, 30, 12]);
    data.roads[0].width_display.polygons = withWidthBand().roads[0].width_display.polygons;
    assert.throws(() => inspectGisCandidates(data), /유효한 폭이 없는/);
  }
  const corruptions = [
    (w) => { w.width_m = 0; },
    (w) => { w.width_m = "4"; },
    (w) => { w.width_m = Infinity; },
    (w) => { w.source = "unknown"; },
    (w) => { w.source_field = "width_max_m"; },
    (w) => { w.polygons = []; },
    (w) => { w.polygons[0][0][1][0] = NaN; },
  ];
  for (const corrupt of corruptions) {
    const data = withWidthBand();
    corrupt(data.roads[0].width_display);
    assert.throws(() => inspectGisCandidates(data), /GIS 검토 자료 오류/);
  }
});
